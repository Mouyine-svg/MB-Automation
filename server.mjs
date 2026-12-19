import express from "express";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("."));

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
      headers: { "User-Agent": "MB-Automation/1.2" },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const title = data.title || "";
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
      headers: { "User-Agent": "MB-Automation/1.2" },
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) return null;
    const mimeType = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 4 * 1024 * 1024) return null;
    return {
      inlineData: {
        mimeType,
        data: buf.toString("base64"),
      },
    };
  } catch {
    return null;
  }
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
  const tagBase = (niche || "tiktok").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase() || "tiktok";
  const label = oembed?.authorName || parsed.handle || "ce compte";
  const hasCaption = Boolean(oembed?.title?.trim());

  const angleSets = [
    [
      `Sur ${label} : pourquoi ta vignette/ouverture ne retient pas assez à ${views || 250} vues.`,
      hasCaption
        ? `Réécrire la légende (« ${oembed.title.slice(0, 60)}… ») pour cibler la recherche.`
        : "Ajouter une vraie phrase de recherche dans la légende (aucune légende publique détectée).",
      "Supprimer tout temps mort avant la 1re preuve visuelle.",
    ],
    [
      `Test A/B sur ${label} : inverser l'ordre entre hook parlé et texte écran.`,
      "Remplacer les hashtags trop larges par des mots-clés précis de la vidéo.",
      `Adapter le rythme à ${frequency} en gardant un seul sujet par clip.`,
    ],
    [
      `Contre-pied : montrer le résultat final dès la 0,5e seconde avant d'expliquer.`,
      "Créer une suite explicite (Partie 1 / Partie 2) pour transformer les vues en abonnés.",
      "Vérifier le contraste du texte sur téléphone avant publication.",
    ],
  ];
  const hooks = angleSets[(variation - 1) % angleSets.length];

  return {
    mode: "fallback",
    reason: "GEMINI_API_KEY absente, quota atteint ou appel IA indisponible.",
    visionUsed: Boolean(visionUsed),
    evidenceLevel: oembed?.ok ? (visionUsed ? "oembed+thumbnail" : "oembed_only") : "declared_only",
    score: views >= 2000 ? 74 : views > 350 ? 60 : 48,
    summary: `Diagnostic de secours (variante #${variation}) pour ${label}. ${
      hasCaption ? `Légende détectée : "${oembed.title}".` : "Aucune légende publique récupérée via oEmbed."
    }`,
    issues: [
      hasCaption
        ? `Légende actuelle peu exploitée ou trop vague : "${oembed.title}".`
        : "Métadonnées publiques absentes : l'outil ne peut pas lire le texte de la vidéo sans ta description.",
      first3Seconds
        ? `Ouverture déclarée (« ${first3Seconds} ») à tester face à une accroche plus directe.`
        : "Aucune description des 3 premières secondes fournie : le diagnostic reste partiel.",
    ],
    plan7Days: [
      `Jour 1 : Refaire l'ouverture de ${label} en partant de : ${hooks[0]}`,
      "Jour 2 : Publier une version avec texte écran contrasté et sans intro.",
      "Jour 3 : Tester 3 mots-clés de recherche dans la description.",
      "Jour 4 : Décliner la vidéo en format erreur / avant-après.",
      "Jour 5 : Répondre en vidéo au commentaire le plus pertinent.",
      "Jour 6 : Couper les respirations inutiles toutes les 3 secondes.",
      "Jour 7 : Comparer la rétention 3s/complétion et garder l'angle gagnant.",
    ],
    hooks,
    script: `[0-3s · Hook] ${hooks[0]}\n[3-15s · Preuve] ${first3Seconds || "Montre l'élément clé dès le début"} puis explique le symptôme (${symptom}).\n[15-25s · CTA] Donne une raison claire de s'abonner pour la suite.`,
    description: `${oembed?.title ? oembed.title.replace(/#[\p{L}\p{N}_]+/gu, "").trim() + " — " : ""}${niche || "TikTok"} · Variante #${variation}.`,
    hashtags: (oembed?.hashtags?.length ? oembed.hashtags.slice(0, 3) : [`#${tagBase}`, "#tiktokstrategy", "#contentcreator"]),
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
      first3Seconds = "",
      lang = "fr",
      variation = 1,
      previousHooks = [],
    } = req.body || {};

    const parsed = parseTikTokUrl(url);
    const oembed = await fetchTikTokOEmbed(parsed);
    const thumbnailPart = await fetchThumbnailInlineData(oembed?.thumbnailUrl);
    const visionUsed = Boolean(thumbnailPart);

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    const varNum = Number(variation) || 1;

    if (!apiKey) {
      const report = buildFallbackReport({
        parsed,
        oembed,
        visionUsed,
        niche,
        avgViews,
        frequency,
        symptom,
        first3Seconds,
        variation: varNum,
      });
      return res.json({ parsed, oembed, report });
    }

    const prompt = `
Tu es MB Automation, analyste TikTok rigoureux. Tu ne visionnes PAS le flux vidéo complet ; tu dis toujours clairement ce que tu as pu observer.
Règles strictes :
1. Cite explicitement la légende oEmbed si elle existe, ou indique qu'elle est absente.
2. Si une image miniature est jointe, juge uniquement sa lisibilité, son cadrage et son contraste (ne prétends pas avoir vu le montage complet).
3. Relie chaque blocage à l'URL, au compte, au symptôme (${symptom}) ou au résumé des 3 premières secondes fourni par l'utilisateur.
4. Génère une analyse NOUVELLE (variante #${varNum}) sans copier : ${JSON.stringify(previousHooks.slice(0, 6))}.

Réponds UNIQUEMENT avec un JSON valide :
{
  "score": number,
  "evidenceLevel": "oembed+thumbnail" | "oembed_only" | "declared_only",
  "summary": string,
  "issues": string[],
  "plan7Days": string[],
  "hooks": string[],
  "script": string,
  "description": string,
  "hashtags": string[]
}

Langue : ${lang}
URL : ${parsed.normalized || url || "non fournie"} (type: ${parsed.kind}, handle: ${parsed.handle || "inconnu"}, profil: ${parsed.profileUrl || "inconnu"})
oEmbed : ${oembed ? JSON.stringify({ authorName: oembed.authorName, title: oembed.title, hashtags: oembed.hashtags, type: oembed.type }) : "indisponible"}
Résumé des 3 premières secondes (utilisateur) : ${first3Seconds || "non fourni"}
Niche : ${niche || "non précisée"} | Vues moyennes : ${avgViews || "non précisées"} | Fréquence : ${frequency} | Objectif : ${goal}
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
          temperature: Math.min(1.1, 0.75 + (varNum - 1) * 0.1),
        },
      }),
    });

    const aiData = await aiRes.json();
    if (!aiRes.ok) {
      const report = buildFallbackReport({
        parsed,
        oembed,
        visionUsed,
        niche,
        avgViews,
        frequency,
        symptom,
        first3Seconds,
        variation: varNum,
      });
      report.reason = aiData?.error?.message || `Erreur Gemini HTTP ${aiRes.status}`;
      return res.json({ parsed, oembed, report });
    }

    const candidate = aiData?.candidates?.[0];
    const rawText = (candidate?.content?.parts || []).map((p) => p.text).filter(Boolean).join("\n").trim();

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      const report = buildFallbackReport({
        parsed,
        oembed,
        visionUsed,
        niche,
        avgViews,
        frequency,
        symptom,
        first3Seconds,
        variation: varNum,
      });
      report.reason = "JSON invalide retourné par le modèle.";
      return res.json({ parsed, oembed, report });
    }

    return res.json({
      parsed,
      oembed,
      report: {
        ...parsedJson,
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
