# My Bin — public multi-user storage service

This version changes My Bin from a single-admin dashboard into a public multi-user service.

- Anyone can open the site and create a private Bin account.
- Each account receives a unique `MB-...` Bin ID and chooses its own password.
- Users sign in with their Bin ID + password.
- Each account has a separate private JSONBin catalogue. API requests are authorized using a signed, HttpOnly session cookie.
- File bytes, manifests, and share records are stored as private JSONBin records. File contents are Base64 data split into 54 KiB binary chunks.
- Cloudflare D1 stores only account authentication metadata, the account-to-catalogue pointer, and request-throttling counters. It does not store uploaded file contents.
- Firebase and Firebase RTDB are not used.
- File sharing uses random, unpassworded, revocable links. The recipient does not need an account.

## 1. Replace the old project files

Replace the contents of the `my-bin` GitHub repository with all files in this folder, keeping the folder structure. In particular, do not omit:

- `functions/api/[[path]].js`
- `migrations/0001_accounts.sql`
- `share.html` and `share.js`
- `_headers`

Keep the Cloudflare Pages project connected to the repository. For this static HTML/CSS/JavaScript project, set the build command to blank and the build output directory to `.` (repository root). Cloudflare Pages Functions are discovered from the root `functions/` directory.

## 2. Create the Cloudflare D1 account database

D1 is used only for account records and basic anti-abuse rate limiting. It is not Firebase RTDB, and it does not contain users' uploaded files.

1. Open Cloudflare Dashboard → Workers & Pages → D1 SQL Database.
2. Create a database named `my-bin-accounts`.
3. Open the database's SQL Console.
4. Copy and run the complete SQL from `migrations/0001_accounts.sql` in this repository.
5. Open Workers & Pages → your `my-bin` Pages project → Settings → Bindings.
6. Choose **Add** → **D1 database**.
7. Set the variable name to exactly `DB` and select `my-bin-accounts`.
8. Save the binding and redeploy the Pages project. The binding is not available to Functions until it has been deployed.

Cloudflare's current Pages instructions use Settings → Bindings → Add → D1 database bindings, with the binding name available to the Function through `env`. See: https://developers.cloudflare.com/d1/best-practices/use-d1-from-pages/

## 3. Configure JSONBin and security secrets

First, rotate/revoke the old JSONBin Master Key and Access Key that were exposed in the original public `app.js`. Do not reuse those exposed credentials.

Create a replacement JSONBin API key with permission to create, read, update, and delete private Bins. Then open Cloudflare → Workers & Pages → `my-bin` → Settings → Variables and Secrets. Add these secrets in the **Production** environment:

| Name | Type | Purpose |
|---|---|---|
| `JSONBIN_MASTER_KEY` | Secret | Server-side JSONBin API Master Key |
| `JSONBIN_ACCESS_KEY` | Secret, optional | JSONBin Access Key if you use one with the required Bins permissions |
| `MY_BIN_SESSION_SECRET` | Secret | Signs session cookies; at least 32 characters |
| `MY_BIN_PASSWORD_PEPPER` | Secret | Extra secret mixed into password hashing; at least 32 characters |

Generate two independent secrets in PowerShell:

```powershell
function New-MyBinSecret {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  [Convert]::ToBase64String($bytes)
}
New-MyBinSecret
New-MyBinSecret
```

Use the first output for `MY_BIN_SESSION_SECRET` and the second for `MY_BIN_PASSWORD_PEPPER`. Save both in a secure password manager. **Do not change or lose `MY_BIN_PASSWORD_PEPPER` after people create accounts:** password verification depends on it. Changing the session secret only signs everyone out; changing the password pepper prevents existing users from signing in.

Add these ordinary Variables (not secrets):

| Name | Value | Meaning |
|---|---:|---|
| `MY_BIN_ALLOW_SIGNUPS` | `true` | Allows people to create accounts. Set to `false` to pause new registrations. |
| `MY_BIN_MAX_FILE_MB` | `5` | Per-account maximum for one file, in MiB. |
| `MY_BIN_MAX_TOTAL_MB` | `25` | Maximum total stored bytes in one user's Bin, in MiB. |

Do not configure `MY_BIN_ADMIN_PASSWORD` or `MY_BIN_INDEX_ID`; those belong to the previous single-admin version and are no longer used.

## 4. How account creation and sign-in work

1. A visitor chooses **Create a Bin** and creates a password of 12–128 characters.
2. My Bin generates a random Bin ID such as `MB-0123456789ABCDEF0123`.
3. The visitor must save that Bin ID and password. The Bin ID is shown once after registration and is also visible inside the signed-in dashboard.
4. To return, the user enters the Bin ID and password.
5. The backend validates a PBKDF2-HMAC-SHA-256 password hash (600,000 iterations) using a unique salt and the server-side pepper. Plaintext passwords are not stored.
6. A signed 12-hour HttpOnly, Secure, SameSite=Strict cookie provides access to that user's own catalogue.

There is no email address, email verification, password reset, or administrator password shared by everyone. If someone loses both their Bin ID and password, they cannot recover the account through this version. Users should save both somewhere safe.

Account creation and sign-in have D1-backed rate limits: up to 3 account creations per IP per hour, 12 sign-in attempts per IP per 15 minutes, and 6 attempts per Bin ID/IP pair per 15 minutes. Chunk uploads are limited to 500 requests per IP per hour and 600 per Bin ID/IP per hour. Private downloads are limited to 40 per Bin ID/IP per hour, and public share downloads to 40 per owner/IP per hour. These are service-wide safeguards, not storage entitlements.

## 5. File format and JSONBin layout

