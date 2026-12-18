import {
  Env,
  HttpError,
  json,
  now,
  hashPassword,
  requireMaster,
  dbFirst,
  dbAll,
  dbRun,
  PLANS,
  PlanId,
  Campaign,
  Recipient,
  generateToken,
  imageUrl,
  themeImageUrl,
  giftImageUrl,
  sceneImageUrl,
} from "./lib";
import { deleteStaticWish, deletePublishedImage, publishStaticWish, staticWishUrl } from "./static-publisher";

async function bodyJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;

// POST /api/master/provision
export async function postProvision(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const { slug, customerName, adminUsername, adminPassword, plan } = await bodyJson<{
    slug?: string; customerName?: string; adminUsername?: string; adminPassword?: string; plan?: string;
  }>(request);
  if (!slug || !customerName || !adminUsername || !adminPassword) {
    throw new HttpError(400, "All fields are required");
  }
  const cleanSlug = slug.toLowerCase().trim();
  if (!SLUG_RE.test(cleanSlug)) {
    throw new HttpError(400, "Slug must be 3-32 chars: a-z, 0-9, hyphens (no leading/trailing hyphen)");
  }
  if (adminPassword.length < 8) {
    throw new HttpError(400, "Admin password must be at least 8 characters");
  }
  const exists = await dbFirst<{ id: string }>(
    env.DB,
    "SELECT id FROM tenants WHERE slug = ?",
    cleanSlug,
  );
  const planId = (plan ?? "starter") as PlanId;
  if (!(planId in PLANS)) throw new HttpError(400, `Invalid plan. Use one of: ${Object.keys(PLANS).join(", ")}`);
  if (exists) throw new HttpError(409, "Slug already taken");

  const id = crypto.randomUUID();
  const ts = now();
  const hash = await hashPassword(adminPassword);
  await dbRun(
    env.DB,
    "INSERT INTO tenants (id, slug, customer_name, admin_username, admin_password_hash, plan, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
    id, cleanSlug, customerName.trim(), adminUsername.trim(), hash, planId, ts, ts,
  );

  const origin = new URL(request.url).origin;
  return json({
    tenant: { id, slug: cleanSlug, customerName: customerName.trim(), plan: planId },
    config: { apiUrl: origin, tenantSlug: cleanSlug },
  });
}

// GET /api/master/tenants
export async function listTenants(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const tenants = await dbAll<{
    id: string;
    slug: string;
    customer_name: string;
    admin_username: string;
    status: string;
    created_at: number;
    campaign_count: number;
  }>(
    env.DB,
    `SELECT t.id, t.slug, t.customer_name, t.admin_username, t.plan, t.status, t.created_at,
        (SELECT COUNT(*) FROM campaigns c WHERE c.tenant_id = t.id) as campaign_count
      FROM tenants t ORDER BY t.created_at DESC`
  );
  return json({ tenants });
}

// DELETE /api/master/tenants/:slug
export async function deleteTenant(
  request: Request,
  env: Env,
  slug: string,
): Promise<Response> {
  requireMaster(request, env);
  const tenant = await dbFirst<{ id: string }>(
    env.DB,
    "SELECT id FROM tenants WHERE slug = ?",
    slug,
  );
  if (!tenant) throw new HttpError(404, "Tenant not found");

  // Delete R2 images
  const campaigns = await dbAll<Campaign>(
    env.DB,
    "SELECT * FROM campaigns WHERE tenant_id = ?",
    tenant.id,
  );
  for (const campaign of campaigns) {
    for (const key of [campaign.image_key, campaign.theme_image_key, campaign.gift_image_key, campaign.scene_image_key, campaign.opening_video_key, campaign.magic_video_key, campaign.final_video_key]) {
      if (key) {
        await env.PRIVATE_IMAGES.delete(key).catch(() => undefined);
        await env.IMAGES.delete(key).catch(() => undefined);
      }
    }
    if (campaign.type === "wish") await deleteStaticWish(env, campaign.shared_token, campaign).catch(() => undefined);
  }

  // Cascade deletes handle campaigns, recipients, activity
  await dbRun(env.DB, "DELETE FROM tenants WHERE id = ?", tenant.id);
  return json({ ok: true });
}

// POST /api/master/tenants/:slug/reset-password { password }
export async function resetTenantPassword(
  request: Request,
  env: Env,
  slug: string,
): Promise<Response> {
  requireMaster(request, env);
  const { password } = await bodyJson<{ password?: string }>(request);
  if (!password || password.length < 8) {
    throw new HttpError(400, "Password must be at least 8 characters");
  }
  const tenant = await dbFirst<{ id: string }>(
    env.DB,
    "SELECT id FROM tenants WHERE slug = ?",
    slug,
  );
  if (!tenant) throw new HttpError(404, "Tenant not found");
  const hash = await hashPassword(password);
  await dbRun(
    env.DB,
    "UPDATE tenants SET admin_password_hash = ?, updated_at = ? WHERE id = ?",
    hash,
    now(),
    tenant.id,
  );
  return json({ ok: true });
}

