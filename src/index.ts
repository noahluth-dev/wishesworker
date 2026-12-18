import { Env, HttpError, json, preflight } from "./lib";
import { postExperience, postMarkOpened, postMarkScratched, postRsvp, getCampaignImage, getCampaignVideo, } from "./public";
import {
  postLogin,
  getMe,
  listCampaigns,
  createCampaign,
  getCampaign,
  updateCampaign,
  deleteCampaign,
  publishCampaign,
  unpublishCampaign,
  uploadCampaignImage,
  uploadThemeImage,
  listRecipients,
  addRecipients,
  updateRecipient,
  deleteRecipient,
  regenerateRecipientToken,
  getStats,
  uploadGiftImage,
  uploadSceneImage,
} from "./admin";
import {
  postProvision,
  listTenants,
  deleteTenant,
  resetTenantPassword,
  updateTenantPlan,
  getSiteContent,
  putSiteContent,
  listOwnerWishes,
  createOwnerWish,
  uploadOwnerWishImage,
  publishOwnerWish,
  unpublishOwnerWish,
  listOwnerCampaigns,
  createOwnerCampaign,
  getOwnerCampaign,
  updateOwnerCampaign,
  deleteOwnerCampaign,
  uploadOwnerCampaignImage,
  uploadOwnerCampaignVideo,
  listOwnerRecipients,
  addOwnerRecipients,
  updateOwnerRecipient,
  deleteOwnerRecipient,
  regenerateOwnerRecipient,
  migrateCampaignImageStorage
} from "./master";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return preflight();

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = request.method;

    try {
      // Health
      if (url.pathname === "/api/health") {
        return json({
          ok: true,
          configured: {
            db: !!env.DB,
            images: !!env.IMAGES,
            jwtSecret: !!env.JWT_SECRET,
            masterSecret: !!env.MASTER_SECRET,
          },
        });
      }

      // Public
      if (parts[0] === "api" && parts[1] === "public") {
        const action = parts[2];
        if (action === "experience" && method === "POST") return await postExperience(request, env);
        if (action === "mark-opened" && method === "POST") return await postMarkOpened(request, env);
        if (action === "mark-scratched" && method === "POST")
          return await postMarkScratched(request, env);
        if (action === "rsvp" && method === "POST") return await postRsvp(request, env);
      }

      if (parts[0] === "api" && parts[1] === "campaign-video" && parts[2] && parts[3] && method === "GET") return await getCampaignVideo(request, env, parts[2], parts[3]);

      // Token-authorized campaign image delivery.
      if (parts[0] === "api" && parts[1] === "campaign-image" && parts[2] && parts[3] && method === "GET") {
        return await getCampaignImage(request, env, parts[2], parts[3]);
      }

      // Admin
      if (parts[0] === "api" && parts[1] === "admin") {
        const action = parts[2];
        if (action === "login" && method === "POST") return await postLogin(request, env);
        if (action === "me" && method === "GET") return await getMe(request, env);
        if (action === "stats" && method === "GET") return await getStats(request, env);
        if (action === "campaigns") {
          if (parts.length === 3) {
            if (method === "GET") return await listCampaigns(request, env);
            if (method === "POST") return await createCampaign(request, env);
          }
          if (parts[3]) {
            const campaignId = parts[3];
            const sub = parts[4];
            if (!sub) {
              if (method === "GET") return await getCampaign(request, env, campaignId);
              if (method === "PATCH") return await updateCampaign(request, env, campaignId);
              if (method === "DELETE") return await deleteCampaign(request, env, campaignId);
            }
            if (sub === "publish" && method === "POST") return await publishCampaign(request, env, campaignId);
            if (sub === "unpublish" && method === "POST") return await unpublishCampaign(request, env, campaignId);
            if (sub === "image" && method === "POST") return await uploadCampaignImage(request, env, campaignId);
            if (sub === "theme-image" && method === "POST")
              return await uploadThemeImage(request, env, campaignId);
            if (sub === "gift-image" && method === "POST")            // NEW
              return await uploadGiftImage(request, env, campaignId);  // NEW
            if (sub === "scene-image" && method === "POST")           // NEW
              return await uploadSceneImage(request, env, campaignId); // NEW
            if (sub === "recipients") {
              if (method === "GET") return await listRecipients(request, env, campaignId);
              if (method === "POST") return await addRecipients(request, env, campaignId);
            }
          }
        }
        if (action === "recipients" && parts[3]) {
          const recipientId = parts[3];
          const sub = parts[4];
          if (!sub && method === "PATCH") return await updateRecipient(request, env, recipientId);
          if (!sub && method === "DELETE") return await deleteRecipient(request, env, recipientId);
          if (sub === "regenerate" && method === "POST")
            return await regenerateRecipientToken(request, env, recipientId);
        }
      }

      // Master
      if (parts[0] === "api" && parts[1] === "master") {
        const action = parts[2];
        if (action === "provision" && method === "POST") return await postProvision(request, env);
        if (action === "storage-migrate" && method === "POST") return await migrateCampaignImageStorage(request, env);
        if (action === "campaigns") {
          if (parts.length === 3) {
            if (method === "GET") return await listOwnerCampaigns(request, env);
            if (method === "POST") return await createOwnerCampaign(request, env);
          }
          if (parts[3]) {
            const id = parts[3], sub = parts[4];
            if (!sub && method === "GET") return await getOwnerCampaign(request, env, id);
            if (!sub && method === "PATCH") return await updateOwnerCampaign(request, env, id);
            if (!sub && method === "DELETE") return await deleteOwnerCampaign(request, env, id);
            if (sub === "publish" && method === "POST") return await publishOwnerWish(request, env, id);
            if (sub === "unpublish" && method === "POST") return await unpublishOwnerWish(request, env, id);
            if (sub === "image" && method === "POST") return await uploadOwnerCampaignImage(request, env, id, "scratch");
            if (sub === "opening-image" && method === "POST") return await uploadOwnerCampaignImage(request, env, id, "opening");
            if (sub === "magic-image" && method === "POST") return await uploadOwnerCampaignImage(request, env, id, "magic");
            if (sub === "final-image" && method === "POST") return await uploadOwnerCampaignImage(request, env, id, "final");
            if (sub === "opening-video" && method === "POST") return await uploadOwnerCampaignVideo(request, env, id, "opening");
            if (sub === "magic-video" && method === "POST") return await uploadOwnerCampaignVideo(request, env, id, "magic");
            if (sub === "final-video" && method === "POST") return await uploadOwnerCampaignVideo(request, env, id, "final");
            if (sub === "recipients") {
              if (method === "GET") return await listOwnerRecipients(request, env, id);
              if (method === "POST") return await addOwnerRecipients(request, env, id);
            }
          }
        }
        if (action === "recipients" && parts[3]) {
          const id = parts[3], sub = parts[4];
          if (!sub && method === "PATCH") return await updateOwnerRecipient(request, env, id);
          if (!sub && method === "DELETE") return await deleteOwnerRecipient(request, env, id);
          if (sub === "regenerate" && method === "POST") return await regenerateOwnerRecipient(request, env, id);
        }

        if (action === "site-content" && method === "GET") return await getSiteContent(request, env);
        if (action === "site-content" && method === "PUT") return await putSiteContent(request, env);
        if (action === "tenants") {
          if (method === "GET") return await listTenants(request, env);
          if (parts[3]) {
            const slug = parts[3];
            const sub = parts[4];
            if (!sub && method === "DELETE") return await deleteTenant(request, env, slug);
            if (sub === "reset-password" && method === "POST") return await resetTenantPassword(request, env, slug);
            if (sub === "plan" && method === "POST") return await updateTenantPlan(request, env, slug);
          }
        }
      }

      return json({ error: "Not found" }, 404);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error("Unhandled:", e);
      return json({ error: "Server error" }, 500);
    }
  },
};