# Hero video deployment notes

The hero-video feature is not active in Supabase until the SQL migration and both Edge Functions are reviewed and deployed.

## 1. Review and apply the SQL migration

Review `supabase/migrations/20261209140500_site_hero_media.sql`, then apply it manually through the Supabase SQL editor or the project's normal migration process. It creates the singleton `site_hero_media` configuration, admin/public RLS policies and the database-backed upload rate limit. It does not change package tables.

## 2. Configure Cloudinary

Create a dedicated **signed** upload preset for hero video assets:

- Preset name: the value assigned to `CLOUDINARY_HERO_VIDEO_UPLOAD_PRESET`.
- Resource type: video.
- Allowed format: MP4 only.
- Maximum file size: 104857600 bytes.
- Do not configure a conflicting folder or public ID in the preset; the function signs the destination according to the product environment's verified folder mode.
- Do not enable unsigned uploads.

The function reads `GET /config?settings=true` from Cloudinary's authenticated Admin API rather than assuming a folder mode. In dynamic mode, it signs `asset_folder=tramper/hero-media` and a basename public ID. In fixed mode, it signs a folder-prefixed public ID (`tramper/hero-media/hero-...`) because slashes in public IDs define folders in fixed mode; it does not send the dynamic-only `asset_folder` or rely on a preset folder. The browser sends exactly the signed upload parameters to `/video/upload`. Verification looks up that exact returned public ID using the Admin API's `/resources/video/upload` endpoint, then checks the folder mode, folder, MP4 format, file size (100 MB), duration (30 seconds) and dimensions (640×360 through 1920×1080) before the browser can publish the reference.

Set these Supabase Edge Function secrets; never add them to Vite environment variables or browser code:

- `CLOUDINARY_CLOUD_NAME`
- `CLOUDINARY_API_KEY`
- `CLOUDINARY_API_SECRET`
- `CLOUDINARY_HERO_VIDEO_UPLOAD_PRESET`

`SUPABASE_URL` and either `SUPABASE_ANON_KEY` or `SUPABASE_PUBLISHABLE_KEY` must be available to the Edge Function. The authenticated request JWT is used with the public key for Auth and RLS-scoped membership checks. The Cloudinary API secret is used only by the Edge Functions.

## 3. Deploy functions explicitly

After review, deploy both functions using the project's Supabase CLI and target project:

```text
supabase functions deploy cloudinary-sign-video
supabase functions deploy cloudinary-delete-hero-video
```

Apply `20261209223000_hero_video_rate_limit_operations.sql` after the original hero media migration; it separates the existing per-admin limiter into signing, verification and deletion quotas. The deploy step does not apply either SQL migration. Configure the secrets before deployment and test with an authorized admin account.

## 4. Replacement and cleanup behavior

The browser uploads a new video, then asks the Edge Function to verify the Cloudinary asset. The admin settings save the singleton row, confirm the published row can be read, and only then request retirement of the previous video. The deletion function re-checks Cloudinary's folder and checks `site_hero_media` and `package_images` references before signing a server-side deletion. If publication, confirmation or deletion fails, the previous asset is retained and the admin sees a message.

Signing, verification and deletion each use a separate database-backed limit of 20 requests per administrator per hour. Rate-limit database failures return a service error (503); only an exhausted quota returns 429. Verification does not consume the signing quota. Rejected verification never deletes an asset. Explicit retirement checks the full public ID, Cloudinary resource type/folder and references in `site_hero_media` and `package_images` before deletion.

Package-image signing continues to use the existing `cloudinary-sign-upload` function and its existing preset.
