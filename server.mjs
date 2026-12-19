import crypto from "crypto";
import express from "express";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("."));

const oauthStates = new Map();
const tiktokSessions = new Map();

function getSessionId(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/mb_tt_sid=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function setSessionCookie(res, sid) {
  res.setHeader(
    "Set-Cookie",
    `mb_tt_sid=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Secure`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    "mb_tt_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"
  );
}

function parseTikTokUrl(rawUrl) {
  if (!rawUrl) {
    return { valid: false, handle: "", profileUrl: "", kind: "none", videoId: "", normalized: "" };
  }
  try {
    const u = new URL(rawUrl.trim());
    if (!u.hostname.includes("tiktok.com")) {
      return { valid: false, handle: "", profileUrl: "", kind: "none", videoId: "", normalized: "" };
    }
    const parts = u.pathname.split("/").filter(Boolean);
    const handle = parts.find((p) => p.startsWith("@")) || "";
    const videoIdx = parts.indexOf("video");
    const videoId = videoIdx !== -1 ? parts[videoIdx + 1] || "" : "";
    const kind = videoId ? "video" : handle ? "profile" : "other";
    const profileUrl = handle ? `https://www.tiktok.com/${handle}` : "";
    return { valid: true, handle, profileUrl, kind, videoId, normalized: u.toString() };
  } catch {
    return { valid: false, handle: "", profileUrl: "", kind: "none", videoId: "", normalized: "" };
  }
}

async function fetchTikTokOEmbed(parsed) {
  if (!parsed.valid) return null;
  const targetUrl = parsed.kind === "profile" && parsed.profileUrl ? parsed.profileUrl : parsed.normalized;
  const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(targetUrl)}`;
  try {
    const res = await fetch(endpoint, {
      headers: { "User-Agent": "MB-Automation/1.4" },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const title = (data.title || "").trim();
    const hashtags = title.match(/#[\p{L}\p{N}_]+/gu) || [];
    return {
      ok: true,
      authorName: data.author_name || parsed.handle || "",
      authorUrl: data.author_url || parsed.profileUrl || "",
      title,
      hashtags,
      thumbnailUrl: data.thumbnail_url || "",
      type: data.type || parsed.kind,
      embedHtml: data.html || "",
    };
  } catch {
    return null;
  }
}

async function fetchThumbnailInlineData(thumbnailUrl) {
  if (!thumbnailUrl) return null;
  try {
    const res = await fetch(thumbnailUrl, {
      headers: { "User-Agent": "MB-Automation/1.4" },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return null;
    const mimeType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 4 * 1024 * 1024) return null;
    return { inlineData: { mimeType, data: buf.toString("base64") } };
  } catch {
    return null;
  }
}

async function fetchTikTokAccountData(session) {
  const headers = { Authorization: `Bearer ${session.accessToken}` };
  const [userRes, videosRes] = await Promise.all([
    fetch(
      "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,bio_description,profile_deep_link",
      { headers }
    ),
    fetch(
      "https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,duration,cover_image_url,share_url,view_count,like_count,comment_count,share_count",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ max_count: 10 }),
      }
    ),
  ]);
  const userData = await userRes.json();
  const videosData = await videosRes.json();
  return {
    user: userData?.data?.user || null,
    videos: videosData?.data?.videos || [],
  };
}

function normalizeNicheTag(niche) {
  const clean = (niche || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();
  return clean ? `#${clean}` : "#tiktok";
}

