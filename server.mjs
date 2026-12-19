import express from "express";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static("."));

/**
 * Récupère les métadonnées publiques TikTok via l'API officielle oEmbed
 */
async function fetchTikTokOEmbed(tiktokUrl) {
  if (!tiktokUrl || !tiktokUrl.includes("tiktok.com")) return null;
  const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(tiktokUrl.trim())}`;
  try {
    const res = await fetch(endpoint, {
      headers: { "User-Agent": "MB-Automation/1.0" },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const title = data.title || "";
    const hashtags = (title.match(/#[\p{L}\p{N}_]+/gu) || []);
    return {
      ok: true,
      authorName: data.author_name || "",
      authorUrl: data.author_url || "",
      title,
      hashtags,
      thumbnailUrl: data.thumbnail_url || "",
      type: data.type || "video",
      embedHtml: data.html || "",
    };
  } catch {
    return null;
  }
}

/**
 * Diagnostic de secours si la clé GEMINI_API_KEY n'est pas configurée
 */
function buildFallbackReport({ url, oembed, niche, avgViews, frequency, symptom }) {
  const views = Number(avgViews) || 0;
  let score = 55;
  const issues = [];
  const actions = [];

  if (views > 0 && views <= 350) {
    score -= 12;
    issues.push("Blocage typique dans le pool de test initial (200–350 vues) : les 3 premières secondes retiennent insuffisamment l'attention.");
    actions.push("Couper toute intro (« Salut », logo, pause) et démarrer dès la seconde 0 sur une promesse visuelle + texte choc.");
  } else if (views > 350 && views < 2000) {
    score += 5;
    issues.push("La vidéo passe le premier test mais plafonne : la rétention au milieu ou les partages/enregistrements manquent.");
    actions.push("Ajouter une relance visuelle toutes les 3–4 secondes (zoom, changement d'angle, sous-titre dynamique).");
  } else if (views >= 2000) {
    score += 18;
  }

  if (oembed?.ok) {
    if (!oembed.title || oembed.title.length < 15) {
      score -= 8;
      issues.push("Description/titre trop court sur la vidéo publique : faible signal SEO pour TikTok.");
      actions.push("Écrire 1 à 2 phrases contenant les mots-clés exacts de la niche avant les hashtags.");
    }
    if ((oembed.hashtags || []).length > 6 || (oembed.hashtags || []).length === 0) {
      score -= 5;
      issues.push(`Nombre de hashtags non optimal (${(oembed.hashtags || []).length} détecté(s)).`);
      actions.push("Rester sur 3 à 5 hashtags ultra-ciblés liés à la niche plutôt que des tags génériques (#fyp, #pourtoi).");
    }
  }

  if (symptom === "no_subs") {
    issues.push("Des vues mais peu d'abonnés : l'utilisateur consomme le clip sans comprendre ce qu'il gagnera à s'abonner.");
    actions.push("Créer une série numérotée (ex. « Épisode 1/5 ») et finir par une promesse précise.");
  } else if (symptom === "drop") {
    issues.push("Chute de portée : fatigue du format actuel ou publication irrégulière.");
    actions.push("Tester 3 angles complètement nouveaux sur 7 jours au lieu de répéter le même format.");
  }

  score = Math.max(25, Math.min(95, score));

  return {
    score,
    summary: `Diagnostic basé sur ${oembed?.ok ? "les métadonnées publiques TikTok + " : ""}vos données déclarées (${niche || "niche non précisée"}, ${frequency || "fréquence non précisée"}).`,
    issues: issues.length ? issues : ["Aucun blocage critique détecté, mais le hook et la régularité peuvent être renforcés."],
    plan7Days: [
      "Jour 1 : Refaire le hook de votre dernière vidéo sous 3 angles différents.",
      "Jour 2 : Publier un format court (20–35s) orienté réponse à un problème précis de la niche.",
      "Jour 3 : Analyser la courbe de rétention à 3s et 10s sur vos 2 dernières vidéos.",
      "Jour 4 : Tester un format « série » ou « preuve / démonstration » pour booster les abonnements.",
      "Jour 5 : Répondre à un commentaire en vidéo.",
      "Jour 6 : Publier un format liste / erreur à éviter avec sous-titres contrastés.",
      "Jour 7 : Identifier le meilleur sujet de la semaine et décliner la Partie 2.",
    ],
    hooks: [
      `Arrête de faire ça si tu veux percer en ${niche || "création de contenu"}...`,
      `Voici pourquoi tes vidéos TikTok bloquent à ${views || 200} vues (et comment corriger en 10s).`,
      `La méthode exacte que j'aurais aimé connaître avant de publier sur TikTok.`,
    ],
    script: `[0-3s · Hook] Arrête de scroller : si tes vidéos en ${niche || "ta niche"} restent sous les ${views || 300} vues, regarde ce détail.\n[3-15s · Valeur] Le problème n'est presque jamais ton sujet, mais tes 2 premières secondes. Coupe l'intro, affiche le résultat ou l'erreur dès l'image 1.\n[15-25s · Chute/CTA] Teste ce changement sur ta prochaine vidéo et abonne-toi pour la partie 2.`,
    description: `Comment débloquer ses vues TikTok en ${niche || "2026"} grâce à un hook plus direct et une rétention maîtrisée. Enregistre cette vidéo avant ton prochain post.`,
    hashtags: [`#${(niche || "tiktok").replace(/\s+/g, "").toLowerCase()}`, "#croissancetiktok", "#createurdecontenu"],
    sources: [],
    usedAI: false,
    note: "Mode règles intégré (ajoutez GEMINI_API_KEY sur Render pour activer l'analyse IA + recherche Web en temps réel).",
  };
}

