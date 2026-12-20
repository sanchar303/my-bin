'use strict';

const $ = (id) => document.getElementById(id);
const state = { files: [], shares: [], limits: null, activeShareFile: null, confirmAction: null, busy: false };

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  $('toast-container').appendChild(node);
  window.setTimeout(() => node.remove(), 3600);
}

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', credentials: 'same-origin', headers: { ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) } };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(path, init);
  const contentType = response.headers.get('Content-Type') || '';
  let result = null;
  if (contentType.includes('application/json')) {
    try { result = await response.json(); } catch { result = null; }
  }
  if (!response.ok) {
    const error = new Error(result?.error || `Request failed (${response.status}).`);
    error.status = response.status;
    error.code = result?.code;
    throw error;
  }
  return result;
}

function setConnection(online, label) {
  const item = $('connection-indicator');
  item.classList.toggle('online', !!online);
  item.classList.toggle('offline', !online);
  item.querySelector('span').textContent = label;
}

function showView(view) {
  $('login-view').classList.toggle('hidden', view !== 'login');
  $('setup-view').classList.toggle('hidden', view !== 'setup');
  $('app-view').classList.toggle('hidden', view !== 'app');
  $('btn-logout').classList.toggle('hidden', view !== 'app');
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let amount = bytes / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return `${amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2)} ${units[unit]}`;
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function fileGlyph(file) {
  const mime = file.mimeType || '';
  if (mime.startsWith('image/')) return '▧';
  if (mime.startsWith('video/')) return '▷';
  if (mime.startsWith('audio/')) return '♫';
  if (mime.includes('pdf')) return '▤';
  if (mime.includes('zip') || mime.includes('compressed')) return '▱';
  if (mime.includes('json') || mime.startsWith('text/')) return '{ }';
  return '▧';
}

function canPreview(file) {
  return /^(image\/(jpeg|png|gif|webp|avif)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp4|ogg|wav|webm))$/.test(file.mimeType || '');
}

function updateStats(limits, files = state.files) {
  state.limits = limits || state.limits;
  const used = Number(state.limits?.usedBytes) || files.reduce((sum, file) => sum + Number(file.size || 0), 0);
  const maximum = Number(state.limits?.maxTotalBytes) || 2048 * 1024 * 1024;
  const fileMaximum = Number(state.limits?.maxFileBytes) || 500 * 1024 * 1024;
  $('storage-used-label').textContent = `${formatBytes(used)} used`;
  $('storage-limit-label').textContent = `of ${formatBytes(maximum)}`;
  $('stat-files').textContent = String(files.length);
  $('stat-used').textContent = formatBytes(used);
  $('stat-capacity').textContent = `${formatBytes(maximum)} storage cap`;
  $('stat-file-limit').textContent = formatBytes(fileMaximum);
}

function makeButton(text, title, onClick, className = 'icon-button') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.addEventListener('click', onClick);
  return button;
}

function renderFiles() {
  const root = $('files-grid');
  const query = $('file-search').value.trim().toLowerCase();
  const filtered = state.files.filter(file => `${file.name} ${file.mimeType}`.toLowerCase().includes(query));
  root.replaceChildren();
  $('files-tab-count').textContent = String(state.files.length);
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const icon = document.createElement('span'); icon.textContent = state.files.length ? '⌕' : '▤';
    const heading = document.createElement('b'); heading.textContent = state.files.length ? 'No matching files' : 'Your library is empty';
    const detail = document.createElement('p'); detail.textContent = state.files.length ? 'Try another search term.' : 'Upload your first file to get started.';
    empty.append(icon, heading, detail); root.append(empty); return;
  }

  for (const file of filtered) {
    const card = document.createElement('article'); card.className = 'file-card';
    const icon = document.createElement('div'); icon.className = 'file-icon'; icon.textContent = fileGlyph(file);
    const info = document.createElement('div'); info.className = 'file-info';
    const name = document.createElement('strong'); name.textContent = file.name;
    const details = document.createElement('small'); details.textContent = `${formatBytes(file.size)} · ${file.mimeType || 'Unknown type'} · ${formatDate(file.createdAt)}`;
    info.append(name, details);
    const actions = document.createElement('div'); actions.className = 'file-actions';
    if (canPreview(file)) actions.append(makeButton('◉', 'Preview file', () => previewFile(file)));
    actions.append(
      makeButton('↓', 'Download file', () => downloadFile(file)),
      makeButton('↗', 'Create share link', () => openShareModal(file)),
      makeButton('✎', 'Rename file', () => renameFile(file)),
      makeButton('×', 'Delete file', () => askDeleteFile(file))
    );
    card.append(icon, info, actions); root.append(card);
  }
}

