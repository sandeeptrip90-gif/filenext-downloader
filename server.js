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
