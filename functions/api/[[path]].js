const JSONBIN_BASE = 'https://api.jsonbin.io/v3';
const CHUNK_BYTES = 54 * 1024; // 54 KiB binary -> 72 KiB Base64, safely below JSONBin Free's 100 KB record limit.
const MAX_INDEX_BYTES = 82 * 1024;
const SESSION_COOKIE = 'mybin_session';
const encoder = new TextEncoder();

class HttpError extends Error {
  constructor(status, message, code = 'request_failed') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }
});

function numberSetting(value, fallback, min, max) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function limits(env, usedBytes = 0) {
  return {
    chunkBytes: CHUNK_BYTES,
    maxFileBytes: numberSetting(env.MY_BIN_MAX_FILE_MB, 10, 1, 512) * 1024 * 1024,
    maxTotalBytes: numberSetting(env.MY_BIN_MAX_TOTAL_MB, 100, 1, 2048) * 1024 * 1024,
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

async function createSession(secret) {
  const payload = { exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, nonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))) };
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = bytesToBase64Url(await hmac(body, secret));
  return `${body}.${signature}`;
}

async function validSession(request, env) {
  if (!env.MY_BIN_SESSION_SECRET || env.MY_BIN_SESSION_SECRET.length < 32) return false;
  const token = getCookie(request, SESSION_COOKIE);
  const [body, signature] = token.split('.');
  if (!body || !signature) return false;
  try {
    const expected = bytesToBase64Url(await hmac(body, env.MY_BIN_SESSION_SECRET));
    if (!constantTimeEqual(signature, expected)) return false;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(body)));
    return Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function requireAuth(request, env) {
  if (!(await validSession(request, env))) throw new HttpError(401, 'Your session has expired. Please sign in again.', 'unauthorized');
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
  // JSONBin meta=false returns the stored JSON record itself, including any user property named `record`.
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

async function getIndex(env) {
  if (!env.MY_BIN_INDEX_ID) throw new HttpError(409, 'Storage catalogue is not connected yet. Initialize it, then set MY_BIN_INDEX_ID in Cloudflare.', 'setup_required');
  const index = await readBin(env, env.MY_BIN_INDEX_ID);
  if (!index || index.type !== 'my-bin-index' || index.version !== 1 || !Array.isArray(index.files) || !Array.isArray(index.shares)) {
    throw new HttpError(500, 'The configured JSONBin record is not a valid My Bin catalogue.', 'invalid_index');
  }
  return index;
}

async function saveIndex(env, index) {
  index.updatedAt = new Date().toISOString();
  const bytes = encoder.encode(JSON.stringify(index)).length;
  if (bytes > MAX_INDEX_BYTES) throw new HttpError(413, 'The catalogue is nearly full. Remove old files or shares before adding more.', 'index_full');
  await updateBin(env, env.MY_BIN_INDEX_ID, index);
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
  if (!manifest || manifest.type !== 'my-bin-file' || manifest.fileId !== file.id || !Array.isArray(manifest.chunkIds)) {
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
          if (!record || record.type !== 'my-bin-chunk' || record.fileId !== file.id || record.index !== index || typeof record.data !== 'string') {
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
  if (!/^[a-f0-9]{64}$/i.test(token || '')) throw new HttpError(404, 'This share link is invalid or no longer available.', 'share_not_found');
  const index = await getIndex(env);
  const tokenHash = bytesToBase64Url(await sha256(token.toLowerCase()));
  const share = index.shares.find(item => item.tokenHash === tokenHash);
  if (!share || (share.expiresAt && Date.parse(share.expiresAt) <= Date.now())) throw new HttpError(404, 'This share link is invalid, expired or revoked.', 'share_not_found');
  const file = index.files.find(item => item.id === share.fileId);
  if (!file) throw new HttpError(404, 'The shared file is no longer available.', 'share_not_found');
  return { share, file };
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
    const authenticated = await validSession(request, env);
    let usedBytes = 0;
    if (authenticated && env.MY_BIN_INDEX_ID) {
      try { usedBytes = indexUsedBytes(await getIndex(env)); } catch { /* Setup or temporary provider errors are shown by the main view. */ }
    }
    return json({ authenticated, needsSetup: !env.MY_BIN_INDEX_ID, limits: limits(env, usedBytes) });
  }

  if (path === '/api/login' && method === 'POST') {
    if (!env.MY_BIN_ADMIN_PASSWORD) throw new HttpError(503, 'MY_BIN_ADMIN_PASSWORD is not configured in Cloudflare.', 'missing_admin_password');
    if (!env.MY_BIN_SESSION_SECRET || env.MY_BIN_SESSION_SECRET.length < 32) throw new HttpError(503, 'MY_BIN_SESSION_SECRET must contain at least 32 characters.', 'missing_session_secret');
    const body = await readRequestJson(request);
    if (!constantTimeEqual(body.password || '', env.MY_BIN_ADMIN_PASSWORD)) throw new HttpError(401, 'Incorrect administrator password.', 'invalid_password');
    const session = await createSession(env.MY_BIN_SESSION_SECRET);
    return json({ ok: true }, 200, { 'Set-Cookie': `${SESSION_COOKIE}=${session}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200` });
  }

  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` });
  }

  if (path.startsWith('/api/share/')) {
    const parts = path.split('/').filter(Boolean);
    const token = parts[2] || '';
    const action = parts[3] || 'meta';
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    const { file, share } = await shareContext(env, token);
    if (action === 'meta') return json({ name: file.name, mimeType: file.mimeType, size: file.size, createdAt: file.createdAt, expiresAt: share.expiresAt });
    if (action === 'content') return serveManifestContent(env, file, url.searchParams.get('inline') === '1');
    throw new HttpError(404, 'Share endpoint not found.');
  }

  await requireAuth(request, env);

  if (path === '/api/setup' && method === 'POST') {
    assertCredentials(env);
    if (env.MY_BIN_INDEX_ID) throw new HttpError(409, 'MY_BIN_INDEX_ID is already configured.');
    const index = { type: 'my-bin-index', version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), files: [], shares: [] };
    const id = await createBin(env, index, 'My Bin Storage Catalogue');
    return json({ ok: true, indexId: id, instruction: 'Add this ID to Cloudflare as MY_BIN_INDEX_ID, then redeploy.' });
  }

  if (path === '/api/files' && method === 'GET') {
    const index = await getIndex(env);
    return json({ files: [...index.files].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), limits: limits(env, indexUsedBytes(index)) });
  }

  if (path === '/api/shares' && method === 'GET') {
    const index = await getIndex(env);
    const rows = index.shares.map(share => {
      const file = index.files.find(item => item.id === share.fileId);
      return { id: share.id, fileName: file?.name || 'Deleted file', createdAt: share.createdAt, expiresAt: share.expiresAt, active: !!file && (!share.expiresAt || Date.parse(share.expiresAt) > Date.now()) };
    }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json({ shares: rows });
  }

  if (path === '/api/upload/chunk' && method === 'POST') {
    const body = await readRequestJson(request);
    const fileId = String(body.fileId || '');
    const index = Number(body.index);
    const data = String(body.data || '');
    if (!/^[a-f0-9-]{36}$/i.test(fileId) || !Number.isInteger(index) || index < 0) throw new HttpError(400, 'Invalid upload chunk metadata.');
    if (!data || data.length > CHUNK_BYTES / 3 * 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(413, 'The upload chunk is too large or is not valid Base64.');
    const binId = await createBin(env, { type: 'my-bin-chunk', version: 1, fileId, index, data }, `My Bin Chunk ${fileId.slice(0, 8)} ${index + 1}`);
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

    const index = await getIndex(env);
    const usedBytes = indexUsedBytes(index);
    if (usedBytes + size > configured.maxTotalBytes) throw new HttpError(413, `Your storage cap of ${Math.round(configured.maxTotalBytes / 1048576)} MiB would be exceeded.`, 'storage_full');
    if (index.files.some(file => file.id === fileId)) throw new HttpError(409, 'This upload has already been committed.');

    const dataUrlPrefix = `data:${mimeType};base64,`;
    const manifest = { type: 'my-bin-file', version: 1, fileId, name, mimeType, size, encoding: 'base64', dataUrlPrefix, chunkBytes: CHUNK_BYTES, chunkIds, createdAt: new Date().toISOString() };
    const manifestId = await createBin(env, manifest, `My Bin Manifest ${name}`);
    const file = { id: fileId, name, mimeType, size, createdAt: manifest.createdAt, manifestId, chunkCount: chunkIds.length, dataUrlPrefix };
    index.files.unshift(file);
    try {
      await saveIndex(env, index);
    } catch (error) {
      try { await deleteBin(env, manifestId); } catch { /* Best-effort rollback. */ }
      throw error;
    }
    return json({ ok: true, file, limits: limits(env, usedBytes + size) });
  }

  if (path === '/api/upload/abort' && method === 'POST') {
    const body = await readRequestJson(request);
    const ids = Array.isArray(body.chunkIds) ? body.chunkIds.filter(id => /^[A-Za-z0-9_-]{8,100}$/.test(String(id))).slice(0, 2000) : [];
    const results = await Promise.allSettled(ids.map(id => deleteBin(env, id)));
    return json({ ok: true, deleted: results.filter(result => result.status === 'fulfilled').length, failed: results.filter(result => result.status === 'rejected').length });
  }

  if (path === '/api/files/rename' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env);
    const file = index.files.find(item => item.id === body.id);
    if (!file) throw new HttpError(404, 'File not found.');
    const name = safeName(body.name);
    if (name.length > 180) throw new HttpError(400, 'The filename is too long.');
    file.name = name;
    await saveIndex(env, index);
    return json({ ok: true, file });
  }

  if (path === '/api/files/delete' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env);
    const fileIndex = index.files.findIndex(item => item.id === body.id);
    if (fileIndex < 0) throw new HttpError(404, 'File not found.');
    const [file] = index.files.splice(fileIndex, 1);
    index.shares = index.shares.filter(share => share.fileId !== file.id);
    await saveIndex(env, index);
    let manifest = null;
    let manifestReadFailed = false;
    try { manifest = await readBin(env, file.manifestId); } catch { manifestReadFailed = true; }
    const chunkIds = Array.isArray(manifest?.chunkIds) ? manifest.chunkIds : [];
    const cleanup = await Promise.allSettled([...chunkIds.map(id => deleteBin(env, id)), deleteBin(env, file.manifestId)]);
    return json({ ok: true, cleanupFailed: cleanup.filter(result => result.status === 'rejected').length + (manifestReadFailed ? 1 : 0) });
  }

  if (path === '/api/shares/create' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env);
    const file = index.files.find(item => item.id === body.fileId);
    if (!file) throw new HttpError(404, 'File not found.');
    const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, '0')).join('');
    const tokenHash = bytesToBase64Url(await sha256(token));
    const expiry = String(body.expiry || '7d');
    const expiresAt = expiry === 'never' ? null : new Date(Date.now() + ({ '1d': 1, '7d': 7, '30d': 30 }[expiry] || 7) * 86400000).toISOString();
    const share = { id: crypto.randomUUID(), tokenHash, fileId: file.id, createdAt: new Date().toISOString(), expiresAt };
    index.shares.unshift(share);
    await saveIndex(env, index);
    return json({ ok: true, url: `${url.origin}/share.html?t=${token}`, expiresAt });
  }

  if (path === '/api/shares/revoke' && method === 'POST') {
    const body = await readRequestJson(request);
    const index = await getIndex(env);
    const before = index.shares.length;
    index.shares = index.shares.filter(item => item.id !== body.id);
    if (before === index.shares.length) throw new HttpError(404, 'Share link not found.');
    await saveIndex(env, index);
    return json({ ok: true });
  }

  const legacyMatch = path.match(/^\/api\/legacy\/([A-Za-z0-9_-]{8,100})$/);
  if (legacyMatch && method === 'GET') {
    const data = await readBin(env, legacyMatch[1]);
    return json({ data });
  }

  const contentMatch = path.match(/^\/api\/files\/([A-Za-z0-9-]{36})\/content$/);
  if (contentMatch && method === 'GET') {
    const index = await getIndex(env);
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
    return await handleApi(request, env);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError ? error.message : 'An unexpected server error occurred.';
    const code = error instanceof HttpError ? error.code : 'internal_error';
    return json({ error: message, code }, status);
  }
}
