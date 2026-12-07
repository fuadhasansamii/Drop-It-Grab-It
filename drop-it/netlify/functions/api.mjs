// Drop it — single API function (protect / unlock / upload / list / download).
// Files live in Netlify Blobs and expire 2 minutes after upload.
//
// Every drop is protected by a password. The browser sends the password once to
// `action=protect`, the server derives a key with PBKDF2, and the browser gets
// that key back as a short-lived bearer token. The raw password is never stored.
import { getStore } from "@netlify/blobs";
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

const TTL_MS = 2 * 60 * 1000;
// Netlify base64-encodes binary function payloads (~4.5 MB effective max).
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LIVE_FILES = 80;
const STORE_NAME = "drop-it";
const ID_RE = /^[a-f0-9]{24}$/;
const DROP_RE = /^[a-f0-9]{24}$/;
const SALT_RE = /^[a-f0-9]{32}$/;
const KEY_RE = /^[a-f0-9]{64}$/;
const KDF_ITERATIONS = 120000;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 128;

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store, max-age=0",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function store() {
  return getStore({ name: STORE_NAME, consistency: "strong" });
}

function newId() {
  return randomBytes(12).toString("hex");
}

function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function normalizePassword(value) {
  return typeof value === "string" ? value.normalize("NFKC") : "";
}

