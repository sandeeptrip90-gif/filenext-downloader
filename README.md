# FileNext Downloader — Liquid Glass

Minimal premium webpage: paste a FileNext share link, watch instantly or download in original quality. No sign-in on the page.

## Pages

- **Page 1:** Download button + always-visible link input
- **Page 2:** video player (auto-play) + per-file Play / Download buttons

## Files

- `public/index.html` — page structure (hero + player views)
- `public/styles.css` — iOS 27 Liquid Glass styling
- `public/app.js` — link submit, player, blob downloads with progress
- `server.js` — Node server: serves the page and resolves links (`POST /api/resolve`)
- `package.json` — start script (`node server.js`), no dependencies

## How it works

Server flow per link: sign in (configured account) → open share → save file to your drive (`POST /s/{code}/save`) → signed URL via `GET /files/{id}/url?download=1` → browser plays/downloads the original file.

## Run locally

```powershell
cd D:\FileNext\webapp
node server.js
# open http://localhost:4173
```

## Deploy on Render

- **Build command:** (auto-detected, nothing needed — no dependencies)
- **Start command:** `node server.js`
- **Environment variables (required):**
  - `FILENEXT_EMAIL` — account email used server-side
  - `FILENEXT_PASSWORD` — account password used server-side
- `PORT` is provided by Render automatically.

Signed URLs expire in about 6 hours; re-opening the link issues fresh ones.
