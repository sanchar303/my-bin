const JSONBIN_BASE = 'https://api.jsonbin.io/v3';
const CHUNK_BYTES = 32 * 1024 * 1024; // 32 MiB binary parts stay below Cloudflare's 100 MB request-body limit.
const MAX_INDEX_BYTES = 82 * 1024;
const SESSION_COOKIE = 'mybin_session';
// Cloudflare Workers production currently rejects PBKDF2 derivations above 100,000 iterations.
// Keep registration and login on the same supported count.
const PBKDF2_ITERATIONS = 100_000;
const encoder = new TextEncoder();
const initializedDatabases = new WeakMap();

// Create the small account/rate-limit schema automatically on first use.
// Use individual prepared statements rather than multi-statement exec() so
// initialization works consistently in Pages Functions D1 bindings.
async function ensureDatabaseSchema(env) {
  if (!env.DB || typeof env.DB.prepare !== 'function') {
    throw new HttpError(503, 'The My Bin D1 database is not connected correctly. Check the DB binding in Cloudflare Pages.', 'database_unavailable');
  }

  let setup = initializedDatabases.get(env.DB);
  if (!setup) {
    setup = (async () => {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS accounts (
          account_id TEXT PRIMARY KEY,
          password_salt TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          index_id TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        )
      `).run();

      await env.DB.prepare(`
        CREATE INDEX IF NOT EXISTS idx_accounts_created_at ON accounts(created_at)
      `).run();

      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS auth_rate_limits (
          bucket_key TEXT PRIMARY KEY,
          window_started INTEGER NOT NULL,
          request_count INTEGER NOT NULL
        )
      `).run();

      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS upload_sessions (
          upload_id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size INTEGER NOT NULL,
          chunk_count INTEGER NOT NULL,
          created_at TEXT NOT NULL
        )
      `).run();

      await env.DB.prepare(`
        CREATE INDEX IF NOT EXISTS idx_upload_sessions_account ON upload_sessions(account_id)
      `).run();

      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS account_usage (
          account_id TEXT PRIMARY KEY,
          used_bytes INTEGER NOT NULL DEFAULT 0
        )
      `).run();
    })();
    initializedDatabases.set(env.DB, setup);
  }

  try {
    await setup;
  } catch (error) {
    initializedDatabases.delete(env.DB);
    // The detailed exception is available in Cloudflare Pages Function logs.
    console.error('[My Bin] D1 automatic schema initialization failed:', error);
    throw new HttpError(503, 'My Bin could not prepare its account database. The DB binding is present, but Cloudflare rejected a database setup query. Check the latest Pages Function logs.', 'database_setup_failed');
  }
}

class HttpError extends Error {
  constructor(status, message, code = 'request_failed') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  }
});

function numberSetting(value, fallback, min, max) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function limits(env, usedBytes = 0, serviceUsedBytes = 0) {
  return {
    chunkBytes: CHUNK_BYTES,
    // R2 stores the file bytes. These defaults allow large video and image uploads.
    maxFileBytes: numberSetting(env.MY_BIN_MAX_FILE_MB, 500, 1, 500) * 1024 * 1024,
    maxTotalBytes: numberSetting(env.MY_BIN_MAX_TOTAL_MB, 2048, 1, 8192) * 1024 * 1024,
    serviceMaxBytes: numberSetting(env.MY_BIN_SERVICE_MAX_GB, 8, 1, 1024) * 1024 * 1024 * 1024,
    usedBytes,
    serviceUsedBytes
  };
}

function assertFileStorage(env) {
  if (!env.FILES || typeof env.FILES.put !== 'function' || typeof env.FILES.get !== 'function' || typeof env.FILES.head !== 'function' || typeof env.FILES.delete !== 'function') {
    throw new HttpError(503, 'File storage is not connected. Add the R2 bucket binding named FILES in Cloudflare Pages.', 'r2_unavailable');
  }
}

function objectKey(accountId, fileId, index) {
  return `users/${accountId}/${fileId}/${String(index).padStart(6, '0')}`;
}

async function cleanupOneExpiredUpload(env) {
  if (!env.FILES || typeof env.FILES.delete !== 'function') return;
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const expired = await env.DB.prepare('SELECT upload_id, account_id, chunk_count FROM upload_sessions WHERE created_at < ?1 ORDER BY created_at LIMIT 1').bind(cutoff).first();
  if (!expired) return;
  const keys = Array.from({ length: Number(expired.chunk_count) }, (_, index) => objectKey(expired.account_id, expired.upload_id, index));
  if (keys.length) await env.FILES.delete(keys);
  await env.DB.prepare('DELETE FROM upload_sessions WHERE upload_id = ?1').bind(expired.upload_id).run();
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}

