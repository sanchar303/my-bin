# My Bin — Cloudflare Pages setup

This version removes Firebase RTDB entirely. The browser talks only to same-origin `/api/*` routes. Cloudflare Pages Functions call JSONBin, so JSONBin credentials are never sent to the browser.

## Files added or replaced

- `index.html`, `style.css`, `app.js` — redesigned storage dashboard.
- `functions/api/[[path]].js` — authenticated Cloudflare Pages API.
- `share.html`, `share.js` — password-free, token-based public sharing page.
- `_headers` — baseline browser security headers.
- `favicon.png` — kept from the original repository.

## 1. Rotate the old JSONBin credentials

The original `app.js` contained a JSONBin Master Key and Access Key. Anyone who could download that source could copy them. Revoke/rotate those keys in JSONBin before using this version. Do not paste the old values into frontend files or GitHub.

Create a replacement JSONBin API key. A separate Access Key can be used if it has the required Bins create/read/update/delete permissions. Keep both values for the Cloudflare secrets below.

## 2. Deploy the new repository contents

Replace the files in the root of the `my-bin` GitHub repository with this project's files and commit/push them.

In Cloudflare Pages, keep the project connected to that repository. The Pages project must deploy from the repository root so Cloudflare detects the `functions/` directory. For this plain HTML/CSS/JavaScript project, no framework build command is needed; the static output directory is the repository root (`.`).

The important routing file is exactly:

`functions/api/[[path]].js`

Do not move it under the public static assets directory.

## 3. Add Cloudflare environment variables and secrets

Open **Cloudflare Dashboard → Workers & Pages → my-bin → Settings → Variables and Secrets**. Add these to both Production and Preview environments if you use Preview deployments.

| Name | Type | What to enter |
|---|---|---|
| `JSONBIN_MASTER_KEY` | Secret | Your replacement JSONBin Master Key |
| `JSONBIN_ACCESS_KEY` | Secret (optional) | Your replacement JSONBin Access Key, if configured |
| `MY_BIN_ADMIN_PASSWORD` | Secret | A strong administrator password, at least 12 characters |
| `MY_BIN_SESSION_SECRET` | Secret | A random secret of at least 32 characters |
| `MY_BIN_MAX_FILE_MB` | Variable (optional) | `10` by default; app limit per file |
| `MY_BIN_MAX_TOTAL_MB` | Variable (optional) | `100` by default; app limit across the library |

Generate a session secret in PowerShell with:

```powershell
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 48
$rng.GetBytes($bytes)
[Convert]::ToBase64String($bytes)
```

Copy the output into `MY_BIN_SESSION_SECRET`. Do not commit secrets into GitHub, `app.js`, HTML, or this file.

`MY_BIN_INDEX_ID` is added in the next step after the app creates the catalogue record.

## 4. First login and create the private catalogue

After the deployment succeeds, open `https://my-bin.pages.dev/`.

1. Sign in with `MY_BIN_ADMIN_PASSWORD`.
2. Choose **Create private catalogue**.
3. Copy the ID shown on screen.
4. Return to **Cloudflare → Workers & Pages → my-bin → Settings → Variables and Secrets**.
5. Add `MY_BIN_INDEX_ID` as a variable (not a secret) and paste the catalogue ID.
6. Save and trigger a new deployment. The catalogue ID is not a credential; it is the pointer to your private JSONBin index.
7. Reload the website and sign in. Your file dashboard should open.

The catalogue is a private JSONBin record containing file metadata, manifest IDs and hashed share-token records. File bytes remain in separate private chunk records.

## 5. Upload and share behavior

