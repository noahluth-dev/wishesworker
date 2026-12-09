import { Env, HttpError, json, requireMaster, dbFirst, dbRun, now } from "./lib";

export type SiteContent = { en: Record<string,string>; si: Record<string,string> };

export const DEFAULT_SITE_CONTENT: SiteContent = {
  "en": {
    "giftEyebrow": "A little Christmas surprise awaits you",
    "giftTitle": "Tap to open your present",
    "introEyebrow": "Touch the falling snow",
    "introTitle": "The magic is here",
    "introButton": "Find your surprise",
    "scratchTitle": "Scratch to reveal your surprise",
    "scratchCanvas": "SCRATCH HERE",
    "scratchHint": "use your finger",
    "scratchFallback": "No image uploaded",
    "finalGreetingLabel": "With love from",
    "replayButton": "Experience it again",
    "loadingTitle": "Opening your wish...",
    "loadingMessage": "Just a moment.",
    "errorTitle": "This link isn't available",
    "errorFallback": "Could not load this link.",
    "recipientPrefix": "For",
    "dearPrefix": "Dear",
    "soundOn": "Turn music on",
    "soundOff": "Turn music off",
    "invalidLinkTitle": "This link isn't available",
    "invalidLinkMessage": "This link doesn't point to anything."
  },
  "si": {
    "giftEyebrow": "ඔබ වෙනුවෙන් පුංචි නත්තල් පුදුමයක්",
    "giftTitle": "ඔබේ තෑග්ග විවෘත කිරීමට ස්පර්ශ කරන්න",
    "introEyebrow": "වැටෙන හිම කැට ස්පර්ශ කරන්න",
    "introTitle": "මායාව මෙතැනයි",
    "introButton": "ඔබේ පුදුමය සොයාගන්න",
    "scratchTitle": "ඔබේ පුදුමය හෙළි කිරීමට මෙතැන සූරන්න",
    "scratchCanvas": "මෙතැන සූරන්න",
    "scratchHint": "ඔබේ ඇඟිල්ල භාවිතා කරන්න",
    "scratchFallback": "රූපයක් එක් කර නැත",
    "finalGreetingLabel": "ආදරයෙන්",
    "replayButton": "නැවතත් අත්විඳින්න",
    "loadingTitle": "ඔබේ සුබ පැතුම විවෘත වෙමින්...",
    "loadingMessage": "කරුණාකර මොහොතක් රැඳී සිටින්න.",
    "errorTitle": "මෙම සබැඳිය ලබාගත නොහැක",
    "errorFallback": "මෙම සබැඳිය විවෘත කළ නොහැක.",
    "recipientPrefix": "වෙනුවෙන්",
    "dearPrefix": "ආදරණීය",
    "soundOn": "සංගීතය ක්‍රියාත්මක කරන්න",
    "soundOff": "සංගීතය අක්‍රිය කරන්න",
    "invalidLinkTitle": "මෙම සබැඳිය ලබාගත නොහැක",
    "invalidLinkMessage": "මෙම සබැඳිය වලංගු පිටුවකට යොමු නොවේ."
  }
};

export async function readSiteContent(env: Env): Promise<SiteContent> {
  const row = await dbFirst<{ content_json: string }>(env.DB, "SELECT content_json FROM site_content WHERE id = 1");
  if (!row) return DEFAULT_SITE_CONTENT;
  try {
    const parsed = JSON.parse(row.content_json) as Partial<SiteContent>;
    return {
      en: { ...DEFAULT_SITE_CONTENT.en, ...(parsed.en ?? {}) },
      si: { ...DEFAULT_SITE_CONTENT.si, ...(parsed.si ?? {}) },
    };
  } catch { return DEFAULT_SITE_CONTENT; }
}

export async function getSiteContent(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  return json({ content: await readSiteContent(env) });
}

export async function putSiteContent(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  let body: { content?: Partial<SiteContent> };
  try { body = await request.json() as { content?: Partial<SiteContent> }; }
  catch { throw new HttpError(400, "Invalid JSON"); }
  if (!body.content || typeof body.content !== "object") throw new HttpError(400, "content is required");
  const clean: SiteContent = { en: {}, si: {} };
  for (const lang of ["en", "si"] as const) {
    const source = body.content[lang];
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new HttpError(400, "Both English and Sinhala content are required");
    for (const key of Object.keys(DEFAULT_SITE_CONTENT[lang])) {
      const value = source[key];
      if (typeof value !== "string" || value.length > 2000) throw new HttpError(400, "Invalid text for " + key);
      clean[lang][key] = value.trim();
    }
  }
  await dbRun(env.DB, "INSERT INTO site_content (id, content_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET content_json = excluded.content_json, updated_at = excluded.updated_at", JSON.stringify(clean), now());
  return json({ ok: true, content: clean });
}
