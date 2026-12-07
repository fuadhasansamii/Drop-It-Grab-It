#!/usr/bin/env python3
"""Drop it — local LAN runner.

Serves ../public and implements the same /api contract as the Netlify function,
using in-memory storage. No dependencies, no login, no internet required.

    python local_server.py [port]     # default 8080

Files are deleted 2 minutes after upload and when the process stops.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import mimetypes
import re
import secrets
import socket
import sys
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = (ROOT / "public").resolve()

TTL_MS = 2 * 60 * 1000
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_LIVE_FILES = 80
KDF_ITERATIONS = 120000
MIN_PASSWORD = 6
MAX_PASSWORD = 128
DROP_RE = re.compile(r"[0-9a-f]{24}\Z")
SALT_RE = re.compile(r"[0-9a-f]{32}\Z")
KEY_RE = re.compile(r"[0-9a-f]{64}\Z")

FILES: dict[str, dict] = {}
LOCK = threading.Lock()

INLINE_TYPES = {
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
}

EXT_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "avif": "image/avif",
}

MIME_OVERRIDES = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id() -> str:
    return secrets.token_hex(12)


def derive_key(password: str, salt_hex: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        bytes.fromhex(salt_hex),
        KDF_ITERATIONS,
        dklen=32,
    ).hex()


def safe_equal_hex(a: str, b: str) -> bool:
    if not isinstance(a, str) or not isinstance(b, str) or len(a) != len(b):
        return False
    try:
        return hmac.compare_digest(bytes.fromhex(a), bytes.fromhex(b))
    except ValueError:
        return False


def parse_key_header(raw: str) -> dict[str, str]:
    """`X-Drop-Keys` looks like `dropId:key,dropId:key`."""
    keys: dict[str, str] = {}
    for pair in str(raw or "").split(","):
        drop, sep, key = pair.partition(":")
        drop, key = drop.strip(), key.strip()
        if sep and DROP_RE.fullmatch(drop) and KEY_RE.fullmatch(key):
            keys[drop] = key
    return keys


def purge(now: int | None = None) -> int:
    now = now or now_ms()
    with LOCK:
        dead = [key for key, meta in FILES.items() if meta["expiresAt"] <= now]
        for key in dead:
            FILES.pop(key, None)
    return len(dead)


def sanitize_name(raw: str) -> str:
    name = str(raw or "").replace("\\", "/")
    name = re.sub(r"[\x00-\x1f\x7f]", "", name)
    name = re.sub(r"/{2,}", "/", name).strip("/")
    return name[:300]


def ext_of(name: str) -> str:
    base = name.rsplit("/", 1)[-1]
    if "." not in base:
        return ""
    return base.rsplit(".", 1)[-1].lower()


def inline_type(meta: dict) -> str | None:
    if meta["type"] in INLINE_TYPES:
        return meta["type"]
    if not meta["type"] or meta["type"] == "application/octet-stream":
        return EXT_TYPES.get(ext_of(meta["name"]))
    return None


def safe_filename(name: str) -> tuple[str, str]:
    base = (name.rsplit("/", 1)[-1] or "file").strip() or "file"
    base = re.sub(r'[\x00-\x1f\x7f"\\/]', "_", base)[:120] or "file"
    ascii_name = re.sub(r"[^\x20-\x7e]", "_", base).replace('"', "'")
    encoded = quote(base, safe="-._~")
    return ascii_name, encoded


def public_meta(meta: dict, unlocked: bool = True) -> dict:
    if unlocked:
        return {
            "id": meta["id"],
            "name": meta["name"],
            "size": meta["size"],
            "type": meta["type"],
            "drop": meta.get("drop", ""),
            "createdAt": meta["createdAt"],
            "expiresAt": meta["expiresAt"],
            "locked": False,
        }
    # Locked files hide their name and MIME type until the password is entered.
    return {
        "id": meta["id"],
        "size": meta["size"],
        "drop": meta.get("drop", ""),
        "createdAt": meta["createdAt"],
        "expiresAt": meta["expiresAt"],
        "locked": True,
    }


def is_unlocked(meta: dict, keys: dict[str, str]) -> bool:
    stored = meta.get("key")
    if not stored:
        return True  # legacy / unprotected entry
    drop = meta.get("drop")
    if not drop:
        return False
    sent = keys.get(drop)
    return bool(sent) and safe_equal_hex(sent, stored)


def cleanup_loop() -> None:
    while True:
        time.sleep(15)
        purge()


def lan_ip() -> str:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


class DropItHandler(BaseHTTPRequestHandler):
    server_version = "DropItLocal/1.0"
    protocol_version = "HTTP/1.1"

    # ---------- responses ----------

    def send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_not_found(self) -> None:
        self.send_json({"error": "Not found."}, 404)

    # ---------- routing ----------

    def do_GET(self) -> None:  # noqa: N802
        parts = urlsplit(self.path)
        if parts.path == "/api":
            self.handle_api_get(parse_qs(parts.query))
            return
        self.serve_static(parts.path)

    def do_POST(self) -> None:  # noqa: N802
        parts = urlsplit(self.path)
        if parts.path != "/api":
            self.send_json({"error": "Not found."}, 404)
            return
        query = parse_qs(parts.query)
        action = (query.get("action") or [""])[0]
        if action == "upload":
            self.handle_upload(query)
        elif action == "protect":
            self.handle_protect()
        elif action == "unlock":
            self.handle_unlock()
        else:
            self.send_json({"error": "Unknown API action."}, 404)

    def read_json_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 16_384:
            return {}
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return {}
        return payload if isinstance(payload, dict) else {}

    # ---------- api ----------

    def handle_api_get(self, query: dict) -> None:
        action = (query.get("action") or [""])[0]

        if action == "info":
            port = self.server.server_port
            self.send_json(
                {
                    "now": now_ms(),
                    "url": f"http://{lan_ip()}:{port}/",
                }
            )
            return

        if action == "list":
            purge()
            keys = parse_key_header(self.headers.get("X-Drop-Keys", ""))
            with LOCK:
                files = sorted(
                    (public_meta(meta, is_unlocked(meta, keys)) for meta in FILES.values()),
                    key=lambda meta: meta["createdAt"],
                    reverse=True,
                )
            self.send_json({"now": now_ms(), "ttl": TTL_MS, "files": files})
            return

        if action == "file":
            file_id = (query.get("id") or [""])[0]
            if not re.fullmatch(r"[0-9a-f]{24}", file_id):
                self.send_json({"error": "Invalid file id."}, 400)
                return

            with LOCK:
                meta = FILES.get(file_id)

            if meta is None:
                self.send_json({"error": "That file is gone."}, 404)
                return

            if meta["expiresAt"] <= now_ms():
                with LOCK:
                    FILES.pop(file_id, None)
                self.send_json({"error": "That file just expired."}, 410)
                return

            if meta.get("key"):
                sent = self.headers.get("X-Drop-Key", "")
                if not safe_equal_hex(sent, meta["key"]):
                    self.send_json({"error": "Password required."}, 401)
                    return

            inline = (query.get("inline") or [""])[0] == "1"
            served_type = inline_type(meta) if inline else None
            ascii_name, encoded_name = safe_filename(meta["name"])
            disposition = "inline" if served_type else "attachment"
            data = meta["data"]

            self.send_response(200)
            self.send_header("Content-Type", served_type or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header(
                "Content-Disposition",
                f'{disposition}; filename="{ascii_name}"; filename*=UTF-8\'\'{encoded_name}',
            )
            self.send_header("Cache-Control", "no-store, max-age=0")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(data)
            return

        self.send_json({"error": "Unknown API action."}, 404)

    def handle_protect(self) -> None:
        payload = self.read_json_body()
        password = payload.get("password")
        password = (
            unicodedata.normalize("NFKC", password)
            if isinstance(password, str)
            else ""
        )

        if len(password) < MIN_PASSWORD:
            self.send_json(
                {"error": f"Use at least {MIN_PASSWORD} characters."}, 400
            )
            return
        if len(password) > MAX_PASSWORD:
            self.send_json({"error": "That password is too long."}, 400)
            return

        drop = secrets.token_hex(12)
        salt = secrets.token_hex(16)
        key = derive_key(password, salt)
        self.send_json({"drop": drop, "salt": salt, "key": key, "ttl": TTL_MS}, 201)

    def handle_unlock(self) -> None:
        payload = self.read_json_body()
        drop = payload.get("drop")
        drop = drop if isinstance(drop, str) else ""
        password = payload.get("password")
        password = (
            unicodedata.normalize("NFKC", password)
            if isinstance(password, str)
            else ""
        )

        if not DROP_RE.fullmatch(drop):
            self.send_json({"error": "That drop is gone or expired."}, 404)
            return
        if not password or len(password) > MAX_PASSWORD:
            self.send_json({"error": "Wrong password."}, 403)
            return

        purge()
        with LOCK:
            candidates = [
                meta
                for meta in FILES.values()
                if meta.get("drop") == drop
                and meta.get("key")
                and SALT_RE.fullmatch(meta.get("salt", ""))
            ]

        if not candidates:
            self.send_json({"error": "That drop is gone or expired."}, 404)
            return

        meta = candidates[0]
        if not safe_equal_hex(derive_key(password, meta["salt"]), meta["key"]):
            self.send_json({"error": "Wrong password."}, 403)
            return

        self.send_json({"ok": True, "key": meta["key"], "ttl": TTL_MS})

    def handle_upload(self, query: dict) -> None:
        name = sanitize_name((query.get("name") or [""])[0])
        if not name:
            self.send_json({"error": "A file name is required."}, 400)
            return

        drop = self.headers.get("X-Drop-Id", "")
        salt = self.headers.get("X-Drop-Salt", "")
        key = self.headers.get("X-Drop-Key", "")
        if (
            not DROP_RE.fullmatch(drop)
            or not SALT_RE.fullmatch(salt)
            or not KEY_RE.fullmatch(key)
        ):
            self.send_json(
                {"error": "A password is required for every drop."}, 400
            )
            return

        file_type = ((query.get("type") or [""])[0] or "")[:150]

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0

        if length <= 0:
            self.send_json({"error": "That file is empty."}, 400)
            return

        if length > MAX_FILE_BYTES:
            # Drain a bounded amount so the client can read the 413 instead of a reset.
            remaining = min(length, 8 * 1024 * 1024)
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            self.close_connection = True
            self.send_json(
                {"error": f"That file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB."},
                413,
            )
            return

        data = self.rfile.read(length)
        if len(data) != length or not data:
            self.send_json({"error": "Upload failed."}, 400)
            return

        purge()

        with LOCK:
            if len(FILES) >= MAX_LIVE_FILES:
                self.send_json(
                    {"error": "The board is full. Wait for some files to expire."},
                    429,
                )
                return

            created = now_ms()
            meta = {
                "id": new_id(),
                "name": name,
                "size": len(data),
                "type": file_type,
                "drop": drop,
                "salt": salt,
                "key": key,
                "createdAt": created,
                "expiresAt": created + TTL_MS,
                "data": data,
            }
            FILES[meta["id"]] = meta

        self.send_json({"file": public_meta(meta, True)}, 201)

    # ---------- static files ----------

    def serve_static(self, raw_path: str) -> None:
        path = unquote(raw_path)
        if path in ("", "/"):
            path = "/index.html"

        target = (PUBLIC / path.lstrip("/")).resolve()
        try:
            target.relative_to(PUBLIC)
        except ValueError:
            self.send_not_found()
            return

        if target.is_dir():
            target = target / "index.html"

        if not target.is_file():
            self.send_not_found()
            return

        try:
            body = target.read_bytes()
        except OSError:
            self.send_not_found()
            return

        content_type = MIME_OVERRIDES.get(target.suffix.lower())
        if content_type is None:
            content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    # ---------- logging ----------

    def log_message(self, template: str, *args) -> None:
        message = template % args
        if "action=list" in message:
            return
        print(f"[drop-it] {message}", flush=True)


class DropItServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    try:
        port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    except ValueError:
        port = 8080

    purge()
    threading.Thread(target=cleanup_loop, daemon=True).start()

    server = DropItServer(("0.0.0.0", port), DropItHandler)
    ip = lan_ip()

    print("", flush=True)
    print("  Drop it is running", flush=True)
    print(f"  This computer : http://localhost:{port}", flush=True)
    print(f"  Other devices : http://{ip}:{port}", flush=True)
    print("  Files vanish 2 minutes after upload. Press Ctrl+C to stop.", flush=True)
    print("", flush=True)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopped.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
