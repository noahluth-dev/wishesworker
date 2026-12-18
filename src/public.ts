import {
  Env,
  Campaign,
  Recipient,
  HttpError,
  json,
  now,
  dbFirst,
  dbRun,
  imageUrl,
  themeImageUrl,
  giftImageUrl,
  sceneImageUrl,
  getTenantPlan,
  PLAN,
} from "./lib";

async function bodyJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

interface TokenLookup {
  campaign: Campaign;
  recipient: Recipient | null;
  isPreview: boolean;
}

async function resolveToken(env: Env, token: string): Promise<TokenLookup> {
  console.log("[resolveToken] token =", token);
  console.log("[resolveToken] env.DB =", env.DB ? "present" : "MISSING");
  // 1) Try recipient token (invitation)
  const rec = await dbFirst<Recipient>(
    env.DB,
    "SELECT * FROM recipients WHERE token = ?",
    token,
  );

  console.log("[resolveToken] recipient =", rec);
  if (rec) {
    const campaign = await dbFirst<Campaign>(
      env.DB,
      "SELECT * FROM campaigns WHERE id = ?",
      rec.campaign_id,
    );
    if (!campaign) throw new HttpError(404, "Campaign not found");
    if (campaign.status !== "published")
      throw new HttpError(404, "This invitation is not available.");
    if (rec.status !== "active")
      throw new HttpError(404, "This invitation has been disabled.");
    return { campaign, recipient: rec, isPreview: false };
  }
  // 2) Try shared token (published wish)
  const shared = await dbFirst<Campaign>(
    env.DB,
    "SELECT * FROM campaigns WHERE shared_token = ?",
    token,
  );

  console.log("[resolveToken] shared =", shared);
  if (shared) {
    if (shared.status !== "published")
      throw new HttpError(404, "This wish is not available.");
    return { campaign: shared, recipient: null, isPreview: false };
  }
  // 3) Try preview token (draft preview)
  const preview = await dbFirst<Campaign>(
    env.DB,
    "SELECT * FROM campaigns WHERE preview_token = ?",
    token,
  );
  if (preview) {
    return { campaign: preview, recipient: null, isPreview: true };
  }
  throw new HttpError(404, "This link is not valid.");
}

function shapeExperience(
  env: Env,
  request: Request,
  lookup: TokenLookup,
  token: string,
  plan: PLAN
) {
  const { campaign, recipient, isPreview } = lookup;
  const isInvitation = campaign.type === "invitation";

  return {
    campaignId: campaign.id,
    type: campaign.type,
    occasion: campaign.occasion ?? "christmas",
    templateId: campaign.template_id ?? campaign.occasion ?? "christmas",
    audience: campaign.audience ?? "personal",
    presentationMode: campaign.type === "wish" && campaign.presentation_mode === "minimal" ? "minimal" : "full",
    defaultLanguage: campaign.default_language === "en" || campaign.default_language === "ta" ? campaign.default_language : "si",
    isPreview,
    senderName: campaign.sender_name,
    revealMessage: campaign.reveal_message,
    revealMessageEn: campaign.reveal_message_en ?? campaign.reveal_message,
    revealMessageSi: campaign.reveal_message_si ?? campaign.reveal_message,
    imageUrl: imageUrl(env, request, campaign, token),
    themeImageUrl: themeImageUrl(env, request, campaign, token),
    giftImageUrl: giftImageUrl(env, request, campaign, token),
    sceneImageUrl: sceneImageUrl(env, request, campaign, token),
    openingVideoUrl: campaign.opening_video_key ? new URL(`/api/campaign-video/${campaign.id}/opening?token=${encodeURIComponent(token)}`, request.url).toString() : null,
    magicVideoUrl: campaign.magic_video_key ? new URL(`/api/campaign-video/${campaign.id}/magic?token=${encodeURIComponent(token)}`, request.url).toString() : null,
    finalVideoUrl: campaign.final_video_key ? new URL(`/api/campaign-video/${campaign.id}/final?token=${encodeURIComponent(token)}`, request.url).toString() : null,
    recipientName: recipient?.name ?? null,

    event:
      isInvitation && campaign.event_title
        ? {
            title: campaign.event_title,
            description: campaign.event_description,
            date: campaign.event_date,
            time: campaign.event_time,
            location: campaign.event_location,
          }
        : null,

    rsvpEnabled: isInvitation && campaign.rsvp_enabled === 1,

    rsvpState:
      recipient && recipient.rsvped_at
        ? {
            submitted: true,
            status: recipient.rsvp_status,
            guestCount: recipient.rsvp_guest_count,
            message: recipient.rsvp_message,
          }
        : { submitted: false },

    token,
    watermark: plan.watermark,
  };
}

