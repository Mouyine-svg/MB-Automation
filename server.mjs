import express from "express";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("."));

function parseTikTokUrl(rawUrl) {
  if (!rawUrl) return { valid: false, handle: "", kind: "none", videoId: "" };
  try {
    const u = new URL(rawUrl.trim());
    if (!u.hostname.includes("tiktok.com")) {
      return { valid: false, handle: "", kind: "none", videoId: "" };
    }
    const parts = u.pathname.split("/").filter(Boolean);
    const handle = parts.find((p) => p.startsWith("@")) || "";
    const videoIdx = parts.indexOf("video");
    const videoId = videoIdx !== -1 ? parts[videoIdx + 1] || "" : "";
    const kind = videoId ? "video" : handle ? "profile" : "other";
    return { valid: true, handle, kind, videoId, normalized: u.toString() };
  } catch {
    return { valid: false, handle: "", kind: "none", videoId: "" };
  }
}

async function fetchTikTokOEmbed(tiktokUrl) {
  const parsed = parseTikTokUrl(tiktokUrl);
  if (!parsed.valid) return { parsed, oembed: null };
  const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(parsed.normalized)}`;
  try {
    const res = await fetch(endpoint, {
      headers: { "User-Agent": "MB-Automation/1.1" },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return { parsed, oembed: null };
    const data = await res.json();
    const title = data.title || "";
    const hashtags = title.match(/#[\p{L}\p{N}_]+/gu) || [];
    return {
      parsed,
      oembed: {
        ok: true,
        authorName: data.author_name || parsed.handle || "",
        authorUrl: data.author_url || "",
        title,
        hashtags,
        thumbnailUrl: data.thumbnail_url || "",
        type: data.type || parsed.kind,
      },
    };
  } catch {
    return { parsed, oembed: null };
  }
}

function buildFallbackReport({ parsed, oembed, niche, avgViews, frequency, symptom, variation = 1 }) {
  const views = Number(avgViews) || 0;
  const tagBase = (niche || "tiktok").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase() || "tiktok";
  const angleSets = [
    [
      `Pourquoi ${parsed.handle || "ton compte"} plafonne à ${views || 250} vues en 3 secondes.`,
      `La coupure que 90 % des créateurs en ${niche || "cette niche"} oublient au montage.`,
      `Ce qui change vraiment entre 200 vues et 10 000 vues sur TikTok.`,
    ],
    [
      `Test réel : refaire l'accroche d'une vidéo ${niche || "TikTok"} sans intro.`,
      `L'erreur de description qui empêche l'algorithme de cibler la bonne audience.`,
      `Pourquoi publier ${frequency} ne suffit plus sans signal de relecture.`,
    ],
    [
      `Contre-pied : arrête de copier les sons tendances si ta rétention chute.`,
      `Comment transformer un passage à vide en série qui fait abonner.`,
      `Le détail visuel à vérifier avant d'exporter ton prochain rush.`,
    ],
  ];
  const hooks = angleSets[(variation - 1) % angleSets.length];

  return {
    mode: "fallback",
    reason: "GEMINI_API_KEY absente ou appel IA indisponible sur le serveur.",
    score: views >= 2000 ? 74 : views > 350 ? 60 : 48,
    summary: `Diagnostic de secours (variante #${variation}) pour ${parsed.handle || "le compte"} en ${niche || "niche libre"}.`,
    issues: [
      "Sans clé Gemini active côté serveur, l'analyse ne croise pas les tendances Web en direct.",
      oembed?.ok
        ? "Métadonnées vidéo récupérées, mais l'interprétation fine reste limitée aux règles locales."
        : "Lien de profil ou oEmbed indisponible : seuls les chiffres déclarés ont été pris en compte.",
    ],
    plan7Days: [
      `Jour 1 : Tourner 2 hooks alternatifs pour ${niche || "ta niche"} (variante #${variation}).`,
      "Jour 2 : Supprimer toute intro avant la 1re seconde utile.",
      "Jour 3 : Tester une description orientée mots-clés de recherche.",
      "Jour 4 : Publier un format comparaison ou erreur fréquente.",
      "Jour 5 : Répondre à un commentaire en vidéo.",
      "Jour 6 : Couper les temps morts toutes les 3–4 secondes.",
      "Jour 7 : Garder uniquement l'angle avec la meilleure rétention.",
    ],
    hooks,
    script: `[0-3s · Hook] ${hooks[0]}\n[3-15s · Diagnostic] Symptôme : ${symptom}. Avec ${views || "peu de"} vues moyennes, l'enjeu est la rétention initiale.\n[15-25s · Action] Garde une seule idée par vidéo et termine sur une suite logique.`,
    description: `${niche || "TikTok"} · Variante #${variation} : comment débloquer la portée et structurer la prochaine vidéo.`,
    hashtags: [`#${tagBase}`, "#tiktokstrategy", "#contentcreator"],
    sources: [],
    usedAI: false,
  };
}