async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function constantTimeEqual(a, b) {
  const left = encoder.encode(String(a));
  const right = encoder.encode(String(b));
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

function getCookie(request, name) {
  const cookie = request.headers.get('Cookie') || '';
  const part = cookie.split(';').map(item => item.trim()).find(item => item.startsWith(`${name}=`));
  return part ? part.slice(name.length + 1) : '';
}

function assertAuthConfig(env) {
  if (!env.DB) throw new HttpError(503, 'The My Bin account database is not connected yet. Please try again later.', 'database_unavailable');
  if (!env.MY_BIN_SESSION_SECRET || env.MY_BIN_SESSION_SECRET.length < 32) throw new HttpError(503, 'MY_BIN_SESSION_SECRET must be configured as a secret of at least 32 characters.', 'missing_session_secret');
  if (!env.MY_BIN_PASSWORD_PEPPER || env.MY_BIN_PASSWORD_PEPPER.length < 32) throw new HttpError(503, 'MY_BIN_PASSWORD_PEPPER must be configured as a secret of at least 32 characters.', 'missing_password_pepper');
}

async function createSession(secret, account) {
  const payload = {
    uid: account.account_id,
    idx: account.index_id,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    nonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
  };
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = bytesToBase64Url(await hmac(body, secret));
  return `${body}.${signature}`;
}

async function validSession(request, env) {
  if (!env.MY_BIN_SESSION_SECRET || env.MY_BIN_SESSION_SECRET.length < 32) return null;
  const token = getCookie(request, SESSION_COOKIE);
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  try {
    const expected = bytesToBase64Url(await hmac(body, env.MY_BIN_SESSION_SECRET));
    if (!constantTimeEqual(signature, expected)) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(body)));
    if (Number(payload.exp) <= Math.floor(Date.now() / 1000)) return null;
    if (!/^MB-[A-F0-9]{20}$/.test(payload.uid || '') || !/^[A-Za-z0-9_-]{8,100}$/.test(payload.idx || '')) return null;
    return payload;
  } catch {
    return null;
  }
}

async function requireAuth(request, env) {
  assertAuthConfig(env);
  const session = await validSession(request, env);
  if (!session) throw new HttpError(401, 'Your session has expired. Please sign in again.', 'unauthorized');
  return session;
}

function assertCredentials(env) {
  if (!env.JSONBIN_MASTER_KEY) throw new HttpError(503, 'JSONBIN_MASTER_KEY is missing from Cloudflare secrets.', 'missing_jsonbin_key');
}

function jsonBinHeaders(env, extra = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Master-Key': env.JSONBIN_MASTER_KEY, ...extra };
  if (env.JSONBIN_ACCESS_KEY) headers['X-Access-Key'] = env.JSONBIN_ACCESS_KEY;
  return headers;
}

async function jsonBinRequest(env, path, options = {}) {
  assertCredentials(env);
  const response = await fetch(`${JSONBIN_BASE}${path}`, {
    method: options.method || 'GET',
    headers: jsonBinHeaders(env, options.headers || {}),
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const raw = await response.text();
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { message: raw.slice(0, 500) }; }
  if (!response.ok) {
    const message = parsed?.message || parsed?.error || `JSONBin returned HTTP ${response.status}`;
    const status = response.status === 401 || response.status === 403 ? 502 : response.status === 413 ? 413 : 502;
    throw new HttpError(status, `JSONBin: ${message}`, 'jsonbin_error');
  }
  return parsed;
}

async function readBin(env, id) {
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(String(id || ''))) throw new HttpError(400, 'Invalid Bin ID.', 'invalid_bin_id');
  return jsonBinRequest(env, `/b/${encodeURIComponent(id)}?meta=false`);
}

async function createBin(env, value, name) {
  const result = await jsonBinRequest(env, '/b', {
    method: 'POST',
    headers: { 'X-Bin-Private': 'true', 'X-Bin-Versioning': 'false', 'X-Bin-Name': String(name || 'My Bin record').slice(0, 64) },
    body: value
  });
  const id = result?.metadata?.id || result?.id;
  if (!id) throw new HttpError(502, 'JSONBin created a record but did not return its ID.', 'jsonbin_missing_id');
  return id;
}

