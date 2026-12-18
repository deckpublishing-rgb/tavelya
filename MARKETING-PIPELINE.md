# Marketing image pipeline

Stores marketing images (for Instagram and YouTube posts) in the public Supabase bucket `marketing-assets` and returns a public link. Nothing is posted to social media by this pipeline.

```
Admin page (Marketing images)          ─┐   Supabase session of an approved admin
AI marketing agent / Make / scripts    ─┤   or the server-side upload token
                                        ▼
POST  https://vhjxljwurnenqnlyauze.supabase.co/functions/v1/marketing-upload
      (also https://tavelya.vercel.app/api/marketing/upload, see "Vercel" below)
        1. check the caller and rate limit
        2. read at most 10 MB, check the real file bytes (JPEG / PNG / WebP only)
        3. build a safe, unique path: campaigns/YYYY/MM/<campaign>-<time>-<uuid>.<ext>
        4. send the image + details to the Make.com webhook
                                        ▼
Make.com scenario "Tavelya Marketing - Receive Creative Image" (id 9276051)
        If-else: valid details? ──yes──> Supabase Storage "Upload a file" (bucket marketing-assets, overwrite off)
                │                              ├─ ok    -> Webhook response 200 {upload_status:"uploaded", object_path, storage_key}
                │                              └─ error -> Webhook response 200 {upload_status:"failed"}
                └──no──> Webhook response 422 {upload_status:"rejected"}
                                        ▼
        5. the function opens the public link to check it works, then answers
```

## Why a Supabase Edge Function (not a Vercel function)
The site is static HTML on Vercel with no build step or `/api` folder, and it already uses Supabase Edge Functions for Paystack. Vercel Functions reject request bodies over 4.5 MB, which is below the 10 MB the bucket allows, so the endpoint lives in Supabase next to the Paystack functions. `vercel.json` adds `/api/marketing/upload` as a rewrite to it.

## The request
`POST`, `multipart/form-data`:

| Field | Required | Notes |
|---|---|---|
| `image` | yes | One JPEG, PNG or WebP file, at most 10 MB. The type is detected from the file's bytes; the name and declared type are not trusted. |
| `filename` | no | Original name, kept as information only (never used in the storage path). |
| `campaign` | no | Turned into a slug (`a-z 0-9 -`, 40 characters) and used as the file name prefix. |
| `platform` | no | `instagram`, `instagram_carousel`, `instagram_story` or `youtube_community`. |
| `caption` | no | Up to 2,200 characters. Passed to Make only. |
| `content_type` | no | Slug, 40 characters. |

Authentication, one of:
- `x-upload-token: <MARKETING_UPLOAD_TOKEN>` (or `Authorization: Bearer <MARKETING_UPLOAD_TOKEN>`). For Make.com and the AI agent.
- `Authorization: Bearer <Supabase access token>` of a signed-in account for which `public.is_admin()` is true (approved admin). This is what the admin page uses. Customers and affiliates get `403`.

Example:
```bash
curl -X POST "https://vhjxljwurnenqnlyauze.supabase.co/functions/v1/marketing-upload" \
  -H "x-upload-token: $MARKETING_UPLOAD_TOKEN" \
  -F "image=@creative.webp" -F "campaign=winter-sale" -F "platform=instagram"
```

## The answer
`201` on success:
```json
{
  "upload_status": "uploaded",
  "request_id": "6f1c…",
  "bucket": "marketing-assets",
  "object_path": "campaigns/2026/12/winter-sale-20261218120000-0d3c…-….webp",
  "public_url": "https://vhjxljwurnenqnlyauze.supabase.co/storage/v1/object/public/marketing-assets/campaigns/2026/12/…webp",
  "original_filename": "creative.webp",
  "mime_type": "image/webp",
  "file_size": 182311,
  "created_at": "2026-12-18T12:00:00.000Z",
  "campaign": "winter-sale",
  "platform": "instagram",
  "content_type": null
}
```
`public_url` is checked (it opens, has the right type and size) before it is returned, so it can be given to the Instagram publishing step.

Errors: `{"upload_status":"failed","request_id":"…","error":{"code":"…","message":"…"}}`

| Status | `error.code` | Meaning |
|---|---|---|
| 400 | `missing_image`, `empty_file`, `too_many_files`, `invalid_platform`, `bad_request` | Fix the request |
| 401 / 403 | `unauthorized` / `forbidden` | No or wrong token; not an admin |
| 405 / 415 | `method_not_allowed` / `unsupported_media_type`, `unsupported_file_type`, `mime_mismatch` | Wrong method; not multipart; not JPEG/PNG/WebP |
| 413 | `file_too_large` | Over 10 MB |
| 429 | `rate_limited` | Too many uploads (see `Retry-After`) |
| 502 | `make_unavailable`, `make_error`, `make_not_configured`, `make_rejected`, `storage_upload_failed`, `storage_path_mismatch`, `public_url_unverified` | Make.com or Supabase Storage problem; nothing is returned as a link |
| 503 | `auth_unavailable` | Supabase Auth could not be reached |