app.post("/api/analyze", async (req, res) => {
  try {
    const {
      url = "",
      niche = "",
      avgViews = "",
      frequency = "3-5/semaine",
      symptom = "stuck_200",
      goal = "abonnés et vues",
      lang = "fr",
      variation = 1,
      previousHooks = [],
    } = req.body || {};

    const { parsed, oembed } = await fetchTikTokOEmbed(url);
    const apiKey = process.env.GEMINI_API_KEY?.trim();

    if (!apiKey) {
      const report = buildFallbackReport({ parsed, oembed, niche, avgViews, frequency, symptom, variation });
      return res.json({ oembed, report });
    }

    const varNum = Number(variation) || 1;
    const prompt = `
Tu es MB Automation, analyste TikTok exigeant et concret.
Génère une analyse NOUVELLE (variation #${varNum}), sans copier les hooks déjà utilisés : ${JSON.stringify(previousHooks.slice(0, 6))}.
Réponds UNIQUEMENT avec un objet JSON valide respectant ces clés :
{
  "score": number,
  "summary": string,
  "issues": string[],
  "plan7Days": string[],
  "hooks": string[],
  "script": string,
  "description": string,
  "hashtags": string[]
}
Langue : ${lang}.
URL : ${parsed.normalized || url || "non fournie"} (type: ${parsed.kind}, handle: ${parsed.handle || "inconnu"}).
oEmbed : ${oembed ? JSON.stringify({ authorName: oembed.authorName, title: oembed.title, hashtags: oembed.hashtags }) : "indisponible"}.
Niche : ${niche || "non précisée"} | Vues moyennes : ${avgViews || "non précisées"} | Fréquence : ${frequency} | Symptôme : ${symptom} | Objectif : ${goal}.
`.trim();

    const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const aiRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: Math.min(1.15, 0.8 + (varNum - 1) * 0.1),
        },
      }),
    });

    const aiData = await aiRes.json();
    if (!aiRes.ok) {
      const report = buildFallbackReport({ parsed, oembed, niche, avgViews, frequency, symptom, variation: varNum });
      report.reason = aiData?.error?.message || `Erreur Gemini HTTP ${aiRes.status}`;
      return res.json({ oembed, report });
    }

    const candidate = aiData?.candidates?.[0];
    const rawText = (candidate?.content?.parts || []).map((p) => p.text).filter(Boolean).join("\n").trim();

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      const report = buildFallbackReport({ parsed, oembed, niche, avgViews, frequency, symptom, variation: varNum });
      report.reason = "JSON invalide retourné par le modèle.";
      return res.json({ oembed, report });
    }

    const chunks = candidate?.groundingMetadata?.groundingChunks || [];
    const sources = [...new Set(chunks.map((c) => c?.web?.uri).filter(Boolean))];

    return res.json({
      oembed,
      report: {
        ...parsedJson,
        mode: "gemini",
        reason: "",
        sources,
        usedAI: true,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Erreur serveur" });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`MB Automation on :${port}`));
