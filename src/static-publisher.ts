import type { Campaign, Env } from "./lib";
import { getTenantPlan } from "./lib";

interface StaticExperienceData {
  campaignId: string;
  type: "wish";
  occasion: "christmas" | "new_year";
  templateId: string;
  audience: "personal" | "business";
  presentationMode: "full" | "minimal";
  defaultLanguage: "en" | "si" | "ta";
  isPreview: false;
  senderName: string;
  revealMessage: string;
  revealMessageEn: string;
  revealMessageSi: string;
  imageUrl: string | null;
  themeImageUrl: string | null;
  giftImageUrl: string | null;
  sceneImageUrl: string | null;
  openingVideoUrl: string | null;
  magicVideoUrl: string | null;
  finalVideoUrl: string | null;
  recipientName: null;
  event: null;
  rsvpEnabled: false;
  rsvpState: { submitted: false };
  token: string;
  watermark: boolean;
  siteContent: { templates: Record<string, Record<string, Record<string, string>>> } | null;

}

function publicBase(env: Env): string {
  const base = env.PUBLIC_IMAGES_URL?.trim().replace(/\/$/, "");
  if (!base) throw new Error("PUBLIC_IMAGES_URL must be configured with the R2 custom-domain URL before publishing wishes.");
  return base;
}

export function staticWishUrl(env: Env, token: string): string | null {
  const base = env.PUBLIC_IMAGES_URL?.trim().replace(/\/$/, "");
  return base ? `${base}/w/${encodeURIComponent(token)}/index.html` : null;
}

function assetKey(key: string): string { return `published/${key}`; }

async function publishVideo(env: Env, key: string | null): Promise<string | null> {
  if(!key) return null;
  const source=await env.PRIVATE_IMAGES.get(key);
  if(!source) throw new Error(`Private campaign video is missing: ${key}`);
  await env.IMAGES.put(assetKey(key),source.body,{httpMetadata:{contentType:"video/mp4",cacheControl:"public, max-age=31536000, immutable"}});
  return `${publicBase(env)}/${assetKey(key).split("/").map(encodeURIComponent).join("/")}`;
}

async function publishImage(env: Env, key: string | null): Promise<string | null> {
  if (!key) return null;
  if (!env.PUBLIC_IMAGES_URL) throw new Error("PUBLIC_IMAGES_URL must be configured for published images.");
  const source = await env.PRIVATE_IMAGES.get(key);
  if (!source) throw new Error(`Private campaign image is missing: ${key}`);
  await env.IMAGES.put(assetKey(key), source.body, {
    httpMetadata: {
      contentType: source.httpMetadata?.contentType ?? "application/octet-stream",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return `${env.PUBLIC_IMAGES_URL.replace(/\/$/, "")}/${assetKey(key).split("/").map(encodeURIComponent).join("/")}`;
}

export async function deletePublishedImage(env: Env, key: string | null): Promise<void> {
  if (key) await env.IMAGES.delete(assetKey(key)).catch(() => undefined);
}

export async function deletePublishedCampaignImages(env: Env, campaign: Campaign): Promise<void> {
  const keys = [campaign.image_key, campaign.gift_image_key, campaign.scene_image_key, campaign.theme_image_key, campaign.opening_video_key, campaign.magic_video_key, campaign.final_video_key].filter((key): key is string => !!key);
  await Promise.all(keys.map((key) => deletePublishedImage(env, key)));
}

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderHtml(appBundleUrl: string, data: StaticExperienceData): string {
  const bundle = appBundleUrl.trim().replace(/\/$/, "");
  const config = safeJson({ apiUrl: "", tenantSlug: "", staticExperienceData: data });
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#0a0a0a">
  <meta name="robots" content="noindex">
  <title>A wish for you · Wishcraft</title>
  <link rel="stylesheet" href="${bundle}/app.css">
  <style>html,body,#root{min-height:100%;margin:0;background:#0a0a0a}body{overflow:hidden}</style>
</head>
<body>
  <div id="root"><div style="min-height:100dvh;display:grid;place-items:center;background:#0a0a0a;color:#d4a84b;font:16px system-ui">Opening your wish…</div></div>
  <script>window.__WISHCRAFT_CONFIG__=${config};window.location.hash="#/c/static";</script>
  <script src="${bundle}/app.js" defer></script>
</body>
</html>`;
}

export async function publishStaticWish(env: Env, campaign: Campaign): Promise<string> {
  if (campaign.type !== "wish" || !campaign.shared_token) {
    throw new Error("Only a wish campaign with a shared token can be statically published.");
  }
  const appBundleUrl = env.APP_BUNDLE_URL?.trim();
  if (!appBundleUrl) {
    throw new Error("APP_BUNDLE_URL must point to the hosted Wishcraft app bundle directory containing app.js and app.css.");
  }
  const { plan } = await getTenantPlan(env.DB, campaign.tenant_id);
  let siteContent: StaticExperienceData["siteContent"] = null;
  if (campaign.experience_content_json) {
    try { siteContent = JSON.parse(campaign.experience_content_json); }
    catch { console.error("Invalid campaign experience content JSON; publishing with built-in defaults."); }
  }
  const data: StaticExperienceData = {
    campaignId: campaign.id,
    type: "wish",
    occasion: campaign.occasion ?? "christmas",
    templateId: campaign.template_id ?? campaign.occasion ?? "christmas",
    audience: campaign.audience ?? "personal",
    presentationMode: campaign.presentation_mode === "minimal" ? "minimal" : "full",
    defaultLanguage: campaign.default_language === "en" || campaign.default_language === "ta" ? campaign.default_language : "si",
    isPreview: false,
    senderName: campaign.sender_name,
    revealMessage: campaign.reveal_message,
    revealMessageEn: campaign.reveal_message_en ?? campaign.reveal_message,
    revealMessageSi: campaign.reveal_message_si ?? campaign.reveal_message,
    imageUrl: await publishImage(env, campaign.image_key),
    themeImageUrl: await publishImage(env, campaign.theme_image_key),
    giftImageUrl: await publishImage(env, campaign.gift_image_key),
    sceneImageUrl: await publishImage(env, campaign.scene_image_key),
    openingVideoUrl: await publishVideo(env,campaign.opening_video_key),
    magicVideoUrl: await publishVideo(env,campaign.magic_video_key),
    finalVideoUrl: await publishVideo(env,campaign.final_video_key),
    recipientName: null,
    event: null,
    rsvpEnabled: false,
    rsvpState: { submitted: false },
    token: campaign.shared_token,
    watermark: plan.watermark,
    siteContent,
  };
  const key = `w/${campaign.shared_token}/index.html`;
  await env.IMAGES.put(key, renderHtml(appBundleUrl, data), {
    httpMetadata: {
      contentType: "text/html; charset=utf-8",
      cacheControl: "public, max-age=30, s-maxage=60",
    },
  });
  const url = staticWishUrl(env, campaign.shared_token);
  if (!url) throw new Error("Could not create a public wish URL.");
  return url;
}

export async function deleteStaticWish(env: Env, token: string | null, campaign?: Campaign): Promise<void> {
  if (token) await env.IMAGES.delete(`w/${token}/index.html`);
  if (campaign) await deletePublishedCampaignImages(env, campaign);
}
