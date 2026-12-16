import type { Campaign, Env } from "./lib";
import { getTenantPlan } from "./lib";

interface StaticExperienceData {
  campaignId: string;
  type: "wish";
  occasion: "christmas" | "new_year";
  templateId: string;
  audience: "personal" | "business";
  isPreview: false;
  senderName: string;
  revealMessage: string;
  revealMessageEn: string;
  revealMessageSi: string;
  imageUrl: string | null;
  themeImageUrl: string | null;
  giftImageUrl: string | null;
  sceneImageUrl: string | null;
  recipientName: null;
  event: null;
  rsvpEnabled: false;
  rsvpState: { submitted: false };
  token: string;
  watermark: boolean;
  siteContent: { templates: Record<string, Record<string, Record<string, string>>> } | null;
  siteContentUrl: string;
}

function publicBase(env: Env): string {
  const base = env.R2_PUBLIC_URL?.trim().replace(/\/$/, "");
  if (!base) {
    throw new Error("R2_PUBLIC_URL must be configured with the public R2 custom-domain URL before publishing wishes.");
  }
  return base;
}

export function staticWishUrl(env: Env, token: string): string | null {
  const base = env.R2_PUBLIC_URL?.trim().replace(/\/$/, "");
  return base ? `${base}/w/${encodeURIComponent(token)}/index.html` : null;
}

function assetUrl(env: Env, key: string | null): string | null {
  return key ? `${publicBase(env)}/${key.split("/").map(encodeURIComponent).join("/")}` : null;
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
  const contentRow = await env.DB.prepare("SELECT content_json FROM site_content WHERE id = 1").first<{ content_json: string }>();
  let siteContent: StaticExperienceData["siteContent"] = null;
  if (contentRow?.content_json) {
    try {
      const parsed = JSON.parse(contentRow.content_json);
      if (parsed?.templates) siteContent = { templates: parsed.templates };
      else siteContent = { templates: { christmas: { en: parsed.en ?? {}, si: parsed.si ?? {}, ta: {} } } };
    } catch { console.error("Invalid template content JSON; publishing with built-in defaults."); }
  }
  const data: StaticExperienceData = {
    campaignId: campaign.id,
    type: "wish",
    occasion: campaign.occasion ?? "christmas",
    templateId: campaign.template_id ?? campaign.occasion ?? "christmas",
    audience: campaign.audience ?? "personal",
    isPreview: false,
    senderName: campaign.sender_name,
    revealMessage: campaign.reveal_message,
    revealMessageEn: campaign.reveal_message_en ?? campaign.reveal_message,
    revealMessageSi: campaign.reveal_message_si ?? campaign.reveal_message,
    imageUrl: assetUrl(env, campaign.image_key),
    themeImageUrl: assetUrl(env, campaign.theme_image_key),
    giftImageUrl: assetUrl(env, campaign.gift_image_key),
    sceneImageUrl: assetUrl(env, campaign.scene_image_key),
    recipientName: null,
    event: null,
    rsvpEnabled: false,
    rsvpState: { submitted: false },
    token: campaign.shared_token,
    watermark: plan.watermark,
    siteContent,
    siteContentUrl: `${publicBase(env)}/site-content/current.json`,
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

export async function deleteStaticWish(env: Env, token: string | null): Promise<void> {
  if (!token) return;
  await env.IMAGES.delete(`w/${token}/index.html`);
}