// POST /api/public/experience { token }
export async function postExperience(
  request: Request,
  env: Env
): Promise<Response> {
  const { token } = await bodyJson<{ token?: string }>(request);

  if (!token) throw new HttpError(400, "Missing token");

  const lookup = await resolveToken(env, token);

  const { plan } = await getTenantPlan(
    env.DB,
    lookup.campaign.tenant_id
  );

  const response = shapeExperience(env, request, lookup, token, plan) as Record<string, unknown>;
  if (lookup.campaign.experience_content_json) {
    try { response.siteContent = JSON.parse(lookup.campaign.experience_content_json); }
    catch { console.error("Invalid campaign experience content JSON; serving built-in copy."); }
  }
  return json(response);
}

// POST /api/public/mark-opened { token }
export async function postMarkOpened(request: Request, env: Env): Promise<Response> {
  const { token } = await bodyJson<{ token?: string }>(request);
  if (!token) throw new HttpError(400, "Missing token");
  const { campaign, recipient } = await resolveToken(env, token);
  // Shared wishes are static and intentionally do not collect viewer activity.
  if (campaign.type === "wish") return json({ ok: true, tracked: false });
  const ts = now();

  if (recipient) {
    if (recipient.opened_at === null) {
      await dbRun(
        env.DB,
        "UPDATE recipients SET opened_at = ? WHERE id = ? AND opened_at IS NULL",
        ts,
        recipient.id,
      );
      await dbRun(
        env.DB,
        "INSERT INTO activity_log (id, tenant_id, campaign_id, recipient_id, event_type, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        crypto.randomUUID(),
        campaign.tenant_id,
        campaign.id,
        recipient.id,
        "opened",
        ts,
      );
    }
  } else {
    await dbRun(
      env.DB,
      "UPDATE campaigns SET open_count = open_count + 1 WHERE id = ?",
      campaign.id,
    );
    await dbRun(
      env.DB,
      "INSERT INTO activity_log (id, tenant_id, campaign_id, recipient_id, event_type, created_at) VALUES (?, ?, ?, NULL, ?, ?)",
      crypto.randomUUID(),
      campaign.tenant_id,
      campaign.id,
      "opened",
      ts,
    );
  }
  return json({ ok: true });
}

// POST /api/public/mark-scratched { token }
export async function postMarkScratched(request: Request, env: Env): Promise<Response> {
  const { token } = await bodyJson<{ token?: string }>(request);
  if (!token) throw new HttpError(400, "Missing token");
  const { campaign, recipient } = await resolveToken(env, token);
  // Shared wishes are static and intentionally do not collect viewer activity.
  if (campaign.type === "wish") return json({ ok: true, tracked: false });
  const ts = now();

  if (recipient) {
    if (recipient.scratched_at === null) {
      await dbRun(
        env.DB,
        "UPDATE recipients SET scratched_at = ?, opened_at = COALESCE(opened_at, ?) WHERE id = ? AND scratched_at IS NULL",
        ts,
        ts,
        recipient.id,
      );
      await dbRun(
        env.DB,
        "INSERT INTO activity_log (id, tenant_id, campaign_id, recipient_id, event_type, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        crypto.randomUUID(),
        campaign.tenant_id,
        campaign.id,
        recipient.id,
        "scratched",
        ts,
      );
    }
  } else {
    await dbRun(
      env.DB,
      "UPDATE campaigns SET scratch_count = scratch_count + 1 WHERE id = ?",
      campaign.id,
    );
    await dbRun(
      env.DB,
      "INSERT INTO activity_log (id, tenant_id, campaign_id, recipient_id, event_type, created_at) VALUES (?, ?, ?, NULL, ?, ?)",
      crypto.randomUUID(),
      campaign.tenant_id,
      campaign.id,
      "scratched",
      ts,
    );
  }
  return json({ ok: true });
}

