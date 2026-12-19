import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 3000);
const __dirname = path.resolve();

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

const TIKTOK_CLIENT_KEY = (process.env.TIKTOK_CLIENT_KEY || "").trim();
const TIKTOK_CLIENT_SECRET = (process.env.TIKTOK_CLIENT_SECRET || "").trim();
const TIKTOK_REDIRECT_URI = (process.env.TIKTOK_REDIRECT_URI || "").trim();
const APP_BASE_URL = (process.env.APP_BASE_URL || "").trim().replace(/\/+$/, "");

const SESSION_SECRET =
  (process.env.SESSION_SECRET || "").trim() ||
  crypto.createHash("sha256").update(`${TIKTOK_CLIENT_SECRET || GEMINI_API_KEY || "mb-dev"}:session`).digest("hex");

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));

const sessions = new Map();
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

function isHttpsRequest(req) {
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return req.secure || xfProto === "https";
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function signValue(value) {
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
  return `${value}.${sig}`;
}

function verifySignedValue(signed) {
  if (!signed || !signed.includes(".")) return null;
  const idx = signed.lastIndexOf(".");
  const value = signed.slice(0, idx);
  const sig = signed.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return value;
}

function appendCookieHeader(existing, nextCookie) {
  if (!existing) return [nextCookie];
  return Array.isArray(existing) ? [...existing, nextCookie] : [existing, nextCookie];
}

function setCookie(res, name, value, maxAgeSec, isSecure = true) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isSecure) parts.push("Secure");
  if (typeof maxAgeSec === "number") parts.push(`Max-Age=${maxAgeSec}`);
  res.setHeader("Set-Cookie", appendCookieHeader(res.getHeader("Set-Cookie"), parts.join("; ")));
}

function getOrCreateSession(req, res) {
  const secure = isHttpsRequest(req);
  const cookies = parseCookies(req);
  const sid = verifySignedValue(cookies.mb_sid);
  if (sid && sessions.has(sid)) {
    const s = sessions.get(sid);
    if (Date.now() - s.updatedAt < SESSION_TTL_MS) {
      s.updatedAt = Date.now();
      return s;
    }
    sessions.delete(sid);
  }
  const newId = crypto.randomBytes(24).toString("base64url");
  const session = {
    id: newId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    oauthState: null,
    codeVerifier: null,
    tiktok: null,
  };
  sessions.set(newId, session);
  setCookie(res, "mb_sid", signValue(newId), Math.floor(SESSION_TTL_MS / 1000), secure);
  return session;
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(48).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function getBaseUrl(req) {
  if (APP_BASE_URL) return APP_BASE_URL;
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return `${proto}://${host}`;
}

function parseTikTokUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return { normalized: "", handle: "", profileUrl: "", videoId: "", isVideo: false };
  let urlObj = null;
  try {
    urlObj = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
  } catch {
    return { normalized: trimmed, handle: "", profileUrl: "", videoId: "", isVideo: false };
  }
  const parts = urlObj.pathname.split("/").filter(Boolean);
  const handlePart = parts.find((p) => p.startsWith("@")) || "";
  const handle = handlePart ? handlePart.toLowerCase() : "";
  const videoIdx = parts.findIndex((p) => p === "video" || p === "photo");
  const videoId = videoIdx !== -1 && parts[videoIdx + 1] ? parts[videoIdx + 1] : "";
  return {
    normalized: urlObj.toString(),
    handle,
    profileUrl: handle ? `https://www.tiktok.com/${handle}` : "",
    videoId,
    isVideo: Boolean(videoId),
  };
}

async function fetchTikTokOEmbed(targetUrl) {
  if (!targetUrl) return null;
  try {
    const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(targetUrl)}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: data.title || "",
      authorName: data.author_name || "",
      authorUrl: data.author_url || "",
      thumbnailUrl: data.thumbnail_url || "",
      embedHtml: data.html || "",
    };
  } catch {
    return null;
  }
}

