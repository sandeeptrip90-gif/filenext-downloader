# FileNext Downloader — Liquid Glass

Minimal premium webpage: paste a FileNext share link, then watch or download in original quality.

## Run

```powershell
cd D:\FileNext\webapp
node server.js
```

Open http://localhost:4173

## How it works

Page 1: click **Download** → link field expands → paste link (e.g. `https://videonext.in/s/…`) → submit goes to Page 2.

Page 2: video player + per-file **Play** / **Download** buttons.

Server flow per link: sign in → open share → save file to your drive (`POST /s/{code}/save`) → signed URL via `GET /files/{id}/url?download=1` → browser plays/downloads the original file.

## Account

- Optional: fill **Use my account** on page 1 (email/password are sent only to this local server per request), or
- Set `FILENEXT_EMAIL` / `FILENEXT_PASSWORD` in `.env` (see `.env.example`), then just paste links.

Signed URLs expire in about 6 hours; re-opening the link issues fresh ones.

## DiskWala (no signin)

Page 1 also has a **DiskWala Downloader** card: paste a `diskwala.com/app/…` link — no account, no signin.

- **File info** (`POST /api/diskwala/info`) works anywhere (including the Render deployment): it calls DiskWala's
  public `temp_info` API and shows size/type/uploader. The displayed name is masked by DiskWala and changes per request.
- **Download** (`POST /api/diskwala/download` → `GET /api/diskwala/status` → `GET /api/diskwala/file/:id`):
  DiskWala only serves bytes to its Android app (attested API), so the download runs through the stock app on a
  phone connected to the machine running this server over ADB (scroll → Open File → Download, ad interstitial waited
  out, never tapped). One phone = one job at a time; finished files are cached in `.dw-cache/` and served back to
  the browser with Range support for in-page playback.
- Optional env: `ADB_PATH` (path to adb.exe), `DISKWALA_SPLITS_DIR` (folder with the stock DiskWala APK splits,
  used only if the app is missing on the phone; default `D:\FileNext\diskwala-appWork\extracted`).

> Honest limit: on the public Render deployment there is no phone, so DiskWala shows file info only.
> Run `node server.js` on your own PC with the phone plugged in (USB debugging on) for one-click downloads.