function renderShares() {
  const root = $('shares-list'); root.replaceChildren();
  $('shares-tab-count').textContent = String(state.shares.filter(share => share.active).length);
  if (!state.shares.length) {
    const empty = document.createElement('div'); empty.className = 'empty-state';
    const icon = document.createElement('span'); icon.textContent = '↗';
    const title = document.createElement('b'); title.textContent = 'No share links yet';
    const description = document.createElement('p'); description.textContent = 'Create a link from any file in your library.';
    empty.append(icon, title, description); root.append(empty); return;
  }
  for (const share of state.shares) {
    const row = document.createElement('div'); row.className = 'share-row';
    const info = document.createElement('div');
    const name = document.createElement('strong'); name.textContent = share.fileName;
    const sub = document.createElement('small');
    sub.textContent = share.active ? (share.expiresAt ? `Expires ${formatDate(share.expiresAt)}` : 'Never expires') : 'Expired or file removed';
    info.append(name, sub);
    const revoke = makeButton(share.active ? 'Revoke link' : 'Remove record', 'Revoke share link', () => revokeShare(share), 'button button-secondary');
    row.append(info, revoke); root.append(row);
  }
}

async function refreshData() {
  const [filesResult, sharesResult] = await Promise.all([api('/api/files'), api('/api/shares')]);
  state.files = filesResult.files || [];
  state.shares = sharesResult.shares || [];
  updateStats(filesResult.limits, state.files);
  renderFiles(); renderShares();
  setConnection(true, 'Storage connected');
}

async function boot() {
  try {
    const session = await api('/api/session');
    if (session.needsSetup) { setConnection(false, 'Setup incomplete'); showView('setup'); return; }
    setConnection(true, 'Cloudflare connected');
    if (!session.authenticated) { showView('login'); setAuthMode('signin'); return; }
    $('account-id-label').textContent = session.accountId || '';
    showView('app');
    await refreshData();
  } catch (error) {
    setConnection(false, 'Connection issue');
    showView('login');
    if (error.status !== 401) toast(error.message, 'error');
  }
}

function setAuthMode(mode) {
  const signIn = mode === 'signin';
  $('login-form').classList.toggle('hidden', !signIn);
  $('register-form').classList.toggle('hidden', signIn);
  $('account-created').classList.add('hidden');
  $('tab-signin').classList.toggle('active', signIn);
  $('tab-create').classList.toggle('active', !signIn);
  $('tab-signin').setAttribute('aria-selected', String(signIn));
  $('tab-create').setAttribute('aria-selected', String(!signIn));
}

$('tab-signin').addEventListener('click', () => setAuthMode('signin'));
$('tab-create').addEventListener('click', () => setAuthMode('create'));

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/login', { method: 'POST', body: { accountId: $('login-account-id').value.trim().toUpperCase(), password: $('login-password').value } });
    $('login-password').value = '';
    toast('Your private Bin is open.', 'success');
    await boot();
  } catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; }
});