function buildFallbackReport({
  parsed,
  oembed,
  visionUsed,
  niche,
  avgViews,
  frequency,
  symptom,
  first3Seconds,
  variation = 1,
}) {
  const views = Number(avgViews) || 0;
  const nicheLabel = (niche || "").trim() || "cette niche";
  const nicheTag = normalizeNicheTag(niche);
  const label = oembed?.authorName || parsed.handle || "ce compte";
  const caption = (oembed?.title || "").trim();

  const hooksByVar = [
    [
      `[${nicheLabel}] ${caption ? `Pourquoi « ${caption.slice(0, 45)} »` : "Pourquoi cette vidéo"} bloque à ${views || 250} vues dès la 2e seconde.`,
      `En ${nicheLabel}, ce détail d'ouverture fait fuir ceux qui cherchent une réponse immédiate.`,
      first3Seconds
        ? `Remplace « ${first3Seconds.slice(0, 40)} » par le résultat final dès la frame 1.`
        : `La structure exacte d'un hook ${nicheLabel} qui garde l'attention jusqu'à la fin.`,
    ],
    [
      `Erreur fréquente en ${nicheLabel} : publier ${frequency} sans angle distinctif.`,
      `Ce que ${label} devrait changer dans sa description pour ressortir sur la recherche ${nicheLabel}.`,
      `Comment transformer un clip ${nicheLabel} à ${views || 200} vues en série qui fait abonner.`,
    ],
    [
      `Contre-pied ${nicheLabel} : coupe l'intro et montre le contraste avant/après en 1 seconde.`,
      `Pourquoi les hashtags génériques nuisent au ciblage de ton compte ${nicheLabel}.`,
      `Le test A/B à lancer cette semaine sur ${label} pour casser le plafond de vues.`,
    ],
  ];
  const hooks = hooksByVar[(variation - 1) % hooksByVar.length];

  return {
    mode: "fallback",
    reason: "GEMINI_API_KEY absente, quota atteint ou appel IA indisponible.",
    visionUsed: Boolean(visionUsed),
    evidenceLevel: oembed?.ok ? (visionUsed ? "oembed+thumbnail" : "oembed_only") : "declared_only",
    score: views >= 2000 ? 74 : views > 350 ? 60 : 48,
    summary: `Diagnostic de secours (var #${variation}) centré sur la niche "${nicheLabel}" et ${label}. ${
      caption ? `Légende lue : "${caption}".` : "Aucune légende publique récupérée."
    }`,
    issues: [
      caption
        ? `Légende/hashtags actuels (${(oembed?.hashtags || []).join(", ") || "aucun tag"}) peu alignés avec l'intention de recherche en ${nicheLabel}.`
        : `Métadonnées publiques absentes pour ${parsed.kind} : impossible de vérifier le texte de la vidéo sans ta saisie.`,
      first3Seconds
        ? `Ouverture déclarée (« ${first3Seconds} ») à confronter au symptôme (${symptom}).`
        : `3 premières secondes non renseignées : l'audit ${nicheLabel} manque de matière visuelle.`,
    ],
    plan7Days: [
      `Jour 1 : Réécrire l'ouverture de ${label} en ${nicheLabel} autour de : ${hooks[0]}`,
      `Jour 2 : Tester un format ${nicheLabel} sans intro avec sous-titres lisibles.`,
      `Jour 3 : Optimiser la description avec 2 expressions clés de ${nicheLabel}.`,
      `Jour 4 : Publier une comparaison ou erreur typique en ${nicheLabel}.`,
      `Jour 5 : Répondre en vidéo à une question réelle de ta communauté ${nicheLabel}.`,
      `Jour 6 : Couper les temps morts toutes les 3 secondes sur le montage.`,
      `Jour 7 : Garder l'angle ${nicheLabel} avec le meilleur taux de complétion.`,
    ],
    hooks,
    script: `[0-3s · Hook ${nicheLabel}] ${hooks[0]}\n[3-15s · Preuve] ${first3Seconds || `Montre l'action clé en ${nicheLabel}`} puis relie au symptôme (${symptom}).\n[15-25s · CTA] Invite à enregistrer ou s'abonner pour la suite ${nicheLabel}.`,
    description: `${caption ? caption.replace(/#[\p{L}\p{N}_]+/gu, "").trim() + " — " : ""}${nicheLabel} · Audit #${variation}.`,
    hashtags: [nicheTag, "#conseiltiktok", "#croissance"],
    sources: [],
    usedAI: false,
  };
}

function validateAndAnchorReport(raw, facts) {
  const nicheLabel = facts.niche || "cette niche";
  const nicheTag = normalizeNicheTag(facts.niche);
  const hooks = Array.isArray(raw?.hooks) ? raw.hooks.filter(Boolean).slice(0, 3) : [];
  while (hooks.length < 3) {
    hooks.push(`Angle ${hooks.length + 1} spécifique à ${nicheLabel} pour ${facts.handle || "le compte"}.`);
  }
  const issues = Array.isArray(raw?.issues) && raw.issues.length
    ? raw.issues.map(String)
    : [`Vérifier l'alignement entre le contenu ${nicheLabel} et le symptôme ${facts.symptom}.`];
  const plan7Days = Array.isArray(raw?.plan7Days) && raw.plan7Days.length === 7
    ? raw.plan7Days.map(String)
    : Array.from({ length: 7 }, (_, i) => `Jour ${i + 1} : Tester un angle ${nicheLabel} (itération ${i + 1}).`);

  let hashtags = Array.isArray(raw?.hashtags) ? raw.hashtags.map((t) => String(t).trim()).filter(Boolean) : [];
  if (!hashtags.some((t) => t.toLowerCase().includes(nicheTag.slice(1)))) {
    hashtags.unshift(nicheTag);
  }
  hashtags = [...new Set(hashtags)].slice(0, 4);

  return {
    score: typeof raw?.score === "number" ? Math.max(0, Math.min(100, Math.round(raw.score))) : 55,
    evidenceLevel: raw?.evidenceLevel || facts.evidenceLevel,
    summary: String(raw?.summary || `Audit ${nicheLabel} pour ${facts.handle || "le compte"}.`),
    issues,
    plan7Days,
    hooks,
    script: String(raw?.script || ""),
    description: String(raw?.description || ""),
    hashtags,
  };
}

// --- Pages légales pour TikTok for Developers ---
app.get("/terms", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="fr"><meta charset="utf-8"><title>Conditions d'utilisation — MB Automation</title>
  <body style="font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6">
  <h1>Conditions d'utilisation — MB Automation</h1>
  <p>MB Automation est un outil d'audit et d'aide à la création de contenu TikTok.</p>
  <p>L'utilisateur reste seul responsable des publications, des comptes connectés et du respect des règles de TikTok.</p>
  <p>Service fourni « en l'état », sans garantie de résultats ni d'audience.</p>
  </body></html>`);
});

app.get("/privacy", (_req, res) => {
  res.type("html").send(`<!doctype html><html lang="fr"><meta charset="utf-8"><title>Politique de confidentialité — MB Automation</title>
  <body style="font-family:system-ui;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6">
  <h1>Politique de confidentialité — MB Automation</h1>
  <p>Lorsque tu connectes ton compte TikTok via OAuth, seules les informations autorisées (profil de base et métadonnées/statistiques de vidéos) sont utilisées pour générer l'audit.</p>
  <p>Aucune revente de données personnelles. Tu peux révoquer l'accès à tout moment depuis ton compte TikTok.</p>
  </body></html>`);
});

// --- TikTok OAuth 2.0 (Login Kit + Display API) ---
app.get("/auth/tiktok", (_req, res) => {
  const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim();
  const redirectUri = process.env.TIKTOK_REDIRECT_URI?.trim();
  if (!clientKey || !redirectUri) {
    return res.status(400).send("Variables TIKTOK_CLIENT_KEY ou TIKTOK_REDIRECT_URI manquantes.");
  }

  const state = crypto.randomBytes(16).toString("hex");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  oauthStates.set(state, { codeVerifier, createdAt: Date.now() });

  const params = new URLSearchParams({
    client_key: clientKey,
    scope: "user.info.basic,video.list",
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  res.redirect(`https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`);
});

app.get("/auth/tiktok/callback", async (req, res) => {
  try {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(`Erreur TikTok OAuth : ${error}`);

    const saved = oauthStates.get(String(state || ""));
    if (!saved || !code) return res.status(400).send("State OAuth invalide ou expiré.");
    oauthStates.delete(String(state));

    const tokenRes = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: process.env.TIKTOK_CLIENT_KEY.trim(),
        client_secret: process.env.TIKTOK_CLIENT_SECRET.trim(),
        code: String(code),
        grant_type: "authorization_code",
        redirect_uri: process.env.TIKTOK_REDIRECT_URI.trim(),
        code_verifier: saved.codeVerifier,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.status(400).json({ error: "Échec échange token TikTok", details: tokenData });
    }

    const sid = crypto.randomBytes(24).toString("hex");
    tiktokSessions.set(sid, {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || "",
      openId: tokenData.open_id || "",
      expiresAt: Date.now() + (Number(tokenData.expires_in) || 3600) * 1000,
    });

    setSessionCookie(res, sid);
    res.redirect("/?tiktok=connected");
  } catch (err) {
    res.status(500).send(err?.message || "Erreur callback TikTok");
  }
});

app.get("/api/tiktok/me", async (req, res) => {
  const sid = getSessionId(req);
  const session = sid ? tiktokSessions.get(sid) : null;
  if (!session) return res.json({ connected: false });

  try {
    const data = await fetchTikTokAccountData(session);
    return res.json({ connected: true, ...data });
  } catch (err) {
    return res.status(500).json({ connected: false, error: err?.message || "Erreur Display API" });
  }
});

app.post("/api/tiktok/logout", (req, res) => {
  const sid = getSessionId(req);
  if (sid) tiktokSessions.delete(sid);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// --- Audit principal ---
app.post("/api/analyze", async (req, res) => {
  try {
    const {
      url = "",
      niche = "",
      avgViews = "",
      frequency = "3-5/semaine",
      symptom = "stuck_200",
      goal = "abonnés et vues",
      first3Seconds = "",
      selectedVideoId = "",
      lang = "fr",
      variation = 1,
      previousHooks = [],
    } = req.body || {};

    const sid = getSessionId(req);
    const session = sid ? tiktokSessions.get(sid) : null;
    let connectedAccount = null;
    if (session) {
      try {
        connectedAccount = await fetchTikTokAccountData(session);
      } catch {
        connectedAccount = null;
      }
    }

    const selectedVideo =
      connectedAccount?.videos?.find((v) => String(v.id) === String(selectedVideoId)) || null;

    const parsed = parseTikTokUrl(url || selectedVideo?.share_url || "");
    const oembed = await fetchTikTokOEmbed(parsed);
    const thumbUrl = selectedVideo?.cover_image_url || oembed?.thumbnailUrl || "";
    const thumbnailPart = await fetchThumbnailInlineData(thumbUrl);
    const visionUsed = Boolean(thumbnailPart);

    const facts = {
      url: parsed.normalized || selectedVideo?.share_url || url || "non fournie",
      kind: selectedVideo ? "video" : parsed.kind,
      handle: connectedAccount?.user?.display_name || oembed?.authorName || parsed.handle || "inconnu",
      profileUrl: connectedAccount?.user?.profile_deep_link || oembed?.authorUrl || parsed.profileUrl || "",
      caption: selectedVideo?.title || selectedVideo?.video_description || oembed?.title || "",
      hashtags: oembed?.hashtags || [],
      connectedStats: selectedVideo
        ? {
            views: selectedVideo.view_count,
            likes: selectedVideo.like_count,
            comments: selectedVideo.comment_count,
            shares: selectedVideo.share_count,
            duration: selectedVideo.duration,
          }
        : null,
      recentVideosCount: connectedAccount?.videos?.length || 0,
      visionUsed,
      evidenceLevel: selectedVideo
        ? "tiktok_api+video"
        : oembed?.ok
          ? visionUsed
            ? "oembed+thumbnail"
            : "oembed_only"
          : "declared_only",
      niche: (niche || "").trim(),
      avgViews: selectedVideo?.view_count ?? (avgViews || "non précisées"),
      frequency,
      symptom,
      goal,
      first3Seconds: (first3Seconds || "").trim(),
    };

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    const varNum = Number(variation) || 1;

    if (!apiKey) {
      const report = buildFallbackReport({
        parsed, oembed, visionUsed, niche, avgViews: facts.avgViews, frequency, symptom, first3Seconds, variation: varNum,
      });
      return res.json({ parsed, oembed, facts, report });
    }

    const prompt = `
Tu es MB Automation, analyste TikTok ultra-rigoureux. Tu ne visionnes PAS la vidéo complète.
Tu DOIS respecter ces contraintes de cohérence :
1. Chaque point de "issues", chaque "hook" et le "script" doivent être explicitement liés à la niche "${facts.niche || "non précisée"}" et aux faits ci-dessous.
2. Si "caption" est non vide, cite-la ou corrige-la directement. Si "connectedStats" est présent, appuie-toi sur ces vrais compteurs.
3. Si une miniature est jointe, juge uniquement sa lisibilité, son cadrage et son contraste. N'invente jamais de scènes absentes du montage.
4. Évite les conseils génériques interchangeables.
5. Génère une variante #${varNum} distincte de : ${JSON.stringify(previousHooks.slice(0, 6))}.

Réponds UNIQUEMENT avec un JSON valide :
{
  "score": number,
  "evidenceLevel": "tiktok_api+video" | "oembed+thumbnail" | "oembed_only" | "declared_only",
  "summary": string,
  "issues": string[],
  "plan7Days": string[],
  "hooks": string[],
  "script": string,
  "description": string,
  "hashtags": string[]
}

Langue : ${lang}
Faits observés : ${JSON.stringify(facts)}
`.trim();

    const parts = [{ text: prompt }];
    if (thumbnailPart) parts.push(thumbnailPart);

    const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const aiRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: Math.min(1.0, 0.65 + (varNum - 1) * 0.1),
        },
      }),
    });

    const aiData = await aiRes.json();
    if (!aiRes.ok) {
      const report = buildFallbackReport({
        parsed, oembed, visionUsed, niche, avgViews: facts.avgViews, frequency, symptom, first3Seconds, variation: varNum,
      });
      report.reason = aiData?.error?.message || `Erreur Gemini HTTP ${aiRes.status}`;
      return res.json({ parsed, oembed, facts, report });
    }

    const candidate = aiData?.candidates?.[0];
    const rawText = (candidate?.content?.parts || []).map((p) => p.text).filter(Boolean).join("\n").trim();

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      const report = buildFallbackReport({
        parsed, oembed, visionUsed, niche, avgViews: facts.avgViews, frequency, symptom, first3Seconds, variation: varNum,
      });
      report.reason = "JSON invalide retourné par le modèle.";
      return res.json({ parsed, oembed, facts, report });
    }

    const anchored = validateAndAnchorReport(parsedJson, facts);
    return res.json({
      parsed,
      oembed,
      facts,
      report: {
        ...anchored,
        visionUsed,
        mode: "gemini",
        reason: "",
        sources: [],
        usedAI: true,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Erreur serveur" });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`MB Automation on :${port}`));
