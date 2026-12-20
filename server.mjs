import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1);

const NODE_ENV = (process.env.NODE_ENV || "development").trim();
const PORT = Number(process.env.PORT || 3000);

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();

const TIKTOK_CLIENT_KEY = (process.env.TIKTOK_CLIENT_KEY || "").trim();
const TIKTOK_CLIENT_SECRET = (process.env.TIKTOK_CLIENT_SECRET || "").trim();
const TIKTOK_REDIRECT_URI = (process.env.TIKTOK_REDIRECT_URI || "").trim();
const TIKTOK_WEBHOOK_SECRET = (process.env.TIKTOK_WEBHOOK_SECRET || "").trim();
const TIKTOK_SCOPES = (process.env.TIKTOK_SCOPES || "user.info.basic").trim();
const APP_BASE_URL = (process.env.APP_BASE_URL || "").trim().replace(/\/+$/, "");

const SESSION_SECRET = (process.env.SESSION_SECRET || "").trim();
if (NODE_ENV === "production" && SESSION_SECRET.length < 24) {
  console.error("FATAL: SESSION_SECRET (24+ chars) is required in production.");
  process.exit(1);
}
const EFFECTIVE_SESSION_SECRET =
  SESSION_SECRET || crypto.createHash("sha256").update("dev-only-session-secret").digest("hex");

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

app.use(express.json({ limit: "6mb" }));
app.use(express.urlencoded({ extended: false }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de requêtes. Réessaie dans quelques minutes." },
});
app.use("/api/", apiLimiter);

const ALLOWED_SYMPTOMS = new Set(["stuck_200", "low_retention", "no_subs", "inconsistent"]);
const ALLOWED_FREQUENCIES = new Set(["1-2/semaine", "3-5/semaine", "quotidien"]);
const ALLOWED_TONES = new Set(["direct", "pedagogique", "storytelling", "francophone", "germanophone"]);

const sessions = new Map();
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions.entries()) {
    if (now - s.updatedAt > SESSION_TTL_MS) {
      sessions.delete(sid);
    }
  }
}, 1000 * 60 * 30).unref();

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
  const sig = crypto.createHmac("sha256", EFFECTIVE_SESSION_SECRET).update(value).digest("base64url");
  return `${value}.${sig}`;
}

function verifySignedValue(signed) {
  if (!signed || !signed.includes(".")) return null;
  const idx = signed.lastIndexOf(".");
  const value = signed.slice(0, idx);
  const sig = signed.slice(idx + 1);
  const expected = crypto.createHmac("sha256", EFFECTIVE_SESSION_SECRET).update(value).digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return value;
}

function appendCookieHeader(existing, nextCookie) {
  if (!existing) return [nextCookie];
  return Array.isArray(existing) ? [...existing, nextCookie] : [existing, nextCookie];
}

function setCookie(res, name, value, maxAgeSec, isSecure) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (isSecure) parts.push("Secure");
  if (typeof maxAgeSec === "number") parts.push(`Max-Age=${maxAgeSec}`);
  res.setHeader("Set-Cookie", appendCookieHeader(res.getHeader("Set-Cookie"), parts.join("; ")));
}