// POST /api/master/tenants/:slug/plan { plan }
export async function updateTenantPlan(
  request: Request,
  env: Env,
  slug: string,
): Promise<Response> {
  requireMaster(request, env);
  const { plan } = await bodyJson<{ plan?: string }>(request);
  const planId = plan as PlanId;
  if (!planId || !(planId in PLANS)) {
    throw new HttpError(400, `Invalid plan. Use one of: ${Object.keys(PLANS).join(", ")}`);
  }
  const tenant = await dbFirst<{ id: string }>(
    env.DB,
    "SELECT id FROM tenants WHERE slug = ?",
    slug,
  );
  if (!tenant) throw new HttpError(404, "Tenant not found");
  await dbRun(
    env.DB,
    "UPDATE tenants SET plan = ?, updated_at = ? WHERE id = ?",
    planId,
    now(),
    tenant.id,
  );
  return json({ ok: true, plan: planId });
}

/**
 * One-time, restartable migration from the legacy publicly-readable bucket.
 * Copies every campaign image to PRIVATE_IMAGES first. Published wishes are then
 * republished to PUBLIC_IMAGES (the static HTML key/share URL remains in IMAGES).
 * Legacy tenant image objects are deleted only after all required copies succeed.
 */
export async function migrateCampaignImageStorage(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  if (!env.PRIVATE_IMAGES || !env.PUBLIC_IMAGES_URL) {
    throw new HttpError(503, "Configure PRIVATE_IMAGES and PUBLIC_IMAGES_URL before migration.");
  }
  const campaigns = await dbAll<Campaign>(env.DB, "SELECT * FROM campaigns ORDER BY created_at ASC");
  let copied = 0;
  let removed = 0;
  let republished = 0;
  const failures: Array<{ campaignId: string; reason: string }> = [];

  for (const campaign of campaigns) {
    const keys = [campaign.image_key, campaign.gift_image_key, campaign.scene_image_key, campaign.theme_image_key]
      .filter((key): key is string => typeof key === "string" && key.startsWith("tenants/"));
    try {
      for (const key of keys) {
        const existingPrivate = await env.PRIVATE_IMAGES.head(key);
        if (!existingPrivate) {
          const legacy = await env.IMAGES.get(key);
          if (!legacy) throw new Error(`Legacy image is missing: ${key}`);
          await env.PRIVATE_IMAGES.put(key, legacy.body, {
            httpMetadata: legacy.httpMetadata,
            customMetadata: legacy.customMetadata,
          });
          copied += 1;
        }
      }

      // Keep the existing public wish HTML key and share URL, but rewrite its
      // embedded image URLs to the new public-image bucket.
      if (campaign.type === "wish" && campaign.status === "published" && campaign.shared_token) {
        await publishStaticWish(env, campaign);
        republished += 1;
      }

      // Only delete legacy originals after the private copy and (when needed)
      // public published-image copy + static HTML rewrite have succeeded.
      for (const key of keys) {
        await env.IMAGES.delete(key);
        removed += 1;
      }
    } catch (error) {
      failures.push({
        campaignId: campaign.id,
        reason: error instanceof Error ? error.message : "Unknown migration error",
      });
    }
  }

  return json({
    ok: failures.length === 0,
    campaignsProcessed: campaigns.length,
    privateImagesCopied: copied,
    legacyImagesRemoved: removed,
    publishedWishesRefreshed: republished,
    failures,
  }, failures.length ? 207 : 200);
}

/* Owner-operated wish management. All operations are scoped by a validated tenant slug
   and protected by the existing master secret. */
export async function listOwnerWishes(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const wishes = await dbAll<any>(env.DB,
    `SELECT c.id, c.name, c.status, c.sender_name, c.occasion, c.template_id, c.audience,
      c.created_at, c.updated_at, c.shared_token, t.slug AS tenant_slug, t.customer_name
     FROM campaigns c JOIN tenants t ON t.id = c.tenant_id
     WHERE c.type = 'wish' ORDER BY c.created_at DESC LIMIT 250`);
  return json({ wishes: wishes.map((w) => ({
    ...w,
    publicUrl: w.status === "published" && w.shared_token ? staticWishUrl(env, w.shared_token) : null
  })) });
}

