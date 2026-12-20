# My Bin — public multi-user storage service

This version lets anyone create their own private Bin account. Each user gets a unique My Bin ID and chooses their own password. Actual file contents remain private JSONBin records, divided into 54 KiB binary chunks and described by JSON manifests. Firebase and Firebase RTDB are not used.

## 1. Deploy the project files

Replace the contents of your `my-bin` GitHub repository with all files in this folder, keeping the `functions/` folder at the repository root. In Cloudflare Pages, use a blank build command and `.` as the build output directory. The project must include `functions/api/[[path]].js`, `index.html`, `app.js`, `style.css`, `share.html`, `share.js`, and `_headers`.

## 2. Create an empty D1 database — no SQL required

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Open **Workers & Pages** → **D1 SQL Database** (or **D1** from the left menu).
3. Choose **Create database**.
4. Name it exactly `my-bin-accounts` and create it.
5. Do not open the SQL Console and do not paste or run any SQL. My Bin now creates its required account tables automatically on its first backend request using individual D1 prepared statements. No SQL console or manual migration is required.

## 3. Connect the database to your Pages project

1. Open **Workers & Pages** → **my-bin**.
2. Open **Settings** → **Bindings**.
3. Choose **Add** → **D1 database**.
4. Set the Variable name / Binding name to exactly `DB`.
5. Select the database `my-bin-accounts`.
6. Save the binding and trigger a new deployment (open Deployments and choose Retry deployment, or push a small GitHub commit).

The binding is not available to the Functions until a deployment includes it. This is the only database setup required; no SQL work is needed.

## 4. Add secrets and variables

Open **Workers & Pages** → **my-bin** → **Settings** → **Variables and Secrets**. Add them under the **Production** environment.

### Secrets

| Name | Type | Value |
|---|---|---|
| `JSONBIN_MASTER_KEY` | Secret | Your replacement JSONBin Master Key |
| `MY_BIN_SESSION_SECRET` | Secret | A new random secret, at least 32 characters |
| `MY_BIN_PASSWORD_PEPPER` | Secret | A different new random secret, at least 32 characters |
| `JSONBIN_ACCESS_KEY` | Secret | Optional; only if your JSONBin setup requires it |

Generate two independent values in Windows PowerShell:

```powershell
$bytes = New-Object byte[] 48
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
[Convert]::ToBase64String($bytes)
```

Run those three lines twice, separately. Use one output for `MY_BIN_SESSION_SECRET` and the other for `MY_BIN_PASSWORD_PEPPER`. Save both safely. Do not share them in chat. Do not change the password pepper after users have created accounts, or their passwords will no longer verify.

Rotate the old JSONBin keys from the previous public `app.js`; do not reuse keys that were exposed in browser code.

### Ordinary variables

| Name | Value |
|---|---|
| `MY_BIN_ALLOW_SIGNUPS` | `true` |
| `MY_BIN_MAX_FILE_MB` | `5` |
| `MY_BIN_MAX_TOTAL_MB` | `25` |

These limits are application caps, not extra JSONBin quota. Increasing them does not increase provider capacity.

## 5. First test

After saving the binding, secrets, and variables, deploy again. Visit the site and create one test Bin. The first API request automatically creates the D1 tables. Save the generated Bin ID and password. Then create a second test account and confirm its file list is separate.

Test a small upload and download, then create a password-free share link and open it in a private/incognito browser window. Revoke the link afterwards.

## Account and security model

- Users register with a password of 12–128 characters and receive a unique `MB-...` account ID.
- Users sign in with their account ID and password. There is no email recovery; users must save both credentials.
- Passwords are salted and PBKDF2-HMAC-SHA-256 hashed (600,000 iterations); plaintext passwords are not stored.
- A signed 12-hour HttpOnly, Secure, SameSite=Strict session cookie protects private operations.
- D1 contains account authentication metadata and request-throttling counters only. File bytes and manifests stay in private JSONBin records.
- File shares use random password-free links. Anyone with a complete link can access that one file until the link expires or is revoked.
- Files are not end-to-end encrypted in this version. Do not upload highly sensitive files without a separate client-side encryption layer.

## Large-file limits and JSONBin quotas

Defaults are 5 MiB per file and 25 MiB per account. Binary chunks are 54 KiB, producing roughly 72 KiB of Base64 before the JSON wrapper; a maximum-size file uses about 95 chunk records plus its manifest and catalogue update. Each chunk upload is an API create request, and each full download reads every chunk again.

JSONBin Free has documented limits on record size, number of records, and API requests. All My Bin users share the JSONBin account's quotas, so this is for small-scale testing/early use, not unlimited public storage. Check your current JSONBin plan and request balance before inviting many users. For genuinely large-scale storage, migrate file chunks to object storage such as Cloudflare R2 while keeping account authentication and JSON manifests.