$('register-form').addEventListener('submit', async event => {
  event.preventDefault();
  const password = $('register-password').value;
  const confirmation = $('register-password-confirm').value;
  if (password !== confirmation) { toast('The passwords do not match.', 'error'); return; }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true; button.textContent = 'Creating your Bin…';
  try {
    const result = await api('/api/register', { method: 'POST', body: { password } });
    $('new-account-id').value = result.accountId;
    $('register-password').value = '';
    $('register-password-confirm').value = '';
    $('login-form').classList.add('hidden');
    $('register-form').classList.add('hidden');
    $('account-created').classList.remove('hidden');
    $('tab-signin').classList.remove('active');
    $('tab-create').classList.add('active');
    $('tab-signin').setAttribute('aria-selected', 'false');
    $('tab-create').setAttribute('aria-selected', 'true');
    toast('Your Bin account has been created.', 'success');
  } catch (error) { toast(error.message, 'error'); }
  finally { button.disabled = false; button.innerHTML = 'Create private Bin <span>→</span>'; }
});

$('btn-copy-new-account').addEventListener('click', () => copyText($('new-account-id').value, 'Bin ID copied.'));
$('btn-continue-login').addEventListener('click', () => {
  $('login-account-id').value = $('new-account-id').value;
  $('login-password').focus();
  setAuthMode('signin');
});
$('btn-copy-account').addEventListener('click', () => copyText($('account-id-label').textContent, 'Your Bin ID copied.'));

$('btn-logout').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* Clear the local view even if the network is unavailable. */ }
  state.files = []; state.shares = []; showView('login'); setAuthMode('signin'); toast('Signed out.');
});

async function copyText(text, message = 'Copied to clipboard.') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message, 'success');
  } catch {
    const field = document.createElement('textarea'); field.value = text; document.body.append(field); field.select();
    const copied = document.execCommand('copy'); field.remove();
    toast(copied ? message : 'Copy failed. Select and copy the text manually.', copied ? 'success' : 'error');
  }
}

function showModal(id) { $(id).classList.remove('hidden'); }
function hideModal(id) { $(id).classList.add('hidden'); }
document.querySelectorAll('[data-close-modal]').forEach(button => button.addEventListener('click', () => hideModal(button.dataset.closeModal)));
document.querySelectorAll('.modal').forEach(modal => modal.addEventListener('click', event => { if (event.target === modal) modal.classList.add('hidden'); }));

function downloadFile(file) {
  const link = document.createElement('a');
  link.href = `/api/files/${encodeURIComponent(file.id)}/content`;
  link.download = file.name;
  document.body.append(link); link.click(); link.remove();
}

function previewFile(file) {
  $('file-modal-title').textContent = file.name;
  $('file-modal-description').textContent = `${formatBytes(file.size)} · ${file.mimeType}`;
  const preview = $('file-modal-preview'); preview.replaceChildren();
  const source = `/api/files/${encodeURIComponent(file.id)}/content?inline=1`;
  let element;
  if (file.mimeType.startsWith('image/')) { element = document.createElement('img'); element.alt = file.name; }
  else if (file.mimeType.startsWith('video/')) { element = document.createElement('video'); element.controls = true; }
  else { element = document.createElement('audio'); element.controls = true; }
  element.src = source; preview.append(element);
  const actions = $('file-modal-actions'); actions.replaceChildren();
  actions.append(makeButton('Download', 'Download file', () => downloadFile(file), 'button button-primary'));
  actions.append(makeButton('Close', 'Close preview', () => hideModal('file-modal'), 'button button-secondary'));
  showModal('file-modal');
}

function openShareModal(file) {
  state.activeShareFile = file;
  $('share-modal-title').textContent = `Share ${file.name}`;
  $('share-result').classList.add('hidden');
  $('share-url-output').value = '';
  $('btn-generate-share').disabled = false;
  $('btn-generate-share').textContent = 'Generate secure link';
  showModal('share-modal');
}