async function updateBin(env, id, value) {
  return jsonBinRequest(env, `/b/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'X-Bin-Versioning': 'false' }, body: value });
}

async function deleteBin(env, id) {
  return jsonBinRequest(env, `/b/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
}


async function enforceRateLimit(env, request, scope, subject, maxAttempts, windowSeconds) {
  if (!env.DB) throw new HttpError(503, 'My Bin account database is unavailable.', 'database_unavailable');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown-client';
  const keyMaterial = `${scope}\0${subject || ip}\0${ip}`;
  const bucketKey = bytesToBase64Url(await hmac(keyMaterial, env.MY_BIN_SESSION_SECRET));
  const now = Math.floor(Date.now() / 1000);
  if (crypto.getRandomValues(new Uint8Array(1))[0] < 4) {
    await env.DB.prepare('DELETE FROM auth_rate_limits WHERE window_started < ?1').bind(now - 7 * 86400).run();
  }
  await env.DB.prepare(`
    INSERT INTO auth_rate_limits (bucket_key, window_started, request_count)
    VALUES (?1, ?2, 1)
    ON CONFLICT(bucket_key) DO UPDATE SET
      request_count = CASE WHEN auth_rate_limits.window_started <= ?2 - ?3 THEN 1 ELSE auth_rate_limits.request_count + 1 END,
      window_started = CASE WHEN auth_rate_limits.window_started <= ?2 - ?3 THEN ?2 ELSE auth_rate_limits.window_started END
  `).bind(bucketKey, now, windowSeconds).run();
  const row = await env.DB.prepare('SELECT window_started, request_count FROM auth_rate_limits WHERE bucket_key = ?1').bind(bucketKey).first();
  if (Number(row?.request_count || 0) > maxAttempts) {
    const retrySeconds = Math.max(1, Number(row.window_started) + windowSeconds - now);
    throw new HttpError(429, `Too many attempts. Please try again in about ${Math.ceil(retrySeconds / 60)} minute(s).`, 'rate_limited');
  }
}

async function getAccountById(env, accountId) {
  if (!env.DB) throw new HttpError(503, 'My Bin account database is unavailable.', 'database_unavailable');
  if (!/^MB-[A-F0-9]{20}$/.test(String(accountId || ''))) return null;
  return env.DB.prepare('SELECT account_id, password_salt, password_hash, index_id, created_at FROM accounts WHERE account_id = ?1').bind(accountId).first();
}

function generateAccountId() {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `MB-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

async function derivePasswordHash(password, salt, pepper) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(`${password}\0${pepper}`), 'PBKDF2', false, ['deriveBits']);
  const saltBytes = base64UrlToBytes(salt);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: PBKDF2_ITERATIONS }, material, 256);
  return bytesToBase64Url(new Uint8Array(bits));
}

async function getIndex(env, session) {
  if (!session?.idx || !session?.uid) throw new HttpError(401, 'Please sign in again.', 'unauthorized');
  const index = await readBin(env, session.idx);
  if (!index || index.type !== 'my-bin-index' || index.version !== 2 || index.ownerId !== session.uid || !Array.isArray(index.files) || !Array.isArray(index.shares)) {
    throw new HttpError(500, 'Your private catalogue is missing, invalid or does not belong to this Bin account.', 'invalid_index');
  }
  return index;
}

async function saveIndex(env, session, index) {
  index.updatedAt = new Date().toISOString();
  const bytes = encoder.encode(JSON.stringify(index)).length;
  if (bytes > MAX_INDEX_BYTES) throw new HttpError(413, 'Your catalogue is nearly full. Remove old files or share records before adding more.', 'index_full');
  await updateBin(env, session.idx, index);
}

async function readRequestJson(request) {
  try { return await request.json(); }
  catch { throw new HttpError(400, 'The request body must be valid JSON.', 'invalid_json'); }
}

function safeName(value) {
  const name = String(value || 'untitled').replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim().slice(0, 180);
  return name || 'untitled';
}

function safeMime(value) {
  const mime = String(value || 'application/octet-stream').toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : 'application/octet-stream';
}

function safeInlineMime(mime) {
  return /^(image\/(jpeg|png|gif|webp|avif)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|wav|webm))$/.test(mime);
}

function filenameHeaders(name) {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_').slice(0, 150) || 'download';
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function indexUsedBytes(index) {
  return index.files.reduce((sum, file) => sum + Math.max(0, Number(file.size) || 0), 0);
}

function parseSingleRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return { invalid: true };
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

async function serveManifestContent(env, file, inline, request) {
  const manifest = await readBin(env, file.manifestId);
  if (!manifest || manifest.type !== 'my-bin-file' || manifest.fileId !== file.id || (file.ownerId && manifest.ownerId !== file.ownerId)) {
    throw new HttpError(502, 'The file manifest is missing or invalid.', 'manifest_missing');
  }
  const mime = safeMime(file.mimeType);
  const canInline = inline && safeInlineMime(mime);
  const contentType = canInline ? mime : (safeInlineMime(mime) ? mime : 'application/octet-stream');
  const disposition = canInline ? 'inline' : 'attachment';
  const size = Number(file.size);

  // New files are stored as binary R2 objects. Keep support for older JSONBin chunk files.
  if (manifest.storage === 'r2' && Array.isArray(manifest.objectKeys)) {
    assertFileStorage(env);
    const chunkBytes = Number(manifest.chunkBytes) || CHUNK_BYTES;
    const expectedCount = Math.ceil(size / chunkBytes);
    if (manifest.objectKeys.length !== expectedCount) throw new HttpError(502, 'The file has an unexpected number of stored parts.', 'manifest_mismatch');
    for (let i = 0; i < manifest.objectKeys.length; i++) {
      if (manifest.objectKeys[i] !== objectKey(manifest.ownerId, manifest.fileId, i)) throw new HttpError(502, 'The file manifest contains an invalid storage path.', 'manifest_mismatch');
    }

    const range = parseSingleRange(request?.headers.get('Range') || '', size);
    if (range?.invalid) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' } });
    const start = range ? range.start : 0;
    const end = range ? range.end : Math.max(0, size - 1);
    const firstPart = size === 0 ? 0 : Math.floor(start / chunkBytes);
    const lastPart = size === 0 ? -1 : Math.floor(end / chunkBytes);
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (let index = firstPart; index <= lastPart; index++) {
            const partStart = index * chunkBytes;
            const localStart = Math.max(0, start - partStart);
            const partLength = Math.min(chunkBytes - localStart, size - partStart - localStart, end - (partStart + localStart) + 1);
            const key = manifest.objectKeys[index];
            const object = await env.FILES.get(key, range ? { range: { offset: localStart, length: partLength } } : undefined);
            if (!object || object.customMetadata?.ownerId !== manifest.ownerId || object.customMetadata?.fileId !== manifest.fileId || Number(object.customMetadata?.partIndex) !== index) {
              throw new Error(`Stored part ${index + 1} is missing or invalid.`);
            }
            const reader = object.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      }
    });
    const headers = {
      'Content-Type': contentType,
      'Content-Length': String(size === 0 ? 0 : end - start + 1),
      'Content-Disposition': `${disposition}; ${filenameHeaders(safeName(file.name))}`,
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Accept-Ranges': 'bytes'
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(stream, { status: range ? 206 : 200, headers });
  }

  if (!Array.isArray(manifest.chunkIds) || manifest.chunkIds.length !== Number(file.chunkCount)) {
    throw new HttpError(502, 'The file manifest is missing or invalid.', 'manifest_missing');
  }
  const stream = new ReadableStream({
    async start(controller) {
      let emitted = 0;
      try {
        for (let index = 0; index < manifest.chunkIds.length; index++) {
          const record = await readBin(env, manifest.chunkIds[index]);
          if (!record || record.type !== 'my-bin-chunk' || (manifest.ownerId && record.ownerId !== manifest.ownerId) || record.fileId !== file.id || record.index !== index || typeof record.data !== 'string') {
            throw new Error(`Chunk ${index + 1} is missing or invalid.`);
          }
          const decoded = atob(record.data);
          const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
          emitted += bytes.byteLength;
          controller.enqueue(bytes);
        }
        if (emitted !== size) throw new Error('The reconstructed file size did not match its manifest.');
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    }
  });
  return new Response(stream, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(size),
      'Content-Disposition': `${disposition}; ${filenameHeaders(safeName(file.name))}`,
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Accept-Ranges': 'none'
    }
  });
}

async function shareContext(env, token) {
  const match = String(token || '').match(/^(MB-[A-F0-9]{20})\.([a-f0-9]{64})$/i);
  if (!match) throw new HttpError(404, 'This share link is invalid or no longer available.', 'share_not_found');
  const account = await getAccountById(env, match[1].toUpperCase());
  if (!account) throw new HttpError(404, 'This share link is invalid or no longer available.', 'share_not_found');
  const session = { uid: account.account_id, idx: account.index_id };
  const index = await getIndex(env, session);
  const tokenHash = bytesToBase64Url(await sha256(match[2].toLowerCase()));
  const share = index.shares.find(item => item.tokenHash === tokenHash);
  if (!share || (share.expiresAt && Date.parse(share.expiresAt) <= Date.now())) throw new HttpError(404, 'This share link is invalid, expired or revoked.', 'share_not_found');
  const file = index.files.find(item => item.id === share.fileId);
  if (!file) throw new HttpError(404, 'The shared file is no longer available.', 'share_not_found');
  return { share, file };
}

function cookieFor(value, maxAge = 43200) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  if (mutating) {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-origin requests are not allowed.', 'origin_denied');
  }

  // These public authentication endpoints must be reached with POST.
  // Return a method error for address-bar GET requests instead of falling
  // through to the authenticated API routes and reporting a misleading 401.
  if (path === '/api/register' && method !== 'POST') {
    throw new HttpError(405, 'The registration endpoint accepts POST requests only. Submit the registration form on the My Bin website.', 'method_not_allowed');
  }
  if (path === '/api/login' && method !== 'POST') {
    throw new HttpError(405, 'The login endpoint accepts POST requests only.', 'method_not_allowed');
  }

  if (path === '/api/session' && method === 'GET') {
    let needsSetup = !env.DB || !env.FILES;
    if (env.DB) {
      try { await env.DB.prepare('SELECT account_id FROM accounts LIMIT 1').first(); }
      catch { needsSetup = true; }
    }
    const authenticated = needsSetup ? null : await validSession(request, env);
    if (!authenticated) return json({ authenticated: false, needsSetup });
    const index = await getIndex(env, authenticated);
    return json({
      authenticated: true,
      accountId: authenticated.uid,
      limits: limits(env, indexUsedBytes(index))
    });
  }

  if (path === '/api/register' && method === 'POST') {
    let stage = 'configuration';
    try {
      assertAuthConfig(env);
      assertFileStorage(env);
      if (String(env.MY_BIN_ALLOW_SIGNUPS || 'true').toLowerCase() === 'false') {
        throw new HttpError(403, 'New Bin accounts are temporarily closed.', 'signups_closed');
      }

      stage = 'rate_limit';
      await enforceRateLimit(env, request, 'register-ip', '', 3, 3600);

      stage = 'request_body';
      const body = await readRequestJson(request);
      const password = String(body.password || '');
      if (password.length < 12 || password.length > 128 || encoder.encode(password).length > 256) {
        throw new HttpError(400, 'Choose a password between 12 and 128 characters.', 'weak_password');
      }

      stage = 'account_id';
      let accountId = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        const candidate = generateAccountId();
        if (!(await getAccountById(env, candidate))) { accountId = candidate; break; }
      }
      if (!accountId) throw new HttpError(503, 'Could not create a unique Bin ID. Please try again.', 'account_id_unavailable');

      stage = 'password_hash';
      const salt = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const passwordHash = await derivePasswordHash(password, salt, env.MY_BIN_PASSWORD_PEPPER);
      const now = new Date().toISOString();

      stage = 'jsonbin_catalogue';
      const indexId = await createBin(env, {
        type: 'my-bin-index', version: 2, ownerId: accountId,
        createdAt: now, updatedAt: now, files: [], shares: []
      }, `My Bin Catalogue ${accountId}`);

      stage = 'account_database_insert';
      try {
        await env.DB.prepare('INSERT INTO accounts (account_id, password_salt, password_hash, index_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(accountId, salt, passwordHash, indexId, now).run();
        await env.DB.prepare('INSERT INTO account_usage (account_id, used_bytes) VALUES (?1, 0) ON CONFLICT(account_id) DO NOTHING').bind(accountId).run();
      } catch (error) {
        console.error('[My Bin] Account database insert failed after catalogue creation', {
          name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack || null
        });
        try { await deleteBin(env, indexId); } catch (cleanupError) {
          console.error('[My Bin] Could not clean up orphaned JSONBin catalogue', cleanupError?.message || String(cleanupError));
        }
        throw new HttpError(409, 'The private catalogue was created, but My Bin could not save the account in D1. Check the registration logs.', 'account_creation_failed');
      }

      console.info('[My Bin] Registration completed successfully.');
      return json({ ok: true, accountId, message: 'Your Bin account is ready. Save your Bin ID and password separately.' }, 201);
    } catch (error) {
      const details = {
        stage,
        name: error?.name || 'Error',
        message: error?.message || String(error),
        stack: error?.stack || null,
        code: error instanceof HttpError ? error.code : 'internal_error'
      };
      console.error('[My Bin] Registration failed', details);

      if (error instanceof HttpError) throw error;
      // Show a safe stage identifier in the browser. Detailed provider/DB
      // information stays in Cloudflare logs and is never sent to visitors.
      throw new HttpError(500, `Registration failed during ${stage}. Please send the error code shown below to support.`, `register_${stage}`);
    }
  }

  if (path === '/api/login' && method === 'POST') {
    assertAuthConfig(env);
    const body = await readRequestJson(request);
    const accountId = String(body.accountId || '').trim().toUpperCase();
    await enforceRateLimit(env, request, 'login-ip', '', 12, 900);
    if (accountId) await enforceRateLimit(env, request, 'login-account', accountId, 6, 900);
    const password = String(body.password || '');
    const account = await getAccountById(env, accountId);
    const salt = account?.password_salt || bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const calculated = await derivePasswordHash(password.slice(0, 128), salt, env.MY_BIN_PASSWORD_PEPPER);
    if (!account || !constantTimeEqual(calculated, account.password_hash)) {
      throw new HttpError(401, 'Bin ID or password is incorrect.', 'invalid_credentials');
    }
    const session = await createSession(env.MY_BIN_SESSION_SECRET, account);
    return json({ ok: true, accountId: account.account_id }, 200, { 'Set-Cookie': cookieFor(session) });
  }

  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': cookieFor('', 0) });
  }

  if (path.startsWith('/api/share/')) {
    const parts = path.split('/').filter(Boolean);
    const token = parts[2] || '';
    const action = parts[3] || 'meta';
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const { file, share } = await shareContext(env, token);
    if (action === 'meta') return json({ name: file.name, mimeType: file.mimeType, size: file.size, createdAt: file.createdAt, expiresAt: share.expiresAt });
    if (action === 'content') {
      await enforceRateLimit(env, request, 'public-share-download', file.ownerId || '', 300, 3600);
      return serveManifestContent(env, file, url.searchParams.get('inline') === '1', request);
    }
    throw new HttpError(404, 'Share endpoint not found.');
  }

  const session = await requireAuth(request, env);

  if (path === '/api/files' && method === 'GET') {
    const index = await getIndex(env, session);
    const usedBytes = indexUsedBytes(index);
    await env.DB.prepare('INSERT INTO account_usage (account_id, used_bytes) VALUES (?1, ?2) ON CONFLICT(account_id) DO UPDATE SET used_bytes = excluded.used_bytes').bind(session.uid, usedBytes).run();
    const serviceUsedRow = await env.DB.prepare('SELECT COALESCE(SUM(used_bytes), 0) AS total FROM account_usage').first();
    return json({ files: [...index.files].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), limits: limits(env, usedBytes, Number(serviceUsedRow?.total || 0)) });
  }

  if (path === '/api/shares' && method === 'GET') {
    const index = await getIndex(env, session);
    const rows = index.shares.map(share => {
      const file = index.files.find(item => item.id === share.fileId);
      return { id: share.id, fileName: file?.name || 'Deleted file', createdAt: share.createdAt, expiresAt: share.expiresAt, active: !!file && (!share.expiresAt || Date.parse(share.expiresAt) > Date.now()) };
    }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json({ shares: rows });
  }

  if (path === '/api/upload/start' && method === 'POST') {
    assertFileStorage(env);
    await cleanupOneExpiredUpload(env);
    await enforceRateLimit(env, request, 'upload-start-ip', '', 30, 3600);
    await enforceRateLimit(env, request, 'upload-start-account', session.uid, 60, 3600);
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    const name = safeName(body.name);
    const mimeType = safeMime(body.mimeType);
    const size = Number(body.size);
    if (!/^[a-f0-9-]{36}$/i.test(fileId) || !Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'Invalid upload details.');
    const configured = limits(env);
    if (size > configured.maxFileBytes) throw new HttpError(413, `This file exceeds the ${Math.round(configured.maxFileBytes / 1048576)} MiB file limit.`, 'file_too_large');

    const index = await getIndex(env, session);
    const usedBytes = indexUsedBytes(index);
    await env.DB.prepare('INSERT INTO account_usage (account_id, used_bytes) VALUES (?1, ?2) ON CONFLICT(account_id) DO UPDATE SET used_bytes = excluded.used_bytes').bind(session.uid, usedBytes).run();
    const nowIso = new Date().toISOString();
    const activeCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const reservedAccount = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM upload_sessions WHERE account_id = ?1 AND created_at >= ?2').bind(session.uid, activeCutoff).first();
    if (usedBytes + Number(reservedAccount?.total || 0) + size > configured.maxTotalBytes) {
      throw new HttpError(413, `This upload would exceed your ${Math.round(configured.maxTotalBytes / 1048576)} MiB storage limit.`, 'storage_full');
    }
    const serviceUsedRow = await env.DB.prepare('SELECT COALESCE(SUM(used_bytes), 0) AS total FROM account_usage').first();
    const serviceReservedRow = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM upload_sessions WHERE created_at >= ?1').bind(activeCutoff).first();
    const serviceUsed = Number(serviceUsedRow?.total || 0);
    const serviceReserved = Number(serviceReservedRow?.total || 0);
    if (serviceUsed + serviceReserved + size > configured.serviceMaxBytes) {
      throw new HttpError(507, 'My Bin has reached its current storage capacity. Please try again later.', 'service_storage_full');
    }

    const chunkCount = Math.ceil(size / CHUNK_BYTES);
    try {
      await env.DB.prepare('INSERT INTO upload_sessions (upload_id, account_id, name, mime_type, size, chunk_count, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
        .bind(fileId, session.uid, name, mimeType, size, chunkCount, nowIso).run();
    } catch {
      throw new HttpError(409, 'This upload has already started. Please try again.', 'upload_exists');
    }
    return json({ ok: true, fileId, chunkBytes: CHUNK_BYTES, chunkCount, limits: limits(env, usedBytes, serviceUsed) });
  }

  if (path === '/api/upload/part' && method === 'PUT') {
    assertFileStorage(env);
    await enforceRateLimit(env, request, 'upload-part-ip', '', 250, 3600);
    await enforceRateLimit(env, request, 'upload-part-account', session.uid, 500, 3600);
    const fileId = request.headers.get('X-Upload-Id') || '';
    const index = Number(request.headers.get('X-Chunk-Index'));
    if (!/^[a-f0-9-]{36}$/i.test(fileId) || !Number.isInteger(index) || index < 0) throw new HttpError(400, 'Invalid upload part details.');
    const upload = await env.DB.prepare('SELECT upload_id, account_id, size, chunk_count, created_at FROM upload_sessions WHERE upload_id = ?1 AND account_id = ?2').bind(fileId, session.uid).first();
    if (!upload) throw new HttpError(404, 'This upload session was not found or has expired.', 'upload_not_found');
    if (Date.parse(upload.created_at) < Date.now() - 24 * 60 * 60 * 1000) throw new HttpError(410, 'This upload session has expired. Start the upload again.', 'upload_expired');
    if (index >= Number(upload.chunk_count)) throw new HttpError(400, 'Invalid upload part number.');
    const expectedLength = Math.min(CHUNK_BYTES, Number(upload.size) - index * CHUNK_BYTES);
    const contentLength = Number(request.headers.get('Content-Length'));
    if (!request.body || !Number.isSafeInteger(contentLength) || contentLength !== expectedLength) {
      throw new HttpError(400, 'The upload part size was not correct. Please retry this part.', 'invalid_part_size');
    }
    const key = objectKey(session.uid, fileId, index);
    const result = await env.FILES.put(key, request.body, {
      httpMetadata: { contentType: 'application/octet-stream', cacheControl: 'private, no-store' },
      customMetadata: { ownerId: session.uid, fileId, partIndex: String(index) }
    });
    if (!result) throw new HttpError(502, 'Cloudflare could not save this upload part.', 'r2_write_failed');
    return json({ ok: true, index, size: result.size });
  }

  if (path === '/api/upload/commit' && method === 'POST') {
    assertFileStorage(env);
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    if (!/^[a-f0-9-]{36}$/i.test(fileId)) throw new HttpError(400, 'Invalid upload ID.');
    const upload = await env.DB.prepare('SELECT * FROM upload_sessions WHERE upload_id = ?1 AND account_id = ?2').bind(fileId, session.uid).first();
    if (!upload) throw new HttpError(404, 'This upload session was not found or has expired.', 'upload_not_found');
    if (Date.parse(upload.created_at) < Date.now() - 24 * 60 * 60 * 1000) throw new HttpError(410, 'This upload session has expired. Start the upload again.', 'upload_expired');
    const objectKeys = Array.from({ length: Number(upload.chunk_count) }, (_, index) => objectKey(session.uid, fileId, index));
    const stored = await Promise.all(objectKeys.map(key => env.FILES.head(key)));
    for (let index = 0; index < stored.length; index++) {
      const part = stored[index];
      const expectedLength = Math.min(CHUNK_BYTES, Number(upload.size) - index * CHUNK_BYTES);
      if (!part || part.size !== expectedLength || part.customMetadata?.ownerId !== session.uid || part.customMetadata?.fileId !== fileId || Number(part.customMetadata?.partIndex) !== index) {
        throw new HttpError(409, `Upload part ${index + 1} is missing. Please retry the upload.`, 'part_missing');
      }
    }

    const index = await getIndex(env, session);
    if (index.files.some(file => file.id === fileId)) throw new HttpError(409, 'This upload has already been saved.');
    const usedBytes = indexUsedBytes(index);
    const configured = limits(env);
    if (usedBytes + Number(upload.size) > configured.maxTotalBytes) throw new HttpError(413, 'Your storage limit would be exceeded.', 'storage_full');
    const dataUrlPrefix = `data:${upload.mime_type};base64,`;
    const manifest = {
      type: 'my-bin-file', version: 2, storage: 'r2', ownerId: session.uid, fileId,
      name: upload.name, mimeType: upload.mime_type, size: Number(upload.size),
      encoding: 'binary', dataUrlPrefix, chunkBytes: CHUNK_BYTES, objectKeys,
      createdAt: new Date().toISOString()
    };
    const manifestId = await createBin(env, manifest, `My Bin ${upload.name}`);
    const file = {
      id: fileId, ownerId: session.uid, name: upload.name, mimeType: upload.mime_type,
      size: Number(upload.size), createdAt: manifest.createdAt, manifestId,
      chunkCount: objectKeys.length, dataUrlPrefix, storage: 'r2'
    };
    index.files.unshift(file);
    try {
      await saveIndex(env, session, index);
    } catch (error) {
      try { await deleteBin(env, manifestId); } catch { /* Best-effort rollback. */ }
      throw error;
    }
    await env.DB.prepare('INSERT INTO account_usage (account_id, used_bytes) VALUES (?1, ?2) ON CONFLICT(account_id) DO UPDATE SET used_bytes = excluded.used_bytes').bind(session.uid, usedBytes + Number(upload.size)).run();
    await env.DB.prepare('DELETE FROM upload_sessions WHERE upload_id = ?1 AND account_id = ?2').bind(fileId, session.uid).run();
    const serviceUsedRow = await env.DB.prepare('SELECT COALESCE(SUM(used_bytes), 0) AS total FROM account_usage').first();
    return json({ ok: true, file, limits: limits(env, usedBytes + Number(upload.size), Number(serviceUsedRow?.total || 0)) });
  }

  if (path === '/api/upload/abort' && method === 'POST') {
    assertFileStorage(env);
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    if (!/^[a-f0-9-]{36}$/i.test(fileId)) throw new HttpError(400, 'Invalid upload ID.');
    const upload = await env.DB.prepare('SELECT chunk_count FROM upload_sessions WHERE upload_id = ?1 AND account_id = ?2').bind(fileId, session.uid).first();
    if (!upload) return json({ ok: true, deleted: 0 });
    const keys = Array.from({ length: Number(upload.chunk_count) }, (_, index) => objectKey(session.uid, fileId, index));
    let deleted = 0;
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      await env.FILES.delete(batch);
      deleted += batch.length;
    }
    await env.DB.prepare('DELETE FROM upload_sessions WHERE upload_id = ?1 AND account_id = ?2').bind(fileId, session.uid).run();
    return json({ ok: true, deleted });
  }

  if (path === '/api/files/rename' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env, session);
    const file = index.files.find(item => item.id === body.id);
    if (!file) throw new HttpError(404, 'File not found.');
    file.name = safeName(body.name);
    await saveIndex(env, session, index);
    return json({ ok: true, file });
  }

  if (path === '/api/files/delete' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env, session);
    const fileIndex = index.files.findIndex(item => item.id === body.id);
    if (fileIndex < 0) throw new HttpError(404, 'File not found.');
    const [file] = index.files.splice(fileIndex, 1);
    index.shares = index.shares.filter(share => share.fileId !== file.id);
    await saveIndex(env, session, index);
    let manifest = null;
    let manifestReadFailed = false;
    try { manifest = await readBin(env, file.manifestId); } catch { manifestReadFailed = true; }
    const ownsManifest = manifest?.type === 'my-bin-file' && manifest.ownerId === session.uid && manifest.fileId === file.id;
    const chunkIds = ownsManifest && Array.isArray(manifest.chunkIds) ? manifest.chunkIds : [];
    const isR2File = file.storage === 'r2' || (ownsManifest && manifest.storage === 'r2');
    const objectKeys = isR2File
      ? Array.from({ length: Math.max(0, Math.min(20, Number(file.chunkCount) || 0)) }, (_, index) => objectKey(session.uid, file.id, index))
      : [];
    const cleanup = await Promise.allSettled([
      ...chunkIds.map(async id => {
        const chunk = await readBin(env, id);
        if (chunk?.type === 'my-bin-chunk' && chunk.ownerId === session.uid && chunk.fileId === file.id) await deleteBin(env, id);
      }),
      ...(objectKeys.length ? [env.FILES.delete(objectKeys)] : []),
      ...(ownsManifest ? [deleteBin(env, file.manifestId)] : [])
    ]);
    const newUsedBytes = indexUsedBytes(index);
    await env.DB.prepare('INSERT INTO account_usage (account_id, used_bytes) VALUES (?1, ?2) ON CONFLICT(account_id) DO UPDATE SET used_bytes = excluded.used_bytes').bind(session.uid, newUsedBytes).run();
    return json({ ok: true, cleanupFailed: cleanup.filter(result => result.status === 'rejected').length + (manifestReadFailed ? 1 : 0) });
  }

  if (path === '/api/shares/create' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env, session);
    const file = index.files.find(item => item.id === body.fileId);
    if (!file) throw new HttpError(404, 'File not found.');
    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
    const randomToken = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, '0')).join('');
    const tokenHash = bytesToBase64Url(await sha256(randomToken));
    const expiry = String(body.expiry || '7d');
    const expiresAt = expiry === 'never' ? null : new Date(Date.now() + ({ '1d': 1, '7d': 7, '30d': 30 }[expiry] || 7) * 86400000).toISOString();
    const share = { id: crypto.randomUUID(), tokenHash, fileId: file.id, createdAt: new Date().toISOString(), expiresAt };
    index.shares.unshift(share);
    await saveIndex(env, session, index);
    const token = `${session.uid}.${randomToken}`;
    return json({ ok: true, url: `${url.origin}/share.html?t=${encodeURIComponent(token)}`, expiresAt });
  }

  if (path === '/api/shares/revoke' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env, session);
    const before = index.shares.length;
    index.shares = index.shares.filter(item => item.id !== body.id);
    if (before === index.shares.length) throw new HttpError(404, 'Share link not found.');
    await saveIndex(env, session, index);
    return json({ ok: true });
  }

  const contentMatch = path.match(/^\/api\/files\/([A-Za-z0-9-]{36})\/content$/);
  if (contentMatch && method === 'GET') {
    await enforceRateLimit(env, request, 'private-download-account', session.uid, 300, 3600);
    const index = await getIndex(env, session);
    const file = index.files.find(item => item.id === contentMatch[1]);
    if (!file) throw new HttpError(404, 'File not found.');
    return serveManifestContent(env, file, url.searchParams.get('inline') === '1', request);
  }

  throw new HttpError(404, 'API route not found.', 'not_found');
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!new URL(request.url).pathname.startsWith('/api/')) return context.next();
  try {
    await ensureDatabaseSchema(env);
    return await handleApi(request, env);
  } catch (error) {
    // Registration failures are logged even when they are already represented
    // by an HttpError (for example, an automatically wrapped D1 setup issue).
    const requestPath = new URL(request.url).pathname;
    if (requestPath === '/api/register' || !(error instanceof HttpError)) {
      const details = error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : { value: String(error) };
      console.error('[My Bin] API request failed', {
        path: requestPath,
        method: request.method,
        status: error instanceof HttpError ? error.status : 500,
        code: error instanceof HttpError ? error.code : 'internal_error',
        details
      });
    }
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError ? error.message : 'An unexpected server error occurred.';
    const code = error instanceof HttpError ? error.code : 'internal_error';
    return json({ error: message, code }, status);
  }
}