- Files are split into 54 KiB binary pieces in the browser.
- Each piece is Base64-encoded and saved in its own private JSONBin record. The Base64 pieces concatenate after the `data:<mime>;base64,` prefix stored in the manifest, making the original Data URL reconstructable.
- The manifest stores the filename, MIME type, original byte size, Data URL prefix and ordered chunk Bin IDs.
- The catalogue stores only the file metadata and manifest pointer.
- Uploads run one file at a time and upload chunks sequentially to avoid a burst of JSONBin requests.
- If an upload fails while the page remains open, My Bin attempts to delete the chunks created in that attempt. If the browser is closed or loses power mid-upload, the uncommitted chunks may remain as orphan records in JSONBin and need manual cleanup.
- Existing JSONBin records can be imported one at a time with **Import old Bin** by entering the old Bin ID. Firebase's old registry is not queried or copied; this version does not use RTDB.

## 6. Large-file sizing and request budget

The defaults are deliberately conservative for a JSON-record backend:

- Maximum one file: **10 MiB**.
- Maximum library total: **100 MiB**.
- Chunk size: **54 KiB binary**, about **72 KiB Base64 characters** per chunk.
- A 10 MiB file uses about **190 chunk records**, plus a manifest and catalogue update.
- A 100 MiB library uses about **1,897 chunk records**, plus file manifests and the catalogue.

The 72 KiB Base64 chunk is deliberately below JSONBin's currently documented 100 KB Free JSON record size. JSONBin currently lists 10,000 API requests and up to 10,000 JSON files for a Free account; its pricing page lists 100,000 API requests for Pro. The pricing page says request credits are one-time rather than a daily/monthly refill. Published Pro JSON-size limits are not fully consistent across the pricing and API error pages, so this design does not rely on larger Pro records. Confirm your account's plan and remaining request balance before storing important or large files.

Every chunk needs a JSONBin create request during upload and a read request for every download/share access. For a 10 MiB file, that is roughly 190 chunk-create requests to upload and roughly 190 chunk-read requests for each full download, plus a few manifest/catalogue calls. A public share link does not avoid JSONBin request usage: each recipient download reads the chunks from JSONBin through Cloudflare.

The 10 MiB/100 MiB values are My Bin application guardrails, not extra capacity granted by JSONBin. You can raise them with `MY_BIN_MAX_FILE_MB` and `MY_BIN_MAX_TOTAL_MB`, but higher limits do not increase JSONBin quotas. Raising them can consume thousands of requests and JSON records quickly. The simple single-bin catalogue also has an 82 KiB safety ceiling, so this version is suited to a personal library of a few hundred catalogue entries rather than an unlimited multi-user drive.

For genuinely large libraries or frequent public downloads, JSONBin is not an ideal file-storage provider. Keep this implementation for the requested JSONBin/Data URL design, but consider moving the byte chunks to Cloudflare R2 in a future iteration while retaining JSON metadata/manifests. That would avoid one JSONBin API request per chunk read/write.

## 7. Secure sharing model (no passwords)

The share action creates a cryptographically random 256-bit token and shows a URL such as `/share.html?t=…`. Only a SHA-256 hash of that token is stored in the private catalogue. The recipient does not need an account or password.

Available expiry choices: 24 hours, 7 days, 30 days or never. You can revoke any share link from the Shared links tab. Anyone who obtains or is forwarded the URL can access the shared file until it expires or is revoked; treat the URL like a private key. Do not post private links publicly.

For safety, share previews are limited to common image, video and audio MIME types. Other file types are delivered as downloads instead of being rendered as active web content.

## 8. Important operational notes

- This uses JSONBin only for file/catalogue data. It has no Firebase imports, initialization, reads, writes or RTDB configuration.
- The administrator login is a single shared admin password protected by a signed HttpOnly cookie. It is not a multi-user account system.
- Configure a Cloudflare rate-limiting/WAF rule for `POST /api/login` to reduce password-guessing attempts.
- Avoid doing uploads or metadata changes in multiple tabs at exactly the same time. JSONBin does not provide an atomic compare-and-swap operation for the single catalogue record, so concurrent edits could overwrite one another.
- Keep an independent backup of important files. JSONBin chunks are not a substitute for a second backup.
