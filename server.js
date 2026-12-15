'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 4173;
const UPSTREAM = 'https://filenext.in/api';

// ---------- tiny .env loader ----------
function loadEnvFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch {}
}
loadEnvFile(path.join(ROOT, '.env'));

// ---------- upstream helpers ----------
function upstreamHeaders(deviceId, token) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'FileNext/66 (Android 17; Pixel 6)',
    'X-FileNext-Platform': 'android',
    'X-FileNext-Build': '66',
    'X-Device-Id': deviceId,
  };
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}

async function apiJson(method, urlPath, { deviceId, token, body } = {}) {
  const res = await fetch(UPSTREAM + urlPath, {
    method,
    headers: upstreamHeaders(deviceId, token),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = (json && (json.error || json.message)) || ('HTTP ' + res.status);
    const err = new Error(msg);
    err.status = res.status;
    err.code = json && json.code;
    throw err;
  }
  return json;
}

async function collectFiles(deviceId, token, code, folderId, depth, out) {
  const pathQ = folderId ? '/s/' + code + '/folders/' + folderId : '/s/' + code;
  const share = await apiJson('GET', pathQ, { deviceId, token });
  const items = [];
  if (share.root && share.root.kind === 'file') items.push(share.root);
  if (Array.isArray(share.items)) for (const it of share.items) items.push(it);
  if (share.folder && share.folder.kind === 'file') items.push(share.folder);
  for (const it of items) {
    if (it.kind === 'file') out.push(it);
    else if (it.kind === 'folder' && depth < 3) {
      await collectFiles(deviceId, token, code, it.id, depth + 1, out);
    }
  }
  return out;
}

async function resolveLink(link, email, password) {
  const m = String(link || '').match(/\/s\/([a-fA-F0-9]{32})/) || String(link || '').match(/\b([a-fA-F0-9]{32})\b/);
  if (!m) throw Object.assign(new Error('That does not look like a FileNext share link.'), { status: 400 });
  const code = m[1].toLowerCase();
  const deviceId = crypto.randomUUID();

  const login = await apiJson('POST', '/auth/login', { deviceId, body: { email, password } });
  const token = login && login.token;
  if (!token) throw Object.assign(new Error('Login failed. Check email and password.'), { status: 401 });

  const files = await collectFiles(deviceId, token, code, null, 0, []);
  if (!files.length) throw Object.assign(new Error('No files found in this link.'), { status: 404 });

  const seen = new Set();
  const results = [];
  for (const f of files) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    const saved = await apiJson('POST', '/s/' + code + '/save', { deviceId, token, body: { file_id: f.id } });
    const nodeId = saved && saved.node && saved.node.id;
    if (!nodeId) throw new Error('Could not save ' + (f.name || 'file') + ' to your drive.');
    const signed = await apiJson('GET', '/files/' + nodeId + '/url?download=1', { deviceId, token });
    if (!signed || !signed.url) throw new Error('Could not prepare download for ' + (f.name || 'file') + '.');
    results.push({
      name: f.name || 'file',
      size: f.size || null,
      mime: f.mime || null,
      url: signed.url,
      expiresIn: signed.expiresIn || null,
    });
  }
  return { code, files: results };
}

// ---------- DiskWala (no signin) ----------
// Metadata comes from the public temp_info API. The bytes themselves are only served to the
// Android app, so when this server runs on a PC with an Android phone attached over ADB, the
// download job drives the stock app (scroll -> Open File -> player -> Download) and then
// streams the finished file back to the browser. On a cloud host without a phone, /info still
// works and /download returns a clear "connect a phone locally" error.
const { execFile } = require('child_process');
const DW_API = 'https://udapi.diskwala.com/api/v1/file/temp_info';
const DW_PKG = 'com.diskwalaapp';
const DW_DIR = '/sdcard/Download/DiskWala';
const DW_CACHE = path.join(ROOT, '.dw-cache');
try { fs.mkdirSync(DW_CACHE, { recursive: true }); } catch {}

