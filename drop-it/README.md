# Drop it

A tiny, ephemeral file board. Drag a file or a whole folder onto the page, set a
password, and it appears **locked** on every other device until that password is
entered. Everything self-destructs **2 minutes** after upload. Red + white, smooth,
no accounts.

Every drop also pops up a **QR code** for the board, so a phone on the same Wi‑Fi can
scan straight to the live files. The QR button in the header brings the code back
anytime, and the dialog shows the password so it is easy to share.

Built for Netlify Functions + Netlify Blobs, so it works over the internet from any
phone, tablet or laptop — including devices on the same Wi‑Fi.

---

## What's in here

```
drop-it/
├─ netlify.toml                  # publish dir, functions dir, security headers
├─ package.json                  # @netlify/blobs dependency
├─ local_server.py               # optional LAN runner (no Node, no login)
├─ run-local.bat                 # double-click launcher for local_server.py
├─ netlify/
│  └─ functions/
│     ├─ api.mjs                 # protect / unlock / upload / list / download API
│     └─ cleanup.mjs             # every-minute sweep of expired blobs
└─ public/
   ├─ index.html                 # page markup
   ├─ styles.css                 # red + white theme, animations
   ├─ qr.js                      # local QR encoder (MIT, qrcode-generator)
   └─ app.js                     # drag & drop, folder walking, uploads, countdowns
```

No build step, no framework — plain HTML, CSS and JavaScript.

---

## Deploy to Netlify

### Option A — Netlify CLI (no Git needed)

Requires Node 22.12+.

```bash
npm install
npx netlify-cli login
npx netlify-cli deploy --prod
```

The CLI installs `@netlify/blobs`, bundles the functions, deploys `public/`, and prints
your site URL (`https://…netlify.app`). Open it on your phone and start dropping.
Blobs is provisioned automatically — no database, no API keys, nothing to configure.

> Don't use a plain "drag & drop" static deploy for this project: it skips the
> dependency install and function bundling that Drop it needs. Use the CLI or Git.

### Option B — Git + Netlify

1. Push this folder to GitHub/GitLab. Keep `netlify.toml`, `package.json`, `netlify/`
   and `public/` at the repository root.
2. In Netlify: **Add new project → Import an existing project**, pick the repo.
3. Leave the build command empty — Netlify runs `npm install` automatically and bundles
   the functions. Publish directory is already set to `public` in `netlify.toml`, and
   functions are picked up from `netlify/functions`.
4. Deploy.
5. If the project starts private (new Netlify teams default to this), choose
   **Make public** after the first deploy, or go to
   **Project configuration → General → Visitor access → Project visibility** and set
   production to public. Phones need this to open the QR link without logging in.

---

## Run it locally

### Option A — LAN server, no Netlify or Node (Python only)

Double-click `run-local.bat`, or:

```bash
python local_server.py 8080
```

It prints two URLs:

```
This computer : http://localhost:8080
Other devices : http://192.168.0.110:8080
```

Open the second URL on your phone (same Wi‑Fi) and you're done. Files live in memory,
expire after 2 minutes, and are lost when the process stops. If your phone can't connect,
allow Python through Windows Firewall for private networks.

The QR code automatically uses the LAN URL (not `localhost`), even when you open the
site on this computer. Every successful drop pops the QR up; the header QR button
brings it back anytime.

### Option B — Netlify Dev (matches the deployed behavior)

Use Node 22.12 or newer.

```bash
npm install
npm install -g netlify-cli   # once
netlify dev
```

`netlify dev` serves the site and emulates functions + Blobs locally at
`http://localhost:8888`. If it asks to link a site, run `netlify link` first.

> Opening `public/index.html` by double-clicking it will **not** work: the page needs
> the `/api` function. Use `local_server.py`, `netlify dev`, or the deployed URL.

---

## How it works

- **Upload** — the browser asks for a password, calls `POST /api?action=protect` to
  derive a key with PBKDF2-SHA256 (120,000 iterations), then sends the raw bytes to
  `POST /api?action=upload&name=…&type=…` (one request per file, 3 at a time) with
  `X-Drop-Id`, `X-Drop-Salt`, and `X-Drop-Key` headers.
- **Password gate** — the server stores the derived key, never the password. `list`
  redacts names and MIME types until the request carries the matching `X-Drop-Keys`
  header. `unlock` re-derives the key from a password and returns it only on a match.
- **Folders** — dragover/drop uses `webkitGetAsEntry()` to walk directories recursively,
  keeping relative paths (`Holiday/day1.jpg`). Folder drops render as one grouped card.
