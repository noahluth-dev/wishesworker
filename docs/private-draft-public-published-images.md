# Private draft images and public published WishCraft assets

## Storage layout

- `IMAGES` remains the existing `wishcraft-images` bucket. It is the public delivery bucket and retains the existing static wish HTML keys (`w/{sharedToken}/index.html`), app bundle, and site content. It also receives copies of images only when a wish is published, under `published/tenants/{tenantId}/campaigns/{campaignId}/...`.
- `PRIVATE_IMAGES` is the new `wishcraft-private-images` bucket. Customer and owner uploads, drafts, and originals live here. Do not enable an R2.dev URL or custom domain on this bucket.
- `PUBLIC_IMAGES_URL` is `https://assets.veyqora.site`, the custom domain already connected to the existing `wishcraft-images` bucket.
- `R2_PUBLIC_URL` remains the old r2.dev origin for compatibility with already-shared URLs. Do not disable it while old links may still use it.
- `APP_BUNDLE_URL` uses the custom domain so static pages load app assets through Cloudflare's cache.

## Required Cloudflare setup

1. Keep `assets.veyqora.site` connected to the existing `wishcraft-images` bucket. It must NOT be connected to the private bucket.
2. Create a new R2 bucket named exactly `wishcraft-private-images`.
3. Do not enable public development access or a custom domain for `wishcraft-private-images`.
4. Deploy this Worker version only after the new bucket exists and the Worker has the `PRIVATE_IMAGES` binding.
5. Keep the existing `wishcraft-images` r2.dev public URL enabled for legacy wish links. New URLs returned by the Worker use `assets.veyqora.site`.

## One-time migration

After deployment, call the master-only endpoint:

```http
POST /api/master/storage-migrate
X-Master-Secret: <your existing master secret>
```

The migration is restartable. For each campaign image key referenced by D1 it:
1. Copies the original object from the old public bucket to `wishcraft-private-images` if it is not already there.
2. Re-publishes published wishes, copying their current images into the public bucket and rewriting the static HTML at the same `w/{sharedToken}/index.html` key.
3. Deletes the old `tenants/...` object from the public bucket only after required copies and static-page rewrite succeed.

Existing share links keep their original host/path because their static HTML object key does not change. The HTML now references published image copies on `assets.veyqora.site`. Existing old-host links continue to work as long as the old r2.dev URL remains enabled.

The response includes `failures`. Do not consider migration complete unless it returns `ok: true` and `failures: []`. If it returns failures, fix the reported issue and call the endpoint again; already-copied objects are skipped safely.

## Verification checklist

- Upload a new image to a draft: it should exist only in `wishcraft-private-images`.
- Open the draft preview: the Worker image URL must include a preview token and work only with that token.
- Publish a wish: its four image slots (where present) should appear in the public bucket under `published/...`, and the static page should load them from `assets.veyqora.site`.
- Unpublish: the static HTML and published copies for that wish should be deleted; private originals remain for later editing/republication.
- Confirm existing published wish URLs still load, both through the original r2.dev host and the new custom domain.
- Confirm a draft's old `https://...r2.dev/tenants/...` URL returns 404 after migration.

## Important operational notes

- Do not disable the existing `wishcraft-images` r2.dev URL yet; it may be part of previously shared wish URLs.
- The migration only handles image objects referenced by campaign rows in D1. Any orphaned `tenants/` objects not referenced by campaigns need a separate inventory/cleanup before treating the bucket as fully sanitized.
- Invitation images are kept private and delivered through token-authorized Worker endpoints; this migration does not copy invitation images into the public `published/` prefix.
- The preview URL is a bearer capability: anyone who has the preview token can view that campaign's images. Do not post preview links publicly.