async function fetchImageAsInlinePart(imageUrl) {
  if (!imageUrl) return null;
  try {
    const res = await fetch(imageUrl, { signal: AbortSignal.timeout(7000) });
    if (!res.ok) return null;
    const contentType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!contentType.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 4 * 1024 * 1024) return null;
    return { inlineData: { mimeType: contentType, data: buf.toString("base64") } };
  } catch {
    return null;
  }
}

async function fetchTikTokUserProfile(accessToken) {
  const fields = "open_id,union_id,avatar_url,display_name";
  const res = await fetch(`https://open.tiktokapis.com/v2/user/info/?fields=${encodeURIComponent(fields)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || (json.error && json.error.code !== "ok")) {
    throw new Error(json?.error?.message || `Erreur user/info (${res.status})`);
  }
  return json?.data?.user || {};
}

async function refreshTikTokTokenIfNeeded(session) {
  const tk = session.tiktok;
  if (!tk) return null;
  if (Date.now() < tk.expiresAt - 60_000) return tk;
  if (!tk.refreshToken || !TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) return tk;

  const body = new URLSearchParams({
    client_key: TIKTOK_CLIENT_KEY,
    client_secret: TIKTOK_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: tk.refreshToken,
  });

  const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) return tk;

  tk.accessToken = data.access_token;
  if (data.refresh_token) tk.refreshToken = data.refresh_token;
  tk.expiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return tk;
}

function buildFallbackReport({ facts, symptom, variation }) {
  const avg = Number(facts.avgViews || 0);
  const score = avg >= 5000 ? 74 : avg >= 1000 ? 63 : avg > 0 ? 52 : 48;
  const hooksByVar = [
    [
      `Si ta vidéo ${facts.niche || "TikTok"} bloque sous 300 vues, coupe ces 2 premières secondes.`,
      `L'erreur que 90 % des créateurs font dans ${facts.niche || "cette niche"} (et comment la corriger).`,
      `J'ai testé un hook direct sur ${facts.niche || "mon compte"} : voici ce qui a changé.`,
    ],
    [
      `Arrête de commencer par « salut à tous » : voici un hook qui retient l'œil.`,
      `3 secondes pour prouver ton point avant le scroll.`,
      `Ce détail de montage coûte des abonnés sans que tu t'en rendes compte.`,
    ],
  ];
  const hooks = hooksByVar[(variation - 1) % hooksByVar.length];
  const issues = [
    facts.first3Seconds
      ? "Hook d'ouverture à rendre plus concret dès la première image."
      : "Aucune description des 3 premières secondes fournie.",
    symptom === "no_subs"
      ? "Portée présente mais appel à l'abonnement trop tardif ou absent."
      : "Rétention initiale fragile face au scroll rapide.",
  ];
  return {
    mode: "fallback",
    reason: "Clé GEMINI_API_KEY absente ou quota/réseau indisponible",
    visionUsed: false,
    evidenceLevel: facts.evidenceLevel,
    score,
    summary: `Audit ${facts.niche || "général"} (${facts.frequency}) : priorité sur les 3 premières secondes et la clarté du message.`,
    issues,
    plan7Days: [
      "J1-J2 : Tourner 3 variantes d'ouverture de moins de 3 secondes.",
      "J3-J4 : Ajouter un texte écran court centré sur le problème.",
      "J5-J6 : Publier à heure régulière et répondre aux premiers commentaires en vidéo.",
      "J7 : Comparer la rétention moyenne et garder le meilleur format.",
    ],
    hooks,
    script: `0-3s : ${hooks[0]}\n3-12s : Explique 1 fait précis lié à ${facts.niche || "ton sujet"}.\n12-20s : Donne l'étape actionnable.\nFin : Invite à enregistrer ou commenter.`,
    description: `${facts.caption || "Nouvelle vidéo"} — ${facts.niche || "Conseils pratiques"}`,
    hashtags: ["#tiktokfr", "#croissance", "#conseils", "#montage"],
  };
}

