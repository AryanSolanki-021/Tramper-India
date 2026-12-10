# Gallery image Edge Functions

These Edge Functions are provided as reviewable source; this change does not deploy them. The base Gallery migration has been applied in the current project environment. The incremental recoverable-deletion migration at `supabase/migrations/20261210020000_gallery_safe_deletion.sql` is a separate draft and has not been applied. The existing signing and verification implementation is unchanged.

## Upload signing and verification

The browser invokes `cloudinary-sign-gallery-image` using the existing authenticated Supabase client:

```js
supabase.functions.invoke('cloudinary-sign-gallery-image', {
  body: { action: 'sign' },
})
```

The response contains `cloud_name`, `api_key`, `upload_parameters`, `signature`, `expected_public_id`, `upload_id`, and `max_file_size`. Post the file, `api_key`, `signature`, and every returned `upload_parameters` entry to:

```text
https://api.cloudinary.com/v1_1/{cloud_name}/image/upload
```

Do not add or change signed upload parameters in the browser. After Cloudinary returns success, invoke the function again with:

```js
supabase.functions.invoke('cloudinary-sign-gallery-image', {
  body: {
    action: 'verify',
    public_id: cloudinaryResult.public_id,
    asset_id: cloudinaryResult.asset_id,
    upload_id: signingResult.upload_id,
  },
})
```

Persist the verification response's `asset_id` as `gallery_images.cloudinary_asset_id`; the `upload_id` is a short-lived signed-context token and is not a database column. The verification response also returns `public_id`, `secure_url`, `format`, `bytes`, `width`, and `height`. Verification compares Cloudinary's Admin API `asset_id` to the browser upload response and checks the resource type, exact ID, dedicated folder, signed owner/upload context, format, 10 MB maximum, dimensions of at least 320 × 320 and at most 6000 × 6000, and a 40-megapixel ceiling. Rejected uploads are not deleted automatically; an administrator may explicitly clean up an unreferenced orphan using the deletion function.

The signing function checks the Cloudinary account's folder mode on the server for each request. Dynamic-folder accounts receive the `asset_folder` parameter and a folderless public ID; fixed-folder accounts receive a fully qualified public ID under `tramper-india/gallery`. It does not infer or assume the account's mode.

The function uses distinct database-backed `sign` and `verify` quotas. A normal upload consumes one request from each quota, not two signing requests. Rate-limit database failures return a service error and fail closed.

## Removal and permanent asset cleanup

`cloudinary-delete-gallery-image` is a separate admin-only function:

- `remove_record` removes only the Supabase Gallery association. The Cloudinary image remains and storage is not reclaimed.
- `delete_asset` requires `gallery_image_id` and `confirm_permanent_deletion: true`. Database RPCs lock the asset identifiers, check package, hero-media and Gallery references, unpublish the row, reserve a cleanup job, and issue a five-minute database-backed claim before Cloudinary operations. The function verifies the exact Cloudinary `public_id`, `asset_id`, and URL before destroying the image with signed CDN invalidation, and only then finalizes the database deletion. If the lookup confirms the exact asset is already absent, it finalizes that reservation without issuing another destroy request.
- `delete_orphan` requires `public_id`, `asset_id`, `upload_id`, and `confirm_permanent_deletion: true`. It verifies the signed upload context belongs to the requesting administrator and reserves a reference-protected cleanup job before Cloudinary deletion. A matching persisted job and active claim are required to finalize a missing asset; an untracked missing asset does not complete or alter any job.

If Cloudinary cleanup fails, the Gallery row and asset identifiers remain in `cleanup_failed` state and can be retried. Orphan cleanup jobs retain the verified upload ID and original Cloudinary owner ID and appear in an admin-only retry queue, including after a page refresh; a different administrator can retry while the server revalidates the original owner context. Only one unexpired claim may perform cleanup for a job; a worker crash leaves a lease that becomes claimable after five minutes. Deletion-only Cloudinary lookup and destroy requests have a 30-second timeout; the existing signing/verification lookup path retains its prior timeout behavior. Failure and completion RPCs require that exact active claim, and completion additionally requires a Cloudinary deletion result or a verified 404 for the exact intended resource. If Cloudinary deletion succeeds but database finalization fails, the pending cleanup job remains; a retry treats an already-missing Cloudinary asset as an idempotent success. The database-side advisory locks serialize permanent cleanup against new Gallery, package-image, package, and hero-media references. The cleanup-job tombstone prevents a completed asset from being referenced again. The functions never use deletion credentials in the browser.

## Required manual configuration

Configure these Supabase Edge Function secrets for the signing and deletion functions:

- `CLOUDINARY_CLOUD_NAME`
- `CLOUDINARY_API_KEY`
- `CLOUDINARY_API_SECRET`

Configure `CLOUDINARY_GALLERY_IMAGE_UPLOAD_PRESET` for `cloudinary-sign-gallery-image`. It must name a **dedicated signed image preset**, not the package-image preset. In Cloudinary, restrict it to JPG/JPEG, PNG and WebP, set a 10 MB maximum, disable overwrites, and avoid preset folder/public-ID/context values that conflict with the signed request. The function independently validates the resulting Cloudinary resource after upload.

The functions use the existing Supabase `SUPABASE_URL` plus `SUPABASE_ANON_KEY` or `SUPABASE_PUBLISHABLE_KEY` and the caller's bearer token for authentication. The deletion function additionally uses the server-only `SUPABASE_SERVICE_ROLE_KEY` to call narrowly granted cleanup RPCs. Never put this key or the Cloudinary API secret in React or return them from an Edge Function.

The incremental migration adds deletion state, a private cleanup-job table, database-side reference locking and cleanup RPCs. Review it carefully against the live package and hero-media schemas before applying it. Apply only this reviewed migration through the approved database migration workflow before publishing the updated frontend or deploying the deletion function. Do not reapply the already-applied base migration, or run a command that applies unrelated pending migrations without separate approval. Deployment is not automatic; after review, configure secrets and deploy the changed deletion function explicitly:

```text
supabase functions deploy cloudinary-delete-gallery-image
```

The deployment command is an example only; do not run it until the migration and function sources have been reviewed and deployment is approved.

The existing `cloudinary-sign-upload` package-image function is not present in this workspace's source and is not changed by these drafts.