When a file is uploaded:

1. The browser reads the file and divides its binary data into 54 KiB pieces.
2. Each piece is Base64-encoded and sent to the Cloudflare Function.
3. Each piece is saved as its own private JSONBin record, for example:

```json
{
  "type": "my-bin-chunk",
  "version": 1,
  "ownerId": "MB-0123456789ABCDEF0123",
  "fileId": "file-uuid",
  "index": 0,
  "data": "BASE64_CHUNK_CONTENT"
}
```

4. A separate private JSONBin manifest stores the original filename, MIME type, size, Data URL prefix, and ordered chunk Bin IDs.
5. The user's private catalogue stores the manifest pointer and basic file metadata.
6. During preview or download, the backend reads the manifest and chunks in order and streams the original binary file back. The `data:<mime>;base64,` prefix in the manifest plus the Base64 chunks reconstructs the original Data URL.

Each account has a different catalogue Bin ID. The signed session selects that ID on the server; a browser cannot choose another account's catalogue by changing a request parameter.

## 6. Large-file plan and real provider limits

My Bin's application defaults are intentionally conservative for a public service using JSON records:

- **5 MiB maximum per file**.
- **25 MiB maximum total per account**.
- **54 KiB binary chunks**; each becomes roughly 72 KiB of Base64 before the small JSON wrapper.
- A 5 MiB file uses about **95 chunk records**, plus one manifest and a catalogue update.
- A full 25 MiB account consumes roughly **475 chunk records**, plus manifests and catalogue operations.

The chunk size is below JSONBin's documented 100 KB JSON record limit on its Free plan. JSONBin currently advertises 10,000 API requests and 10,000 JSON files for a Free account; its support/pricing material says request credits are one-time and do not automatically refill. Each uploaded chunk consumes a JSONBin create request. Each full download or share download reads the manifest and every chunk again. A 5 MiB file therefore uses roughly 95 JSONBin create requests to store its chunks and roughly 96 read requests per full download, before other API calls.

Sources checked for the provider limits:

- https://jsonbin.io/pricing/
- https://jsonbin.io/api-reference/bins/create
- https://jsonbin.io/support/

**Important:** the 5 MiB/25 MiB limits are per account, but all users share the JSONBin API key, record allowance, and request allowance. They are not separate JSONBin quotas per visitor. With 10,000 records, only around 100 maximum-size 5 MiB files could fit before counting other records (or roughly 20 accounts each filling the full 25 MiB account allowance); repeated downloads can exhaust the request allowance much sooner. JSONBin Free is suitable for a small test/early-access service, not an unlimited public cloud drive.

Before opening My Bin to a large audience, check your current JSONBin plan and remaining requests. For a genuinely large public storage service, the next scale-up should move file chunks to object storage (such as Cloudflare R2) while keeping JSON metadata/manifests and the same My Bin account system. That would be a deliberate storage-backend change; this build keeps file data in JSONBin as requested.

You may adjust the two size variables, but raising them does not increase JSONBin quotas. Avoid raising them until you have checked the plan, record allowance, request balance, and expected download traffic.

## 7. Password-free secure sharing

A user can create a share link for a file and choose 24 hours, 7 days, 30 days, or no automatic expiry.

- The random secret part contains 256 bits of entropy.
- The stored JSONBin catalogue keeps only a SHA-256 hash of the random token.
- The account ID in the URL is a lookup hint, not an authentication credential.
- Anyone who has the complete URL can access that one shared file without signing in or entering a password.
- The owner can revoke the link. Deleting the file also removes its share records.
- Other files in the owner's Bin remain private.

Treat a share link like a bearer key: do not post it publicly unless public access is intended.

## 8. Privacy and security limits

- File records are private JSONBin records; API keys remain in Cloudflare secrets, never in browser JavaScript.
- Passwords are salted and slow-hashed; D1 stores only the resulting hash, salt, account ID, and catalogue pointer.
- The service enforces per-account file isolation and signed sessions.
- File bytes are **not end-to-end encrypted** in this version. My Bin's operator, Cloudflare runtime, and storage provider can technically access stored file content. Do not upload highly sensitive files unless you add client-side encryption in a future version.
- Anyone with a share URL can access the shared file until it expires or is revoked.
- Maintain backups of important files. JSONBin is the live backend, not a separate backup.

## 9. Moving old JSONBin records

The public multi-user build intentionally does not expose a server endpoint that reads arbitrary Bin IDs with the site's Master Key. Such an endpoint would allow one signed-in user to try another person's private Bin ID. To move an old JSONBin record, export/download its JSON from your own JSONBin account and upload that `.json` file into your new My Bin account. The upload path stores it using the new chunked format.

## 10. First deployment checklist

- [ ] Replace the repo contents with this project, preserving `functions/` and `migrations/`.
- [ ] Create the `my-bin-accounts` D1 database.
- [ ] Run `migrations/0001_accounts.sql` in its SQL Console.
- [ ] Bind the D1 database to the Pages project with variable name `DB`.
- [ ] Add the JSONBin and My Bin secrets.
- [ ] Add `MY_BIN_ALLOW_SIGNUPS=true`, `MY_BIN_MAX_FILE_MB=5`, and `MY_BIN_MAX_TOTAL_MB=25` as variables.
- [ ] Redeploy the Pages project.
- [ ] Open the site, create a test Bin, and save its Bin ID/password.
- [ ] Create a second test Bin and verify it cannot see the first Bin's files.
- [ ] Upload a small file, download it, create a password-free share link, test it in a private/incognito window, and revoke it.
- [ ] Only after those tests, share the site with other people.