async function snapshotCampaignExperienceContent(env: Env, templateId: string): Promise<string | null> {
  const row = await dbFirst<{ content_json: string }>(env.DB, "SELECT content_json FROM site_content WHERE id = 1");
  if (!row?.content_json) return null;
  try {
    const parsed = JSON.parse(row.content_json);
    const templates = parsed?.templates && typeof parsed.templates === "object"
      ? parsed.templates
      : { christmas: { en: parsed?.en ?? {}, si: parsed?.si ?? {}, ta: {} } };
    const selected = templates[templateId] && typeof templates[templateId] === "object" ? templates[templateId] : {};
    return JSON.stringify({ templates: { [templateId]: {
      en: selected.en && typeof selected.en === "object" ? selected.en : {},
      si: selected.si && typeof selected.si === "object" ? selected.si : {},
      ta: selected.ta && typeof selected.ta === "object" ? selected.ta : {},
    } } });
  } catch {
    return null;
  }
}

export async function createOwnerWish(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const body = await bodyJson<any>(request);
  const slug = String(body.tenantSlug ?? "").trim().toLowerCase();
  const tenant = await dbFirst<{ id: string; slug: string }>(env.DB,
    "SELECT id, slug FROM tenants WHERE slug = ? AND status = 'active'", slug);
  if (!tenant) throw new HttpError(404, "Active customer account not found");
  const name = String(body.name ?? "").trim(), sender = String(body.senderName ?? "").trim();
  const en = String(body.revealMessageEn ?? "").trim(), si = String(body.revealMessageSi ?? "").trim();
  if (!name || !sender || !en || !si) throw new HttpError(400, "Wish name, sender, English and Sinhala messages are required");
  const occasion = body.occasion === "new_year" ? "new_year" : "christmas";
  const templateId = typeof body.templateId === "string" && /^[a-z0-9_-]{2,40}$/.test(body.templateId) ? body.templateId : occasion;
  const defaultLanguage = body.defaultLanguage === "en" || body.defaultLanguage === "ta" ? body.defaultLanguage : "si";
  const campaignContent = await snapshotCampaignExperienceContent(env, templateId);
  const id = crypto.randomUUID(), ts = now(), previewToken = generateToken();
  await dbRun(env.DB,
    `INSERT INTO campaigns (id,tenant_id,type,name,status,sender_name,reveal_message,reveal_message_en,reveal_message_si,
      occasion,template_id,audience,default_language,experience_content_json,
      event_title,event_description,event_date,event_time,event_location,rsvp_enabled,shared_token,preview_token,created_at,updated_at)
     VALUES (?,?,'wish',?,'draft',?,?,?,?,?,?,?, ?, ?,NULL,NULL,NULL,NULL,NULL,0,NULL,?,?,?)`,
    id, tenant.id, name, sender, en, en, si, occasion, templateId,
    body.audience === "business" ? "business" : "personal", defaultLanguage, campaignContent, previewToken, ts, ts);
  const campaign = await dbFirst<Campaign>(env.DB, "SELECT * FROM campaigns WHERE id = ?", id);
  return json({ campaign, tenantSlug: tenant.slug });
}

export async function uploadOwnerWishImage(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request, env);
  const campaign=await dbFirst<Campaign>(env.DB,"SELECT * FROM campaigns WHERE id=? AND type='wish'",id);
  if(!campaign) throw new HttpError(404,"Wish not found");
  const form=await request.formData(), raw=form.get("image");
  if(!raw || typeof raw==="string") throw new HttpError(400,"Choose an image");
  const file=raw as File;
  if(file.size>5*1024*1024) throw new HttpError(413,"Image must be 5 MB or smaller");
  if(!["image/jpeg","image/png","image/webp"].includes(file.type)) throw new HttpError(400,"Use JPG, PNG or WebP");
  const key=`tenants/${campaign.tenant_id}/campaigns/${id}/${now()}-owner.${file.type==="image/jpeg"?"jpg":file.type.split("/")[1]}`;
  await env.PRIVATE_IMAGES.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:file.type,cacheControl:"private, no-store"}});
  if(campaign.image_key) {
    await env.PRIVATE_IMAGES.delete(campaign.image_key).catch(()=>{});
    await env.IMAGES.delete(campaign.image_key).catch(()=>{});
    if(campaign.type==="wish" && campaign.status==="published") await deletePublishedImage(env,campaign.image_key);
  }
  await dbRun(env.DB,"UPDATE campaigns SET image_key=?, image_content_type=?, updated_at=? WHERE id=?",key,file.type,now(),id);
  const updated=await ownerCampaign(id,env);
  if(updated.type==="wish" && updated.status==="published") await publishStaticWish(env,updated);
  return json({ok:true});
}

