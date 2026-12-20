'use strict';
(async function loadSharedFile() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('t') || '';
  const status = document.getElementById('share-status');
  const content = document.getElementById('share-content');
  const fail = (title, detail) => {
    status.innerHTML = '';
    const heading = document.createElement('h1'); heading.textContent = title;
    const message = document.createElement('p'); message.className = 'muted'; message.textContent = detail;
    status.append(heading, message);
  };
  if (!/^MB-[A-F0-9]{20}\.[a-f0-9]{64}$/i.test(token)) {
    fail('This link is not valid', 'Check that you copied the complete sharing link.');
    return;
  }
  try {
    const response = await fetch(`/api/share/${token}/meta`, { cache: 'no-store', referrerPolicy: 'no-referrer' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'This share link is no longer available.');

    status.classList.add('hidden');
    content.classList.remove('hidden');
    document.title = `${data.name} — My Bin`;
    document.getElementById('shared-file-name').textContent = data.name;
    document.getElementById('shared-file-meta').textContent = `${formatBytes(data.size)} · ${data.mimeType || 'File'}`;
    document.getElementById('share-file-icon').textContent = glyph(data.mimeType || '');
    const contentUrl = `/api/share/${token}/content`;
    const download = document.getElementById('shared-download');
    download.href = contentUrl;
    download.setAttribute('download', data.name);

    const preview = document.getElementById('shared-preview');
    const mime = data.mimeType || '';
    let media = null;
    if (/^image\/(jpeg|png|gif|webp|avif)$/.test(mime)) {
      media = document.createElement('img'); media.alt = data.name; media.src = `${contentUrl}?inline=1`;
    } else if (/^video\/(mp4|webm|ogg)$/.test(mime)) {
      media = document.createElement('video'); media.controls = true; media.preload = 'metadata'; media.src = `${contentUrl}?inline=1`;
    } else if (/^audio\/(mpeg|mp4|ogg|wav|webm)$/.test(mime)) {
      media = document.createElement('audio'); media.controls = true; media.preload = 'metadata'; media.src = `${contentUrl}?inline=1`;
    }
    if (media) preview.append(media);
    else preview.remove();
    document.getElementById('share-expiry-note').textContent = data.expiresAt ? `This link expires on ${new Date(data.expiresAt).toLocaleString()}.` : 'This link does not have an automatic expiry.';
  } catch (error) {
    status.classList.remove('hidden');
    fail('This file is unavailable', error.message);
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1048576).toFixed(2)} MiB`;
    return `${(value / 1073741824).toFixed(2)} GiB`;
  }
  function glyph(mime) {
    if (mime.startsWith('image/')) return '▧';
    if (mime.startsWith('video/')) return '▷';
    if (mime.startsWith('audio/')) return '♫';
    if (mime.includes('pdf')) return '▤';
    return '▱';
  }
})();