$('btn-generate-share').addEventListener('click', async () => {
  if (!state.activeShareFile) return;
  const button = $('btn-generate-share'); button.disabled = true; button.textContent = 'Creating link…';
  try {
    const result = await api('/api/shares/create', { method: 'POST', body: { fileId: state.activeShareFile.id, expiry: $('share-expiry').value } });
    $('share-url-output').value = result.url;
    $('share-result').classList.remove('hidden');
    button.textContent = 'Create another link';
    await refreshData();
    toast('Secure share link created. No password was added.', 'success');
  } catch (error) { toast(error.message, 'error'); button.disabled = false; button.textContent = 'Generate secure link'; }
});
$('btn-copy-share').addEventListener('click', () => copyText($('share-url-output').value, 'Share link copied.'));

async function revokeShare(share) {
  const confirmed = window.confirm(`Revoke the share link for “${share.fileName}”? Anyone using it will lose access.`);
  if (!confirmed) return;
  try { await api('/api/shares/revoke', { method: 'POST', body: { id: share.id } }); await refreshData(); toast('Share link revoked.', 'success'); }
  catch (error) { toast(error.message, 'error'); }
}

async function renameFile(file) {
  const name = window.prompt('Enter a new filename:', file.name);
  if (name === null || !name.trim() || name.trim() === file.name) return;
  try { await api('/api/files/rename', { method: 'POST', body: { id: file.id, name: name.trim() } }); await refreshData(); toast('Filename updated.', 'success'); }
  catch (error) { toast(error.message, 'error'); }
}

function askDeleteFile(file) {
  $('confirm-title').textContent = 'Delete this file?';
  $('confirm-description').textContent = `“${file.name}” and all of its stored chunks will be removed. Existing share links will stop working.`;
  $('btn-confirm-action').textContent = 'Delete permanently';
  state.confirmAction = async () => {
    const button = $('btn-confirm-action'); button.disabled = true;
    try {
      const result = await api('/api/files/delete', { method: 'POST', body: { id: file.id } });
      hideModal('confirm-modal'); await refreshData();
      toast(result.cleanupFailed ? `File removed from your library; ${result.cleanupFailed} storage record(s) need manual cleanup.` : 'File permanently deleted.', result.cleanupFailed ? 'error' : 'success');
    } catch (error) { toast(error.message, 'error'); }
    finally { button.disabled = false; }
  };
  showModal('confirm-modal');
}
$('btn-confirm-cancel').addEventListener('click', () => { hideModal('confirm-modal'); state.confirmAction = null; });
$('btn-confirm-action').addEventListener('click', () => { if (state.confirmAction) state.confirmAction(); });

