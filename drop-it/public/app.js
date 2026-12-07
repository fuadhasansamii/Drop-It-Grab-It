/* Drop it — client */
(() => {
  "use strict";

  const API = "/api";
  const MAX_BYTES = 4 * 1024 * 1024;
  const POLL_MS = 2500;
  const UPLOAD_CONCURRENCY = 3;
  const MAX_FILES_PER_DROP = 120;
  const MIN_PASSWORD = 6;
  const KEY_STORE = "dropit.keys.v1";
  const MAX_STORED_KEYS = 24;
  const SKIP_NAMES = new Set([
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    "__MACOSX",
    "node_modules",
    ".git",
    "$RECYCLE.BIN",
    "System Volume Information",
  ]);

  const $ = (sel, root = document) => root.querySelector(sel);

  const els = {
    dropzone: $("#dropzone"),
    dzTitle: $("#dzTitle"),
    fileInput: $("#fileInput"),
    folderInput: $("#folderInput"),
    pickFiles: $("#pickFiles"),
    pickFolder: $("#pickFolder"),
    queue: $("#uploadQueue"),
    grid: $("#grid"),
    folderGrid: $("#folderGrid"),
    empty: $("#empty"),
    count: $("#countBadge"),
    status: $("#status"),
    statusText: $("#statusText"),
    copy: $("#copyLink"),
    showQr: $("#showQr"),
    toasts: $("#toasts"),
    lightbox: $("#lightbox"),
    lightboxImg: $("#lbImg"),
    lightboxName: $("#lbName"),
    lightboxDl: $("#lbDl"),
    lightboxClose: $("#lbClose"),
    pwModal: $("#pwModal"),
    pwForm: $("#pwForm"),
    pwEyebrow: $("#pwEyebrow"),
    pwTitle: $("#pwTitle"),
    pwSub: $("#pwSub"),
    pwInput: $("#pwInput"),
    pwToggle: $("#pwToggle"),
    pwError: $("#pwError"),
    pwSubmit: $("#pwSubmit"),
    pwNote: $("#pwNote"),
    qrModal: $("#qrModal"),
    qrPanel: $(".qr-panel"),
    qrCode: $("#qrCode"),
    qrTitle: $("#qrTitle"),
    qrSub: $("#qrSub"),
    qrUrl: $("#qrUrl"),
    qrOpen: $("#qrOpen"),
    qrCopy: $("#qrCopy"),
    qrPass: $("#qrPass"),
    qrPassValue: $("#qrPassValue"),
    qrPassCopy: $("#qrPassCopy"),
    qrNote: $("#qrNote"),
    qrClose: $("#qrClose"),
  };

  const state = {
    files: new Map(),
    groups: new Map(),
    locked: new Map(),
    lockedCount: 0,
    unlocked: loadUnlocked(),
    offset: 0,
    polling: false,
    pollAgain: false,
    pollTimer: 0,
    lastFocus: null,
    shareUrl: "",
    sharePromise: null,
    qrLastFocus: null,
    qrCloseTimer: 0,
    lastPassword: "",
    pwLastFocus: null,
    pwMode: "",
    pwDrop: "",
    pwTasks: null,
    pwBusy: false,
    lightboxMeta: null,
    lightboxUrl: "",
  };

  /* ---------- tiny helpers ---------- */

  const svg = (inner, extra = "") =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${inner}</svg>`;

  const ICONS = {
    image: svg('<rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.6" cy="8.6" r="1.4"/><path d="m21 15-4.6-4.6L7 20"/>'),
    video: svg('<rect x="3" y="4" width="18" height="16" rx="4"/><path d="m10 9 5 3-5 3Z" fill="currentColor" stroke="none"/>'),
    audio: svg('<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>'),
    zip: svg('<path d="M4 7a2 2 0 0 1 2-2h5l2 2h5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/><path d="M13 10h1M13 13h1M13 16h1"/>'),
    pdf: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>'),
    code: svg('<path d="m8.5 7-5 5 5 5"/><path d="m15.5 7 5 5-5 5"/>'),
    file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>'),
    folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'),
    lock: svg('<rect x="4" y="10" width="16" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.4" fill="currentColor" stroke="none"/>'),
    download: svg('<path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/>'),
  };

  const KB = 1024;

  function loadUnlocked() {
    const map = new Map();
    try {
      const raw = JSON.parse(sessionStorage.getItem(KEY_STORE) || "{}");
      if (!raw || typeof raw !== "object") return map;
      for (const [drop, key] of Object.entries(raw)) {
        if (/^[a-f0-9]{24}$/.test(drop) && /^[a-f0-9]{64}$/.test(key)) {
          map.set(drop, key);
        }
      }
    } catch {
      /* private mode / disabled storage */
    }
    return map;
  }

  function saveUnlocked() {
    try {
      const obj = {};
      for (const [drop, key] of state.unlocked) obj[drop] = key;
      sessionStorage.setItem(KEY_STORE, JSON.stringify(obj));
    } catch {
      /* storage is best-effort */
    }
  }

  function rememberKey(drop, key) {
    if (!/^[a-f0-9]{24}$/.test(drop) || !/^[a-f0-9]{64}$/.test(key)) return;
    state.unlocked.delete(drop);
    state.unlocked.set(drop, key);
    while (state.unlocked.size > MAX_STORED_KEYS) {
      state.unlocked.delete(state.unlocked.keys().next().value);
    }
    saveUnlocked();
  }

  function keyHeader() {
    const parts = [];
    for (const [drop, key] of state.unlocked) parts.push(`${drop}:${key}`);
    return parts.join(",");
  }

  function formatBytes(n) {
    if (!Number.isFinite(n)) return "—";
    if (n < KB) return `${n} B`;
    if (n < KB * KB) return `${(n / KB).toFixed(n < 10 * KB ? 1 : 0)} KB`;
    if (n < KB * KB * KB) return `${(n / (KB * KB)).toFixed(n < 10 * KB * KB ? 1 : 0)} MB`;
    return `${(n / (KB * KB * KB)).toFixed(1)} GB`;
  }

  function formatTime(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  const basename = (p) => String(p || "").split("/").pop() || "file";

  function extOf(name) {
    const i = name.lastIndexOf(".");
    return i > 0 ? name.slice(i + 1).toLowerCase() : "";
  }

  function kindOf(name, type = "") {
    const ext = extOf(name);
    if (type.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "heic", "bmp"].includes(ext)) return "image";
    if (type.startsWith("video/") || ["mp4", "mov", "webm", "mkv", "avi"].includes(ext)) return "video";
    if (type.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "audio";
    if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "zip";
    if (ext === "pdf") return "pdf";
    if (["js", "mjs", "ts", "tsx", "jsx", "html", "css", "json", "md", "txt", "py", "java", "c", "cpp", "cs", "go", "rs", "sh", "yml", "yaml", "xml", "sql"].includes(ext)) return "code";
    return "file";
  }

  const PREVIEW_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
  const PREVIEW_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);

  function isPreviewable(meta) {
    if (PREVIEW_TYPES.has(meta.type)) return true;
    if (!meta.type || meta.type === "application/octet-stream") {
      return PREVIEW_EXT.has(extOf(meta.name));
    }
    return false;
  }

  const fileUrl = (id, inline) =>
    `${API}?action=file&id=${encodeURIComponent(id)}${inline ? "&inline=1" : ""}`;

  const remainingOf = (meta) => meta.expiresAt - state.offset - Date.now();

  const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

  function boardUrl() {
    const url = new URL(location.href);
    url.hash = "";
    url.search = "";
    return url.href;
  }

  const isLoopbackHost = () => LOOPBACK.has(String(location.hostname).toLowerCase());

  function isLoopbackUrl(value) {
    try {
      return LOOPBACK.has(new URL(value).hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  async function getShareUrl() {
    if (state.shareUrl) return state.shareUrl;
    if (state.sharePromise) return state.sharePromise;

    state.sharePromise = (async () => {
      if (!isLoopbackHost()) return boardUrl();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      try {
        const res = await fetch(`${API}?action=info&t=${Date.now()}`, {
          cache: "no-store",
          signal: ctrl.signal,
        });
        if (res.ok) {
          const data = await res.json();
          if (data && typeof data.url === "string" && /^https?:\/\//i.test(data.url)) {
            return data.url;
          }
        }
      } catch {
        /* fall through to the browser URL */
      } finally {
        clearTimeout(timer);
      }
      return boardUrl();
    })();

    try {
      state.shareUrl = await state.sharePromise;
      return state.shareUrl;
    } finally {
      state.sharePromise = null;
    }
  }

  function qrSvgFor(url) {
    if (typeof qrcode !== "function") return "";
    try {
      const qr = qrcode(0, "M");
      qr.addData(url);
      qr.make();
      return qr.createSvgTag({
        cellSize: 8,
        margin: 16,
        scalable: true,
        alt: `QR code for ${url}`,
        title: "Drop it QR code",
      });
    } catch {
      return "";
    }
  }

  function updateScrollLock() {
    const locked =
      els.lightbox.classList.contains("is-open") ||
      els.qrModal.classList.contains("is-open") ||
      els.pwModal.classList.contains("is-open");
    document.body.classList.toggle("no-scroll", locked);
  }

  function toast(message, tone = "info", ms = 3400) {
    const el = document.createElement("div");
    el.className = `toast toast-${tone}`;
    el.setAttribute("role", "status");
    const dot = document.createElement("span");
    dot.className = "toast-dot";
    const text = document.createElement("span");
    text.textContent = message;
    el.append(dot, text);
    els.toasts.append(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      el.classList.add("hide");
      setTimeout(() => el.remove(), 300);
    }, ms);
  }

  function setStatus(kind, text) {
    els.status.dataset.state = kind;
    els.statusText.textContent = text;
  }

  /* ---------- polling ---------- */

  function schedulePoll(delay = POLL_MS) {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, delay);
  }

  async function poll() {
    if (state.polling) {
      state.pollAgain = true;
      return;
    }
    state.polling = true;
    const ctrl = new AbortController();
    const cutoff = setTimeout(() => ctrl.abort(), 12000);

    try {
      const headers = {};
      const keys = keyHeader();
      if (keys) headers["x-drop-keys"] = keys;
      const res = await fetch(`${API}?action=list&t=${Date.now()}`, {
        cache: "no-store",
        signal: ctrl.signal,
        headers,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.files)) throw new Error("Bad payload");
      state.offset = (data.now || Date.now()) - Date.now();
      syncBoard(data.files);
      setStatus("live", "Live");
    } catch {
      setStatus("down", "Reconnecting…");
    } finally {
      clearTimeout(cutoff);
      state.polling = false;
      if (state.pollAgain) {
        state.pollAgain = false;
        schedulePoll(80);
      } else {
        schedulePoll(document.hidden ? 8000 : POLL_MS);
      }
    }
  }

  function syncBoard(files) {
    const unlockedSeen = new Set();
    const fresh = [];
    const lockedByDrop = new Map();

    for (const meta of files) {
      if (!meta || !meta.id) continue;

      if (meta.locked) {
        if (!meta.drop) continue;
        let group = lockedByDrop.get(meta.drop);
        if (!group) {
          group = {
            drop: meta.drop,
            count: 0,
            size: 0,
            createdAt: meta.createdAt || Date.now(),
            expiresAt: meta.expiresAt || Date.now(),
          };
          lockedByDrop.set(meta.drop, group);
        }
        group.count += 1;
        group.size += meta.size || 0;
        group.createdAt = Math.min(group.createdAt, meta.createdAt || group.createdAt);
        group.expiresAt = Math.max(group.expiresAt, meta.expiresAt || group.expiresAt);
        continue;
      }

      unlockedSeen.add(meta.id);
      const local = state.files.get(meta.id);
      if (local) {
        local.meta = meta;
      } else if (remainingOf(meta) > 0) {
        fresh.push(meta);
      }
    }

    // Add oldest-first so prepend() leaves the newest item at the top.
    for (let i = fresh.length - 1; i >= 0; i--) addFile(fresh[i]);
    for (const id of Array.from(state.files.keys())) {
      if (!unlockedSeen.has(id)) removeFile(id);
    }
    syncLocked(lockedByDrop);
    updateCount();
  }

  function syncLocked(lockedByDrop) {
    for (const [drop, group] of lockedByDrop) {
      const current = state.locked.get(drop);
      if (current) {
        current.count = group.count;
        current.size = group.size;
        current.createdAt = group.createdAt;
        current.expiresAt = group.expiresAt;
        updateLockedCard(current);
      } else {
        const item = buildLockedCard(group);
        els.grid.prepend(item.card);
        state.locked.set(drop, item);
      }
    }

    for (const drop of Array.from(state.locked.keys())) {
      if (!lockedByDrop.has(drop)) removeLocked(drop);
    }

    state.lockedCount = Array.from(state.locked.values()).reduce(
      (sum, item) => sum + item.count,
      0
    );
  }

  function buildLockedCard(group) {
    const card = document.createElement("article");
    card.className = "file-card lock-card";
    card.dataset.drop = group.drop;
    card.innerHTML = `
      <div class="card-top">
        <span class="ico" data-kind="lock">${ICONS.lock}</span>
        <span class="lock-tag">Protected</span>
      </div>
      <p class="file-name"></p>
      <div class="file-meta">
        <span class="size"></span>
        <span class="time"></span>
      </div>
      <div class="life"><span></span></div>
      <button class="lock-unlock" type="button">Unlock</button>
    `;

    const item = {
      ...group,
      card,
      nameEl: card.querySelector(".file-name"),
      sizeEl: card.querySelector(".size"),
      timeEl: card.querySelector(".time"),
      lifeEl: card.querySelector(".life span"),
      lastSec: -1,
    };

    const open = () => openPasswordModal({ mode: "unlock", drop: group.drop });
    card.addEventListener("click", open);
    card.querySelector(".lock-unlock").addEventListener("click", (event) => {
      event.stopPropagation();
      open();
    });

    updateLockedCard(item);
    return item;
  }

  function updateLockedCard(item) {
    item.nameEl.textContent =
      item.count === 1 ? "Protected file" : `${item.count} protected files`;
    item.sizeEl.textContent = formatBytes(item.size);
    item.timeEl.textContent = formatTime(item.expiresAt - state.offset - Date.now());
    if (item.lastSec !== undefined) item.lastSec = -1;
  }

  function removeLocked(drop) {
    const item = state.locked.get(drop);
    if (!item) return;
    state.locked.delete(drop);
    state.lockedCount = Math.max(0, state.lockedCount - item.count);
    item.card.classList.add("leaving");
    setTimeout(() => item.card.remove(), 260);
    updateCount();
  }

  /* ---------- board rendering ---------- */

  function updateCount() {
    const n = state.files.size + state.lockedCount;
    els.count.textContent = String(n);
    els.count.classList.toggle("is-zero", n === 0);
    els.empty.hidden = n > 0;
  }

  function addFile(meta) {
    const slash = String(meta.name || "").indexOf("/");
    if (slash > 0) {
      const groupName = meta.name.slice(0, slash);
      const group = ensureGroup(groupName);
      const row = buildRow(meta);
      group.list.prepend(row);
      group.rows.set(meta.id, row);
      group.count += 1;
      group.size += meta.size || 0;
      updateGroupMeta(group);
      state.files.set(meta.id, { meta, group, row, timeEl: row.querySelector(".row-time") });
    } else {
      const built = buildCard(meta);
      els.grid.prepend(built.card);
      state.files.set(meta.id, { meta, card: built.card, lifeEl: built.life, timeEl: built.time });
    }
    updateCount();
  }

  function ensureGroup(name) {
    const existing = state.groups.get(name);
    if (existing) return existing;

    const el = document.createElement("article");
    el.className = "folder-card";

    const head = document.createElement("header");
    head.className = "folder-head";

    const tile = document.createElement("span");
    tile.className = "ico";
    tile.dataset.kind = "folder";
    tile.innerHTML = ICONS.folder;

    const info = document.createElement("div");
    info.className = "folder-info";

    const title = document.createElement("h3");
    title.className = "folder-name";
    title.textContent = name;
    title.title = name;

    const metaLine = document.createElement("p");
    metaLine.className = "folder-meta";

    const list = document.createElement("ul");
    list.className = "folder-list";

    info.append(title, metaLine);
    head.append(tile, info);
    el.append(head, list);
    els.folderGrid.prepend(el);

    const group = { name, el, list, rows: new Map(), count: 0, size: 0, metaLine };
    state.groups.set(name, group);
    return group;
  }

  function updateGroupMeta(group) {
    const label = group.count === 1 ? "file" : "files";
    group.metaLine.textContent = `${group.count} ${label} · ${formatBytes(group.size)}`;
  }

  function buildRow(meta) {
    const kind = kindOf(meta.name, meta.type);
    const row = document.createElement("li");
    row.className = "folder-row";
    row.dataset.id = meta.id;

    const ico = document.createElement("span");
    ico.className = "row-ico";
    ico.dataset.kind = kind;
    ico.innerHTML = ICONS[kind] || ICONS.file;

    const link = document.createElement("button");
    link.type = "button";
    link.className = "row-name";
    link.textContent = basename(meta.name);
    link.title = meta.name;
    link.addEventListener("click", () => downloadFile(meta));

    const size = document.createElement("span");
    size.className = "row-size";
    size.textContent = formatBytes(meta.size);

    const time = document.createElement("span");
    time.className = "row-time";
    time.textContent = formatTime(remainingOf(meta));

    const dl = document.createElement("button");
    dl.type = "button";
    dl.className = "row-dl";
    dl.setAttribute("aria-label", `Download ${basename(meta.name)}`);
    dl.title = "Download";
    dl.innerHTML = ICONS.download;
    dl.addEventListener("click", () => downloadFile(meta));

    row.append(ico, link, size, time, dl);
    return row;
  }

  function buildCard(meta) {
    const kind = kindOf(meta.name, meta.type);
    const card = document.createElement("article");
    card.className = "file-card";
    card.dataset.id = meta.id;
    card.dataset.kind = kind;

    card.innerHTML = `
      <div class="card-top">
        <span class="ico" data-kind="${kind}">${ICONS[kind] || ICONS.file}</span>
        <button class="dl-btn" type="button" aria-label="Download" title="Download">${ICONS.download}</button>
      </div>
      <p class="file-name"></p>
      <div class="file-meta">
        <span class="size">${formatBytes(meta.size)}</span>
        <span class="time"></span>
      </div>
      <div class="life"><span></span></div>
    `;

    const nameEl = card.querySelector(".file-name");
    nameEl.textContent = meta.name;
    nameEl.title = meta.name;

    const dl = card.querySelector(".dl-btn");
    dl.addEventListener("click", (event) => {
      event.stopPropagation();
      downloadFile(meta);
    });

    const time = card.querySelector(".time");
    time.textContent = formatTime(remainingOf(meta));

    const previewable = isPreviewable(meta);
    card.title = previewable ? "Click to preview" : "Click to download";
    card.addEventListener("click", (event) => {
      if (event.target.closest(".dl-btn")) return;
      if (previewable) {
        openLightbox(meta);
      } else {
        downloadFile(meta);
      }
    });

    return { card, life: card.querySelector(".life span"), time };
  }

  async function fetchFileBlob(meta, inline) {
    const headers = {};
    const key = meta.drop ? state.unlocked.get(meta.drop) : "";
    if (key) headers["x-drop-key"] = key;

    const res = await fetch(fileUrl(meta.id, inline), {
      cache: "no-store",
      headers,
    });
    if (!res.ok) {
      let message = `Download failed (${res.status})`;
      try {
        const data = await res.json();
        if (data && data.error) message = data.error;
      } catch {
        /* not JSON */
      }
      throw new Error(message);
    }
    return res.blob();
  }

  async function downloadFile(meta) {
    try {
      const blob = await fetchFileBlob(meta, false);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = basename(meta.name);
      a.rel = "noopener";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
    } catch (err) {
      toast(err.message || "Download failed", "error", 4600);
    }
  }

  function removeFile(id) {
    const item = state.files.get(id);
    if (!item) return;
    state.files.delete(id);

    if (item.row) {
      item.row.classList.add("leaving");
      setTimeout(() => item.row.remove(), 240);
      const group = item.group;
      if (group) {
        group.rows.delete(id);
        group.count = Math.max(0, group.count - 1);
        group.size = Math.max(0, group.size - (item.meta.size || 0));
        if (group.count === 0) {
          state.groups.delete(group.name);
          group.el.classList.add("leaving");
          setTimeout(() => group.el.remove(), 300);
        } else {
          updateGroupMeta(group);
        }
      }
    } else if (item.card) {
      item.card.classList.add("leaving");
      setTimeout(() => item.card.remove(), 260);
    }

    updateCount();
  }

  function tick() {
    const now = Date.now();

    for (const [id, item] of state.files) {
      const meta = item.meta;
      const remaining = meta.expiresAt - state.offset - now;

      if (remaining <= 0) {
        removeFile(id);
        continue;
      }

      if (item.lifeEl) {
        const total = Math.max(1, meta.expiresAt - meta.createdAt);
        item.lifeEl.style.width = `${Math.min(100, (remaining / total) * 100)}%`;
      }

      const seconds = Math.ceil(remaining / 1000);
      if (item.lastSec !== seconds) {
        item.lastSec = seconds;
        if (item.timeEl) item.timeEl.textContent = formatTime(remaining);
        const el = item.card || item.row;
        if (el) el.classList.toggle("is-urgent", remaining <= 20000);
      }
    }

    for (const [drop, item] of Array.from(state.locked)) {
      const remaining = item.expiresAt - state.offset - now;
      if (remaining <= 0) {
        removeLocked(drop);
        continue;
      }

      const total = Math.max(1, item.expiresAt - item.createdAt);
      if (item.lifeEl) {
        item.lifeEl.style.width = `${Math.min(100, (remaining / total) * 100)}%`;
      }

      const seconds = Math.ceil(remaining / 1000);
      if (item.lastSec !== seconds) {
        item.lastSec = seconds;
        if (item.timeEl) item.timeEl.textContent = formatTime(remaining);
        item.card.classList.toggle("is-urgent", remaining <= 20000);
      }
    }

    window.setTimeout(tick, 250);
  }

  /* ---------- uploads ---------- */

  function isJunkPath(path) {
    return String(path)
      .split("/")
      .some((part) => SKIP_NAMES.has(part));
  }

  async function ingest(pairs) {
    const tasks = [];
    let skippedBig = 0;
    let skippedJunk = 0;
    let overflow = false;

    for (const pair of pairs) {
      if (!pair || !pair.file) continue;
      const file = pair.file;
      const path = pair.path || file.name;

      if (!file.size || isJunkPath(path)) {
        skippedJunk++;
        continue;
      }
      if (file.size > MAX_BYTES) {
        skippedBig++;
        continue;
      }
      if (tasks.length >= MAX_FILES_PER_DROP) {
        overflow = true;
        break;
      }
      tasks.push({ file, path });
    }

    if (skippedBig) {
      toast(`${skippedBig} file${skippedBig === 1 ? "" : "s"} over 4 MB skipped`, "error", 4600);
    }
    if (overflow) {
      toast(`Only the first ${MAX_FILES_PER_DROP} files were queued`, "info", 4600);
    }
    if (!tasks.length) {
      if (!skippedBig && !skippedJunk) toast("Nothing to upload", "info");
      return;
    }

    promptProtect(tasks);
  }

  /* ---------- password gate ---------- */

  async function postJson(action, payload) {
    const res = await fetch(`${API}?action=${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  async function protectDrop(password) {
    const data = await postJson("protect", { password });
    if (!data.drop || !data.salt || !data.key) {
      throw new Error("Could not protect this drop.");
    }
    return { drop: data.drop, salt: data.salt, key: data.key };
  }

  async function unlockDrop(drop, password) {
    const data = await postJson("unlock", { drop, password });
    if (!data.key) throw new Error("Could not unlock this drop.");
    return data;
  }

  function promptProtect(tasks) {
    if (!tasks.length) return;

    if (!els.pwModal.hidden) {
      if (state.pwMode === "create" && state.pwTasks) {
        state.pwTasks.push(...tasks);
        toast("Added to the same protected drop", "info");
      } else {
        toast("Finish the current password first", "info");
      }
      return;
    }

    openPasswordModal({ mode: "create", tasks });
  }

  function openPasswordModal(options) {
    state.pwMode = options.mode;
    state.pwDrop = options.drop || "";
    state.pwTasks = options.mode === "create" ? options.tasks || [] : null;
    state.pwBusy = false;

    els.pwError.textContent = "";
    els.pwInput.value = "";
    els.pwInput.type = "password";
    els.pwToggle.textContent = "Show";
    els.pwSubmit.disabled = false;

    if (options.mode === "create") {
      els.pwEyebrow.textContent = "protect this drop";
      els.pwTitle.textContent = "Set a password";
      els.pwSub.textContent =
        "Other devices need this password before they can see or download these files.";
      els.pwSubmit.textContent = "Protect & upload";
      els.pwNote.textContent =
        `At least ${MIN_PASSWORD} characters. Files still vanish 2 minutes after upload.`;
      els.pwInput.setAttribute("autocomplete", "new-password");
    } else {
      els.pwEyebrow.textContent = "unlock this drop";
      els.pwTitle.textContent = "Enter the password";
      els.pwSub.textContent =
        "The sender set a password for these files. Enter it to reveal and download them.";
      els.pwSubmit.textContent = "Unlock";
      els.pwNote.textContent = "Files still vanish 2 minutes after upload.";
      els.pwInput.setAttribute("autocomplete", "current-password");
    }

    state.pwLastFocus = els.pwModal.hidden ? document.activeElement : state.pwLastFocus;
    els.pwModal.hidden = false;
    requestAnimationFrame(() => {
      els.pwModal.classList.add("is-open");
      updateScrollLock();
      els.pwInput.focus();
    });
  }

  function closePasswordModal(options = {}) {
    if (els.pwModal.hidden) return;

    const wasCreating = state.pwMode === "create";
    const hadTasks = !!(state.pwTasks && state.pwTasks.length);

    els.pwModal.classList.remove("is-open");
    updateScrollLock();

    if (!options.keepTasks) state.pwTasks = null;

    if (!options.silent && wasCreating && hadTasks) {
      toast("Upload cancelled", "info");
    }

    setTimeout(() => {
      if (!els.pwModal.classList.contains("is-open")) els.pwModal.hidden = true;
    }, 240);

    if (state.pwLastFocus && typeof state.pwLastFocus.focus === "function") {
      state.pwLastFocus.focus();
    }
    state.pwLastFocus = null;
  }

  function showPwError(message) {
    els.pwError.textContent = message;
  }

  async function submitPassword(event) {
    event.preventDefault();
    if (state.pwBusy) return;

    const password = els.pwInput.value;
    if (password.length < MIN_PASSWORD) {
      showPwError(`Use at least ${MIN_PASSWORD} characters.`);
      return;
    }
    if (password.length > 128) {
      showPwError("That password is too long.");
      return;
    }

    state.pwBusy = true;
    els.pwSubmit.disabled = true;
    els.pwError.textContent = "";

    const creating = state.pwMode === "create";
    els.pwSubmit.textContent = creating ? "Protecting…" : "Checking…";

    try {
      if (creating) {
        const tasks = state.pwTasks || [];
        const creds = await protectDrop(password);
        rememberKey(creds.drop, creds.key);
        state.lastPassword = password;
        closePasswordModal({ silent: true });
        if (tasks.length) uploadAll(tasks, creds, password);
      } else {
        const data = await unlockDrop(state.pwDrop, password);
        rememberKey(state.pwDrop, data.key);
        state.lastPassword = password;
        closePasswordModal({ silent: true });
        toast("Drop unlocked", "success");
        poll();
      }
    } catch (err) {
      showPwError(err.message || "Something went wrong.");
    } finally {
      state.pwBusy = false;
      els.pwSubmit.disabled = false;
      els.pwSubmit.textContent = creating ? "Protect & upload" : "Unlock";
    }
  }

  /* ---------- uploads ---------- */

  function makeQueueItem(task) {
    const row = document.createElement("div");
    row.className = "queue-item";
    row.innerHTML = `
      <span class="q-ico">${ICONS.file}</span>
      <span class="q-name"></span>
      <span class="q-pct">0%</span>
      <span class="q-bar"><span></span></span>
    `;
    row.querySelector(".q-name").textContent = task.path;
    els.queue.append(row);
    return {
      row,
      bar: row.querySelector(".q-bar span"),
      pct: row.querySelector(".q-pct"),
    };
  }

  function dismissQueueItem(row) {
    row.classList.add("leaving");
    setTimeout(() => {
      row.remove();
      if (!els.queue.children.length) els.queue.classList.remove("is-active");
    }, 220);
  }

  async function uploadAll(tasks, creds, password) {
    const rendered = tasks.map((task) => ({ ...task, ui: makeQueueItem(task) }));
    const uploaded = [];
    els.queue.classList.add("is-active");

    let next = 0;
    const workers = Array.from(
      { length: Math.min(UPLOAD_CONCURRENCY, rendered.length) },
      async () => {
        while (next < rendered.length) {
          const item = rendered[next++];
          if (!item) continue;
          const result = await uploadOne(item, creds);

          if (result.ok) {
            uploaded.push({ path: item.path, file: result.file });
            item.ui.row.classList.add("is-done");
            item.ui.bar.style.width = "100%";
            item.ui.pct.textContent = "✓";
            setTimeout(() => dismissQueueItem(item.ui.row), 1200);
          } else {
            item.ui.row.classList.add("is-error");
            item.ui.pct.textContent = "!";
            toast(`${basename(item.path)} — ${result.error}`, "error", 5200);
            setTimeout(() => dismissQueueItem(item.ui.row), 6000);
          }
        }
      }
    );

    await Promise.all(workers);
    schedulePoll(120);
    if (uploaded.length) {
      setTimeout(() => showDropQr(uploaded, password), 650);
    }
  }

  function uploadOne(item, creds) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      const query =
        `action=upload&name=${encodeURIComponent(item.path)}` +
        `&type=${encodeURIComponent(item.file.type || "application/octet-stream")}`;

      xhr.open("POST", `${API}?${query}`);
      xhr.responseType = "json";
      xhr.timeout = 120000;
      xhr.setRequestHeader("x-drop-id", creds.drop);
      xhr.setRequestHeader("x-drop-salt", creds.salt);
      xhr.setRequestHeader("x-drop-key", creds.key);

      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        const ratio = Math.min(0.99, event.loaded / event.total);
        item.ui.bar.style.width = `${ratio * 100}%`;
        item.ui.pct.textContent = `${Math.round(ratio * 100)}%`;
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          item.ui.pct.textContent = "100%";
          resolve({ ok: true, file: xhr.response && xhr.response.file });
        } else {
          const message =
            (xhr.response && xhr.response.error) || `Upload failed (${xhr.status})`;
          resolve({ ok: false, error: message });
        }
      };

      xhr.onerror = () => resolve({ ok: false, error: "Network error" });
      xhr.ontimeout = () => resolve({ ok: false, error: "Upload timed out" });
      xhr.send(item.file);
    });
  }

  /* ---------- inputs & drag/drop ---------- */

  function openPicker(input) {
    input.value = "";
    input.click();
  }

  els.pickFiles.addEventListener("click", (event) => {
    event.stopPropagation();
    openPicker(els.fileInput);
  });

  els.pickFolder.addEventListener("click", (event) => {
    event.stopPropagation();
    openPicker(els.folderInput);
  });

  els.queue.addEventListener("click", (event) => event.stopPropagation());

  els.dropzone.addEventListener("click", () => openPicker(els.fileInput));

  els.dropzone.addEventListener("keydown", (event) => {
    if (event.target !== els.dropzone) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openPicker(els.fileInput);
    }
  });

  els.fileInput.addEventListener("change", () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = "";
    ingest(files.map((file) => ({ file, path: file.name })));
  });

  els.folderInput.addEventListener("change", () => {
    const files = Array.from(els.folderInput.files || []);
    els.folderInput.value = "";
    ingest(files.map((file) => ({ file, path: file.webkitRelativePath || file.name })));
  });

  window.addEventListener("paste", (event) => {
    const files = Array.from((event.clipboardData && event.clipboardData.files) || []);
    if (!files.length) return;
    event.preventDefault();
    const stamp = Date.now();
    ingest(
      files.map((file, index) => ({
        file,
        path: file.name || `pasted-${stamp}-${index + 1}.png`,
      }))
    );
  });

  const hasFiles = (event) => {
    const types = event.dataTransfer && event.dataTransfer.types;
    return !!types && Array.from(types).includes("Files");
  };

  let dragDepth = 0;

  window.addEventListener("dragover", (event) => {
    if (hasFiles(event)) event.preventDefault();
  });

  window.addEventListener("drop", (event) => {
    if (hasFiles(event)) event.preventDefault();
    dragDepth = 0;
    els.dropzone.classList.remove("is-over");
  });

  els.dropzone.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    els.dropzone.classList.add("is-over");
  });

  els.dropzone.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    els.dropzone.classList.add("is-over");
    els.dzTitle.textContent = "Release to drop";
  });

  els.dropzone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      els.dropzone.classList.remove("is-over");
      els.dzTitle.textContent = "Drag & drop files or folders";
    }
  });

  els.dropzone.addEventListener("drop", async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    els.dropzone.classList.remove("is-over");
    els.dzTitle.textContent = "Drag & drop files or folders";

    const transfer = event.dataTransfer;
    const droppedFiles = Array.from(transfer.files || []);
    const items = Array.from(transfer.items || []);
    const entries = [];

    for (const item of items) {
      if (item.kind !== "file" || typeof item.webkitGetAsEntry !== "function") continue;
      const entry = item.webkitGetAsEntry();
      if (entry) entries.push(entry);
    }

    if (!entries.length) {
      ingest(droppedFiles.map((file) => ({ file, path: file.name })));
      return;
    }

    const found = [];
    await Promise.all(entries.map((entry) => walkEntry(entry, "", found)));

    if (!found.length) {
      ingest(droppedFiles.map((file) => ({ file, path: file.name })));
      return;
    }
    await ingest(found);
  });

  async function walkEntry(entry, base, out) {
    if (out.length >= MAX_FILES_PER_DROP + 40) return;

    if (entry.isFile) {
      try {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        out.push({ file, path: base + entry.name });
      } catch {
        /* unreadable file — skip */
      }
      return;
    }

    if (entry.isDirectory) {
      if (SKIP_NAMES.has(entry.name)) return;
      const reader = entry.createReader();
      const readBatch = () =>
        new Promise((resolve, reject) => reader.readEntries(resolve, reject));

      let batch;
      do {
        try {
          batch = await readBatch();
        } catch {
          break;
        }
        await Promise.all(
          batch
            .filter((child) => !SKIP_NAMES.has(child.name))
            .map((child) => walkEntry(child, `${base}${entry.name}/`, out))
        );
      } while (batch.length && out.length < MAX_FILES_PER_DROP + 40);
    }
  }

  /* ---------- QR handoff ---------- */

  async function openQr(options = {}) {
    clearTimeout(state.qrCloseTimer);
    const url = options.url || (await getShareUrl());
    const svg = qrSvgFor(url);

    els.qrTitle.textContent = options.title || "Scan with your phone";
    els.qrSub.textContent =
      options.sub || "Open the board on your phone and grab your files.";
    els.qrUrl.textContent = url;
    els.qrOpen.href = url;
    els.qrOpen.textContent = options.openLabel || "Open board";

    if (options.password) {
      els.qrPass.hidden = false;
      els.qrPassValue.textContent = options.password;
    } else {
      els.qrPass.hidden = true;
      els.qrPassValue.textContent = "";
    }

    els.qrNote.textContent =
      options.note ||
      (options.password
        ? "Enter this password on the other device to unlock, then download before it vanishes."
        : isLoopbackUrl(url)
          ? "This link only works on this computer. Run local_server.py or use your Netlify URL for phone access."
          : "Files vanish 2 minutes after upload.");

    if (svg) {
      els.qrCode.innerHTML = svg;
    } else {
      els.qrCode.innerHTML = '<p class="qr-unavailable">Could not generate a QR code.</p>';
    }

    state.qrLastFocus = els.qrModal.hidden ? document.activeElement : state.qrLastFocus;
    els.qrModal.hidden = false;
    requestAnimationFrame(() => {
      els.qrModal.classList.add("is-open");
      if (els.qrPanel) els.qrPanel.scrollTop = 0;
      updateScrollLock();
      els.qrClose.focus();
    });
  }

  function closeQr() {
    if (els.qrModal.hidden) return;
    els.qrModal.classList.remove("is-open");
    updateScrollLock();
    clearTimeout(state.qrCloseTimer);
    state.qrCloseTimer = setTimeout(() => {
      if (!els.qrModal.classList.contains("is-open")) els.qrModal.hidden = true;
    }, 240);
    if (state.qrLastFocus && typeof state.qrLastFocus.focus === "function") {
      state.qrLastFocus.focus();
    }
    state.qrLastFocus = null;
  }

  function showDropQr(files, password) {
    const count = files.length;
    if (!count) return;
    const single = count === 1;
    if (password) state.lastPassword = password;
    openQr({
      title: single ? "Scan to grab your file" : `${count} files ready to grab`,
      sub: single
        ? `Point your phone camera here, then unlock with the password and download ${basename(files[0].path)}.`
        : `Point your phone camera here, unlock with the password, and download all ${count} files before they vanish.`,
      openLabel: "Open board",
      password,
    });
  }

  els.qrModal.addEventListener("click", (event) => {
    if (event.target.closest("[data-qr-close]")) closeQr();
  });

  els.showQr.addEventListener("click", () => {
    openQr({
      title: "Scan to open Drop it",
      sub: "Point your phone camera at the code to open the board, then unlock a drop with its password.",
      openLabel: "Open board",
      password: state.lastPassword,
    });
  });

  els.qrCopy.addEventListener("click", async () => {
    const link = els.qrOpen.href || els.qrUrl.textContent;
    try {
      await navigator.clipboard.writeText(link);
      toast("QR link copied", "success");
    } catch {
      window.prompt("Copy this link:", link);
    }
  });

  els.qrPassCopy.addEventListener("click", async () => {
    const password = els.qrPassValue.textContent;
    if (!password) return;
    try {
      await navigator.clipboard.writeText(password);
      toast("Password copied", "success");
    } catch {
      window.prompt("Copy this password:", password);
    }
  });

  els.pwForm.addEventListener("submit", submitPassword);

  els.pwToggle.addEventListener("click", () => {
    const showing = els.pwInput.type === "text";
    els.pwInput.type = showing ? "password" : "text";
    els.pwToggle.textContent = showing ? "Show" : "Hide";
    els.pwInput.focus();
  });

  els.pwModal.addEventListener("click", (event) => {
    if (event.target.closest("[data-pw-close]")) closePasswordModal();
  });

  /* ---------- lightbox ---------- */

  async function openLightbox(meta) {
    state.lastFocus = document.activeElement;
    state.lightboxMeta = meta;
    els.lightboxName.textContent = meta.name;
    els.lightboxImg.alt = meta.name;
    els.lightboxImg.removeAttribute("src");

    els.lightbox.hidden = false;
    requestAnimationFrame(() => {
      els.lightbox.classList.add("is-open");
      updateScrollLock();
    });
    els.lightboxClose.focus();

    try {
      const blob = await fetchFileBlob(meta, true);
      if (!state.lightboxMeta || state.lightboxMeta.id !== meta.id) {
        return;
      }
      state.lightboxUrl = URL.createObjectURL(blob);
      els.lightboxImg.src = state.lightboxUrl;
    } catch (err) {
      closeLightbox();
      toast(err.message || "Could not preview this file", "error", 4600);
    }
  }

  function closeLightbox() {
    els.lightbox.classList.remove("is-open");
    updateScrollLock();

    if (state.lightboxUrl) {
      URL.revokeObjectURL(state.lightboxUrl);
      state.lightboxUrl = "";
    }
    state.lightboxMeta = null;

    setTimeout(() => {
      els.lightbox.hidden = true;
      els.lightboxImg.removeAttribute("src");
    }, 240);
    if (state.lastFocus && typeof state.lastFocus.focus === "function") {
      state.lastFocus.focus();
    }
    state.lastFocus = null;
  }

  els.lightbox.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) closeLightbox();
  });

  els.lightboxDl.addEventListener("click", () => {
    if (state.lightboxMeta) downloadFile(state.lightboxMeta);
  });

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!els.pwModal.hidden) {
      closePasswordModal();
      return;
    }
    if (!els.qrModal.hidden) {
      closeQr();
      return;
    }
    if (!els.lightbox.hidden) closeLightbox();
  });

  /* ---------- misc ---------- */

  els.copy.addEventListener("click", async () => {
    const link = await getShareUrl();
    try {
      await navigator.clipboard.writeText(link);
      toast("Link copied — open it on any device", "success");
    } catch {
      window.prompt("Copy this link:", link);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      clearTimeout(state.pollTimer);
      poll();
    }
  });

  window.addEventListener("online", () => poll());

  /* ---------- boot ---------- */

  updateCount();
  tick();
  getShareUrl();
  poll();
})();
