# SendReel backend (Supabase + Cloudflare R2 + Vercel)

```
Browser (website on Vercel) ──sign in──▶ Supabase Auth
      │  access token
      ▼
Cloudflare Worker (worker/)  ──▶  Supabase Postgres  (profiles, folders, reels)
      │                       ──▶  R2 bucket          (videos + thumbnails, private)
      ▼
Browser uploads the video straight to R2 using a 15-minute link from the Worker.
```

GitHub holds the code. Vercel publishes the website from it. The Worker can be deployed from your computer with one command, or automatically from GitHub (`.github/workflows/deploy.yml`).

## What is stored where
- **Supabase Auth:** accounts (email and password, Google).
- **Supabase Postgres:** `profiles` (plan, storage_used_bytes), `folders`, `reels` (title, r2_key, size, privacy, views...). The reel id is also its share-link id. Created by `supabase/schema.sql`.
- **R2:** `users/{userId}/{reelId}/{file}` and `.../thumb.jpg`. The bucket stays **private**.
- **Plans:** Free 200 MB, Pro 100 GB, Premium 400 GB, Studio 1 TB+ (`PLANS` in `worker/src/index.js`). A user's plan is the `plan` column in `profiles`: `free`, `pro`, `premium` or `studio`. If you already ran an older `schema.sql`, also run `supabase/migration-2-plans.sql` once.
- **Plan locks (enforced by the Worker):** Free has no folders, links always expire after 7 days, and downloads cannot be locked. Pro unlocks folders, expiry choices (never, 24 hours, 7 days, 30 days) and download protection. Premium and Studio features (custom links, password links, view alerts, workspace branding, custom domain) are in the website now and need backend support when the screens are connected.

## Security in one minute
- Browsers can only READ their own rows (Row Level Security). Nobody can write directly, so nobody can raise their own plan or storage limit.
- Every change goes through the Worker, which uses the Supabase **secret key**. That key lives only in Worker secrets. If it ever reaches GitHub or the website, replace it in Supabase right away.
- The website only gets the Project URL and the **publishable** key, which are safe to be public.

## Setup checklist
1. **Supabase**
   - Create a project. Run `supabase/schema.sql` in SQL Editor (done once).
   - Authentication > Sign In / Providers: Email on. For testing you can switch off "Confirm email" so new accounts work straight away.
   - Authentication > URL Configuration: Site URL `https://sendreel.vercel.app`. Add the same address under Redirect URLs.
   - Google sign-in (optional, later): Authentication > Providers > Google needs a Google Cloud OAuth client ID and secret.
   - Project Settings > API Keys: copy the **Project URL**, the **publishable key**, and the **secret key**.
2. **Cloudflare R2**
   - R2 > Create bucket `sendreel-media`.
   - R2 > Manage API tokens > token with Object Read & Write for that bucket. Copy the Access Key ID and Secret.
   - Bucket > Settings > CORS policy: paste `r2-cors.json`.
3. **Worker**
   - Edit `worker/wrangler.toml`: `SUPABASE_URL`, `R2_ACCOUNT_ID`, `APP_ORIGIN`.
   - From the `worker/` folder:
     ```
     npm install
     npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY   # paste the Supabase SECRET key
     npx wrangler secret put R2_ACCESS_KEY_ID
     npx wrangler secret put R2_SECRET_ACCESS_KEY
     npx wrangler deploy
     ```
   - Copy the printed Worker address.
4. **Website (Vercel)**
   - In `index.html`, find `const SB_URL="",SB_KEY="";` near the bottom and paste the Project URL and publishable key.
   - Upload to GitHub. Vercel redeploys.
5. **Check it works**
   - `curl https://YOUR-WORKER.workers.dev/api/health` returns `{"ok":true}`.
   - Create an account on the site. In Supabase > Authentication > Users the new user appears, and Table Editor > profiles has a matching row.

## API
| Call | Who | Purpose |
|---|---|---|
| `GET /api/library` | signed in | plan, usage, folders, reels |
| `POST /api/uploads/presign` | signed in | quota check, create reel, direct-to-R2 upload links |
| `POST /api/uploads/complete` | signed in | verify file in R2, count storage |
| `POST /api/urls` | signed in | temporary thumbnail or video links for your own reels |
| `PATCH/DELETE /api/reels/:id` | signed in | rename, move, privacy, download, expiry, delete (frees storage) |
| `POST /api/folders`, `PATCH/DELETE /api/folders/:id` | signed in | folders and folder privacy |
| `GET /s/:id`, `/s/:id/media`, `/s/:id/thumb`, `POST /s/:id/view` | public | share link (only if "Anyone with the link" and not expired) |

## Not included yet
- **Payments.** Upgrading means changing `plan` in `profiles`. A billing webhook is the next piece.
- **Multipart upload.** Files upload as one request (up to about 5 GB).
- **Wiring the screens.** The website still saves reels in the browser. `web/sendreel-client.js` has every call it needs.