function dwAdbPath() {
  if (process.env.ADB_PATH) return process.env.ADB_PATH;
  const local = path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe');
  if (local && fs.existsSync(local)) return local;
  return 'adb';
}
function adbRun(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(dwAdbPath(), args, { timeout: timeoutMs || 30000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout || ''; err.stderr = stderr || ''; return reject(err); }
      resolve(stdout || '');
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractDwId(link) {
  const s = String(link || '');
  const m = s.match(/diskwala\.com\/app\/([a-fA-F0-9]{16,})/i) || s.match(/\b([a-fA-F0-9]{24})\b/);
  return m ? m[1].toLowerCase() : null;
}

async function dwTempInfo(id) {
  const res = await fetch(DW_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ id }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok || !json || !json.fileInfo) {
    throw Object.assign(new Error('DiskWala could not find that file (HTTP ' + res.status + ').'), { status: res.status >= 400 && res.status < 500 ? res.status : 502 });
  }
  return json;
}

let dwPhoneCache = { serial: null, at: 0 };
async function dwFindPhone(force) {
  if (!force && dwPhoneCache.serial && Date.now() - dwPhoneCache.at < 10000) return dwPhoneCache.serial;
  let serial = null;
  try {
    const out = await adbRun(['devices'], 8000);
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\S+)\s+device$/);
      if (m && !m[1].startsWith('emulator-')) { serial = m[1]; break; }
    }
  } catch { serial = null; }
  if (dwPhoneCache.serial !== serial || force) dwPhoneCache.at = Date.now();
  dwPhoneCache = { serial, at: Date.now() };
  return serial;
}
function dwCacheFile(id) { return path.join(DW_CACHE, id + '.mp4'); }
function dwCacheMeta(id) {
  try { return JSON.parse(fs.readFileSync(path.join(DW_CACHE, id + '.json'), 'utf8')); } catch { return null; }
}
function dwIsCached(id) { try { return fs.statSync(dwCacheFile(id)).size > 0; } catch { return false; } }

async function dwListFiles(serial) {
  const out = await adbRun(['-s', serial, 'shell', 'ls -1 ' + DW_DIR], 15000).catch(() => '');
  const names = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const files = new Map();
  for (const name of names) {
    const safe = DW_DIR + '/' + name.replace(/'/g, "'\\''");
    try {
      const sz = await adbRun(['-s', serial, 'shell', "stat -c %s '" + safe + "'"], 10000);
      files.set(name, Number(String(sz).trim()) || 0);
    } catch {}
  }
  return files;
}

async function dwForeground(serial) {
  const out = await adbRun(['-s', serial, 'shell', 'dumpsys activity activities'], 15000).catch(() => '');
  // ActivityRecord{hash u0 com.diskwalaapp/.app.MainActivity t343} -> "com.diskwalaapp/.app.MainActivity"
  const m = out.match(/topResumedActivity=\S+\s+\S+\s+(\S+)/);
  return m ? m[1] : '';
}
function dwFgPkg(fg) { return fg ? fg.split('/')[0] : ''; }

async function dwDump(serial, tag) {
  await adbRun(['-s', serial, 'shell', 'uiautomator dump /sdcard/w.xml'], 30000);
  const local = path.join(DW_CACHE, 'dump-' + tag + '.xml');
  await adbRun(['-s', serial, 'pull', '/sdcard/w.xml', local], 30000);
  const xml = fs.readFileSync(local, 'utf8');
  const nodes = [];
  for (const m of xml.matchAll(/<node[^>]*>/g)) {
    const raw = m[0];
    const get = (k) => { const mm = raw.match(new RegExp(k + '="([^"]*)"')); return mm ? mm[1] : ''; };
    const b = get('bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    nodes.push({
      text: get('text'), cls: get('class'), clickable: get('clickable') === 'true',
      x1: +b[1], y1: +b[2], x2: +b[3], y2: +b[4],
      cx: Math.round((+b[1] + +b[3]) / 2), cy: Math.round((+b[2] + +b[4]) / 2),
    });
  }
  return nodes;
}
function dwFind(nodes, text) {
  return nodes.find((n) => n.text === text && !/WebView/.test(n.cls)) || null;
}