async function generateAuditWithGemini({ facts, symptom, variation, previousHooks, imagePart }) {
  if (!GEMINI_API_KEY) {
    return buildFallbackReport({ facts, symptom, variation });
  }

  const prompt = [
    "Tu es un analyste croissance TikTok pragmatique. Réponds UNIQUEMENT en JSON valide.",
    "Ne fabrique jamais de statistiques absentes des faits fournis.",
    `Faits : ${JSON.stringify(facts)}`,
    `Symptôme : ${symptom}`,
    `Variante : #${variation}`,
    `Hooks déjà vus (à éviter) : ${JSON.stringify(previousHooks || [])}`,
    'Schéma JSON attendu : {"score":number,"summary":string,"issues":string[],"plan7Days":string[],"hooks":string[],"script":string,"description":string,"hashtags":string[]}',
  ].join("\n");

  const parts = [{ text: prompt }];
  if (imagePart) parts.push(imagePart);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.7 },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      return buildFallbackReport({ facts, symptom, variation });
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText);
    return {
      mode: "gemini",
      reason: "",
      visionUsed: Boolean(imagePart),
      evidenceLevel: facts.evidenceLevel,
      score: Number(parsed.score ?? 60),
      summary: String(parsed.summary || ""),
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      plan7Days: Array.isArray(parsed.plan7Days) ? parsed.plan7Days : [],
      hooks: Array.isArray(parsed.hooks) ? parsed.hooks : [],
      script: String(parsed.script || ""),
      description: String(parsed.description || ""),
      hashtags: Array.isArray(parsed.hashtags) ? parsed.hashtags : [],
    };
  } catch {
    return buildFallbackReport({ facts, symptom, variation });
  }
}

app.post("/webhooks/tiktok", (_req, res) => {
  res.sendStatus(200);
});

app.get("/auth/tiktok", (req, res) => {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_REDIRECT_URI) {
    return res.status(400).send("Variables TIKTOK_CLIENT_KEY ou TIKTOK_REDIRECT_URI manquantes.");
  }
  const session = getOrCreateSession(req, res);
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const state = crypto.randomBytes(16).toString("hex");
  session.codeVerifier = codeVerifier;
  session.oauthState = state;

  const params = new URLSearchParams({
    client_key: TIKTOK_CLIENT_KEY,
    scope: "user.info.basic",
    response_type: "code",
    redirect_uri: TIKTOK_REDIRECT_URI,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  res.redirect(`https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`);
});

app.get("/auth/tiktok/callback", async (req, res) => {
  const session = getOrCreateSession(req, res);
  const { code, state, error, error_description } = req.query;

  if (error) {
    return res.redirect(`/?tiktok_error=${encodeURIComponent(String(error_description || error))}`);
  }
  if (!code || !state || state !== session.oauthState || !session.codeVerifier) {
    return res.redirect("/?tiktok_error=invalid_oauth_state");
  }

  try {
    const tokenBody = new URLSearchParams({
      client_key: TIKTOK_CLIENT_KEY,
      client_secret: TIKTOK_CLIENT_SECRET,
      code: String(code),
      grant_type: "authorization_code",
      redirect_uri: TIKTOK_REDIRECT_URI,
      code_verifier: session.codeVerifier,
    });

    const tokenRes = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenBody.toString(),
      signal: AbortSignal.timeout(10000),
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error("TikTok token exchange failed:", tokenData.error || tokenRes.status);
      return res.redirect(`/?tiktok_error=${encodeURIComponent(tokenData.error_description || "token_exchange_failed")}`);
    }

    const user = await fetchTikTokUserProfile(tokenData.access_token);
    session.tiktok = {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || "",
      expiresAt: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
      user,
      videos: [],
    };
    session.oauthState = null;
    session.codeVerifier = null;

    res.redirect("/?tiktok=connected");
  } catch (err) {
    console.error("TikTok callback error:", err.message || err);
    res.redirect(`/?tiktok_error=${encodeURIComponent(err.message || "callback_error")}`);
  }
});

