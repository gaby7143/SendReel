# SendReel backend

```
Browser (website on Vercel) ──sign in──▶ Firebase Auth
      │  ID token
      ▼
Cloudflare Worker (worker/)  ──▶  Firestore  (users, folders, reels)
      │                       ──▶  R2 bucket  (videos + thumbnails, private)
      ▼
Browser uploads the video straight to R2 using a 15-minute link from the Worker.
```

GitHub is the middle man. You push to `main` and two things deploy by themselves:
- **Vercel** builds and publishes the website from the `web/` folder (through its GitHub connection).
- **GitHub Actions** (`.github/workflows/deploy.yml`) deploys the API (Cloudflare Worker) and the Firestore rules.

The API stays on Cloudflare because that is where your R2 bucket lives, so uploads and video streaming are fast and have no download fees.

## What is stored where
- **Firebase Auth:** accounts (email and password, Google).
- **Firestore:** `users/{uid}` (plan, storageUsedBytes), `folders/{id}`, `reels/{id}` (title, r2Key, size, privacy, views...). The reel id is also its share-link id.
- **R2:** `users/{uid}/{reelId}/{file}` and `users/{uid}/{reelId}/thumb.jpg`. The bucket stays **private**.
- **Plans:** Free 100 MB, Pro 50 GB, Premium 200 GB (placeholder, edit `PLANS` in `worker/src/index.js`). A user's plan is the `plan` field in their `users` document: `free`, `pro` or `premium`.

## Setup checklist
1. **Firebase**
   - Create a project at console.firebase.google.com.
   - Build > Authentication > turn on Email/Password and Google.
   - Build > Firestore Database > create a database.
   - Project settings > General: copy the web app config into `web/config.js`.
   - Project settings > Service accounts > Generate new private key (a JSON file). Keep it secret.
2. **Cloudflare R2**
   - R2 > Create bucket named `sendreel-media`.
   - R2 > Manage API tokens > create a token with Object Read & Write for that bucket. Copy the Access Key ID and Secret.
   - Bucket > Settings > CORS policy: paste `r2-cors.json` after putting in your real Vercel address (and custom domain, if you have one).
3. **Worker (API)**
   - Edit `worker/wrangler.toml`: `FIREBASE_PROJECT_ID`, `R2_ACCOUNT_ID`, and `APP_ORIGIN` (your Vercel address, comma-separated if you have more than one).
   - Set the secrets (from the `worker/` folder):
     ```
     npm install
     npx wrangler secret put FIREBASE_SERVICE_ACCOUNT   # paste the whole JSON file
     npx wrangler secret put R2_ACCESS_KEY_ID
     npx wrangler secret put R2_SECRET_ACCESS_KEY
     npx wrangler deploy
     ```
   - Put the printed Worker URL into `web/config.js` as `API`.
4. **GitHub**
   - Create a repo and push this folder.
   - Settings > Secrets and variables > Actions. Secrets: `CLOUDFLARE_API_TOKEN` (Workers edit), `CLOUDFLARE_ACCOUNT_ID`, `FIREBASE_SERVICE_ACCOUNT` (the JSON). Variable: `FIREBASE_PROJECT_ID`.
5. **Vercel (website)**
   - vercel.com > Add New > Project > import the GitHub repo.
   - Set **Root Directory** to `web`, **Framework Preset** to Other, and leave the build command empty.
   - Deploy. Copy the address Vercel gives you (like `sendreel.vercel.app`).
   - Put that address into `APP_ORIGIN` in `wrangler.toml` and into `r2-cors.json` (then re-paste it in the R2 settings), and push.
   - Firebase > Authentication > Settings > **Authorized domains**: add your Vercel address, or Google sign-in will be blocked.
   - Preview deployments get their own addresses. Add one to `APP_ORIGIN` only if you want to test sign-in on it.
6. **Check it works**
   - `curl https://YOUR-WORKER.workers.dev/api/health` returns `{"ok":true}`.
   - Sign in on the site, upload a small video, and open its share link at `/s/<id>/media` on the Worker.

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

`web/vercel.json` also sends `/v/<id>` to the website, so friendly client links like `https://yoursite.vercel.app/v/abc12xyz` can load the viewer page, which then reads the video from the Worker.

## Not included yet
- **Payments.** Upgrading means changing `plan` in Firestore. A billing webhook is the next piece.
- **Multipart upload.** Files upload as one request (up to about 5 GB). Resumable chunked uploads can come later.
- **Wiring the screens.** `web/index.html` is still the prototype that uses browser storage. `web/sendreel-client.js` has every call it needs.