function getOrCreateSession(req, res) {
  const secure = isHttpsRequest(req);
  const cookies = parseCookies(req);
  const sid = verifySignedValue(cookies.hs_sid);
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
  setCookie(res, "hs_sid", signValue(newId), Math.floor(SESSION_TTL_MS / 1000), secure);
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

function clampString(val, maxLen) {
  return String(val ?? "").trim().slice(0, maxLen);
}

function parseTikTokUrl(rawUrl) {
  const trimmed = clampString(rawUrl, 300);
  if (!trimmed) return { normalized: "", handle: "", profileUrl: "", videoId: "", isVideo: false };
  try {
    const urlObj = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    if (!["https:", "http:"].includes(urlObj.protocol)) {
      return { normalized: "", handle: "", profileUrl: "", videoId: "", isVideo: false };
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
  } catch {
    return { normalized: "", handle: "", profileUrl: "", videoId: "", isVideo: false };
  }
}

async function fetchTikTokOEmbed(targetUrl) {
  if (!targetUrl) return null;
  try {
    const res = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(targetUrl)}`, {
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: clampString(data.title, 280),
      authorName: clampString(data.author_name, 80),
      authorUrl: clampString(data.author_url, 200),
      thumbnailUrl: clampString(data.thumbnail_url, 500),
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
    const mime = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 3 * 1024 * 1024) return null;
    return { inlineData: { mimeType: mime, data: buf.toString("base64") } };
  } catch {
    return null;
  }
}

function buildUserFieldsFromScopes(scopeStr) {
  const scopes = new Set(scopeStr.split(/[,\s]+/).filter(Boolean));
  const fields = ["open_id", "display_name", "avatar_url"];
  if (scopes.has("user.info.profile")) fields.push("bio_description", "profile_deep_link");
  if (scopes.has("user.info.stats")) fields.push("follower_count", "following_count", "likes_count", "video_count");
  return { fields: fields.join(","), hasVideoList: scopes.has("video.list") };
}

async function fetchTikTokAccountData(accessToken, scopeStr) {
  const { fields, hasVideoList } = buildUserFieldsFromScopes(scopeStr);
  const res = await fetch(`https://open.tiktokapis.com/v2/user/info/?fields=${encodeURIComponent(fields)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || (json.error && json.error.code !== "ok")) {
    throw new Error(json?.error?.message || `Erreur user/info (${res.status})`);
  }
  const user = json?.data?.user || {};
  let videos = [];
  if (hasVideoList) {
    const vRes = await fetch(
      "https://open.tiktokapis.com/v2/video/list/?fields=id,title,cover_image_url,view_count,like_count",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ max_count: 10 }),
        signal: AbortSignal.timeout(10000),
      }
    );
    const vJson = await vRes.json().catch(() => ({}));
    if (vRes.ok && Array.isArray(vJson?.data?.videos)) {
      videos = vJson.data.videos;
    }
  }
  return { user, videos };
}

function buildFallbackReport({ facts, symptom, variation, modeLabel = "estimation" }) {
  const avg = Number(facts.avgViews || 0);
  const base = avg >= 5000 ? 68 : avg >= 1000 ? 58 : avg > 0 ? 50 : 45;
  const hooksByVar = [
    [
      `Coupe les 2 premières secondes si ta vidéo ${facts.niche || "TikTok"} stagne : annonce l'enjeu dès l'image 1.`,
      `Erreur fréquente en ${facts.niche || "création courte"} : retarder la preuve au-delà de 3 secondes.`,
      `Format test : montrer le résultat final avant le processus.`,
    ],
    [
      `Remplace l'intro générique par un contraste visuel clair sur ${facts.niche || "ton sujet"}.`,
      `Formule une question précise qu'un spectateur enregistrerait.`,
      `Aligne le texte écran avec la première phrase prononcée.`,
    ],
  ];
  return {
    mode: modeLabel,
    isEstimate: true,
    basis: "Estimation heuristique basée sur les déclarations, la légende oEmbed et/ou les images fournies (pas de télémétrie TikTok privée).",
    visionUsed: Boolean(facts.framesCount > 0 || facts.hasThumb),
    evidenceLevel: facts.evidenceLevel,
    score: base,
    summary: `Estimation ${facts.niche || "général"} (${facts.frequency}) : focus sur la clarté des 3 premières secondes.`,
    issues: [
      facts.first3Seconds
        ? "Ouverture à vérifier sur la lisibilité du texte et le rythme des 3 premières secondes."
        : "Aucune description des 3 premières secondes fournie.",
      symptom === "no_subs" ? "Appel à l'abonnement absent ou tardif." : "Rétention d'entrée non vérifiée.",
    ],
    plan7Days: [
      "J1-J2 : Monter 2 variantes d'ouverture <= 3s.",
      "J3-J4 : Tester un sous-titrage centré sur le problème.",
      "J5-J6 : Publier à créneau régulier et répondre en vidéo.",
      "J7 : Comparer vues & rétention manuellement.",
    ],
    hooks: hooksByVar[(variation - 1) % hooksByVar.length],
    script: `0-3s : Accroche visuelle + promesse concrète.\n3-12s : 1 fait vérifiable sur ${facts.niche || "le thème"}.\n12-20s : Étape actionnable.\nFin : CTA sauvegarde/commentaire.`,
    description: `${facts.caption || "Vidéo"} — ${facts.niche || "Conseils"}`,
    hashtags: ["#tiktokfr", "#creationcontenu", "#hook", "#montage"],
  };
}

