'use strict';

const $ = (id) => document.getElementById(id);
const homeView = $('view-home');
const playerView = $('view-player');
const downloadToggle = $('downloadToggle');
const linkWrap = $('linkWrap');
const linkForm = $('linkForm');
const linkInput = $('linkInput');
const linkSubmit = $('linkSubmit');
const linkError = $('linkError');
const backBtn = $('backBtn');
const player = $('player');
const playerLoading = $('playerLoading');
const loadStatus = $('loadStatus');
const nowTitle = $('nowTitle');
const nowMeta = $('nowMeta');
const fileList = $('fileList');
const playerError = $('playerError');

let currentFiles = [];
let currentIndex = -1;

function showView(view) {
  homeView.classList.toggle('active', view === homeView);
  playerView.classList.toggle('active', view === playerView);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function humanSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = Number(bytes);
  let u = 0;
  while (n >= 1024 && u < units.length - 1) { n /= 1024; u++; }
  return (u === 0 ? String(n) : n.toFixed(1)) + ' ' + units[u];
}

function setLoadStatus(text) { loadStatus.textContent = text; }
function setPlayerLoading(on) { playerLoading.classList.toggle('hidden', !on); }

function showHomeError(msg) {
  linkError.textContent = msg;
  linkError.hidden = !msg;
}

function renderFiles(files, activeIdx) {
  fileList.innerHTML = '';
  files.forEach((f, i) => {
    const row = document.createElement('div');
    row.className = 'file-row' + (i === activeIdx ? ' active' : '');

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    const name = document.createElement('div');
    name.className = 'fname';
    name.textContent = f.name;
    const size = document.createElement('div');
    size.className = 'fsize';
    size.textContent = humanSize(f.size) + (f.mime ? ' · ' + f.mime : '');
    meta.append(name, size);

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn-play';
    playBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor"/></svg><span>Play</span>';
    playBtn.addEventListener('click', () => selectFile(i, true));

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn-dl';
    dlBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 4v11m0 0 4.5-4.5M12 15 7.5 10.5M5 20h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Download</span>';
    dlBtn.addEventListener('click', () => downloadFile(f, dlBtn));

    row.append(meta, playBtn, dlBtn);
    fileList.appendChild(row);
  });
}

function selectFile(i, autoplay) {
  const f = currentFiles[i];
  if (!f) return;
  currentIndex = i;
  player.src = f.url;
  nowTitle.textContent = f.name;
  nowMeta.textContent = humanSize(f.size) + (f.mime ? ' · ' + f.mime : '');
  renderFiles(currentFiles, i);
  if (autoplay) {
    player.muted = false;
    const p = player.play();
    if (p && p.catch) {
      p.catch(() => {
        player.muted = true;
        const p2 = player.play();
        if (p2 && p2.catch) p2.catch(() => {});
      });
    }
  }
}

async function downloadFile(f, btn) {
  const label = btn.querySelector('span');
  const original = label.textContent;
  btn.disabled = true;
  try {
    const res = await fetch(f.url);
    if (!res.ok || !res.body) throw new Error('Download failed (' + res.status + ')');
    const total = Number(res.headers.get('content-length') || f.size || 0);
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total > 0) label.textContent = Math.min(100, Math.round((received / total) * 100)) + '%';
    }
    const blob = new Blob(chunks, { type: f.mime || 'video/mp4' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    label.textContent = 'Saved';
  } catch (e) {
    try {
      const a = document.createElement('a');
      a.href = f.url;
      a.download = f.name;
      a.target = '_blank';
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      label.textContent = 'Saved';
    } catch (e2) {
      label.textContent = 'Retry';
    }
  } finally {
    setTimeout(() => { btn.disabled = false; label.textContent = original; }, 1800);
  }
}

downloadToggle.addEventListener('click', () => {
  linkWrap.classList.add('open');
  if (linkInput.value.trim()) {
    linkForm.requestSubmit();
    return;
  }
  linkInput.focus();
});

backBtn.addEventListener('click', () => {
  player.pause();
  player.removeAttribute('src');
  player.load();
  showView(homeView);
});

linkForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const link = linkInput.value.trim();
  showHomeError('');
  if (!link) { showHomeError('Paste a FileNext link first.'); linkInput.focus(); return; }

  linkSubmit.disabled = true;
  downloadToggle.disabled = true;
  playerError.hidden = true;
  fileList.innerHTML = '';
  nowTitle.textContent = '—';
  nowMeta.textContent = '—';
  setPlayerLoading(true);
  showView(playerView);

  const steps = ['Signing in…', 'Opening your link…', 'Saving to your drive…', 'Preparing download…'];
  let step = 0;
  setLoadStatus(steps[0]);
  const timer = setInterval(() => { step = Math.min(step + 1, steps.length - 1); setLoadStatus(steps[step]); }, 1600);

  try {
    const res = await fetch('/api/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ link }),
    });
    const data = await res.json().catch(() => ({}));
    clearInterval(timer);
    if (!res.ok || !data.files || !data.files.length) {
      throw new Error(data.error || 'Could not open this link.');
    }
    currentFiles = data.files;
    setPlayerLoading(false);
    selectFile(0, true);
  } catch (e) {
    clearInterval(timer);
    setPlayerLoading(false);
    playerError.textContent = e.message || 'Something went wrong.';
    playerError.hidden = false;
    currentFiles = [];
  } finally {
    linkSubmit.disabled = false;
    downloadToggle.disabled = false;
  }
});
