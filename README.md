# Sidahmed Car — photo upload Worker (Cloudflare Workers + R2)

The admin sends each photo to this Worker. The Worker checks that the request comes from the
admin's Firebase login, then saves the file in your R2 bucket and returns its public link.
Videos are NOT handled here (paste a link, as before).

Accepted: JPG, PNG, WebP, max 6 MB (the admin shrinks photos to 1600 px WebP before sending).

## Setup (Cloudflare dashboard, ~10 minutes — menu names can differ slightly)

1. **R2 bucket.** R2 > Create bucket (or reuse one). Open it > Settings > Public access:
   enable the **R2.dev subdomain** (or connect a custom domain). Copy the public URL, like `https://pub-xxxx.r2.dev`.
2. **Create the Worker.** Workers & Pages > Create > Create Worker > name it `sidahmed-upload` > Deploy,
   then **Edit code**, replace everything with the content of `worker.js`, Deploy.
3. **Bind the bucket.** Worker > Settings > Bindings > Add > **R2 bucket**:
   variable name `BUCKET` (exactly), choose your bucket.
4. **Variables.** Worker > Settings > Variables and Secrets > add (type "Text"):

   | Name | Value |
   |---|---|
   | `PROJECT_ID` | `sidahmedcar-6a428` |
   | `ALLOWED_EMAILS` | `sidahmed@car.com` (comma-separate several admins) |
   | `PUBLIC_URL` | the R2 public URL from step 1, no trailing slash |
   | `ALLOWED_ORIGINS` | your site address(es), e.g. `https://yoursite.pages.dev` (add `http://localhost:3000` for local tests). No trailing slash. |
   | `MAX_BYTES` | optional, default `6000000` |
   | `KEY_PREFIX` | optional folder in the bucket, default `sidahmed-car` |

   Deploy again.
5. **Connect the admin.** Open `firebase-config.js` in the site and set
   `window.UPLOAD_URL = "https://sidahmed-upload.YOUR-NAME.workers.dev/upload";`
   (Worker URL + `/upload`). Upload ALL the site files again, then hard refresh (Ctrl+Shift+R).
6. **Test.** `curl -i -X POST https://sidahmed-upload.YOUR-NAME.workers.dev/upload` must answer `401 missing_token`.
   Then in the admin: Voitures > Ajouter > **Uploader des photos**.

Prefer the CLI? Fill in `wrangler.toml`, then `npx wrangler deploy`.

## Good to know
- Only a logged-in Firebase user whose e-mail is in `ALLOWED_EMAILS` can upload. The Worker verifies the token's signature,
  project, issuer and expiry, and checks the real file type from its bytes (not the name).
- Photos are stored under unguessable names and are public (anyone with the link can see them, which is what a website needs).
- Removing a photo in the admin does not delete the file from R2 (delete it in the R2 dashboard if you want the space back).
- Free plans are plenty here: R2 free tier is 10 GB with free egress; Workers free is 100k requests/day.

## Errors you may see in the admin
| Message | Cause |
|---|---|
| "Failed to fetch" | `ALLOWED_ORIGINS` does not contain the site address exactly, or wrong `UPLOAD_URL` |
| "Ce compte n'a pas le droit…" (403) | the logged-in e-mail is not in `ALLOWED_EMAILS` |
| "Session expirée…" (401) | log out and log in again; also check `PROJECT_ID` |
| "Format non supporté" (415) | not a JPG/PNG/WebP |
| `worker_not_configured` (500) | a binding/variable is missing (step 3 or 4) |