function deriveKey(password, saltHex) {
  return pbkdf2Sync(
    Buffer.from(password, "utf8"),
    Buffer.from(saltHex, "hex"),
    KDF_ITERATIONS,
    32,
    "sha256"
  ).toString("hex");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  if (!/^[a-f0-9]+$/.test(a) || !/^[a-f0-9]+$/.test(b)) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

// `x-drop-keys` looks like "dropId:key,dropId:key".
function parseKeyHeader(raw) {
  const map = new Map();
  for (const pair of String(raw || "").split(",")) {
    const at = pair.indexOf(":");
    if (at <= 0) continue;
    const drop = pair.slice(0, at).trim();
    const key = pair.slice(at + 1).trim();
    if (DROP_RE.test(drop) && KEY_RE.test(key)) map.set(drop, key);
  }
  return map;
}

function sanitizeName(raw) {
  return String(raw || "")
    .replace(/\\/g, "/")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .slice(0, 300);
}

function extOf(name) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

const EXT_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

// Only serve inline when the bytes are a safe image type (never HTML/SVG).
function inlineType(meta) {
  if (INLINE_TYPES.has(meta.type)) return meta.type;
  if (!meta.type || meta.type === "application/octet-stream") {
    return EXT_TYPES[extOf(meta.name)] || null;
  }
  return null;
}

function safeFilename(name) {
  const base =
    String(name || "")
      .split("/")
      .pop()
      .replace(/[\u0000-\u001f\u007f"\\/]/g, "_")
      .trim()
      .slice(0, 120) || "file";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const encoded = encodeURIComponent(base).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return { ascii, encoded };
}

function isUnlocked(meta, keys) {
  if (!meta.key) return true; // legacy / unprotected entry
  if (!meta.drop) return false;
  const sent = keys.get(meta.drop);
  return !!sent && safeEqualHex(sent, meta.key);
}

function publicMeta(meta, unlocked) {
  if (unlocked) {
    return {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      type: meta.type,
      drop: meta.drop,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      locked: false,
    };
  }
  // Locked files hide their name and MIME type until the password is entered.
  return {
    id: meta.id,
    size: meta.size,
    drop: meta.drop,
    createdAt: meta.createdAt,
    expiresAt: meta.expiresAt,
    locked: true,
  };
}

async function listKeys(s, prefix) {
  const { blobs } = await s.list({ prefix });
  return blobs.map((blob) => blob.key);
}

async function readMeta(s, id) {
  try {
    const raw = await s.get(`meta/${id}`, { type: "text" });
    if (!raw) return null;
    const meta = JSON.parse(raw);
    return meta && meta.id === id ? meta : null;
  } catch {
    return null;
  }
}

async function removeMeta(s, meta) {
  const jobs = [s.delete(`meta/${meta.id}`)];
  if (meta.dataKey) jobs.push(s.delete(meta.dataKey));
  await Promise.allSettled(jobs);
}

// Reads every meta entry, deletes expired/corrupt ones, returns the live list.
async function sweep(s, keys, now = Date.now()) {
  const entries = await Promise.all(
    keys.map(async (key) => {
      try {
        const raw = await s.get(key, { type: "text" });
        if (!raw) return { key, meta: null };
        return { key, meta: JSON.parse(raw) };
      } catch {
        return { key, meta: null };
      }
    })
  );

  const live = [];
  const dead = [];
  for (const entry of entries) {
    const meta = entry.meta;
    const valid =
      meta &&
      meta.id &&
      Number.isFinite(meta.expiresAt) &&
      Number.isFinite(meta.createdAt);
    if (!valid) {
      dead.push({ key: entry.key, meta: null });
    } else if (meta.expiresAt <= now) {
      dead.push(entry);
    } else {
      live.push(meta);
    }
  }

  await Promise.allSettled(
    dead.map((entry) =>
      entry.meta
        ? removeMeta(s, entry.meta)
        : s.delete(entry.key).catch(() => {})
    )
  );

  return live;
}

async function readJson(req) {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

async function handleProtect(req) {
  const body = await readJson(req);
  const password = normalizePassword(body.password);

  if (password.length < MIN_PASSWORD) {
    return json({ error: `Use at least ${MIN_PASSWORD} characters.` }, 400);
  }
  if (password.length > MAX_PASSWORD) {
    return json({ error: "That password is too long." }, 400);
  }

  const drop = randomHex(12);
  const salt = randomHex(16);
  const key = deriveKey(password, salt);

  return json({ drop, salt, key, ttl: TTL_MS }, 201);
}

async function handleUnlock(req, s) {
  const body = await readJson(req);
  const drop = String(body.drop || "");
  const password = normalizePassword(body.password);

  if (!DROP_RE.test(drop)) {
    return json({ error: "That drop is gone or expired." }, 404);
  }
  if (!password || password.length > MAX_PASSWORD) {
    return json({ error: "Wrong password." }, 403);
  }

  const live = await sweep(s, await listKeys(s, "meta/"));
  const candidates = live.filter(
    (meta) => meta.drop === drop && meta.key && SALT_RE.test(meta.salt || "")
  );
  if (!candidates.length) {
    return json({ error: "That drop is gone or expired." }, 404);
  }

  const meta = candidates[0];
  if (!safeEqualHex(deriveKey(password, meta.salt), meta.key)) {
    return json({ error: "Wrong password." }, 403);
  }

  return json({ ok: true, key: meta.key, ttl: TTL_MS });
}

async function handleUpload(req, s) {
  const url = new URL(req.url);
  const name = sanitizeName(url.searchParams.get("name"));
  if (!name) return json({ error: "A file name is required." }, 400);

  const drop = String(req.headers.get("x-drop-id") || "");
  const salt = String(req.headers.get("x-drop-salt") || "");
  const key = String(req.headers.get("x-drop-key") || "");
  if (!DROP_RE.test(drop) || !SALT_RE.test(salt) || !KEY_RE.test(key)) {
    return json({ error: "A password is required for every drop." }, 400);
  }

  const type = String(url.searchParams.get("type") || "").slice(0, 150);
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_FILE_BYTES) {
    return json({ error: "That file is larger than 4 MB." }, 413);
  }

  const body = await req.arrayBuffer();
  if (body.byteLength === 0) return json({ error: "That file is empty." }, 400);
  if (body.byteLength > MAX_FILE_BYTES) {
    return json({ error: "That file is larger than 4 MB." }, 413);
  }

  const now = Date.now();
  const live = await sweep(s, await listKeys(s, "meta/"), now);
  if (live.length >= MAX_LIVE_FILES) {
    return json(
      { error: "The board is full. Wait for some files to expire." },
      429
    );
  }

  const id = newId();
  const expiresAt = now + TTL_MS;
  const meta = {
    id,
    name,
    size: body.byteLength,
    type,
    drop,
    salt,
    key,
    createdAt: now,
    expiresAt,
    dataKey: `data/${expiresAt}-${id}`,
  };

  await s.set(meta.dataKey, body);
  await s.set(`meta/${id}`, JSON.stringify(meta));

  return json({ file: publicMeta(meta, true) }, 201);
}

async function handleList(req, s) {
  const keys = parseKeyHeader(req.headers.get("x-drop-keys"));
  const live = await sweep(s, await listKeys(s, "meta/"));
  live.sort((a, b) => b.createdAt - a.createdAt);
  return json({
    now: Date.now(),
    ttl: TTL_MS,
    files: live.map((meta) => publicMeta(meta, isUnlocked(meta, keys))),
  });
}

async function handleFile(req, s, url) {
  const id = url.searchParams.get("id") || "";
  if (!ID_RE.test(id)) return json({ error: "Invalid file id." }, 400);

  const meta = await readMeta(s, id);
  if (!meta) {
    return json({ error: "That file is gone." }, 404);
  }
  if (meta.expiresAt <= Date.now()) {
    await removeMeta(s, meta);
    return json({ error: "That file just expired." }, 410);
  }

  if (meta.key) {
    const sent = String(req.headers.get("x-drop-key") || "");
    if (!safeEqualHex(sent, meta.key)) {
      return json({ error: "Password required." }, 401);
    }
  }

  const dataKey = /^data\/[0-9]+-[a-f0-9]{24}$/.test(meta.dataKey || "")
    ? meta.dataKey
    : `data/${meta.expiresAt}-${meta.id}`;

  const data = await s.get(dataKey, { type: "arrayBuffer" });
  if (!data) {
    await removeMeta(s, meta);
    return json({ error: "That file is gone." }, 404);
  }

  const inline = url.searchParams.get("inline") === "1" ? inlineType(meta) : null;
  const safe = safeFilename(meta.name);
  const headers = new Headers({
    "content-type": inline || "application/octet-stream",
    "content-length": String(data.byteLength),
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${safe.ascii}"; filename*=UTF-8''${safe.encoded}`,
    "cache-control": "no-store, max-age=0",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
  });

  return new Response(data, { headers });
}

export default async function handler(req) {
  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "";

  try {
    const s = store();

    if (req.method === "POST" && action === "protect") {
      return await handleProtect(req);
    }
    if (req.method === "POST" && action === "unlock") {
      return await handleUnlock(req, s);
    }
    if (req.method === "POST" && action === "upload") {
      return await handleUpload(req, s);
    }
    if (req.method === "GET" && action === "list") {
      return await handleList(req, s);
    }
    if (req.method === "GET" && action === "file") {
      return await handleFile(req, s, url);
    }
    return json({ error: "Unknown API action." }, 404);
  } catch (err) {
    console.error("drop-it api error:", err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
}

export const config = { path: "/api" };