async function callGeminiJson({ prompt, imageParts = [], facts, symptom, variation }) {
  if (!GEMINI_API_KEY) {
    console.warn("Gemini skipped: GEMINI_API_KEY missing.");
    return buildFallbackReport({ facts, symptom, variation, modeLabel: "fallback_no_key" });
  }

  const parts = [{ text: prompt }, ...imageParts];
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.65 },
      }),
      signal: AbortSignal.timeout(25000),
    });
    const rawBody = await res.text();
    if (!res.ok) {
      console.error(`Gemini HTTP ${res.status} (${GEMINI_MODEL}):`, rawBody.slice(0, 400));
      return buildFallbackReport({ facts, symptom, variation, modeLabel: "fallback_api_error" });
    }
    const data = JSON.parse(rawBody);
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText);
    return {
      mode: "gemini",
      isEstimate: true,
      basis: "Analyse IA sur images/frames extraites, métadonnées publiques et données saisies (aucune métrique privée inventée).",
      visionUsed: imageParts.length > 0,
      evidenceLevel: facts.evidenceLevel,
      score: Math.max(0, Math.min(100, Number(parsed.score ?? 55))),
      summary: clampString(parsed.summary, 500),
      issues: Array.isArray(parsed.issues) ? parsed.issues.map((x) => clampString(x, 220)).slice(0, 6) : [],
      plan7Days: Array.isArray(parsed.plan7Days) ? parsed.plan7Days.map((x) => clampString(x, 220)).slice(0, 10) : [],
      hooks: Array.isArray(parsed.hooks) ? parsed.hooks.map((x) => clampString(x, 220)).slice(0, 6) : [],
      script: clampString(parsed.script, 1200),
      description: clampString(parsed.description, 400),
      hashtags: Array.isArray(parsed.hashtags) ? parsed.hashtags.map((x) => clampString(x, 40)).slice(0, 12) : [],
    };
  } catch (err) {
    console.error("Gemini request failed:", err?.message || err);
    return buildFallbackReport({ facts, symptom, variation, modeLabel: "fallback_exception" });
  }
}

app.post("/webhooks/tiktok", (req, res) => {
  const sigHeader = String(req.headers["x-tiktok-signature"] || "");
  if (TIKTOK_WEBHOOK_SECRET) {
    const raw = JSON.stringify(req.body || {});
    const expected = crypto.createHmac("sha256", TIKTOK_WEBHOOK_SECRET).update(raw).digest("hex");
    if (!sigHeader || sigHeader.length !== expected.length) {
      return res.status(401).json({ error: "Invalid webhook signature" });
    }
    const ok = crypto.timingSafeEqual(Buffer.from(sigHeader), Buffer.from(expected));
    if (!ok) return res.status(401).json({ error: "Invalid webhook signature" });
  } else if (NODE_ENV === "production") {
    return res.status(503).json({ error: "Webhook secret not configured" });
  }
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
    scope: TIKTOK_SCOPES,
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
    return res.redirect(`/?tiktok_error=${encodeURIComponent(clampString(error_description || error, 120))}`);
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
      return res.redirect("/?tiktok_error=token_exchange_failed");
    }

    const grantedScope = String(tokenData.scope || TIKTOK_SCOPES);
    const { user, videos } = await fetchTikTokAccountData(tokenData.access_token, grantedScope);
    session.tiktok = {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || "",
      expiresAt: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
      scope: grantedScope,
      user,
      videos,
    };
    session.oauthState = null;
    session.codeVerifier = null;
    res.redirect("/?tiktok=connected");
  } catch (err) {
    console.error("TikTok callback error:", err?.message || err);
    res.redirect("/?tiktok_error=callback_error");
  }
});

app.get("/api/tiktok/me", async (req, res) => {
  const session = getOrCreateSession(req, res);
  if (!session.tiktok?.accessToken) {
    return res.json({ connected: false, user: null, videos: [], scopes: [] });
  }
  const tk = session.tiktok;
  const scopes = String(tk.scope || "").split(/[,\s]+/).filter(Boolean);
  res.json({ connected: true, user: tk.user || null, videos: tk.videos || [], scopes });
});

app.post("/api/tiktok/logout", (req, res) => {
  const session = getOrCreateSession(req, res);
  session.tiktok = null;
  res.json({ ok: true });
});

