const JSONBIN_BASE = 'https://api.jsonbin.io/v3';
const CHUNK_BYTES = 54 * 1024; // 54 KiB binary -> ~72 KiB Base64 JSON field.
const MAX_INDEX_BYTES = 82 * 1024;
const SESSION_COOKIE = 'mybin_session';
const PBKDF2_ITERATIONS = 600000;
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

function limits(env, usedBytes = 0) {
  return {
    chunkBytes: CHUNK_BYTES,
    // Public shared-service defaults: 5 MiB per file and 25 MiB per account.
    maxFileBytes: numberSetting(env.MY_BIN_MAX_FILE_MB, 5, 1, 50) * 1024 * 1024,
    maxTotalBytes: numberSetting(env.MY_BIN_MAX_TOTAL_MB, 25, 1, 512) * 1024 * 1024,
    usedBytes
  };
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

async function serveManifestContent(env, file, inline) {
  const manifest = await readBin(env, file.manifestId);
  if (!manifest || manifest.type !== 'my-bin-file' || manifest.fileId !== file.id || (file.ownerId && manifest.ownerId !== file.ownerId) || !Array.isArray(manifest.chunkIds)) {
    throw new HttpError(502, 'The file manifest is missing or invalid.', 'manifest_missing');
  }
  if (manifest.chunkIds.length !== Number(file.chunkCount)) throw new HttpError(502, 'The file manifest has an unexpected chunk count.', 'manifest_mismatch');
  const mime = safeMime(file.mimeType);
  const canInline = inline && safeInlineMime(mime);
  const contentType = canInline ? mime : (safeInlineMime(mime) ? mime : 'application/octet-stream');
  const disposition = canInline ? 'inline' : 'attachment';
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
        if (emitted !== Number(file.size)) throw new Error('The reconstructed file size did not match its manifest.');
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    }
  });
  return new Response(stream, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(file.size),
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

  if (path === '/api/session' && method === 'GET') {
    let needsSetup = !env.DB;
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
    assertAuthConfig(env);
    if (String(env.MY_BIN_ALLOW_SIGNUPS || 'true').toLowerCase() === 'false') throw new HttpError(403, 'New Bin accounts are temporarily closed.', 'signups_closed');
    await enforceRateLimit(env, request, 'register-ip', '', 3, 3600);
    const body = await readRequestJson(request);
    const password = String(body.password || '');
    if (password.length < 12 || password.length > 128 || encoder.encode(password).length > 256) {
      throw new HttpError(400, 'Choose a password between 12 and 128 characters.', 'weak_password');
    }

    let accountId = '';
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = generateAccountId();
      if (!(await getAccountById(env, candidate))) { accountId = candidate; break; }
    }
    if (!accountId) throw new HttpError(503, 'Could not create a unique Bin ID. Please try again.', 'account_id_unavailable');

    const salt = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const passwordHash = await derivePasswordHash(password, salt, env.MY_BIN_PASSWORD_PEPPER);
    const now = new Date().toISOString();
    const indexId = await createBin(env, {
      type: 'my-bin-index', version: 2, ownerId: accountId,
      createdAt: now, updatedAt: now, files: [], shares: []
    }, `My Bin Catalogue ${accountId}`);

    try {
      await env.DB.prepare('INSERT INTO accounts (account_id, password_salt, password_hash, index_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(accountId, salt, passwordHash, indexId, now).run();
    } catch (error) {
      try { await deleteBin(env, indexId); } catch { /* Best-effort cleanup for a failed signup. */ }
      throw new HttpError(409, 'Account creation could not be completed. Please try again.', 'account_creation_failed');
    }
    return json({ ok: true, accountId, message: 'Your Bin account is ready. Save your Bin ID and password separately.' }, 201);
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
      await enforceRateLimit(env, request, 'public-share-download', file.ownerId || '', 40, 3600);
      return serveManifestContent(env, file, url.searchParams.get('inline') === '1');
    }
    throw new HttpError(404, 'Share endpoint not found.');
  }

  const session = await requireAuth(request, env);

  if (path === '/api/files' && method === 'GET') {
    const index = await getIndex(env, session);
    return json({ files: [...index.files].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), limits: limits(env, indexUsedBytes(index)) });
  }

  if (path === '/api/shares' && method === 'GET') {
    const index = await getIndex(env, session);
    const rows = index.shares.map(share => {
      const file = index.files.find(item => item.id === share.fileId);
      return { id: share.id, fileName: file?.name || 'Deleted file', createdAt: share.createdAt, expiresAt: share.expiresAt, active: !!file && (!share.expiresAt || Date.parse(share.expiresAt) > Date.now()) };
    }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json({ shares: rows });
  }

  if (path === '/api/upload/chunk' && method === 'POST') {
    await enforceRateLimit(env, request, 'upload-chunk-ip', '', 500, 3600);
    await enforceRateLimit(env, request, 'upload-chunk-account', session.uid, 600, 3600);
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    const index = Number(body.index);
    const data = String(body.data || '');
    if (!/^[a-f0-9-]{36}$/i.test(fileId) || !Number.isInteger(index) || index < 0) throw new HttpError(400, 'Invalid upload chunk metadata.');
    if (!data || data.length > CHUNK_BYTES / 3 * 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(413, 'The upload chunk is too large or is not valid Base64.');
    const binId = await createBin(env, { type: 'my-bin-chunk', version: 1, ownerId: session.uid, fileId, index, data }, `My Bin Chunk ${session.uid.slice(-6)} ${fileId.slice(0, 8)} ${index + 1}`);
    return json({ ok: true, binId });
  }

  if (path === '/api/upload/commit' && method === 'POST') {
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    const name = safeName(body.name);
    const mimeType = safeMime(body.mimeType);
    const size = Number(body.size);
    const chunkIds = Array.isArray(body.chunkIds) ? body.chunkIds : [];
    if (!/^[a-f0-9-]{36}$/i.test(fileId) || !Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'Invalid upload metadata.');
    const configured = limits(env);
    if (size > configured.maxFileBytes) throw new HttpError(413, `This file exceeds the ${Math.round(configured.maxFileBytes / 1048576)} MiB per-file limit.`, 'file_too_large');
    const expectedChunks = Math.ceil(size / CHUNK_BYTES);
    if (chunkIds.length !== expectedChunks || chunkIds.some(id => !/^[A-Za-z0-9_-]{8,100}$/.test(String(id)))) throw new HttpError(400, 'The uploaded chunk list is incomplete or invalid.');

    const index = await getIndex(env, session);
    const usedBytes = indexUsedBytes(index);
    if (usedBytes + size > configured.maxTotalBytes) throw new HttpError(413, `Your storage cap of ${Math.round(configured.maxTotalBytes / 1048576)} MiB would be exceeded.`, 'storage_full');
    if (index.files.some(file => file.id === fileId)) throw new HttpError(409, 'This upload has already been committed.');

    const dataUrlPrefix = `data:${mimeType};base64,`;
    const manifest = { type: 'my-bin-file', version: 1, ownerId: session.uid, fileId, name, mimeType, size, encoding: 'base64', dataUrlPrefix, chunkBytes: CHUNK_BYTES, chunkIds, createdAt: new Date().toISOString() };
    const manifestId = await createBin(env, manifest, `My Bin Manifest ${name}`);
    const file = { id: fileId, ownerId: session.uid, name, mimeType, size, createdAt: manifest.createdAt, manifestId, chunkCount: chunkIds.length, dataUrlPrefix };
    index.files.unshift(file);
    try {
      await saveIndex(env, session, index);
    } catch (error) {
      try { await deleteBin(env, manifestId); } catch { /* Best-effort rollback. */ }
      throw error;
    }
    return json({ ok: true, file, limits: limits(env, usedBytes + size) });
  }

  if (path === '/api/upload/abort' && method === 'POST') {
    const body = await readRequestJson(request);
    const ids = Array.isArray(body.chunkIds) ? body.chunkIds.filter(id => /^[A-Za-z0-9_-]{8,100}$/.test(String(id))).slice(0, 2000) : [];
    const results = await Promise.allSettled(ids.map(async id => {
      const record = await readBin(env, id);
      if (record?.type !== 'my-bin-chunk' || record.ownerId !== session.uid) return false;
      await deleteBin(env, id);
      return true;
    }));
    return json({ ok: true, deleted: results.filter(result => result.status === 'fulfilled' && result.value === true).length, failed: results.filter(result => result.status === 'rejected').length });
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
    const cleanup = await Promise.allSettled([
      ...chunkIds.map(async id => {
        const chunk = await readBin(env, id);
        if (chunk?.type === 'my-bin-chunk' && chunk.ownerId === session.uid && chunk.fileId === file.id) await deleteBin(env, id);
      }),
      ...(ownsManifest ? [deleteBin(env, file.manifestId)] : [])
    ]);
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
    await enforceRateLimit(env, request, 'private-download-account', session.uid, 40, 3600);
    const index = await getIndex(env, session);
    const file = index.files.find(item => item.id === contentMatch[1]);
    if (!file) throw new HttpError(404, 'File not found.');
    return serveManifestContent(env, file, url.searchParams.get('inline') === '1');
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
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError ? error.message : 'An unexpected server error occurred.';
    const code = error instanceof HttpError ? error.code : 'internal_error';
    return json({ error: message, code }, status);
  }
}