export async function publishOwnerWish(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request, env);
  const campaign=await dbFirst<Campaign>(env.DB,"SELECT * FROM campaigns WHERE id = ? AND (type='wish' OR type='invitation')",id);
  if(!campaign) throw new HttpError(404,"Campaign not found");
  if(!campaign.image_key) throw new HttpError(400,"Upload the main reveal image before publishing");
  if(campaign.type==="wish" && (!env.R2_PUBLIC_URL || !env.APP_BUNDLE_URL)) throw new HttpError(503,"Static publishing is not configured");
  const token=campaign.type==="wish" ? (campaign.shared_token || generateToken()) : campaign.shared_token;
  await dbRun(env.DB,"UPDATE campaigns SET status='published', shared_token=?, updated_at=? WHERE id=?",token,now(),id);
  const updated=await dbFirst<Campaign>(env.DB,"SELECT * FROM campaigns WHERE id=?",id);
  try {
    const publicUrl=updated?.type==="wish" ? await publishStaticWish(env,updated!) : null;
    return json({publicUrl,campaign:updated});
  } catch(error) {
    await dbRun(env.DB,"UPDATE campaigns SET status='draft', shared_token=? WHERE id=?",campaign.shared_token,id);
    throw error;
  }
}

export async function unpublishOwnerWish(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request, env);
  const campaign=await dbFirst<Campaign>(env.DB,"SELECT * FROM campaigns WHERE id = ?",id);
  if(!campaign) throw new HttpError(404,"Campaign not found");
  await dbRun(env.DB,"UPDATE campaigns SET status='draft', updated_at=? WHERE id=?",now(),id);
  if(campaign.type==="wish") await deleteStaticWish(env,campaign.shared_token,campaign);
  return json({ok:true});
}

/* Owner campaign operations mirror the customer portal, but are authorized by
   the master secret and always resolve the tenant from the selected campaign. */
const OWNER_IMAGE_LIMIT = 3;
const OWNER_VIDEO_MAX_BYTES = 10 * 1024 * 1024;
const OWNER_IMAGE_SLOTS = {
  scratch: { key: "image_key", contentType: "image_content_type", prefix: "" },
  opening: { key: "gift_image_key", contentType: "gift_image_content_type", prefix: "gift-" },
  magic: { key: "scene_image_key", contentType: "scene_image_content_type", prefix: "scene-" },
  final: { key: "theme_image_key", contentType: "theme_image_content_type", prefix: "theme-" },
} as const;
type OwnerImageSlot = keyof typeof OWNER_IMAGE_SLOTS;