const dwJobs = new Map();
function dwSetStage(job, stage) { job.stage = stage; job.updatedAt = Date.now(); }

async function dwRunJob(job, id, expectedSize) {
  try {
    dwSetStage(job, 'Checking for a connected phone…');
    const serial = await dwFindPhone(true);
    if (!serial) throw Object.assign(new Error('No Android phone connected via ADB. Run this server on your PC with the phone plugged in (USB debugging on) — the live cloud version shows file info only.'), { status: 503 });
    job.serial = serial;

    dwSetStage(job, 'Checking DiskWala app on phone…');
    let pkgs = '';
    try { pkgs = await adbRun(['-s', serial, 'shell', 'pm list packages ' + DW_PKG], 15000); } catch {}
    if (!pkgs.includes('package:' + DW_PKG)) {
      const splits = process.env.DISKWALA_SPLITS_DIR || 'D:\\FileNext\\diskwala-appWork\\extracted';
      const parts = ['base.apk', 'split_config.arm64_v8a.apk', 'split_config.xxxhdpi.apk', 'split_config.en.apk']
        .map((n) => path.join(splits, n)).filter((p) => fs.existsSync(p));
      if (parts.length < 2) throw new Error('DiskWala app is not installed on the phone and the stock splits were not found (set DISKWALA_SPLITS_DIR).');
      dwSetStage(job, 'Installing DiskWala on phone…');
      await adbRun(['-s', serial, 'install-multiple', '-r', ...parts], 300000);
    }

    dwSetStage(job, 'Opening your link in the app…');
    await adbRun(['-s', serial, 'shell', 'am force-stop com.android.vending'], 10000).catch(() => {});
    await adbRun(['-s', serial, 'shell', 'am force-stop ' + DW_PKG], 10000).catch(() => {}); // clean cold start -> file view
    const before = await dwListFiles(serial);
    await adbRun(['-s', serial, 'shell', 'am start -a android.intent.action.VIEW -d https://www.diskwala.com/app/' + id + ' -p ' + DW_PKG], 20000);
    await sleep(6000);

    let size = { w: 1080, h: 2400 };
    try {
      const wm = await adbRun(['-s', serial, 'shell', 'wm size'], 10000);
      const mm = wm.match(/(\d+)x(\d+)/);
      if (mm) size = { w: +mm[1], h: +mm[2] };
    } catch {}

    dwSetStage(job, 'Scrolling to Open File…');
    let openNode = null;
    for (let attempt = 0; attempt < 4 && !openNode; attempt++) {
      const fg = await dwForeground(serial);
      if (fg && dwFgPkg(fg) !== DW_PKG) throw new Error('DiskWala did not stay in the foreground (now: ' + fg + ').');
      const nodes = await dwDump(serial, job.id);
      openNode = dwFind(nodes, 'Open File');
      if (!openNode) {
        const x = Math.round(size.w * 0.5);
        await adbRun(['-s', serial, 'shell', 'input swipe ' + x + ' ' + Math.round(size.h * 0.48) + ' ' + x + ' ' + Math.round(size.h * 0.23) + ' 450'], 15000);
        await sleep(2000);
      }
    }
    if (!openNode) throw new Error('Could not find the "Open File" button in the app.');

    dwSetStage(job, 'Opening the player…');
    await adbRun(['-s', serial, 'shell', 'input tap ' + openNode.cx + ' ' + openNode.cy], 10000);
    await sleep(5000);
    // Cold starts may show a fullscreen AudienceNetwork ad ("Preview of … / Sign Up")
    // before the player. Close it via its top-right X (never tap the ad body / CTA),
    // re-tap Open File if we land back on the file view, until Download appears.
    let dlNode = null;
    let openTaps = 1;
    for (let attempt = 0; attempt < 14 && !dlNode; attempt++) {
      const nodes = await dwDump(serial, job.id);
      dlNode = dwFind(nodes, 'Download');
      if (dlNode) break;
      const closeNode = nodes.find((n) => n.clickable && n.x1 > size.w * 0.82 && n.y1 < size.h * 0.15 && !/WebView/.test(n.cls));
      if (closeNode) {
        dwSetStage(job, 'Closing the ad gate…');
        await adbRun(['-s', serial, 'shell', 'input tap ' + closeNode.cx + ' ' + closeNode.cy], 10000);
        await sleep(4000);
        continue;
      }
      const again = dwFind(nodes, 'Open File');
      if (again && openTaps < 3) {
        openTaps++;
        await adbRun(['-s', serial, 'shell', 'input tap ' + again.cx + ' ' + again.cy], 10000);
        await sleep(5000);
        continue;
      }
      await sleep(3000);
    }
    if (!dlNode) throw new Error('Player opened but the Download button was not found (ad gate may need a manual Skip on the phone).');

    dwSetStage(job, 'Starting download on phone (waiting for ad gate)…');
    await adbRun(['-s', serial, 'shell', 'input tap ' + dlNode.cx + ' ' + dlNode.cy], 10000);
    const adDeadline = Date.now() + 150000;
    while (Date.now() < adDeadline) {
      const fg = await dwForeground(serial);
      if (fg && /AppLovinFullscreenActivity/.test(fg)) {
        dwSetStage(job, 'Waiting for the ad to finish (do not tap the ad)…');
        await sleep(8000);
        continue;
      }
      if (fg && dwFgPkg(fg) !== DW_PKG) throw new Error('An ad opened another app (' + fg + '). Press Back on the phone and retry.');
      break; // back in the app (player/home) or no interstitial appeared
    }

    dwSetStage(job, 'Downloading on phone…');
    const deadline = Date.now() + 240000;
    let reused = false;
    let found = null;
    while (Date.now() < deadline && !found) {
      const now = await dwListFiles(serial);
      for (const [name, sz] of now) {
        const isNew = !before.has(name) || before.get(name) !== sz;
        if (sz === expectedSize && (isNew || Date.now() > deadline - 200000)) { found = name; reused = !isNew; break; }
      }
      if (!found) await sleep(5000);
    }
    if (!found) throw new Error('Download did not finish on the phone in time. Check the phone screen and retry.');

    dwSetStage(job, (reused ? 'Found the file on your phone, copying it here…' : 'Download finished, copying it here…'));
    const remote = DW_DIR + '/' + found;
    await adbRun(['-s', serial, 'pull', remote, dwCacheFile(id)], 300000);
    const st = fs.statSync(dwCacheFile(id));
    if (expectedSize && st.size !== expectedSize) throw new Error('Downloaded size mismatch (' + st.size + ' vs ' + expectedSize + ' bytes).');
    fs.writeFileSync(path.join(DW_CACHE, id + '.json'), JSON.stringify({ fileName: found, size: st.size }));
    job.status = 'done'; job.fileName = found; job.size = st.size;
    dwSetStage(job, 'Done — ready to play or download.');
  } catch (e) {
    job.status = 'error';
    job.error = e.message || 'DiskWala download failed.';
    dwSetStage(job, 'Failed.');
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 1024 * 1024) req.destroy(); });
    req.on('error', () => resolve({}));
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve(null); }
    });
  });
}