## Security notes
- No secret is in any HTML page or in Vercel. The admin page sends only the admin's own session token.
- The Make webhook URL and the upload token live only in Supabase secrets.
- Storage paths are made entirely by the server (date, slug, random UUID); there is no way to write outside `campaigns/` or into `books`.
- Make uploads with overwrite off, and every path contains a new UUID, so existing files are never replaced.
- Rate limit: 30 uploads per caller per 10 minutes, plus 20 failed sign-ins per IP. It is kept in the function's memory, so it is a brake, not a strict quota.
- Logs contain request id, caller kind (`admin` / `token`), path, size and error codes, and never tokens or URLs with secrets.

## Set up (owner steps)
1. **Secrets** (Supabase > Edge Functions > Secrets), names from `.env.example`:
   - `MAKE_WEBHOOK_URL` = the scenario's webhook URL.
   - `MARKETING_UPLOAD_TOKEN` = a new random secret (`openssl rand -hex 32`). Give it only to Make / the agent.
2. **Deploy the function** (Supabase CLI, from the repository folder):
   ```bash
   supabase login
   supabase link --project-ref vhjxljwurnenqnlyauze
   supabase functions deploy marketing-upload --no-verify-jwt
   ```
   Or in the dashboard: Edge Functions > Deploy a new function > name `marketing-upload`, paste `index.ts`, `handler.ts` and `validate.ts`, and turn **Verify JWT off** (the function checks access itself).
3. **Vercel** needs no secrets. The next deployment of `main` picks up `vercel.json` (the `/api/marketing/upload` rewrite). Vercel may limit request bodies sent through a rewrite; for files over 4.5 MB call the Supabase URL directly. The admin page always does.
4. **Make.com**: already configured (see below). Keep the scenario active.
5. Test: Admin > Marketing images > upload a small test image.

## Make.com scenario (done)
Scenario 9276051, team "Deck's space", existing Supabase Storage connection (id 14099442):
1. Custom webhook (unchanged; receives multipart fields `image`, `request_id`, `bucket`, `object_path`, `mime_type`, `file_size`, `original_filename`, `campaign`, `platform`, `caption`, `content_type`, `created_at`).
2. If-else "Valid image": `bucket` = `marketing-assets`, `object_path` matches the server's path pattern, `mime_type` is jpeg/png/webp, `file_size` < 10,485,761, `request_id` is a UUID, `image` exists.
3. Supabase Storage > Upload a file: bucket `marketing-assets`, name `{{1.object_path}}`, data `{{1.image.data}}`, upsert off.
4. Webhook response 200 with `upload_status`, `request_id`, `bucket`, `object_path`, `storage_key`.
5. Error handler on step 3: Webhook response `{"upload_status":"failed"}` with status 200 (Make's front end replaces 5xx replies with an HTML page, so the failure is carried in the body; the function turns it into a 502), then Ignore.
6. Else branch: Webhook response 422 `{"upload_status":"rejected"}`.

Optional hardening: in Make, turn on API key authentication for the webhook and put the same key in the `MAKE_WEBHOOK_API_KEY` secret.

## Tests
`node --experimental-strip-types --test supabase/functions/marketing-upload/handler.test.ts` (or `deno test --allow-read supabase/functions/marketing-upload/`). Covers JPEG/PNG/WebP, unsupported and disguised files, 10 MB limit, missing/invalid/non-admin auth, duplicates, path traversal, Make down / misconfigured / rejecting, storage failure, secret-free errors, rate limit, CORS. Test images are in `test-fixtures/`.

## Live test results (2026-12-18)
Run with the real function code against the real Make scenario and Supabase bucket (campaign `pipeline-test`):
JPEG, PNG and WebP uploaded (201), each public link opened with HTTP 200, the right type and the exact size; same filename twice gave two different objects; GIF disguised as PNG rejected (415); no token rejected (401); unknown Make webhook gave a clean 502; a malformed payload sent straight to Make was refused (422); a write to an existing path was refused by Supabase, the original stayed intact, and Make answered `upload_status: failed`.
The test leaves 5 small test images under `marketing-assets/campaigns/2026/12/pipeline-test-*`; they can be deleted.