- **Storage** — each file gets a random 24-char id. Metadata lives at `meta/<id>`, bytes at
  `data/<expiresAt>-<id>` in the `drop-it` Blob store.
- **Live board** — everyone polls `GET /api?action=list` every 2.5 s. Cards animate in,
  count down with a red life bar, and remove themselves at zero. Locked drops appear as
  one protected card per drop.
- **Phone handoff** — after a successful drop, a QR modal opens with a local QR code
  (generated in the browser, no third‑party service). It encodes the board URL and shows
  the drop password, so a phone camera scan opens the site and the sender can read out or
  copy the password. The header QR button reopens it.
- **Expiry** — enforced in three places: list, download, and a scheduled cleanup function
  that runs every minute. Bytes are deleted, not just hidden.
- **Download / preview** — `GET /api?action=file&id=…` requires `X-Drop-Key` for protected
  files and streams the file with `Content-Disposition: attachment`. Only safe raster
  images (PNG/JPEG/GIF/WebP/AVIF) can render inline; everything else — including SVG and
  HTML — is forced to download.

---

## Limits (important)

| Limit | Value | Why |
| --- | --- | --- |
| File size | **4 MB** | Netlify's 6 MB function payload is base64-encoded, so binary uploads cap out around 4.5 MB |
| Live files on the board | 80 | keeps listing and cleanup fast |
| File lifetime | **2 minutes** | by design |
| Files per single drop | 120 | keeps the queue usable |
| Password length | 6–128 characters | short enough to type, long enough to matter |

The 4 MB ceiling is a Netlify platform limit, not a setting you can raise through
configuration. Great for photos, PDFs, documents, code and short clips. For multi‑hundred‑MB
files you'd need a different transport (a LAN server or direct-to-object-storage uploads).

The board is **public**: anyone with the site URL can see that a drop exists, how many
files it has, and a total size. Names, MIME types, previews and downloads stay hidden
behind the password. Passwords are checked server-side with PBKDF2; the raw password is
never stored. This is access control, not end-to-end encryption — files are stored in
Blobs for their 2-minute life and are deleted automatically. On Netlify everything travels
over HTTPS; the Python LAN runner uses plain HTTP, so treat it as a same-Wi‑Fi convenience.

---

## Tweaking it

- Lifetime: change `TTL_MS` at the top of `netlify/functions/api.mjs` (and the copy in
  `index.html`).
- Size cap: change `MAX_FILE_BYTES` in `api.mjs` and `MAX_BYTES` in `public/app.js`.
  Keep it under 4.5 MB — binary function requests are base64-encoded into the 6 MB limit.
- Colors/fonts: CSS variables at the top of `public/styles.css`. The palette is
  intentionally red + white: `--pink` is `#C12B2E`, `--violet` is a darker red, and
  `--cyan` is a lighter red (the old names are aliases so component rules stay stable).
  Fonts: `--font-display`, `--font-body`.
- Password rules: `MIN_PASSWORD`, `MAX_PASSWORD`, and `KDF_ITERATIONS` in both
  `netlify/functions/api.mjs` and `local_server.py`. Keep the two implementations in sync.
- QR look/behavior: `qrSvgFor()` and `openQr()` in `public/app.js`; styling under
  “QR modal” in `public/styles.css`.
- Poll speed: `POLL_MS` in `public/app.js` (2500 ms by default).

## Troubleshooting

- **"Reconnecting…" forever** — the API function isn't running. Check `netlify dev`, or
  the Functions tab in the Netlify dashboard for errors.
- **QR points at `localhost`** — use `local_server.py` (it advertises the LAN IP) or the
  deployed Netlify URL. `localhost` only exists on the computer that opened the page.
- **Phone can't open the QR link** — make sure both devices are on the same Wi‑Fi and
  allow Python through the Windows firewall for private networks.
- **"Wrong password"** — passwords are case-sensitive and must match the one shown in the
  sender's QR dialog. There is no reset: the sender can drop the files again with a new
  password.
- **Sender no longer sees their own files** — the unlock key is kept in `sessionStorage`
  for that tab. Reloading keeps it, but opening a fresh tab or browser clears it; enter
  the password again.
- **Uploads fail with 413** — the file is over the platform limit. Keep files under 4 MB.
- **Blobs errors after deploy** — redeploy so `@netlify/blobs` is installed; it is listed
  in `package.json`.
- **Fonts look plain** — Google Fonts is blocked or offline; the system font fallback is used.