function setUploadProgress(fileName, percent, detail) {
  $('upload-progress-wrap').classList.remove('hidden');
  $('upload-progress-name').textContent = fileName;
  $('upload-progress-percent').textContent = `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
  $('upload-progress-bar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
  $('upload-progress-detail').textContent = detail || '';
}

async function uploadRawPart(fileId, index, blob) {
  const response = await fetch('/api/upload/part', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Upload-Id': fileId,
      'X-Chunk-Index': String(index)
    },
    body: blob
  });
  let result = null;
  try { result = await response.json(); } catch { /* Keep the status-based error below. */ }
  if (!response.ok) {
    const error = new Error(result?.error || `Upload part failed (${response.status}).`);
    error.status = response.status;
    error.code = result?.code;
    throw error;
  }
  return result;
}

async function uploadOne(file) {
  const current = state.limits || {};
  const maxFileBytes = Number(current.maxFileBytes) || 500 * 1024 * 1024;
  const usedBytes = Number(current.usedBytes) || 0;
  const maxTotalBytes = Number(current.maxTotalBytes) || 2048 * 1024 * 1024;
  if (file.size > maxFileBytes) throw new Error(`${file.name} exceeds the ${formatBytes(maxFileBytes)} file limit.`);
  if (usedBytes + file.size > maxTotalBytes) throw new Error(`Uploading ${file.name} would exceed your ${formatBytes(maxTotalBytes)} storage limit.`);

  const fileId = crypto.randomUUID();
  let uploadStarted = false;
  try {
    const started = await api('/api/upload/start', {
      method: 'POST',
      body: { fileId, name: file.name, mimeType: file.type || 'application/octet-stream', size: file.size }
    });
    uploadStarted = true;
    const chunkBytes = Number(started.chunkBytes) || 32 * 1024 * 1024;
    const totalChunks = Number(started.chunkCount) || Math.ceil(file.size / chunkBytes);
    for (let index = 0; index < totalChunks; index++) {
      const start = index * chunkBytes;
      const chunk = file.slice(start, Math.min(file.size, start + chunkBytes));
      await uploadRawPart(fileId, index, chunk);
      const percent = totalChunks ? ((index + 1) / totalChunks) * 94 : 94;
      setUploadProgress(file.name, percent, `Uploading part ${index + 1} of ${totalChunks} · ${formatBytes(Math.min(file.size, start + chunk.size))} of ${formatBytes(file.size)}`);
    }
    setUploadProgress(file.name, 97, 'Saving file information…');
    const result = await api('/api/upload/commit', { method: 'POST', body: { fileId } });
    state.limits = result.limits || state.limits;
    setUploadProgress(file.name, 100, 'Upload complete.');
  } catch (error) {
    if (uploadStarted) {
      let alreadyCommitted = false;
      try {
        const currentFiles = await api('/api/files');
        alreadyCommitted = (currentFiles.files || []).some(item => item.id === fileId);
        if (alreadyCommitted) state.limits = currentFiles.limits || state.limits;
      } catch { /* Continue with best-effort cleanup. */ }
      if (!alreadyCommitted) {
        try { await api('/api/upload/abort', { method: 'POST', body: { fileId } }); }
        catch { /* Best-effort cleanup if upload is interrupted. */ }
      } else {
        return;
      }
    }
    throw error;
  }
}

async function uploadFiles(fileList) {
  if (state.busy) { toast('An upload is already running.', 'info'); return; }
  const files = Array.from(fileList || []).filter(file => file instanceof File);
  if (!files.length) return;
  state.busy = true;
  $('btn-select-files').disabled = true;
  let successes = 0;
  for (const file of files) {
    try {
      setUploadProgress(file.name, 0, `Preparing ${formatBytes(file.size)} file…`);
      await uploadOne(file);
      successes++;
      await refreshData();
    } catch (error) {
      toast(`${file.name}: ${error.message}`, 'error');
    }
  }
  $('btn-select-files').disabled = false;
  state.busy = false;
  if (successes) toast(`${successes} file${successes === 1 ? '' : 's'} uploaded.`, 'success');
  if (successes !== files.length) setUploadProgress('Upload finished with errors', 100, `${successes} of ${files.length} file(s) uploaded.`);
  $('file-input').value = '';
  await refreshData().catch(error => toast(error.message, 'error'));
}

$('btn-select-files').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', event => uploadFiles(event.target.files));
$('dropzone').addEventListener('dragover', event => { event.preventDefault(); $('dropzone').classList.add('dragover'); });
$('dropzone').addEventListener('dragleave', event => { if (!$('dropzone').contains(event.relatedTarget)) $('dropzone').classList.remove('dragover'); });
$('dropzone').addEventListener('drop', event => { event.preventDefault(); $('dropzone').classList.remove('dragover'); uploadFiles(event.dataTransfer.files); });
$('file-search').addEventListener('input', renderFiles);

document.querySelectorAll('.nav-tab').forEach(tab => tab.addEventListener('click', () => {
  document.querySelectorAll('.nav-tab').forEach(item => item.classList.toggle('active', item === tab));
  const shares = tab.dataset.tab === 'shares';
  $('files-section').classList.toggle('hidden', shares);
  $('shares-section').classList.toggle('hidden', !shares);
}));



boot();