// ---------- static + api server ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (req.method === 'POST' && (url.pathname === '/api/diskwala/info' || url.pathname === '/api/diskwala/download')) {
    (async () => {
      const body = await readJsonBody(req);
      if (body === null) return sendJson(res, 400, { error: 'Invalid JSON body.' });
      const id = extractDwId(body.link || body.id || '');
      if (!id) return sendJson(res, 400, { error: 'Paste a DiskWala link first (diskwala.com/app/…).' });
      let info;
      try { info = await dwTempInfo(id); }
      catch (e) { return sendJson(res, e.status && e.status >= 400 && e.status < 500 ? e.status : 502, { error: e.message }); }
      const fi = info.fileInfo || {};
      const meta = dwCacheMeta(id);
      const out = {
        id,
        name: fi.name || null,
        size: fi.size || null,
        extension: fi.extension || null,
        type: fi.type || null,
        uploader: info.uploader ? (info.uploader.name || null) : null,
        cached: dwIsCached(id),
        fileName: meta && meta.fileName ? meta.fileName : null,
      };
      if (url.pathname === '/api/diskwala/info') {
        out.phoneConnected = Boolean(await dwFindPhone(false));
        return sendJson(res, 200, out);
      }
      // download: serve from cache fast-path, else start the single phone job
      if (dwIsCached(id)) { out.status = 'done'; return sendJson(res, 200, out); }
      const running = dwJobs.get(id);
      if (running && running.status === 'running') { out.status = 'running'; out.stage = running.stage; return sendJson(res, 202, out); }
      for (const j of dwJobs.values()) {
        if (j.status === 'running') return sendJson(res, 409, { error: 'Another DiskWala download is in progress on the phone. Wait for it to finish.', id });
      }
      const job = { id, status: 'running', stage: 'Queued…', error: null, fileName: null, size: fi.size || null, startedAt: Date.now() };
      dwJobs.set(id, job);
      dwRunJob(job, id, fi.size || 0);
      out.status = 'running'; out.stage = job.stage;
      return sendJson(res, 202, out);
    })();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/diskwala/status') {
    const id = extractDwId(url.searchParams.get('id') || '');
    if (!id) return sendJson(res, 400, { error: 'Missing id.' });
    const job = dwJobs.get(id);
    const meta = dwCacheMeta(id);
    if (dwIsCached(id)) return sendJson(res, 200, { id, status: 'done', stage: 'Done — ready to play or download.', fileName: meta && meta.fileName ? meta.fileName : null, size: meta && meta.size ? meta.size : null });
    if (!job) return sendJson(res, 200, { id, status: 'idle', stage: 'Not started yet.' });
    return sendJson(res, 200, { id, status: job.status, stage: job.stage, error: job.error, fileName: job.fileName, size: job.size });
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/api/diskwala/file/')) {
    const id = url.pathname.slice('/api/diskwala/file/'.length).toLowerCase();
    if (!/^[a-f0-9]{16,}$/.test(id) || !dwIsCached(id)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'File not downloaded yet.' })); }
    const meta = dwCacheMeta(id);
    const filePath = dwCacheFile(id);
    const total = fs.statSync(filePath).size;
    const baseName = (meta && meta.fileName) || (id + '.mp4');
    const disp = url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
    const headers = {
      'Content-Type': 'video/mp4',
      'Content-Disposition': disp + '; filename*=UTF-8\'\'' + encodeURIComponent(baseName),
      'Accept-Ranges': 'bytes',
    };
    const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
    if (req.method === 'HEAD') {
      headers['Content-Length'] = total;
      res.writeHead(200, headers);
      return res.end();
    }
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': 'bytes */' + total }); return res.end(); }
      headers['Content-Length'] = end - start + 1;
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
      res.writeHead(206, headers);
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      headers['Content-Length'] = total;
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/resolve') {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) req.destroy();
    });
    req.on('error', () => {});
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(data || '{}'); } catch { return sendJson(res, 400, { error: 'Invalid JSON body.' }); }
      if (!body || typeof body !== 'object') body = {};
      const email = body.email || process.env.FILENEXT_EMAIL || '';
      const password = body.password || process.env.FILENEXT_PASSWORD || '';
      if (!body.link) return sendJson(res, 400, { error: 'Paste a FileNext link first.' });
      if (!email || !password) return sendJson(res, 400, { error: 'Account email and password are required. Use the account fields on the page, or set FILENEXT_EMAIL / FILENEXT_PASSWORD in .env.' });
      try {
        const out = await resolveLink(body.link, email, password);
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, e.status && e.status >= 400 && e.status < 500 ? e.status : 502, { error: e.message || 'Something went wrong.' });
      }
    });
    return;
  }
  if (req.method === 'GET') {
    let rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(405); res.end('Method not allowed');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('FileNext Downloader running at http://localhost:' + PORT);
});