app.get("/api/tiktok/me", async (req, res) => {
  const session = getOrCreateSession(req, res);
  if (!session.tiktok?.accessToken) {
    return res.json({ connected: false, user: null, videos: [] });
  }
  try {
    const tk = await refreshTikTokTokenIfNeeded(session);
    const user = await fetchTikTokUserProfile(tk.accessToken);
    tk.user = user;
    res.json({ connected: true, user, videos: [] });
  } catch (err) {
    console.error("TikTok profile refresh error:", err.message || err);
    res.json({ connected: true, user: session.tiktok.user || null, videos: [] });
  }
});

app.post("/api/tiktok/logout", (req, res) => {
  const session = getOrCreateSession(req, res);
  session.tiktok = null;
  res.json({ ok: true });
});

app.post("/api/analyze", async (req, res) => {
  const session = getOrCreateSession(req, res);
  const {
    url = "",
    first3Seconds = "",
    niche = "",
    avgViews = "",
    frequency = "3-5/semaine",
    symptom = "stuck_200",
    variation = 1,
    previousHooks = [],
  } = req.body || {};

  const parsed = parseTikTokUrl(url);
  const oembed = await fetchTikTokOEmbed(parsed.normalized);
  const connectedUser = session.tiktok?.user || null;

  const facts = {
    connectedOAuth: Boolean(connectedUser),
    handle: parsed.handle || oembed?.authorName || connectedUser?.display_name || "",
    profileUrl: parsed.profileUrl || oembed?.authorUrl || "",
    caption: oembed?.title || "",
    first3Seconds: String(first3Seconds || "").trim(),
    niche: String(niche || "").trim(),
    avgViews: avgViews === "" ? null : Number(avgViews),
    frequency: String(frequency || "3-5/semaine"),
    evidenceLevel: oembed?.title ? "public_oembed" : connectedUser ? "oauth_profile" : "declared_only",
  };

  const imagePart = await fetchImageAsInlinePart(oembed?.thumbnailUrl || connectedUser?.avatar_url || "");
  const report = await generateAuditWithGemini({
    facts,
    symptom: String(symptom || "stuck_200"),
    variation: Math.max(1, Number(variation) || 1),
    previousHooks: Array.isArray(previousHooks) ? previousHooks : [],
    imagePart,
  });

  res.json({ parsed, oembed, facts, report });
});

app.get("/terms", (req, res) => {
  const base = getBaseUrl(req);
  res.type("html").send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Conditions d'utilisation · MB Automation</title></head><body style="font-family:system-ui;max-width:760px;margin:40px auto;padding:0 16px"><h1>Conditions d'utilisation — MB Automation</h1><p>Service accessible sur ${base}.</p><p>MB Automation fournit des audits et suggestions de croissance TikTok à titre informatif. L'utilisateur reste responsable de ses publications et du respect des règles de TikTok.</p></body></html>`);
});

app.get("/privacy", (req, res) => {
  const base = getBaseUrl(req);
  res.type("html").send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Politique de confidentialité · MB Automation</title></head><body style="font-family:system-ui;max-width:760px;margin:40px auto;padding:0 16px"><h1>Politique de confidentialité — MB Automation</h1><p>Service accessible sur ${base}.</p><p>Les jetons OAuth TikTok sont conservés en mémoire de session côté serveur uniquement pour la session active et supprimés lors de la déconnexion ou de l'expiration.</p></body></html>`);
});

app.get("/", (_req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.status(404).send("index.html introuvable");
});

app.listen(PORT, () => {
  console.log(`MB Automation listening on port ${PORT}`);
});