// POST /api/public/rsvp { token, status, guestCount?, message? }
export async function postRsvp(request: Request, env: Env): Promise<Response> {
  const body = await bodyJson<{
    token?: string;
    status?: string;
    guestCount?: number;
    message?: string;
  }>(request);
  const { token, status, guestCount, message } = body;
  if (!token) throw new HttpError(400, "Missing token");
  if (status !== "attending" && status !== "not_attending") {
    throw new HttpError(400, "Invalid RSVP status");
  }
  const { campaign, recipient } = await resolveToken(env, token);
  if (!recipient) throw new HttpError(400, "RSVP is only available for invitations.");
  if (campaign.type !== "invitation" || campaign.rsvp_enabled !== 1) {
    throw new HttpError(400, "RSVP is not enabled for this invitation.");
  }

  // Clamp guest count
  const guests =
    status === "attending" ? Math.max(0, Math.min(20, Math.floor(guestCount ?? 1))) : 0;
  const msg = (message ?? "").slice(0, 500);
  const ts = now();

  const result = await env.DB.prepare(
    "UPDATE recipients SET rsvp_status = ?, rsvp_guest_count = ?, rsvp_message = ?, rsvped_at = ? WHERE id = ? AND rsvped_at IS NULL",
  )
    .bind(status, guests, msg || null, ts, recipient.id)
    .run();

  if (result.meta.changes === 0) {
    // Already submitted — return current state
    const current = await dbFirst<Recipient>(
      env.DB,
      "SELECT * FROM recipients WHERE id = ?",
      recipient.id,
    );
    return json({
      ok: true,
      alreadySubmitted: true,
      rsvpState: {
        submitted: true,
        status: current?.rsvp_status ?? null,
        guestCount: current?.rsvp_guest_count ?? null,
        message: current?.rsvp_message ?? null,
      },
    });
  }

  await dbRun(
    env.DB,
    "INSERT INTO activity_log (id, tenant_id, campaign_id, recipient_id, event_type, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    crypto.randomUUID(),
    campaign.tenant_id,
    campaign.id,
    recipient.id,
    "rsvp",
    JSON.stringify({ status, guestCount: guests }),
    ts,
  );

  return json({
    ok: true,
    rsvpState: { submitted: true, status, guestCount: guests, message: msg || null },
  });
}

// Token-authorized background video delivery.
export async function getCampaignVideo(request: Request, env: Env, campaignId: string, slot: string): Promise<Response> {
  const token=new URL(request.url).searchParams.get("token");
  if(!token || !["opening","magic","final"].includes(slot)) return new Response("Not found",{status:404});
  const lookup=await resolveToken(env,token).catch(()=>null);
  if(!lookup || lookup.campaign.id!==campaignId || (lookup.isPreview!==true && lookup.campaign.status!=="published")) return new Response("Not found",{status:404});
  const key=slot==="opening"?lookup.campaign.opening_video_key:slot==="magic"?lookup.campaign.magic_video_key:lookup.campaign.final_video_key;
  if(!key) return new Response("Not found",{status:404});
  const obj=(await env.PRIVATE_IMAGES.get(key)) ?? await env.IMAGES.get(key);
  if(!obj) return new Response("Not found",{status:404});
  return new Response(obj.body,{headers:{"Content-Type":"video/mp4","Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"}});
}

// GET /api/campaign-image/:campaignId/:slot?token=...
// Images are served only when the caller presents a valid campaign preview token,
// published wish shared token, or active invitation recipient token.
export async function getCampaignImage(request: Request, env: Env, campaignId: string, slot: string): Promise<Response> {
  const token = new URL(request.url).searchParams.get("token");
  if (!token) return new Response("Not found", { status: 404 });
  const lookup = await resolveToken(env, token).catch(() => null);
  if (!lookup || lookup.campaign.id !== campaignId) return new Response("Not found", { status: 404 });
  if (lookup.isPreview !== true && lookup.campaign.status !== "published") return new Response("Not found", { status: 404 });
  const keys: Record<string, string | null> = {
    scratch: lookup.campaign.image_key,
    opening: lookup.campaign.gift_image_key,
    magic: lookup.campaign.scene_image_key,
    final: lookup.campaign.theme_image_key,
  };
  const key = keys[slot];
  if (!key) return new Response("Not found", { status: 404 });
  const bucket = env.PRIVATE_IMAGES;
  const obj = (await bucket.get(key)) ?? await env.IMAGES.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = new Headers({
    "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(obj.body, { headers });
}