async function ownerCampaign(id: string, env: Env) {
  const campaign = await dbFirst<Campaign>(env.DB, "SELECT * FROM campaigns WHERE id = ?", id);
  if (!campaign) throw new HttpError(404, "Campaign not found");
  return campaign;
}
async function ownerImageUsage(env: Env, id: string) {
  const rows = await dbAll<{slot:OwnerImageSlot;upload_count:number}>(env.DB,
    "SELECT slot, upload_count FROM campaign_image_uploads WHERE campaign_id = ?", id);
  const slots: Record<OwnerImageSlot,number> = {scratch:0,opening:0,magic:0,final:0};
  rows.forEach(r => { if (r.slot in slots) slots[r.slot] = r.upload_count; });
  return {limit:OWNER_IMAGE_LIMIT,slots};
}
export async function listOwnerCampaigns(request: Request, env: Env): Promise<Response> {
  requireMaster(request,env);
  const rows = await dbAll<any>(env.DB,
    `SELECT c.*, t.slug AS tenant_slug, t.customer_name,
      (SELECT COUNT(*) FROM recipients r WHERE r.campaign_id=c.id) AS recipient_count,
      (SELECT COUNT(*) FROM recipients r WHERE r.campaign_id=c.id AND r.opened_at IS NOT NULL) AS opened_count,
      (SELECT COUNT(*) FROM recipients r WHERE r.campaign_id=c.id AND r.rsvped_at IS NOT NULL) AS rsvp_count
     FROM campaigns c JOIN tenants t ON t.id=c.tenant_id ORDER BY c.created_at DESC LIMIT 300`);
  return json({campaigns:rows.map(c=>({...c,
    publicUrl:c.type==="wish" && c.status==="published" && c.shared_token && env.R2_PUBLIC_URL && env.APP_BUNDLE_URL ? staticWishUrl(env,c.shared_token) : null
  }))});
}
export async function createOwnerCampaign(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const b = await bodyJson<any>(request);
  const slug = String(b.tenantSlug || "").trim().toLowerCase();
  const tenant = await dbFirst<{ id: string; slug: string }>(env.DB,
    "SELECT id,slug FROM tenants WHERE slug=? AND status='active'", slug);
  if (!tenant) throw new HttpError(404, "Active customer account not found");
  if (b.type !== "wish" && b.type !== "invitation") throw new HttpError(400, "Choose a wish or invitation");
  const name = String(b.name || "").trim(), sender = String(b.senderName || "").trim();
  const en = String(b.revealMessageEn ?? b.revealMessage ?? "").trim();
  const si = String(b.revealMessageSi ?? b.revealMessage ?? "").trim();
  const legacyMessage = String(b.revealMessage ?? "").trim();
  const legacy = b.type === "wish" ? (legacyMessage || en || si) : legacyMessage;
  if (!name || !sender || !legacy) throw new HttpError(400, "Campaign name, sender and message are required");
  if (b.type === "wish" && (!en || !si)) throw new HttpError(400, "English and Sinhala messages are required for wishes");
  const occasion = b.occasion === "new_year" ? "new_year" : "christmas";
  const templateId = typeof b.templateId === "string" && /^[a-z0-9_-]{2,40}$/.test(b.templateId) ? b.templateId : occasion;
  const defaultLanguage = b.defaultLanguage === "en" || b.defaultLanguage === "ta" ? b.defaultLanguage : "si";
  const campaignContent = await snapshotCampaignExperienceContent(env, templateId);
  const id = crypto.randomUUID(), ts = now(), previewToken = generateToken();
  await dbRun(env.DB,
    `INSERT INTO campaigns (id,tenant_id,type,name,status,sender_name,reveal_message,reveal_message_en,reveal_message_si,
      occasion,template_id,audience,default_language,experience_content_json,
      event_title,event_description,event_date,event_time,event_location,rsvp_enabled,
      shared_token,preview_token,created_at,updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, tenant.id, b.type, name, sender, legacy, b.type === "wish" ? en : null, b.type === "wish" ? si : null,
    occasion, templateId, b.audience === "personal" ? "personal" : "business", defaultLanguage, campaignContent,
    b.eventTitle || null, b.eventDescription || null, b.eventDate || null, b.eventTime || null, b.eventLocation || null,
    b.rsvpEnabled ? 1 : 0, null, previewToken, ts, ts);
  return json({ campaign: await ownerCampaign(id, env), tenantSlug: tenant.slug });
}
export async function getOwnerCampaign(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request,env);
  const c=await ownerCampaign(id,env);
  const usage=await ownerImageUsage(env,id);
  return json({campaign:c,imageUrl:imageUrl(env,request,c),themeImageUrl:themeImageUrl(env,request,c),
    giftImageUrl:giftImageUrl(env,request,c),sceneImageUrl:sceneImageUrl(env,request,c),
    openingVideoUrl:c.opening_video_key ? new URL(`/api/campaign-video/${c.id}/opening?token=${encodeURIComponent(c.preview_token)}`, request.url).toString() : null,
    magicVideoUrl:c.magic_video_key ? new URL(`/api/campaign-video/${c.id}/magic?token=${encodeURIComponent(c.preview_token)}`, request.url).toString() : null,
    finalVideoUrl:c.final_video_key ? new URL(`/api/campaign-video/${c.id}/final?token=${encodeURIComponent(c.preview_token)}`, request.url).toString() : null,imageUploadUsage:usage,
    publicUrl:c.type==="wish" && c.status==="published" && c.shared_token && env.R2_PUBLIC_URL && env.APP_BUNDLE_URL ? staticWishUrl(env,c.shared_token) : null});
}
export async function updateOwnerCampaign(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request,env);
  const old=await ownerCampaign(id,env), b=await bodyJson<Record<string,unknown>>(request);
  const columns:Record<string,string>={name:"name",senderName:"sender_name",revealMessage:"reveal_message",
    revealMessageEn:"reveal_message_en",revealMessageSi:"reveal_message_si",eventTitle:"event_title",
    eventDescription:"event_description",eventDate:"event_date",eventTime:"event_time",eventLocation:"event_location"};
  const sets:string[]=[], values:unknown[]=[];
  for(const [key,col] of Object.entries(columns)) if(typeof b[key]==="string"){sets.push(col+" = ?");values.push((b[key] as string).trim());}
  if(b.defaultLanguage==="en"||b.defaultLanguage==="si"||b.defaultLanguage==="ta"){sets.push("default_language=?");values.push(b.defaultLanguage);}
  if(typeof b.experienceContent==="object" && b.experienceContent !== null && !Array.isArray(b.experienceContent)){const serialized=JSON.stringify(b.experienceContent);if(serialized.length>150000) throw new HttpError(413,"Campaign experience content is too large");sets.push("experience_content_json=?");values.push(serialized);}
  if(old.type==="wish"){
    if(b.occasion==="christmas"||b.occasion==="new_year"){sets.push("occasion=?");values.push(b.occasion);}
    if(b.audience==="personal"||b.audience==="business"){sets.push("audience=?");values.push(b.audience);}
    if(b.presentationMode==="full"||b.presentationMode==="minimal"){sets.push("presentation_mode=?");values.push(b.presentationMode);}
  }
  if(typeof b.templateId==="string" && /^[a-z0-9_-]{2,40}$/.test(b.templateId)){sets.push("template_id=?");values.push(b.templateId);}
  if(typeof b.rsvpEnabled==="boolean"){sets.push("rsvp_enabled=?");values.push(b.rsvpEnabled?1:0);}
  if(!sets.length) throw new HttpError(400,"No fields to update");
  sets.push("updated_at=?");values.push(now(),id);
  await dbRun(env.DB,"UPDATE campaigns SET "+sets.join(", ")+" WHERE id=?",...values);
  const updated=await ownerCampaign(id,env);
  if(updated.type==="wish" && updated.status==="published") await publishStaticWish(env,updated);
  return getOwnerCampaign(new Request(request.url,{headers:request.headers}),env,id);
}
export async function deleteOwnerCampaign(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request,env);
  const c=await ownerCampaign(id,env);
  for(const key of [c.image_key,c.theme_image_key,c.gift_image_key,c.scene_image_key,c.opening_video_key,c.magic_video_key,c.final_video_key]) if(key) {
    await env.PRIVATE_IMAGES.delete(key).catch(()=>{});
    await env.IMAGES.delete(key).catch(()=>{});
  }
  if(c.type==="wish") await deleteStaticWish(env,c.shared_token,c).catch(()=>{});
  await dbRun(env.DB,"DELETE FROM campaigns WHERE id=?",id);
  return json({ok:true});
}
export async function uploadOwnerCampaignImage(request: Request, env: Env, id: string, slot: OwnerImageSlot): Promise<Response> {
  requireMaster(request,env);
  const c=await ownerCampaign(id,env), form=await request.formData(), raw=form.get("image");
  if(!raw || typeof raw==="string") throw new HttpError(400,"Choose an image");
  const file=raw as File;
  if(file.size>5*1024*1024) throw new HttpError(413,"Image must be 5 MB or smaller");
  if(!["image/jpeg","image/png","image/webp"].includes(file.type)) throw new HttpError(400,"Use JPG, PNG or WebP");
  await dbRun(env.DB,"INSERT OR IGNORE INTO campaign_image_uploads (campaign_id,slot,upload_count) VALUES (?, ?, 0)",id,slot);
  const reservation=await env.DB.prepare("UPDATE campaign_image_uploads SET upload_count=upload_count+1 WHERE campaign_id=? AND slot=? AND upload_count<?").bind(id,slot,OWNER_IMAGE_LIMIT).run();
  if(reservation.meta.changes===0) throw new HttpError(403,"This image slot has reached its 3-upload limit.");
  const cfg=OWNER_IMAGE_SLOTS[slot], oldKey=c[cfg.key] as string|null, ext=file.type==="image/jpeg"?"jpg":file.type.split("/")[1];
  const key=`tenants/${c.tenant_id}/campaigns/${id}/${cfg.prefix}owner-${now()}.${ext}`;
  try{
    await env.PRIVATE_IMAGES.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:file.type,cacheControl:"private, no-store"}});
    await dbRun(env.DB,`UPDATE campaigns SET ${cfg.key}=?, ${cfg.contentType}=?, updated_at=? WHERE id=?`,key,file.type,now(),id);
  }catch(e){
    await env.PRIVATE_IMAGES.delete(key).catch(()=>{});
    await dbRun(env.DB,"UPDATE campaign_image_uploads SET upload_count=MAX(0,upload_count-1) WHERE campaign_id=? AND slot=?",id,slot).catch(()=>{});
    throw e;
  }
  if(oldKey) {
    await env.PRIVATE_IMAGES.delete(oldKey).catch(()=>{});
    await env.IMAGES.delete(oldKey).catch(()=>{});
    if(c.type==="wish" && c.status==="published") await deletePublishedImage(env,oldKey);
    if(c.type==="wish" && c.status==="published") await deletePublishedImage(env,oldKey);
  }
  const updated=await ownerCampaign(id,env);
  if(updated.type==="wish" && updated.status==="published") await publishStaticWish(env,updated);
  return getOwnerCampaign(request,env,id);
}
export async function uploadOwnerCampaignVideo(request: Request, env: Env, id: string, slot: "opening" | "magic" | "final"): Promise<Response> {
  requireMaster(request,env);
  const c=await ownerCampaign(id,env), form=await request.formData(), raw=form.get("video");
  if(!raw || typeof raw==="string") throw new HttpError(400,"Choose an MP4 video");
  const file=raw as File;
  if(file.size>OWNER_VIDEO_MAX_BYTES) throw new HttpError(413,"Video must be 10 MB or smaller");
  if(file.type!=="video/mp4" || !file.name.toLowerCase().endsWith(".mp4")) throw new HttpError(400,"Only MP4 (H.264) videos are supported");
  const columns={opening:"opening_video_key",magic:"magic_video_key",final:"final_video_key"} as const;
  const col=columns[slot], oldKey=c[col], key=`tenants/${c.tenant_id}/campaigns/${id}/${slot}-background-${now()}.mp4`;
  await env.PRIVATE_IMAGES.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:"video/mp4",cacheControl:"private, no-store"}});
  try { await dbRun(env.DB,`UPDATE campaigns SET ${col}=?, updated_at=? WHERE id=?`,key,now(),id); }
  catch(error){ await env.PRIVATE_IMAGES.delete(key).catch(()=>{}); throw error; }
  if(oldKey){ await env.PRIVATE_IMAGES.delete(oldKey).catch(()=>{}); await env.IMAGES.delete(oldKey).catch(()=>{}); if(c.type==="wish"&&c.status==="published") await deletePublishedImage(env,oldKey); }
  const updated=await ownerCampaign(id,env);
  if(updated.type==="wish"&&updated.status==="published") await publishStaticWish(env,updated);
  return getOwnerCampaign(request,env,id);
}
export async function listOwnerRecipients(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request,env); const c=await ownerCampaign(id,env);
  if(c.type!=="invitation") throw new HttpError(400,"Recipients are only available for invitations");
  return json({recipients:await dbAll<Recipient>(env.DB,"SELECT * FROM recipients WHERE campaign_id=? ORDER BY created_at DESC",id)});
}
export async function addOwnerRecipients(request: Request, env: Env, id: string): Promise<Response> {
  requireMaster(request,env); const c=await ownerCampaign(id,env);
  if(c.type!=="invitation") throw new HttpError(400,"Recipients are only available for invitations");
  const b=await bodyJson<{names?:string[];name?:string}>(request), names=(b.names??(b.name?[b.name]:[])).map(n=>n.trim()).filter(Boolean);
  if(!names.length) throw new HttpError(400,"Enter at least one guest name");
  const existing=await dbAll<{lower_name:string}>(env.DB,"SELECT LOWER(name) AS lower_name FROM recipients WHERE campaign_id=?",id);
  const seen=new Set(existing.map(x=>x.lower_name)), add:string[]=[], skipped:string[]=[];
  for(const n of names){if(seen.has(n.toLowerCase())) skipped.push(n); else {seen.add(n.toLowerCase());add.push(n);}}
  for(let i=0;i<add.length;i+=25){
    const chunk=add.slice(i,i+25), params:unknown[]=[];
    for(const n of chunk) params.push(crypto.randomUUID(),id,n,generateToken(),now());
    await dbRun(env.DB,`INSERT INTO recipients (id,campaign_id,name,token,created_at) VALUES ${chunk.map(()=>"(?,?,?,?,?)").join(",")}`,...params);
  }
  return json({added:add.length,skipped,recipients:await dbAll<Recipient>(env.DB,"SELECT * FROM recipients WHERE campaign_id=? ORDER BY created_at DESC",id)});
}
export async function updateOwnerRecipient(request: Request, env: Env, rid: string): Promise<Response> {
  requireMaster(request,env); const b=await bodyJson<{status?:string}>(request);
  if(b.status!=="active"&&b.status!=="disabled") throw new HttpError(400,"Invalid recipient status");
  const r=await env.DB.prepare("UPDATE recipients SET status=? WHERE id=?").bind(b.status,rid).run();
  if(!r.meta.changes) throw new HttpError(404,"Guest not found");
  return json({ok:true});
}
export async function deleteOwnerRecipient(request: Request, env: Env, rid: string): Promise<Response> {
  requireMaster(request,env); await dbRun(env.DB,"DELETE FROM recipients WHERE id=?",rid); return json({ok:true});
}
export async function regenerateOwnerRecipient(request: Request, env: Env, rid: string): Promise<Response> {
  requireMaster(request,env); const token=generateToken();
  const r=await env.DB.prepare("UPDATE recipients SET token=? WHERE id=?").bind(token,rid).run();
  if(!r.meta.changes) throw new HttpError(404,"Guest not found");
  return json({token});
}

// Template content is stored independently by template and language.
const SUPPORTED_TEMPLATE_LANGUAGES = ["en", "si", "ta"] as const;
function normalizeTemplateContent(value: unknown): Record<string, Record<string, Record<string, string>>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const templates = (input.templates && typeof input.templates === "object" && !Array.isArray(input.templates)
    ? input.templates : input) as Record<string, unknown>;
  const output: Record<string, Record<string, Record<string, string>>> = {};
  for (const [templateId, template] of Object.entries(templates)) {
    if (!/^[a-z0-9_-]{2,40}$/.test(templateId)) continue;
    if (!template || typeof template !== "object" || Array.isArray(template)) continue;
    const languages = template as Record<string, unknown>;
    output[templateId] = {};
    for (const lang of SUPPORTED_TEMPLATE_LANGUAGES) {
      const entries = languages[lang];
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
      output[templateId][lang] = Object.fromEntries(
        Object.entries(entries as Record<string, unknown>)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => [k, String(v)]),
      );
    }
  }
  return output;
}

// GET /api/master/site-content
export async function getSiteContent(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const row = await dbFirst<{ content_json: string; updated_at: number }>(
    env.DB, "SELECT content_json, updated_at FROM site_content WHERE id = 1",
  );
  let stored: unknown = null;
  if (row?.content_json) {
    try { stored = JSON.parse(row.content_json); }
    catch { throw new HttpError(500, "Stored template content is invalid JSON"); }
  }
  // Legacy { en, si } content is exposed as the Christmas template until migrated.
  let templates = stored && typeof stored === "object" && "templates" in (stored as object) ? normalizeTemplateContent(stored) : {};
  if (stored && typeof stored === "object" && !("templates" in (stored as object))) {
    const legacy = stored as Record<string, unknown>;
    if (legacy.en || legacy.si) {
      templates.christmas = templates.christmas || {};
      for (const lang of ["en", "si"] as const) {
        const entries = legacy[lang];
        if (entries && typeof entries === "object" && !Array.isArray(entries)) {
          templates.christmas[lang] = Object.fromEntries(
            Object.entries(entries as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k,v]) => [k,String(v)])
          );
        }
      }
    }
  }
  return json({ templates, updatedAt: row?.updated_at ?? null });
}

// PUT /api/master/site-content { templateId, content: { en, si, ta } }
export async function putSiteContent(request: Request, env: Env): Promise<Response> {
  requireMaster(request, env);
  const body = await bodyJson<{ templateId?: string; content?: unknown }>(request);
  const templateId = body.templateId;
  if (!templateId || !/^[a-z0-9_-]{2,40}$/.test(templateId)) {
    throw new HttpError(400, "A valid templateId is required");
  }
  if (!body.content || typeof body.content !== "object" || Array.isArray(body.content)) {
    throw new HttpError(400, "content must contain en, si and ta translation dictionaries");
  }
  const content = body.content as Record<string, unknown>;
  for (const lang of SUPPORTED_TEMPLATE_LANGUAGES) {
    const entries = content[lang];
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new HttpError(400, "Missing " + lang + " translation dictionary");
    }
    const values = Object.values(entries as Record<string, unknown>);
    if (values.length > 150 || values.some((v) => typeof v !== "string" || v.length > 1500)) {
      throw new HttpError(400, "Translations must contain at most 150 text values, each up to 1500 characters");
    }
  }
  const row = await dbFirst<{ content_json: string }>(env.DB, "SELECT content_json FROM site_content WHERE id = 1");
  let existing: Record<string, any> = {};
  if (row?.content_json) {
    try { existing = JSON.parse(row.content_json); } catch { existing = {}; }
  }
  const templates = "templates" in existing ? normalizeTemplateContent(existing) : {};
  // Preserve the pre-template global editor data as Christmas during the first save.
  if (!("templates" in existing) && (existing.en || existing.si)) {
    const christmas = templates.christmas || (templates.christmas = {});
    for (const lang of ["en", "si", "ta"] as const) {
      const legacyEntries = existing[lang];
      if (legacyEntries && typeof legacyEntries === "object" && !Array.isArray(legacyEntries)) {
        christmas[lang] = Object.fromEntries(
          Object.entries(legacyEntries as Record<string, unknown>).filter(([, value]) => typeof value === "string").map(([key, value]) => [key, String(value)])
        );
      }
    }
  }
  templates[templateId] = Object.fromEntries(
    SUPPORTED_TEMPLATE_LANGUAGES.map((lang) => [lang, content[lang] as Record<string, string>]),
  );
  const serialized = JSON.stringify({ version: 2, templates });
  if (serialized.length > 150000) throw new HttpError(413, "Template content is too large");
  const updatedAt = now();
  await env.IMAGES.put("site-content/current.json", serialized, {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=60, s-maxage=60" },
  });
  await dbRun(env.DB,
    "INSERT INTO site_content (id, content_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET content_json = excluded.content_json, updated_at = excluded.updated_at",
    serialized, updatedAt,
  );

  // Global template content is a starter for future campaigns only.
  // Existing campaigns own their snapshots and are never changed by this save.
  return json({ ok: true, templateId, templates, updatedAt, republished: 0, republishFailures: 0 });
}
