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
} from "./lib";
import { publishStaticWish } from "./static-publisher";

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
  const keys = await dbAll<{ image_key: string | null }>(
    env.DB,
    "SELECT image_key FROM campaigns WHERE tenant_id = ? AND image_key IS NOT NULL",
    tenant.id,
  );
  await Promise.all(keys.map((k) => env.IMAGES.delete(k.image_key!).catch(() => { })));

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

  // Re-publish only wishes using this template. The public URL/token and all customer assets remain unchanged.
  const publishedWishes = await dbAll<Campaign>(
    env.DB,
    "SELECT * FROM campaigns WHERE type = 'wish' AND status = 'published' AND shared_token IS NOT NULL AND COALESCE(template_id, occasion) = ?",
    templateId,
  );
  let republished = 0;
  const republishErrors: string[] = [];
  for (const campaign of publishedWishes) {
    try { await publishStaticWish(env, campaign); republished += 1; }
    catch (error) {
      console.error("Failed to refresh published wish", campaign.id, error);
      republishErrors.push(campaign.id);
    }
  }
  return json({ ok: true, templateId, templates, updatedAt, republished, republishFailures: republishErrors.length });
}
