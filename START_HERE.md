# My Bin — registration diagnostic update

This is the complete My Bin project. It keeps the existing Pages + D1 + R2 + JSONBin architecture and adds more precise registration diagnostics.

## What this update changes

- A browser address-bar visit to `/api/register` is a GET request. The endpoint accepts POST only, so it now returns HTTP 405 with a clear message instead of falling through to an authenticated route and returning a misleading session-expired response.
- Registration now records the failing stage in Cloudflare logs: configuration, rate limit, request body, account ID, password hashing, JSONBin catalogue creation, or D1 account insertion.
- Unexpected registration failures return a safe stage code such as `register_jsonbin_catalogue` or `register_rate_limit`. Detailed error messages and stack traces stay in Cloudflare logs.
- The project includes the D1 SQL migration file as well as automatic schema creation.

This update is diagnostic; it identifies the exact operation that is failing. It does not claim the unknown upstream failure is already resolved.

## Before you replace the repository

1. Download the ZIP and extract it on Windows.
2. Make a backup of the current GitHub repository (download its current ZIP first).
3. Keep your existing Cloudflare D1 binding, R2 binding, and secrets. Do not create new ones or share secret values.

## Replace the GitHub project with GitHub Desktop

1. Install and open GitHub Desktop: https://desktop.github.com/ .
2. Sign in to the GitHub account that owns the `my-bin` repository.
3. Choose **File → Clone repository**.
4. Select the GitHub repository named `my-bin`. If it is not listed, use the URL tab and enter the repository URL from your browser.
5. Choose a local folder, for example `Documents\GitHub\my-bin`, and click **Clone**.
6. In File Explorer, open the extracted My Bin project folder and select all its contents (Ctrl+A), then copy (Ctrl+C).
7. Open the local cloned `my-bin` repository folder. Paste the copied project contents into this folder. When Windows asks whether to replace existing files, choose **Replace the files in the destination**.
8. If the repository contains an old root-level `_worker.js`, delete that file. This project uses the `functions/` directory for Pages Functions; leaving an old `_worker.js` can switch Pages into a different Worker mode.
9. Verify that this exact path exists in the local repository: `functionspi\[[path]].js`.
10. Return to GitHub Desktop. The changed files should appear in the **Changes** tab.
11. Enter the summary `Add My Bin registration diagnostics` and click **Commit to main** (or the current production branch shown by GitHub Desktop).
12. Click **Push origin** to send the changes to GitHub.

Do not delete the hidden `.git` folder in the local repository. Do not upload the ZIP itself into GitHub.

## Deploy and test

1. Open Cloudflare Dashboard → **Workers & Pages** → **my-bin** → **Deployments**.
2. Wait for the deployment created by your GitHub push to finish successfully.
3. Open `https://my-bin.pages.dev/` in a private/incognito browser window.
4. Use the **Create a Bin** form to attempt registration. Use a password at least 12 characters long. Do not paste the password into chat.
5. If the website shows a registration error, open Developer Tools → **Network** → select the `register` POST request → **Response**.
6. Copy the response JSON, especially its `code` (for example `register_jsonbin_catalogue`).
7. Also open Cloudflare's live Worker logs and find `[My Bin] Registration failed`. Send the `stage`, error `name`, and error `message` to support. Do not share secrets, passwords, cookies, or request headers.

## Expected behavior for the direct endpoint URL

Opening `https://my-bin.pages.dev/api/register` in the address bar sends GET. The endpoint is intended for POST requests from the registration form, so a direct GET should now return HTTP 405 and `method_not_allowed`. This is expected and is not an account-session problem.

## Keep these existing bindings and secrets

- D1 binding: `DB` → `my-bin-accounts`
- R2 binding: `FILES` → `my-bin-files`
- Secrets: `JSONBIN_MASTER_KEY`, `MY_BIN_SESSION_SECRET`, `MY_BIN_PASSWORD_PEPPER`

Do not change these settings just to troubleshoot. Do not expose their values.
