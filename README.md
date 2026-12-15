# FileNext Downloader — Liquid Glass Webpage

Minimal premium webpage: paste a FileNext share link, watch instantly or download in original quality.

## Pages

- **Page 1:** Download button + always-visible link input
- **Page 2:** video player (auto-play) + per-file Play / Download buttons

## Files

- `index.html` — page structure (hero + player views)
- `styles.css` — iOS 27 Liquid Glass styling
- `app.js` — link submit, resolve request, player, blob downloads with progress

## Backend required

The page calls `POST /api/resolve` on the same origin (login → save to drive → signed URL).
Serve it with the local Node server (`server.js`, kept private — not in this repo):

```powershell
cd D:\FileNext\webapp
node server.js
# open http://localhost:4173
```

No sign-in needed on the page itself; the server uses its configured account from `.env`.