app.post("/api/analyze", async (req, res) => {
  const session = getOrCreateSession(req, res);
  const body = req.body || {};

  const url = clampString(body.url, 300);
  const first3Seconds = clampString(body.first3Seconds, 500);
  const niche = clampString(body.niche, 120);
  const rawViews = body.avgViews;
  const avgViews = rawViews === "" || rawViews === null || rawViews === undefined ? null : Math.max(0, Number(rawViews) || 0);
  const frequency = ALLOWED_FREQUENCIES.has(body.frequency) ? body.frequency : "3-5/semaine";
  const symptom = ALLOWED_SYMPTOMS.has(body.symptom) ? body.symptom : "stuck_200";
  const tone = ALLOWED_TONES.has(body.tone) ? body.tone : "direct";
  const variation = Math.max(1, Math.min(5, Number(body.variation) || 1));
  const previousHooks = Array.isArray(body.previousHooks)
    ? body.previousHooks.map((h) => clampString(h, 200)).slice(0, 12)
    : [];

  const frameDataUrls = Array.isArray(body.frames) ? body.frames.slice(0, 4) : [];
  const imageParts = [];
  for (const dataUrl of frameDataUrls) {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!match) continue;
    const buf = Buffer.from(match[2], "base64");
    if (buf.length > 0 && buf.length <= 1.2 * 1024 * 1024) {
      imageParts.push({ inlineData: { mimeType: match[1], data: match[2] } });
    }
  }

  const parsed = parseTikTokUrl(url);
  const oembed = await fetchTikTokOEmbed(parsed.normalized);
  if (imageParts.length === 0 && oembed?.thumbnailUrl) {
    const thumbPart = await fetchImageAsInlinePart(oembed.thumbnailUrl);
    if (thumbPart) imageParts.push(thumbPart);
  }

  const connectedUser = session.tiktok?.user || null;
  const facts = {
    connectedOAuth: Boolean(connectedUser),
    handle: parsed.handle || oembed?.authorName || connectedUser?.display_name || "",
    profileUrl: parsed.profileUrl || oembed?.authorUrl || "",
    caption: oembed?.title || "",
    first3Seconds,
    niche,
    avgViews,
    frequency,
    tone,
    framesCount: imageParts.length,
    hasThumb: Boolean(oembed?.thumbnailUrl),
    evidenceLevel:
      imageParts.length > 0
        ? "visual_frames_or_thumb"
        : oembed?.title
          ? "public_oembed"
          : connectedUser
            ? "oauth_profile"
            : "declared_only",
  };

  const prompt = [
    "Tu es un analyste de contenu court (TikTok/Reels/Shorts). Réponds UNIQUEMENT en JSON valide.",
    "Ne fabrique jamais de statistiques absentes des faits.",
    `Faits : ${JSON.stringify(facts)}`,
    `Symptôme : ${symptom}`,
    `Ton : ${tone}`,
    `Variante : #${variation}`,
    `Hooks à éviter : ${JSON.stringify(previousHooks)}`,
    'Schéma JSON : {"score":number,"summary":string,"issues":string[],"plan7Days":string[],"hooks":string[],"script":string,"description":string,"hashtags":string[]}',
  ].join("\n");

  const report = await callGeminiJson({ prompt, imageParts, facts, symptom, variation });
  res.json({ parsed, oembed, facts, report });
});

app.get("/terms", (req, res) => {
  const base = getBaseUrl(req);
  res.type("html").send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Conditions · HookScope</title></head><body style="font-family:system-ui;max-width:780px;margin:40px auto;padding:0 16px"><h1>Conditions d'utilisation</h1><p>Service : ${base}</p><p>Outil d'aide à l'analyse créative et à la planification (aucune automatisation de comptes/bots). Conservation des sessions : durée de session active ou déconnexion. Contact : support@hookscope.example.</p></body></html>`);
});

app.get("/privacy", (req, res) => {
  const base = getBaseUrl(req);
  res.type("html").send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Confidentialité · HookScope</title></head><body style="font-family:system-ui;max-width:780px;margin:40px auto;padding:0 16px"><h1>Politique de confidentialité</h1><p>Service : ${base}</p><p>Les jetons OAuth TikTok sont stockés temporairement en session côté serveur et supprimés à la déconnexion ou à l'expiration. Droits d'accès/suppression : contact@hookscope.example.</p></body></html>`);
});

app.get("/", (_req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) return res.sendFile(indexPath);
  res.status(404).send("index.html introuvable");
});

app.listen(PORT, () => {
  console.log(`HookScope listening on port ${PORT} (${NODE_ENV})`);
});
