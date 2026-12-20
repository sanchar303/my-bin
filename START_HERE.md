# My Bin — start here

This is the complete My Bin R2 project, with additional server-side diagnostics for account registration.

**Important:** this update makes unexpected backend errors visible in Cloudflare logs. It does not yet prove or fix the underlying registration failure. After deploying it, reproduce the registration error once and inspect the new log entry.

## Project files

Keep this structure at the root of the GitHub repository:

```text
index.html
app.js
style.css
favicon.png
share.html
share.js
_headers
CLOUDFLARE_SETUP.md
functions/
  api/
    [[path]].js
```

The `functions/api/[[path]].js` path is important. Do not rename it or move it into another folder.

## 1. Make a backup

Before replacing files in GitHub, download a ZIP of the current repository or create a backup copy of the repository. Keep the backup until the new deployment works.

## 2. Replace the project files

Extract the downloaded My Bin project ZIP on your computer. Upload/replace the files shown in the project structure above in the root of the existing GitHub repository. Preserve the folder structure, especially `functions/api/[[path]].js`.

If the repository has an old root-level `_worker.js`, remove that old file for this Pages Functions version. This project uses the `functions/` directory; it does not use the old single-file Worker setup.

Commit the changes to the branch connected to your Cloudflare Pages Production deployment (usually `main`).

## 3. Wait for Cloudflare to deploy

1. Open Cloudflare Dashboard.
2. Go to **Workers & Pages** → **my-bin**.
3. Open **Deployments**.
4. Confirm that the newest Production deployment is marked **Success**.

Do not test the old deployment preview URL. Test the production site at `https://my-bin.pages.dev/` after the new deployment succeeds.

## 4. Keep the existing Cloudflare configuration

Do not delete or regenerate existing secrets. The Production environment needs these secrets:

- `JSONBIN_MASTER_KEY`
- `MY_BIN_SESSION_SECRET`
- `MY_BIN_PASSWORD_PEPPER`

The Pages project needs these bindings:

- D1 binding name `DB` → database `my-bin-accounts`
- R2 binding name `FILES` → bucket `my-bin-files`

The following are ordinary text variables (not secrets):

- `MY_BIN_ALLOW_SIGNUPS` = `true`
- `MY_BIN_MAX_FILE_MB` = `500`
- `MY_BIN_MAX_TOTAL_MB` = `2048`

`MY_BIN_SERVICE_MAX_GB` is optional; the backend defaults to `8` if it is not set. If these variables or bindings already exist, edit/check the existing entries rather than creating duplicates. Bindings and variables must be present in Production and the project must be redeployed after changing them.

This project creates its D1 tables automatically on the first API request. Do not run an old SQL migration from a different My Bin version as part of this diagnostic update.

## 5. Reproduce registration once

1. Open `https://my-bin.pages.dev/` in a private/incognito browser window.
2. Open Developer Tools → **Network**.
3. Submit the registration form once with a password meeting the site's on-screen rules.
4. In Network, select the `POST /api/register` request and note the response status/body.
5. In Cloudflare, open **Workers & Pages** → **my-bin** → **Observability / Logs** (the menu wording can vary) and inspect the log for the same request time.

For an unexpected error, this build writes a log entry beginning with:

```text
[My Bin] Unhandled API error
```

Send the log entry's error name, message and stack trace for diagnosis. Do not send any passwords, JSONBin keys, session secrets, pepper values, cookies, or authorization headers.

## 6. What this version stores

- D1 stores account IDs, password hashes/salts, upload sessions and usage counters.
- JSONBin stores each user's private file catalogue and small manifests.
- R2 stores the actual uploaded file bytes as private binary parts.
- The website does not put secret keys in browser JavaScript.

The default limits are 500 MiB per file, 2 GiB per account and 8 GiB shared across the My Bin service. These are application limits; review Cloudflare billing before increasing service storage.
