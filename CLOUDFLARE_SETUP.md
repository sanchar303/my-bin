# My Bin

This version supports files up to 500 MiB. D1 stores account information, JSONBin stores each account's catalogue and file manifests, and Cloudflare R2 stores the actual file bytes as private 32 MiB binary parts. Firebase and RTDB are not used.

## What changed

- Up to **500 MiB per file**.
- Up to **2 GiB per account** by default.
- **8 GiB shared service cap** by default, leaving room below R2's 10 GB-month free storage allowance.
- Files are sent in 32 MiB parts, so no single browser-to-Worker upload request approaches Cloudflare's 100 MB Free/Pro request-body limit.
- R2 stores the file bytes in binary. JSONBin stores the account catalogue and small file manifest. This avoids JSONBin's 100 KB record size limit and high request usage for large files.
- Old files stored as JSONBin Base64 chunks remain readable and can still be deleted.
- The page title is exactly `My Bin`; the existing `favicon.png` is used for the brand image.

## Password hashing compatibility

The Pages Function uses PBKDF2-HMAC-SHA-256 with 100,000 iterations, the current Cloudflare Workers production ceiling. Registration and login use the same value. The former 600,000-iteration value caused Cloudflare production to reject password derivation before account creation.

## 1. Keep your existing settings

Do not remove or rename the settings already added:

**D1 binding**

- Binding name: `DB`
- Database: `my-bin-accounts`

**Secrets**

- `JSONBIN_MASTER_KEY`
- `MY_BIN_SESSION_SECRET`
- `MY_BIN_PASSWORD_PEPPER`

The optional `JSONBIN_ACCESS_KEY` is not required unless your JSONBin account specifically needs it. Do not send any secret values to anyone.

## 2. Create the R2 bucket

1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Open **R2 Object Storage** from the left menu. If Cloudflare asks you to enable R2 or set up billing, follow the dashboard prompt and review the billing details before continuing.
3. Click **Create bucket**.
4. Enter this exact bucket name: `my-bin-files`.
5. Choose the **Standard** storage class and create it.

Use this bucket only for My Bin files.

## 3. Connect the bucket to the Pages project

1. Open **Workers & Pages** → **my-bin**.
2. Open **Settings** → **Bindings**.
3. Click **Add** and choose **R2 bucket**.
4. Set the variable/binding name to exactly `FILES`.
5. Select the bucket `my-bin-files`.
6. Save the binding.
7. Trigger a new Production deployment.

Keep the existing `DB` D1 binding. You should now see both `DB` and `FILES` in the bindings list.

## 4. Set the file limits

Open **Settings** → **Variables and Secrets** → **Production**. Add or update these as ordinary text variables (Encrypt OFF):

| Name | Value |
|---|---:|
| `MY_BIN_ALLOW_SIGNUPS` | `true` |
| `MY_BIN_MAX_FILE_MB` | `500` |
| `MY_BIN_MAX_TOTAL_MB` | `2048` |

`MY_BIN_SERVICE_MAX_GB` is optional. It defaults to `8`, which is the total storage limit shared by all My Bin accounts. Do not raise this above 10 unless you have checked R2 billing and intentionally want storage beyond the current free allowance.

If the three variables already exist, edit their values rather than creating duplicates.

## 5. Deploy and test

1. Push all files in this project to the root of the GitHub `my-bin` repository. Keep `functions/api/[[path]].js` at exactly that path.
2. Wait for the new Cloudflare Pages Production deployment to succeed.
3. Open `https://my-bin.pages.dev/` and sign in.
4. Upload a small image first, then test a larger video.
5. Confirm the file previews/downloads and that a password-free share link works.

No SQL needs to be pasted into the D1 console. My Bin automatically creates the `accounts`, `auth_rate_limits`, `upload_sessions`, and `account_usage` tables on its first API request.

## Storage and limits

Cloudflare R2's current Standard free tier includes 10 GB-month of storage, 1 million Class A operations, 10 million Class B operations, and free Internet egress. My Bin's default shared service cap is 8 GiB to leave a buffer below the free storage allowance. Cloudflare can charge for usage above the free tier; review R2 billing before increasing the cap.

Cloudflare documents a 100 MB maximum incoming request body for Free and Pro zones. My Bin sends files as 32 MiB parts, so a 500 MiB file uses 16 upload requests rather than one 500 MiB request. R2 stores each part as raw binary. The JSONBin manifest records the part order and file metadata.

The app's 500 MiB per-file and 2 GiB per-account limits can be changed through the variables above, but the 8 GiB shared cap prevents all users together from exceeding the initial service budget. The storage quota is shared across all user accounts.

## Existing files

Files made with the earlier JSONBin-chunk version are still supported. New uploads use R2. Deleting an older file also removes its old JSONBin chunk records when those records are accessible.

## Security

- Each account has a separate private JSONBin catalogue.
- The Worker checks account ownership before accessing R2 objects.
- R2 objects are not public and are never exposed through a public bucket URL.
- Share links are random bearer links without passwords. Anyone with the link can access that file until it expires or is revoked.
- Files are not end-to-end encrypted. The service operator and storage provider can technically access stored bytes.