/**
 * Endpoint principal : Analyse d'un lien public TikTok
 */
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
    } = req.body || {};

    const oembed = await fetchTikTokOEmbed(url);
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      const report = buildFallbackReport({ url, oembed, niche, avgViews, frequency, symptom });
      return res.json({ oembed, report });
    }

    const prompt = `
Tu es MB Automation, un expert en croissance TikTok orienté résultats (style diagnostic "Blow Up").
Réponds STRICTEMENT en JSON valide (sans texte avant ni après, sans balises markdown \`\`\`json) avec la structure exacte suivante :
{
  "score": number (entre 0 et 100),
  "summary": "string (2 phrases de diagnostic direct)",
  "issues": ["string", "string", "string"],
  "plan7Days": ["Jour 1 : ...", "Jour 2 : ...", "Jour 3 : ...", "Jour 4 : ...", "Jour 5 : ...", "Jour 6 : ...", "Jour 7 : ..."],
  "hooks": ["hook 1", "hook 2", "hook 3"],
  "script": "string (script structuré [0-3s], [3-15s], [15-25s])",
  "description": "string (description SEO TikTok prête à poster)",
  "hashtags": ["#tag1", "#tag2", "#tag3"]
}

Langue de réponse : ${lang}.
Lien TikTok analysé : ${url || "non fourni"}
Données publiques oEmbed récupérées : ${oembed ? JSON.stringify({ authorName: oembed.authorName, title: oembed.title, hashtags: oembed.hashtags, type: oembed.type }) : "aucune (le lien n'a pas retourné d'oEmbed)"}
Niche : ${niche || "non précisée"}
Vues moyennes récentes : ${avgViews || "non précisées"}
Fréquence : ${frequency}
Symptôme principal : ${symptom}
Objectif : ${goal}

Utilise la recherche Google pour repérer des tendances actuelles pertinentes pour cette niche sur TikTok si utile. Sois concret, critique et actionnable.
`.trim();

    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const aiRes = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
      }),
    });

    const aiData = await aiRes.json();
    if (!aiRes.ok) {
      const report = buildFallbackReport({ url, oembed, niche, avgViews, frequency, symptom });
      return res.json({ oembed, report, warning: aiData?.error?.message || "Erreur API IA" });
    }

    const candidate = aiData?.candidates?.[0];
    const rawText = (candidate?.content?.parts || []).map((p) => p.text).filter(Boolean).join("\n").trim();
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const report = buildFallbackReport({ url, oembed, niche, avgViews, frequency, symptom });
      return res.json({ oembed, report, warning: "Réponse IA non structurée, repli appliqué." });
    }

    const chunks = candidate?.groundingMetadata?.groundingChunks || [];
    const sources = [...new Set(chunks.map((c) => c?.web?.uri).filter(Boolean))];

    return res.json({
      oembed,
      report: {
        ...parsed,
        sources,
        usedAI: true,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Erreur serveur" });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`MB Automation running on http://localhost:${port}`);
});
