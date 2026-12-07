# Wishcraft API (Cloudflare Worker)

One Worker hosts all customer tenants. Data in D1, images in R2.

## One-time setup (~5 min)

```bash
npm install
npx wrangler login

# 1. Create the database and bucket
npx wrangler d1 create wishcraft
# → copy the database_id into wrangler.toml
npx wrangler r2 bucket create wishcraft-images

# 2. Apply schema
npm run db:init:remote

# 3. Set secrets (generate long random values first)
openssl rand -base64 48    # → JWT_SECRET
openssl rand -base64 48    # → MASTER_SECRET

npx wrangler secret put JWT_SECRET
npx wrangler secret put MASTER_SECRET

# 4. Deploy
npm run deploy

## Static wish publishing (Phase 1)

Published `wish` campaigns are written as standalone HTML objects in the same R2 bucket. The page contains the campaign experience data and loads the shared Wishcraft app bundle. Recipient browsers do not call `/api/public/experience`, `/api/public/mark-opened`, or `/api/public/mark-scratched`; the scratch-card images are served directly from the public R2 domain.

### Required public configuration

1. Attach a public custom domain to the `wishcraft-images` R2 bucket (or use the bucket's public R2 URL). This domain must serve objects from the bucket root.
2. Build and host the Wishcraft bundle from the `wishes` repository:
   `npm run build:wishcraft`
   Upload `dist-wishcraft/app.js` and `dist-wishcraft/app.css` to one public directory.
3. Add these public, non-secret variables under `[vars]` in `wrangler.toml`:

```toml
[vars]
R2_PUBLIC_URL = "https://assets.example.com"
APP_BUNDLE_URL = "https://app.example.com"
```

`R2_PUBLIC_URL` is the public R2 bucket domain. `APP_BUNDLE_URL` is the directory containing `app.js` and `app.css` (do not include either filename).

4. Deploy the Worker. A wish publish request will fail with a clear configuration error until both variables are set.

The share URL returned by the publish and campaign-detail APIs is:

`{R2_PUBLIC_URL}/w/{shared-token}/index.html`

The HTML object is edge-cacheable for up to 60 seconds; versioned image objects use long-lived immutable caching. Editing an already-published wish or replacing one of its images refreshes the HTML at the same URL. Unpublishing or deleting a wish removes its static HTML object. The public page does not perform viewer-event writes.

This phase changes published shared `wish` campaigns. Invitation/RSVP campaigns continue using their existing API-backed flow.
