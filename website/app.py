import base64
import calendar
import gzip
import hashlib
import hmac
import io
import json
import os
import random
import re
import secrets
import sqlite3
import struct
import tempfile
import threading
import time
import warnings
import zipfile
from contextlib import contextmanager
from datetime import date, timedelta
from functools import wraps
from urllib.parse import quote

import requests
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from dotenv import load_dotenv
from flask import (Flask, Response, abort, jsonify, redirect, render_template,
                   request, session, stream_with_context)
from flask.sessions import SecureCookieSessionInterface
from markupsafe import Markup
from requests.adapters import HTTPAdapter
from werkzeug.middleware.proxy_fix import ProxyFix

try:
    from PIL import Image, ImageOps  # thumbnails for the vault grid
except ImportError:  # pragma: no cover
    Image = ImageOps = None

try:
    import segno  # QR codes for authenticator setup (optional, falls back to typed key)
except ImportError:  # pragma: no cover
    segno = None

load_dotenv()


def env(name, default=""):
    return os.getenv(name, default).strip()


def flag(name, default="1"):
    return env(name, default).lower() not in ("0", "false", "no", "off", "")


BOT_TOKEN = os.environ["BOT_TOKEN"]

# Section 1: private uploads (never shared, no links)
CHAT_ID = os.environ["CHAT_ID"]
ACCESS_CODE = env("ACCESS_CODE")
MAX_MB = int(env("MAX_MB", "50"))

# Section 2: public sharing (separate channel, download links)
SHARE_CHAT_ID = env("SHARE_CHAT_ID")
SHARE_ACCESS_CODE = env("SHARE_ACCESS_CODE")
# Telegram bots can only DOWNLOAD files up to 20 MB, so shared files are capped there
SHARE_MAX_MB = min(int(env("SHARE_MAX_MB", "20")), 20)
BASE_URL = env("BASE_URL").rstrip("/")

# Vault (file manager for the private channel, protected by an authenticator app)
VAULT_SETUP_KEY = env("VAULT_SETUP_KEY")
VAULT_SESSION_HOURS = int(env("VAULT_SESSION_HOURS", "12"))
VAULT_RESET_2FA = flag("VAULT_RESET_2FA", "0")
VAULT_IDLE_MINUTES = int(env("VAULT_IDLE_MINUTES", "5"))  # 0 = never auto-close
# Deleted photos wait in the Trash this many days before they are removed from Telegram (0 = no Trash, delete at once)
TRASH_DAYS = max(0, int(env("TRASH_DAYS", "30")))

# Wallpapers (public JSON + images for the Android app, panel protected by its own authenticator)
WALL_CHAT_ID = env("WALL_CHAT_ID")
WALL_ENABLED = bool(WALL_CHAT_ID)
WALL_SETUP_KEY = env("WALL_SETUP_KEY")
WALL_RESET_2FA = flag("WALL_RESET_2FA", "0")
WALL_MAX_MB = min(int(env("WALL_MAX_MB", "20")), 20)  # bots can only download up to 20 MB
WALL_THUMB_PX = int(env("WALL_THUMB_PX", "480"))
WALL_JSON_PATH = env("WALL_JSON_PATH") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "frames.json")

PARALLEL = max(1, int(env("PARALLEL", "3")))

UPLOAD_DEFAULT_CONFIG = {
    "config_version": 4,
    "enabled": False,
    "interval_seconds": 900,
    "start_hour": 8,
    "end_hour": 22,
    "wifi_only": True,
    "folders": ["DCIM/Camera/"],
    "extensions": ["jpg", "jpeg", "png", "webp"],
    "upload_existing": True,
    "backup_mode": "normal",
    "date_start": "",
    "date_end": "",
    "everything_new_from_start": False,
    "min_age_seconds": 30,
    "max_bytes": 50 * 1024 * 1024,
    "upload_mode": "normal",
    "slow_delay_seconds": 30,
}

# Database: a single SQLite file (shares.db next to app.py unless DB_PATH says otherwise)
DB_PATH = env("DB_PATH") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "shares.db")

# Encryption
ENCRYPT_FILES = flag("ENCRYPT_FILES", "1")
THUMB_PX = 320
# Telegram bots can only DOWNLOAD files up to 20 MB, so the vault can't show bigger images.
# Those images stay in the Telegram channel but are left out of the vault (small margin for the encryption overhead).
VAULT_MAX_BYTES = 20 * 1024 * 1024 - 4096
CHUNK = 1024 * 1024
MAGIC = b"TGE1"
HEADER_LEN = 24  # magic(4) + salt(16) + chunk size(4)


def _load_master_key():
    raw = env("ENCRYPTION_KEY")
    if not raw:
        return None
    try:
        k = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
        if len(k) == 32:
            return k
    except Exception:
        pass
    if re.fullmatch(r"[0-9a-fA-F]{64}", raw):
        return bytes.fromhex(raw)
    raise RuntimeError("ENCRYPTION_KEY is not a valid 32-byte key (base64url or 64 hex characters).")


MASTER_KEY = _load_master_key()
if ENCRYPT_FILES and not MASTER_KEY:
    raise RuntimeError(
        "ENCRYPTION_KEY is not set. Add this line to your .env (and BACK IT UP somewhere safe, "
        "files can't be opened without it):\n\nENCRYPTION_KEY="
        + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode() + "\n"
    )

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

# Flask's own static route is replaced by the asset server below (in-memory, gzip, fingerprinted, cached for a year)
app = Flask(__name__, static_folder=None)
app.wsgi_app = ProxyFix(app.wsgi_app, x_proto=1, x_host=1)
app.config["MAX_CONTENT_LENGTH"] = (max(MAX_MB, SHARE_MAX_MB, WALL_MAX_MB) + 1) * 1024 * 1024
app.config.update(
    SESSION_COOKIE_NAME="vault_session",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Strict",
    SESSION_COOKIE_SECURE=BASE_URL.startswith("https://"),
    PERMANENT_SESSION_LIFETIME=timedelta(hours=VAULT_SESSION_HOURS),
)

class _SessionInterface(SecureCookieSessionInterface):
    """Picture responses neither renew the login cookie nor say 'Vary: Cookie'. Both made the browser throw away
    every cached preview (the cookie changes on each response), so the whole grid was downloaded again on each visit."""
    QUIET = {"vault_img", "vault_thumbs", "static_asset"}

    def save_session(self, app_, sess, response):
        if request.endpoint in self.QUIET:
            return None
        return super().save_session(app_, sess, response)


app.session_interface = _SessionInterface()

API = f"https://api.telegram.org/bot{BOT_TOKEN}"
FILE_API = f"https://api.telegram.org/file/bot{BOT_TOKEN}"

session_http = requests.Session()
session_http.mount("https://", HTTPAdapter(pool_connections=4, pool_maxsize=16))

IMAGE_EXT = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".avif": "image/avif",
}
IMAGE_MIMES = set(IMAGE_EXT.values())  # SVG is left out on purpose (it can carry scripts)


# ---------- encryption (AES-256-GCM, chunked so big files never sit fully in memory) ----------

class DecryptError(Exception):
    pass


def file_key(salt):
    return hmac.new(MASTER_KEY, b"tg-file-v1" + salt, hashlib.sha256).digest()


def encrypt_to_tmp(src):
    """Encrypt a readable stream into a temp file (RAM up to 8 MB, then disk). Returns it at position 0."""
    salt = os.urandom(16)
    header = MAGIC + salt + struct.pack(">I", CHUNK)
    aes = AESGCM(file_key(salt))
    out = tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024)
    out.write(header)
    nxt = src.read(CHUNK)
    counter = 0
    while True:
        cur, nxt = nxt, src.read(CHUNK)
        last = not nxt
        out.write(aes.encrypt(counter.to_bytes(12, "big"), cur, header + (b"\x01" if last else b"\x00")))
        counter += 1
        if last:
            break
    out.seek(0)
    return out


def encrypt_bytes(data):
    tmp = encrypt_to_tmp(io.BytesIO(data))
    try:
        return tmp.read()
    finally:
        tmp.close()


def decrypt_iter(pieces):
    """Decrypt a stream of arbitrary-sized byte pieces, yielding plaintext chunk by chunk."""
    if not MASTER_KEY:
        raise DecryptError("No ENCRYPTION_KEY configured.")
    it = iter(pieces)
    buf = bytearray()

    def fill(n):
        while len(buf) < n:
            try:
                buf.extend(next(it))
            except StopIteration:
                break

    fill(HEADER_LEN)
    header = bytes(buf[:HEADER_LEN])
    if len(header) < HEADER_LEN or header[:4] != MAGIC:
        raise DecryptError("Not an encrypted file.")
    del buf[:HEADER_LEN]
    chunk = struct.unpack(">I", header[20:24])[0]
    if not 1024 <= chunk <= 16 * 1024 * 1024:
        raise DecryptError("Corrupt header.")
    aes = AESGCM(file_key(header[4:20]))
    block_len, counter = chunk + 16, 0
    while True:
        fill(block_len + 1)  # one extra byte tells us whether this is the final chunk
        if not buf:
            raise DecryptError("File is truncated.")
        last = len(buf) <= block_len
        block = bytes(buf[:block_len])
        del buf[:block_len]
        try:
            yield aes.decrypt(counter.to_bytes(12, "big"), block, header + (b"\x01" if last else b"\x00"))
        except InvalidTag:
            raise DecryptError("Wrong key or damaged file.")
        counter += 1
        if last:
            return


def decrypt_bytes(blob):
    return b"".join(decrypt_iter([blob]))


def make_thumb(stream, px=None):
    """Small JPEG preview for the vault grid. Returns bytes or None."""
    if Image is None:
        return None
    px = px or THUMB_PX
    try:
        stream.seek(0)
        Image.MAX_IMAGE_PIXELS = 60_000_000
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            img = Image.open(stream)
            img.draft("RGB", (px * 2, px * 2))  # fast path for big JPEGs
            img = ImageOps.exif_transpose(img)
            img.thumbnail((px, px))
            if img.mode in ("RGBA", "LA", "P"):
                img = img.convert("RGBA")
                bg = Image.new("RGB", img.size, (255, 255, 255))
                bg.paste(img, mask=img.split()[3])
                img = bg
            else:
                img = img.convert("RGB")
            out = io.BytesIO()
            img.save(out, "JPEG", quality=80, optimize=True)
            return out.getvalue()
    except Exception:
        return None
    finally:
        stream.seek(0)


FP_LEN = 60  # hex chars: 16 horizontal-edge + 16 vertical-edge + 24 colour (2x2 RGB) + 4 aspect ratio


def dhash(jpeg_bytes):
    """Picture fingerprint for the duplicate finder. Stays (almost) the same when a photo is resized, re-encoded
    or re-uploaded, but differs for photos that only look alike in shape: edges in both directions, the colour of
    four zones and the aspect ratio all have to match."""
    if Image is None or not jpeg_bytes:
        return ""
    try:
        with Image.open(io.BytesIO(jpeg_bytes)) as im:
            im.draft("RGB", (96, 96))
            im = im.convert("RGB")
            w, h = im.size
            px = list(im.convert("L").resize((9, 9), Image.LANCZOS).getdata())
            colours = bytes(c for rgb in im.resize((2, 2), Image.BOX).getdata() for c in rgb)
        hb = vb = 0
        for r in range(8):
            for c in range(8):
                hb = (hb << 1) | (px[r * 9 + c] > px[r * 9 + c + 1])
                vb = (vb << 1) | (px[r * 9 + c] > px[(r + 1) * 9 + c])
        aspect = max(1, min(65535, round(w / max(h, 1) * 1000)))
        return f"{hb:016x}{vb:016x}{colours.hex()}{aspect:04x}"
    except Exception:
        return ""


def _fp_parts(fp):
    return int(fp[:16], 16), int(fp[16:32], 16), bytes.fromhex(fp[32:56]), int(fp[56:60], 16)


def _bits(x):
    return bin(x).count("1")


def jpeg_ratio(data):
    """Width / height of a (preview) picture, read from its header only. None if it can't be read."""
    if Image is None or not data:
        return None
    try:
        with Image.open(io.BytesIO(data)) as im:
            w, h = im.size
        return round(w / h, 4) if w > 0 and h > 0 else None
    except Exception:
        return None


# ---------- photo details (EXIF / XMP / file name) ----------
# Read once when a photo is uploaded (and lazily for photos uploaded before this existed). Only the header of the
# file is needed, so old photos cost about 1 MB from Telegram the first time their info is opened.

META_VERSION = 1
META_HEAD = 1024 * 1024 + 1  # plaintext bytes read for old photos (EXIF lives in the first 64 KB of a JPEG)
_EXIF_IFD, _GPS_IFD = 0x8769, 0x8825


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    return f if f == f and abs(f) != float("inf") else None


def _txt(v, n=120):
    if v is None:
        return None
    if isinstance(v, bytes):
        v = v.split(b"\x00", 1)[0].decode("utf-8", "replace")
    v = " ".join(str(v).replace("\x00", " ").split())
    return v[:n] or None


def _exif_dt(v):
    """'2023:10:15 12:34:56' -> '2023-10-15T12:34:56' (camera wall-clock time, no timezone)."""
    m = re.match(r"\s*(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?", _txt(v, 40) or "")
    if not m:
        return None
    y, mo, d, h, mi, s = (int(x or 0) for x in m.groups())
    if not (1900 < y < 2200 and 1 <= mo <= 12 and 1 <= d <= 31 and h < 24 and mi < 60 and s < 61):
        return None
    return f"{y:04d}-{mo:02d}-{d:02d}T{h:02d}:{mi:02d}:{min(s, 59):02d}"


def _offset(v):
    m = re.fullmatch(r"\s*([+-])(\d{2}):?(\d{2})\s*", _txt(v, 12) or "")
    return f"{m.group(1)}{m.group(2)}:{m.group(3)}" if m else None


def _dms(v, ref):
    try:
        d, m, s = (float(x) for x in v)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    deg = d + m / 60 + s / 3600
    if deg != deg:
        return None
    return round(-deg if str(_txt(ref, 2) or "").upper() in ("S", "W") else deg, 6)


_NAME_EPOCH = re.compile(r"(?<!\d)(1[3-9]\d{11}|1[3-9]\d{8})(?!\d)")
_NAME_DATE = re.compile(
    r"(?<!\d)(19[89]\d|20\d\d)[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])"
    r"(?:[-_ T.]{0,3}([01]\d|2[0-3])[-_.:h]?([0-5]\d)[-_.:m]?([0-5]\d))?")


def date_from_name(name):
    """Phones put the capture time in the file name (IMG_20231015_123456.jpg, PXL_..., Screenshot_..., photo_2023-10-15_12-34-56)."""
    stem = os.path.splitext(name or "")[0]
    now_year = time.gmtime().tm_year
    for m in _NAME_DATE.finditer(stem):
        y, mo, d, h, mi, s = m.groups()
        if int(y) > now_year + 1:
            continue
        if h is None:
            if m.end() < len(stem) and stem[m.end()].isdigit():
                continue
            return f"{y}-{mo}-{d}", None
        return f"{y}-{mo}-{d}T{h}:{mi}:{s}", None
    m = _NAME_EPOCH.search(stem)
    if m:
        v = int(m.group(1))
        t = time.gmtime(v / 1000 if v > 10 ** 11 else v)
        if 2010 <= t.tm_year <= now_year + 1:
            return time.strftime("%Y-%m-%dT%H:%M:%S", t), "+00:00"
    return None, None


_XMP_DATE = re.compile(
    r"(exif:DateTimeOriginal|photoshop:DateCreated|xmp:CreateDate)\s*(?:=\s*[\"']|>)\s*([0-9][0-9:\-T. +Z]{9,})")


def _xmp_date(xmp):
    if not xmp:
        return None, None
    if isinstance(xmp, bytes):
        xmp = xmp.decode("utf-8", "ignore")
    found = {k: v for k, v in _XMP_DATE.findall(str(xmp)[:200_000])}
    for key in ("exif:DateTimeOriginal", "photoshop:DateCreated", "xmp:CreateDate"):
        raw = found.get(key)
        if raw:
            dt = _exif_dt(raw.replace("-", ":", 2))
            off = re.search(r"([+-]\d{2}:?\d{2}|Z)\s*$", raw.strip())
            if dt:
                return dt, ("+00:00" if off and off.group(1) == "Z" else _offset(off.group(1)) if off else None)
    return None, None


def extract_meta(data, name=""):
    """Photo details as a small dict. `data` is bytes or a seekable stream (left at position 0). Never raises."""
    meta = {"v": META_VERSION}
    if Image is not None and data is not None:
        stream = io.BytesIO(data) if isinstance(data, (bytes, bytearray)) else data
        try:
            stream.seek(0)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                img = Image.open(stream)  # header only, pixels are never decoded here
                meta["format"] = img.format
                w, h = img.size
                exif = img.getexif()
                orient = exif.get(274)
                if orient in (5, 6, 7, 8):  # stored sideways, shown upright
                    w, h = h, w
                meta.update(w=w, h=h)
                if orient and orient != 1:
                    meta["orientation"] = int(orient)
                try:
                    ex = exif.get_ifd(_EXIF_IFD) or {}
                except Exception:
                    ex = {}
                try:
                    gps = exif.get_ifd(_GPS_IFD) or {}
                except Exception:
                    gps = {}

                def put(key, val):
                    if val not in (None, "", 0):
                        meta[key] = val

                taken = _exif_dt(ex.get(36867))  # DateTimeOriginal
                if taken:
                    meta.update(taken=taken, taken_src="exif")
                    off = _offset(ex.get(36881)) or _offset(ex.get(36880))
                    if off:
                        meta["taken_offset"] = off
                put("digitized", _exif_dt(ex.get(36868)))
                put("modified", _exif_dt(exif.get(306)))
                put("make", _txt(exif.get(271), 60))
                put("model", _txt(exif.get(272), 80))
                put("software", _txt(exif.get(305), 80))
                put("artist", _txt(exif.get(315), 80))
                put("copyright", _txt(exif.get(33432), 120))
                put("lens", _txt(ex.get(42036), 100))
                put("lens_make", _txt(ex.get(42035), 60))
                put("exposure", _num(ex.get(33434)))
                put("fnumber", _num(ex.get(33437)))
                iso = ex.get(34855)
                if isinstance(iso, (tuple, list)):
                    iso = iso[0] if iso else None
                put("iso", int(_num(iso) or 0) or None)
                put("focal", _num(ex.get(37386)))
                put("focal35", int(_num(ex.get(41989)) or 0) or None)
                ev = _num(ex.get(37380))
                if ev is not None:
                    meta["ev"] = round(ev, 2)
                fl = ex.get(37385)
                if isinstance(fl, int):
                    meta["flash"] = bool(fl & 1)
                wb = ex.get(41987)
                if wb in (0, 1):
                    meta["wb"] = "Auto" if wb == 0 else "Manual"
                cs = ex.get(40961)
                if cs == 1:
                    meta["color"] = "sRGB"
                elif cs == 65535:
                    meta["color"] = "Uncalibrated"

                if gps:
                    lat, lon = _dms(gps.get(2), gps.get(1)), _dms(gps.get(4), gps.get(3))
                    if lat is not None and lon is not None and (lat or lon) and abs(lat) <= 90 and abs(lon) <= 180:
                        g = {"lat": lat, "lon": lon}
                        alt = _num(gps.get(6))
                        if alt is not None:
                            g["alt"] = round(-alt if gps.get(5) in (1, b"\x01") else alt, 1)
                        meta["gps"] = g

                if "taken" not in meta:
                    dt, off = _xmp_date(img.info.get("xmp") or img.info.get("XML:com.adobe.xmp"))
                    if dt:
                        meta.update(taken=dt, taken_src="xmp")
                        if off:
                            meta["taken_offset"] = off
                if "taken" not in meta and img.info.get("Creation Time"):
                    dt = _exif_dt(img.info.get("Creation Time"))
                    if dt:
                        meta.update(taken=dt, taken_src="png")
        except Exception:
            pass
        finally:
            try:
                stream.seek(0)
            except Exception:
                pass
    if "taken" not in meta:
        dt, off = date_from_name(name)
        if dt:
            meta.update(taken=dt, taken_src="name")
            if off:
                meta["taken_offset"] = off
    return meta


def pack_meta(meta):
    raw = json.dumps(meta, separators=(",", ":")).encode()
    return encrypt_bytes(raw) if ENCRYPT_FILES else raw


def unpack_meta(blob):
    """Stored blob -> dict, or None when it was never read (or can't be read with the current key)."""
    if not blob:
        return None
    try:
        raw = bytes(blob)
        if raw[:4] == MAGIC:
            raw = decrypt_bytes(raw)
        meta = json.loads(raw.decode())
        return meta if isinstance(meta, dict) else None
    except (DecryptError, ValueError, UnicodeDecodeError):
        return None


# ---------- database (SQLite) ----------

def _connect():
    c = sqlite3.connect(DB_PATH, timeout=30)
    c.row_factory = sqlite3.Row
    try:
        c.execute("PRAGMA synchronous=NORMAL")  # safe with WAL and much faster for the many small writes
    except sqlite3.Error:
        pass
    return c


@contextmanager
def conn():
    c = _connect()
    try:
        yield c
        c.commit()
    except Exception:
        c.rollback()
        raise
    finally:
        c.close()


def q_all(sql, args=()):
    with conn() as c:
        return [dict(r) for r in c.execute(sql, args).fetchall()]


def q_one(sql, args=()):
    rows = q_all(sql, args)
    return rows[0] if rows else None


def q_exec(sql, args=()):
    with conn() as c:
        return c.execute(sql, args).lastrowid


DDL = [
    """CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS shares (
        token TEXT PRIMARY KEY,
        file_id TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        enc INTEGER NOT NULL DEFAULT 0,
        created REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS private_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        file_id TEXT NOT NULL,
        thumb_id TEXT,
        thumb BLOB,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL DEFAULT '',
        is_image INTEGER NOT NULL DEFAULT 0,
        enc INTEGER NOT NULL DEFAULT 0,
        created REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        created REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS folder_files (
        folder_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        added REAL NOT NULL,
        PRIMARY KEY (folder_id, file_id)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_ff_file ON folder_files (file_id)",
    "CREATE INDEX IF NOT EXISTS idx_img ON private_files (is_image, id)",
    # Grid previews live in their own table. Kept inside private_files they made every list, count and search
    # read through all the picture data, which got slower and slower as the vault grew.
    """CREATE TABLE IF NOT EXISTS thumbs (
        file_id INTEGER PRIMARY KEY,
        data BLOB NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS wallpapers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT NOT NULL UNIQUE,
        message_id INTEGER NOT NULL,
        file_id TEXT NOT NULL,
        name TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        copyright TEXT NOT NULL DEFAULT '',
        collections TEXT NOT NULL DEFAULT '',
        featured INTEGER NOT NULL DEFAULT 0,
        downloadable INTEGER NOT NULL DEFAULT 1,
        width INTEGER NOT NULL, height INTEGER NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL, ext TEXT NOT NULL,
        thumb BLOB,
        created REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS upload_devices (
        device_id TEXT PRIMARY KEY,
        device_key TEXT NOT NULL DEFAULT '',
        token TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        sdk INTEGER NOT NULL DEFAULT 0,
        config TEXT NOT NULL,
        first_seen REAL NOT NULL,
        last_seen REAL NOT NULL
    )""",
]
# Columns added in newer versions; added to an existing shares.db automatically.
# Old rows get enc=0, so files uploaded before encryption still download normally.
UPGRADES = [
    ("shares", "enc", "INTEGER NOT NULL DEFAULT 0"),
    ("private_files", "thumb", "BLOB"),
    ("private_files", "enc", "INTEGER NOT NULL DEFAULT 0"),
    ("private_files", "caption", "TEXT NOT NULL DEFAULT ''"),
    ("private_files", "fav", "INTEGER NOT NULL DEFAULT 0"),
    ("private_files", "ignored", "INTEGER NOT NULL DEFAULT 0"),
    ("upload_devices", "name", "TEXT NOT NULL DEFAULT ''"),
    ("upload_devices", "device_key", "TEXT NOT NULL DEFAULT ''"),
    ("wallpapers", "json_order", "REAL NOT NULL DEFAULT 0"),
    # Photo details (EXIF: when it was taken, camera, lens, location...). NULL = not read yet.
    # Stored encrypted like the thumbnails, because it can contain a GPS position.
    ("private_files", "meta", "BLOB"),
    # 64-bit perceptual fingerprint of the picture (hex) for the duplicate finder. '' = could not be made.
    ("private_files", "phash", "TEXT"),
    # Trash: 0 = not in the Trash, otherwise when it was moved there
    ("private_files", "trashed", "REAL NOT NULL DEFAULT 0"),
    # Links to vault photos: when they stop working (NULL = never), which vault photo, whether the location and
    # camera details are removed before sending, and how often the link was opened
    ("shares", "expires", "REAL"),
    ("shares", "src_id", "INTEGER"),
    ("shares", "clean", "INTEGER NOT NULL DEFAULT 0"),
    ("shares", "hits", "INTEGER NOT NULL DEFAULT 0"),
    # Shape of the photo as shown (width / height), for the Rows and Mosaic layouts. NULL = not known yet, 0 = unknown.
    ("private_files", "ratio", "REAL"),
]


def init_db():
    with conn() as c:
        try:
            c.execute("PRAGMA journal_mode=WAL")
        except sqlite3.Error:
            pass
        for stmt in DDL:
            c.execute(stmt)
        for table, col, decl in UPGRADES:
            cols = {r["name"] for r in c.execute(f"PRAGMA table_info({table})")}
            if col not in cols:
                c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
        c.execute("UPDATE wallpapers SET json_order = ABS(RANDOM()) WHERE json_order = 0")
        c.execute("CREATE INDEX IF NOT EXISTS idx_share_src ON shares (src_id)")


init_db()


def get_setting(key, default=None):
    row = q_one("SELECT value FROM settings WHERE key = ?", (key,))
    return row["value"] if row else default


def get_settings(*keys):
    """Several settings in one query: {key: value} (missing keys are left out)."""
    rows = q_all(f"SELECT key, value FROM settings WHERE key IN ({','.join('?' * len(keys))})", keys)
    return {r["key"]: r["value"] for r in rows}


def upload_config(device):
    config = dict(UPLOAD_DEFAULT_CONFIG)
    try:
        stored = json.loads(device["config"] or "{}")
        config.update(stored)
        if "backup_mode" not in stored:
            config["backup_mode"] = (
                "dates"
                if config["date_start"] or config["date_end"] or config["everything_new_from_start"]
                else "normal"
            )
    except (TypeError, json.JSONDecodeError):
        pass
    return config


def upload_device_name(device):
    keys = device.keys()
    name = device["name"] if "name" in keys else ""
    model = device["model"] if "model" in keys else ""
    return name or model or f"Phone {device['device_id'][:8]}"


def clean_upload_config(raw):
    if not isinstance(raw, dict):
        raise ValueError
    date_start = str(raw.get("date_start", "")).strip()
    date_end = str(raw.get("date_end", "")).strip()
    everything_new_from_start = bool(raw.get("everything_new_from_start", False))
    inferred_mode = "dates" if date_start or date_end or everything_new_from_start else "normal"
    backup_mode = str(raw.get("backup_mode") or inferred_mode)
    if backup_mode not in ("normal", "dates"):
        raise ValueError
    if backup_mode == "normal":
        date_start = ""
        date_end = ""
        everything_new_from_start = False
    else:
        if not date_start:
            raise ValueError
        if not everything_new_from_start and not date_end:
            raise ValueError
        for value in (date_start, date_end):
            if value and date.fromisoformat(value).isoformat() != value:
                raise ValueError
        if everything_new_from_start:
            date_end = ""
        elif date_end < date_start:
            raise ValueError
    config = {
        "enabled": bool(raw["enabled"]),
        "config_version": 4,
        "interval_seconds": max(30, int(raw["interval_seconds"])),
        "start_hour": int(raw["start_hour"]),
        "end_hour": int(raw["end_hour"]),
        "wifi_only": bool(raw["wifi_only"]),
        "folders": [str(v).strip() for v in raw["folders"] if str(v).strip()],
        "extensions": [str(v).strip().lower().lstrip(".") for v in raw["extensions"] if str(v).strip()],
        "upload_existing": bool(raw["upload_existing"]),
        "backup_mode": backup_mode,
        "date_start": date_start,
        "date_end": date_end,
        "everything_new_from_start": everything_new_from_start,
        "min_age_seconds": max(0, int(raw["min_age_seconds"])),
        "max_bytes": max(1, int(raw["max_bytes"])),
        "upload_mode": "slow" if raw.get("upload_mode") == "slow" else "normal",
        "slow_delay_seconds": max(1, int(raw.get("slow_delay_seconds", 30))),
    }
    if not 0 <= config["start_hour"] <= 23 or not 0 <= config["end_hour"] <= 23:
        raise ValueError
    if not config["folders"] or not config["extensions"]:
        raise ValueError
    return config


def set_setting(key, value):
    if value is None:
        q_exec("DELETE FROM settings WHERE key = ?", (key,))
    else:
        q_exec("REPLACE INTO settings (key, value) VALUES (?, ?)", (key, value))


if VAULT_RESET_2FA:
    for _k in ("totp_secret", "pending_totp", "last_step", "auth_gen"):
        set_setting(_k, None)

if WALL_RESET_2FA:
    for _k in ("wall_totp_secret", "wall_pending_totp", "wall_last_step", "wall_auth_gen"):
        set_setting(_k, None)

_secret = env("SECRET_KEY") or get_setting("secret_key")
if not _secret:
    _secret = secrets.token_hex(32)
    set_setting("secret_key", _secret)
app.secret_key = _secret


# ---------- helpers ----------

def human_size(n):
    n = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024


app.jinja_env.filters["size"] = human_size


def until(ts):
    """Seconds-from-now as words: '45 minutes', '5 hours', '3 days'."""
    s = max(0, (ts or 0) - time.time())
    n, unit = (max(1, round(s / 60)), "minute") if s < 3600 else (round(s / 3600), "hour") if s < 82800 \
        else (max(1, round(s / 86400)), "day")
    return f"{n} {unit}{'' if n == 1 else 's'}"


app.jinja_env.filters["until"] = until


def fail(msg, code, **extra):
    return jsonify(ok=False, error=msg, **extra), code


def code_ok(expected, given):
    if not expected:
        return True
    return secrets.compare_digest(expected.encode(), (given or "").strip().encode())


def base_url():
    return BASE_URL or request.host_url.rstrip("/")


def image_mime(declared, name):
    m = (declared or "").lower().split(";")[0].strip()
    if m in IMAGE_MIMES:
        return m
    return IMAGE_EXT.get(os.path.splitext(name)[1].lower(), "")


def attachment_header(name):
    ascii_name = name.encode("ascii", "ignore").decode().replace('"', "") or "download"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"


def read_upload(limit_mb):
    file = request.files.get("file")
    if not file or not file.filename:
        return None, None, 0, ("No file received.", 400)
    name = os.path.basename(file.filename.replace("\\", "/"))
    file.stream.seek(0, os.SEEK_END)
    size = file.stream.tell()
    file.stream.seek(0)
    if size == 0:
        return None, None, 0, ("The file is empty.", 400)
    if size > limit_mb * 1024 * 1024:
        return None, None, 0, (f"File is larger than {limit_mb} MB.", 413)
    return file, name, size, None


def send_document(chat_id, stream, send_name, caption, mimetype):
    """Send to Telegram. Returns (result, error) where error is (msg, status)."""
    data = {}
    for attempt in range(4):
        try:
            stream.seek(0)
            resp = session_http.post(
                f"{API}/sendDocument",
                data={"chat_id": chat_id, "caption": caption},
                files={"document": (send_name, stream, mimetype)},
                timeout=600,
            )
            data = resp.json()
        except requests.RequestException:
            if attempt == 3:
                return None, ("Could not reach Telegram. Try again.", 502)
            time.sleep(1 + attempt)
            continue
        except ValueError:
            return None, ("Telegram sent an unexpected reply.", 502)

        if data.get("error_code") == 429 and attempt < 3:
            wait = data.get("parameters", {}).get("retry_after", 3)
            time.sleep(min(wait, 30) + 0.5)
            continue
        break

    if not data.get("ok"):
        return None, (data.get("description", "Telegram rejected the file."), 502)
    return data["result"], None


# Telegram's download paths stay valid for at least an hour, so remembering them saves a round trip to
# Telegram (getFile) every time a photo is opened again, or the next photo was fetched ahead of time.
_tg_paths = {}
TG_PATH_TTL = 50 * 60


def open_telegram_file(file_id):
    """Open a stream to a file stored on Telegram. Returns (upstream, error)."""
    hit = _tg_paths.get(file_id)
    if hit and time.time() - hit[1] < TG_PATH_TTL:
        try:
            upstream = session_http.get(f"{FILE_API}/{hit[0]}", stream=True, timeout=(10, 60))
            if upstream.status_code == 200:
                return upstream, None
            upstream.close()
        except requests.RequestException:
            pass
        _tg_paths.pop(file_id, None)  # stale: ask Telegram for a fresh path below
    try:
        info = session_http.get(f"{API}/getFile", params={"file_id": file_id}, timeout=30).json()
    except (requests.RequestException, ValueError):
        return None, ("Telegram is not responding. Try again in a moment.", 502)
    if not info.get("ok"):
        if "too big" in str(info.get("description", "")).lower():
            return None, ("Too large for the bot to fetch (Telegram's 20 MB limit).", 413)
        return None, ("This file can't be fetched anymore.", 410)
    try:
        upstream = session_http.get(
            f"{FILE_API}/{info['result']['file_path']}", stream=True, timeout=(10, 60)
        )
    except requests.RequestException:
        return None, ("Telegram is not responding. Try again in a moment.", 502)
    if upstream.status_code != 200:
        upstream.close()
        return None, ("This file can't be fetched anymore.", 410)
    if len(_tg_paths) > 5000:
        _tg_paths.clear()
    _tg_paths[file_id] = (info["result"]["file_path"], time.time())
    return upstream, None


def stream_response(upstream, ctype, headers, decrypt_len=None):
    """Stream a Telegram file to the visitor. decrypt_len=<plaintext size> decrypts on the fly."""
    h = dict(headers)
    source = upstream.iter_content(64 * 1024)
    first = None
    if decrypt_len is not None:
        source = decrypt_iter(source)
        try:
            first = next(source)  # surface a wrong key / damaged file BEFORE sending headers
        except (DecryptError, StopIteration):
            upstream.close()
            return Response("Could not decrypt this file.", status=500, mimetype="text/plain")
        h["Content-Length"] = str(decrypt_len)
    elif upstream.headers.get("Content-Length"):
        h["Content-Length"] = upstream.headers["Content-Length"]

    def generate():
        try:
            if first is not None:
                yield first
            for chunk in source:
                yield chunk
        finally:
            upstream.close()

    return Response(stream_with_context(generate()), mimetype=ctype, headers=h)


# ---------- static assets: held in memory, pre-gzipped, fingerprinted so browsers cache them for a year ----------

_ASSET_TYPES = {".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
                ".webmanifest": "application/manifest+json"}
_assets = {}
_assets_lock = threading.Lock()


def _asset(path):
    """(raw, gzipped, etag, mime) for a file under static/, reloaded if it changed on disk. None if missing."""
    full = os.path.realpath(os.path.join(STATIC_DIR, path))
    if not full.startswith(os.path.realpath(STATIC_DIR) + os.sep):
        return None
    try:
        mtime = os.stat(full).st_mtime_ns
    except OSError:
        return None
    cur = _assets.get(path)
    if cur and cur[0] == mtime:
        return cur[1]
    ext = os.path.splitext(full)[1].lower()
    if ext not in _ASSET_TYPES:
        return None
    with open(full, "rb") as f:
        raw = f.read()
    gz = gzip.compress(raw, 9) if ext in (".css", ".js", ".svg", ".webmanifest") else None
    entry = (raw, gz, hashlib.sha256(raw).hexdigest()[:12], _ASSET_TYPES[ext])
    with _assets_lock:
        _assets[path] = (mtime, entry)
    return entry


@app.template_global()
def asset(path):
    entry = _asset(path)
    return f"/static/{path}?v={entry[2] if entry else '0'}"


with open(os.path.join(STATIC_DIR, "icons.json"), encoding="utf-8") as _f:
    ICONS = json.load(_f)
ICONS_JSON = json.dumps(ICONS, separators=(",", ":"))


@app.template_global()
def icon(name, px=24, cls=""):
    d = ICONS.get(name, "")
    c = f' class="{cls}"' if cls else ""
    return Markup(f'<svg{c} width="{px}" height="{px}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
                  f'<path d="{d}"/></svg>')


@app.template_global()
def vault_max_photo():
    return min(MAX_MB * 1024 * 1024, VAULT_MAX_BYTES)


@app.template_global()
def theme():
    """Light / dark / auto, chosen in the vault and remembered in a cookie (read here so the page never flashes)."""
    t = request.cookies.get("theme", "")
    return t if t in ("light", "dark") else "auto"


# Colour themes. The CSS for each is in static/css/app.css; this only knows the page background (for the phone's
# address-bar colour) so pages load in the right colours straight away, with no flash.
PALETTES = {
    "cyanotype": ("Cyanotype", "#eef1f5", "#0c111b", "#1f4fa3"),
    "forest": ("Forest", "#eef4f0", "#0a120d", "#2f7f54"),
    "ocean": ("Ocean", "#edf4f5", "#091213", "#0b7884"),
    "grape": ("Grape", "#f0edf5", "#0d0913", "#6e43b6"),
    "rose": ("Rose", "#f6ecf0", "#14080c", "#c3376a"),
    "sunset": ("Sunset", "#f7f0eb", "#150d07", "#c4571c"),
    "sand": ("Sand", "#f5f2ed", "#131009", "#89682f"),
    "graphite": ("Graphite", "#f0f1f2", "#0d0e0f", "#3e4551"),
    "custom": ("Your colour", None, None, None),
}


@app.template_global()
def palette():
    p = request.cookies.get("palette", "")
    return p if p in PALETTES else "cyanotype"


@app.template_global()
def pure_black():
    return request.cookies.get("black") == "1"


def _accent():
    a = "#" + request.cookies.get("accent", "").lower()  # stored as 6 hex digits
    return a if re.fullmatch(r"#[0-9a-f]{6}", a) else ""


def _ink(rgb):
    """Black or white text, whichever reads better on this colour."""
    lum = sum(k * (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4) for k, c in zip((0.2126, 0.7152, 0.0722), rgb))
    return "#0b0f17" if lum > 0.179 else "#ffffff"


@app.template_global()
def accent_style():
    """Inline CSS variables for 'Your colour' (the colour is checked to be #rrggbb, nothing else can get in).
    Dark mode uses a lighter mix of it (the same mix app.css makes), so it stays readable on dark backgrounds."""
    a = _accent()
    if palette() != "custom" or not a:
        return ""
    rgb = [int(a[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    light = [c * 0.62 + 0.38 for c in rgb]
    return f"--accent-base: {a}; --accent-ink-l: {_ink(rgb)}; --accent-ink-d: {_ink(light)};"


@app.template_global()
def theme_colors():
    """(light, dark) page background for the browser's address bar."""
    p = PALETTES[palette()]
    light, dark = p[1] or "#eef1f5", p[2] or "#0c111b"
    return light, ("#000000" if pure_black() else dark)


@app.template_global()
def icons_json():
    return Markup(ICONS_JSON.replace("</", "<\\/"))


@app.get("/static/<path:path>")
def static_asset(path):
    entry = _asset(path)
    if not entry:
        abort(404)
    raw, gz, etag, mime = entry
    headers = {"ETag": f'"{etag}"', "Vary": "Accept-Encoding",
               "Cache-Control": "public, max-age=31536000, immutable" if request.args.get("v") == etag
               else "public, max-age=300"}
    if request.headers.get("If-None-Match", "").strip('W/ "') == etag:
        return Response(status=304, headers=headers)
    body = raw
    if gz is not None and "gzip" in request.headers.get("Accept-Encoding", ""):
        body, headers["Content-Encoding"] = gz, "gzip"
    return Response(body, mimetype=mime.split(";")[0], headers={**headers, "Content-Type": mime})


# Pages only run scripts from this site. Image/download endpoints set their own, stricter policy.
_BASE_ORIGIN = re.match(r"https?://[^/]+", BASE_URL).group(0) if re.match(r"https?://[^/]+", BASE_URL) else ""
# Wallpaper thumbnails use absolute BASE_URL links, so that origin is allowed too (in case you browse via another host name)
PAGE_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            f"img-src 'self' blob: data: {_BASE_ORIGIN}".rstrip() + "; "
            "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; "
            "frame-ancestors 'none'")
_GZIP_TYPES = {"text/html", "application/json"}


@app.after_request
def secure_headers(resp):
    resp.headers["X-Robots-Tag"] = "noindex, nofollow"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    if resp.mimetype == "text/html" and "Content-Security-Policy" not in resp.headers:
        resp.headers["Content-Security-Policy"] = PAGE_CSP
    # Compress pages and JSON (the public wallpaper endpoints used by the Android app are left exactly as they were)
    if (resp.mimetype in _GZIP_TYPES and not resp.is_streamed and not resp.direct_passthrough
            and "Content-Encoding" not in resp.headers and request.path != "/frames.json"
            and "gzip" in request.headers.get("Accept-Encoding", "")):
        data = resp.get_data()
        if len(data) > 1024:
            resp.set_data(gzip.compress(data, 6))
            resp.headers["Content-Encoding"] = "gzip"
            resp.headers["Vary"] = "Accept-Encoding"
    return resp


# ---------- pages ----------

@app.get("/")
def home():
    return render_template("home.html", share_enabled=bool(SHARE_CHAT_ID), wall_enabled=WALL_ENABLED)


@app.get("/private")
def private_page():
    lead = "Encrypted on the server before it reaches Telegram. " if ENCRYPT_FILES else ""
    return render_template(
        "upload.html", mode="private", title="Private upload",
        subtitle=lead + "Sent to your private channel. No link is created, and nobody else can open these files.",
        endpoint="/upload", max_mb=MAX_MB, parallel=PARALLEL,
        needs_code=bool(ACCESS_CODE),
    )


@app.get("/share")
def share_page():
    if not SHARE_CHAT_ID:
        abort(404)
    return render_template(
        "upload.html", mode="share", title="Share a file",
        subtitle="Upload a file and get a link. Anyone with the link can download it.",
        endpoint="/share/upload", max_mb=SHARE_MAX_MB, parallel=PARALLEL,
        needs_code=bool(SHARE_ACCESS_CODE),
    )


# ---------- section 1: private ----------

def store_private(stream, name, size, mime, declared_mimetype):
    """Encrypt (if enabled), send to the private channel and remember it for the vault.
    Returns (row_id, error). row_id is None if Telegram sent no document back."""
    thumb = None
    meta_blob = None
    if mime:  # read the photo details now, while the plain file is at hand (never blocks the upload)
        try:
            meta_blob = pack_meta(extract_meta(stream, name))
        except Exception:
            meta_blob = None
        stream.seek(0)
    phash = ratio = None
    raw = make_thumb(stream) if mime else None
    if raw:
        phash = dhash(raw)
        ratio = jpeg_ratio(raw)
    if ENCRYPT_FILES:
        if mime:
            thumb = encrypt_bytes(raw) if raw else None
        payload = encrypt_to_tmp(stream)
        try:  # Telegram only ever sees random bytes, a random file name and no caption details
            result, err = send_document(CHAT_ID, payload, secrets.token_hex(6) + ".enc",
                                        "\U0001F512 encrypted", "application/octet-stream")
        finally:
            payload.close()
    else:
        result, err = send_document(CHAT_ID, stream, name, f"{name} ({human_size(size)})", declared_mimetype)
    if err:
        return None, err

    # Remember the upload so the vault can show it (Telegram bots can't list channel history)
    doc = result.get("document") or {}
    if not doc.get("file_id"):
        return None, None
    tg_thumb = None if ENCRYPT_FILES else (doc.get("thumbnail") or doc.get("thumb") or {}).get("file_id")
    with conn() as c:
        rid = c.execute(
            "INSERT INTO private_files (message_id, file_id, thumb_id, thumb, name, size, mime, is_image, enc, created, meta, "
            "phash, ratio) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (result.get("message_id", 0), doc["file_id"], tg_thumb, None, name, size,
             mime, 1 if mime else 0, 1 if ENCRYPT_FILES else 0, time.time(), meta_blob, phash, ratio),
        ).lastrowid
        if thumb:  # the preview goes to its own table (see DDL)
            c.execute("INSERT OR REPLACE INTO thumbs (file_id, data) VALUES (?, ?)", (rid, thumb))
    return rid, None


@app.post("/upload")
def upload():
    if not code_ok(ACCESS_CODE, request.form.get("code")):
        return fail("Wrong access code.", 401)
    file, name, size, err = read_upload(MAX_MB)
    if err:
        return fail(*err)
    _, err = store_private(file.stream, name, size, image_mime(file.mimetype, name), file.mimetype)
    if err:
        return fail(*err)
    return jsonify(ok=True)


# ---------- section 2: share ----------

@app.post("/share/upload")
def share_upload():
    if not SHARE_CHAT_ID:
        return fail("Sharing is not set up.", 404)
    if not code_ok(SHARE_ACCESS_CODE, request.form.get("code")):
        return fail("Wrong access code.", 401)
    file, name, size, err = read_upload(SHARE_MAX_MB)
    if err:
        return fail(*err)

    token = secrets.token_urlsafe(8)
    link = f"{base_url()}/f/{token}"
    if ENCRYPT_FILES:
        payload = encrypt_to_tmp(file.stream)
        try:
            result, err = send_document(SHARE_CHAT_ID, payload, secrets.token_hex(6) + ".enc",
                                        f"\U0001F512 {link}", "application/octet-stream")
        finally:
            payload.close()
    else:
        result, err = send_document(SHARE_CHAT_ID, file.stream, name,
                                    f"{name} ({human_size(size)})\n{link}", file.mimetype)
    if err:
        return fail(*err)

    doc = result.get("document")
    if not doc:
        return fail("Telegram did not return a file ID.", 502)

    q_exec(
        "INSERT INTO shares (token, file_id, name, size, enc, created) VALUES (?,?,?,?,?,?)",
        (token, doc["file_id"], name, size, 1 if ENCRYPT_FILES else 0, time.time()),
    )
    return jsonify(ok=True, link=link)


def get_share(token):
    return q_one("SELECT * FROM shares WHERE token = ?", (token,))


def share_expired(row):
    return bool(row.get("expires")) and row["expires"] < time.time()


def share_mime(row):
    """Image type of a link made from a vault photo ('' for ordinary shared files)."""
    if not row.get("src_id"):
        return ""
    src = q_one("SELECT mime FROM private_files WHERE id = ?", (row["src_id"],))
    return image_mime(src["mime"] if src else "", row["name"])


@app.get("/f/<token>")
def file_page(token):
    row = get_share(token)
    if not row:
        abort(404)
    if share_expired(row):
        return render_template("file.html", row=None, error="This link has expired."), 410
    q_exec("UPDATE shares SET hits = hits + 1 WHERE token = ?", (token,))
    return render_template("file.html", row=row, error=None, preview=bool(share_mime(row)))


def cleaned_share(row):
    """The shared photo with its location, camera and other hidden details removed. Returns (bytes, error)."""
    data, err = read_head(row, VAULT_MAX_BYTES + 1)
    if err:
        return None, err
    try:
        return strip_metadata(data, share_mime(row)), None
    except Exception:
        return None, ("This photo can't be shown right now.", 500)


@app.get("/f/<token>/download")
def download(token):
    row = get_share(token)
    if not row:
        abort(404)
    if share_expired(row):
        return render_template("file.html", row=None, error="This link has expired."), 410
    headers = {"Content-Disposition": attachment_header(row["name"]), "Cache-Control": "private, no-store"}
    if row.get("clean") and share_mime(row):
        data, err = cleaned_share(row)
        if err:
            return render_template("file.html", row=None, error=err[0]), err[1]
        return Response(data, mimetype="application/octet-stream", headers=headers)
    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return render_template("file.html", row=None, error=err[0]), err[1]
    return stream_response(upstream, "application/octet-stream", headers,
                           decrypt_len=row["size"] if row["enc"] else None)


@app.get("/f/<token>/view")
def share_view(token):
    """The picture itself, for the preview on the page of a link made from a vault photo."""
    row = get_share(token)
    mime = share_mime(row) if row else ""
    if not mime or share_expired(row):
        abort(404)
    headers = {"Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=300"}
    if row.get("clean"):
        data, err = cleaned_share(row)
        if err:
            return Response(err[0], status=err[1], mimetype="text/plain")
        return Response(data, mimetype=mime, headers=headers)
    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return Response(err[0], status=err[1], mimetype="text/plain")
    return stream_response(upstream, mime, headers, decrypt_len=row["size"] if row["enc"] else None)


# ---------- removing hidden details (location, camera, dates) from a photo before it is shared ----------

def _exif_orientation(seg):
    """Orientation (1-8) from a JPEG APP1 'Exif' segment, 1 if it can't be read."""
    t = seg[6:]
    e = "<" if t[:2] == b"II" else ">" if t[:2] == b"MM" else None
    if not e:
        return 1
    off = struct.unpack(e + "I", t[4:8])[0]
    n = struct.unpack(e + "H", t[off:off + 2])[0]
    for k in range(min(n, 300)):
        p = off + 2 + 12 * k
        tag, typ = struct.unpack(e + "HH", t[p:p + 4])
        if tag == 0x0112 and typ == 3:
            v = struct.unpack(e + "H", t[p + 8:p + 10])[0]
            return v if 1 <= v <= 8 else 1
    return 1


def _orientation_segment(orient):
    """A minimal Exif block holding only the orientation, so the photo is still shown the right way up."""
    tiff = b"MM\x00*" + struct.pack(">I", 8) + struct.pack(">H", 1) + struct.pack(">HHIHH", 0x0112, 3, 1, orient, 0) \
        + struct.pack(">I", 0)
    payload = b"Exif\x00\x00" + tiff
    return b"\xff\xe1" + struct.pack(">H", len(payload) + 2) + payload


def _strip_jpeg(data):
    """Drop Exif/XMP (APP1), IPTC (APP13), comments, other app blocks and anything after the picture (MPF extras).
    Keeps JFIF, the colour profile (ICC) and Adobe colour info, so the picture itself is untouched."""
    if data[:2] != b"\xff\xd8":
        raise ValueError("not a JPEG")
    out, i, n, orient, scanning = bytearray(b"\xff\xd8"), 2, len(data), 1, False
    while i < n:
        if scanning:  # entropy-coded data: copy up to the next real marker
            j = data.find(b"\xff", i)
            if j < 0 or j + 1 >= n:
                raise ValueError("truncated")
            nxt = data[j + 1]
            if nxt == 0x00 or 0xD0 <= nxt <= 0xD7 or nxt == 0xFF:
                out += data[i:j + 2 if nxt != 0xFF else j + 1]
                i = j + 2 if nxt != 0xFF else j + 1
                continue
            out += data[i:j]
            i = j
            scanning = False
        if data[i] != 0xFF:
            raise ValueError("bad marker")
        while i + 1 < n and data[i + 1] == 0xFF:  # fill bytes
            i += 1
        if i + 1 >= n:
            raise ValueError("truncated")
        m = data[i + 1]
        i += 2
        if m == 0xD9:  # end of the picture; whatever follows (MPF extras, trailers) is dropped
            out += b"\xff\xd9"
            return bytes(out)
        if 0xD0 <= m <= 0xD7 or m == 0x01:
            out += bytes((0xFF, m))
            continue
        if i + 2 > n:
            raise ValueError("truncated")
        ln = struct.unpack(">H", data[i:i + 2])[0]
        if ln < 2 or i + ln > n:
            raise ValueError("bad length")
        seg = data[i + 2:i + ln]
        if m == 0xE1 and seg[:6] == b"Exif\x00\x00" and orient == 1:
            try:
                orient = _exif_orientation(seg)
            except (struct.error, IndexError):
                orient = 1
        keep = not (m == 0xE1 or m == 0xED or m == 0xFE or 0xE3 <= m <= 0xED or m == 0xEF
                    or (m == 0xE2 and not seg.startswith(b"ICC_PROFILE\x00")))
        if m == 0xDA:  # start of scan
            if orient != 1:
                out += _orientation_segment(orient)
                orient = 1
            scanning = True
        if keep:
            out += bytes((0xFF, m)) + data[i:i + ln]
        i += ln
    raise ValueError("no end of image")


def _strip_png(data):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    out, i = bytearray(data[:8]), 8
    while i + 12 <= len(data):
        ln = struct.unpack(">I", data[i:i + 4])[0]
        kind = data[i + 4:i + 8]
        end = i + 12 + ln
        if end > len(data):
            raise ValueError("truncated")
        if kind not in (b"eXIf", b"tEXt", b"zTXt", b"iTXt", b"tIME"):
            out += data[i:end]
        i = end
        if kind == b"IEND":
            return bytes(out)
    raise ValueError("no IEND")


def _strip_webp(data):
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise ValueError("not a WEBP")
    body, i = bytearray(b"WEBP"), 12
    while i + 8 <= len(data):
        kind, ln = data[i:i + 4], struct.unpack("<I", data[i + 4:i + 8])[0]
        end = i + 8 + ln + (ln & 1)
        if i + 8 + ln > len(data):
            raise ValueError("truncated")
        chunk = bytearray(data[i:min(end, len(data))])
        if kind == b"VP8X" and ln >= 1:
            chunk[8] &= ~0x0C & 0xFF  # no more Exif / XMP flags
        if kind not in (b"EXIF", b"XMP "):
            body += chunk
        i = end
    return b"RIFF" + struct.pack("<I", len(body)) + bytes(body)


def _reencode(data):
    """Last resort: draw the picture again without any of its details (upright, as JPEG or PNG)."""
    Image.MAX_IMAGE_PIXELS = 60_000_000
    with Image.open(io.BytesIO(data)) as im:
        im = ImageOps.exif_transpose(im)
        out = io.BytesIO()
        if im.mode in ("RGBA", "LA", "P"):
            im.convert("RGBA").save(out, "PNG", optimize=True)
        else:
            im.convert("RGB").save(out, "JPEG", quality=92)
        return out.getvalue()


def strip_metadata(data, mime):
    """The photo without its hidden details. Never returns the original when it could still hold them."""
    if mime in ("image/gif", "image/bmp"):  # these carry no camera or location data
        return data
    strip = {"image/jpeg": _strip_jpeg, "image/png": _strip_png, "image/webp": _strip_webp}.get(mime)
    if strip:
        try:
            return strip(data)
        except (ValueError, struct.error, IndexError):
            pass
    return _reencode(data)


# ---------- vault: authenticator (TOTP, RFC 6238) ----------

def new_totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def totp_code(secret, step):
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return f"{value % 1_000_000:06d}"


def verify_totp(secret, code, last_step):
    """Returns the matched 30-second step, or None. A step can only be used once."""
    code = "".join(ch for ch in str(code or "") if ch.isdigit())
    if len(code) != 6:
        return None
    now = int(time.time()) // 30
    for step in (now, now - 1, now + 1):
        if step > last_step and secrets.compare_digest(totp_code(secret, step), code):
            return step
    return None


def totp_uri(secret):
    return (f"otpauth://totp/Files%20Vault:owner?secret={secret}"
            "&issuer=Files%20Vault&algorithm=SHA1&digits=6&period=30")


# Brute-force protection: 5 wrong codes -> lock (15 min, doubling each time, max 2 h)
_lim = {"fails": 0, "locks": 0, "until": 0.0}
_lim_lock = threading.Lock()


def lock_remaining():
    with _lim_lock:
        return max(0, int(_lim["until"] - time.time()) + 1) if _lim["until"] > time.time() else 0


def note_fail():
    with _lim_lock:
        _lim["fails"] += 1
        if _lim["fails"] >= 5:
            _lim["locks"] += 1
            _lim["until"] = time.time() + min(900 * 2 ** (_lim["locks"] - 1), 7200)
            _lim["fails"] = 0


def note_ok():
    with _lim_lock:
        _lim.update(fails=0, locks=0, until=0.0)


def locked_response(wait):
    mins = max(1, round(wait / 60))
    return fail(f"Too many wrong codes. Try again in about {mins} min.", 429, retry_after=wait)


def json_body():
    # Requiring JSON blocks cross-site form posts (CSRF) because browsers can't send it cross-origin
    if not request.is_json:
        abort(415)
    return request.get_json(silent=True) or {}


def logged_in(gen=False):
    if gen is False:
        gen = get_setting("auth_gen")
    return bool(gen) and session.get("vault_gen") == gen


def start_session():
    session.clear()
    session.permanent = True
    session["vault_gen"] = get_setting("auth_gen")


OPEN_COOKIE = "vault_open"
_COOKIE_OPTS = dict(httponly=True, samesite="Strict", secure=BASE_URL.startswith("https://"))
# The vault lives at a random address (/v/<token>) created by the hidden 10-tap entrance. It stays valid
# while you use it and dies after VAULT_IDLE_MINUTES (+1 min grace) without activity, or when you leave/sign out.
LINK_TTL = VAULT_IDLE_MINUTES * 60 + 60 if VAULT_IDLE_MINUTES > 0 else 12 * 3600


def new_link():
    tok = secrets.token_urlsafe(24)
    set_setting("vault_link", f"{tok}|{time.time()}")
    return tok


_touch = {"tok": "", "at": 0.0}
_touch_lock = threading.Lock()


def link_valid(tok, stored=False):
    """True if tok is the current vault address token and has not expired. Counts as activity."""
    if stored is False:
        stored = get_setting("vault_link")
    cur, _, ts = (stored or "").partition("|")
    try:
        last = float(ts)
    except ValueError:
        return False
    if not tok or not cur or not secrets.compare_digest(cur.encode(), str(tok).encode()):
        return False
    now = time.time()
    if now - last > LINK_TTL:
        set_setting("vault_link", None)
        return False
    if now - last > 10:
        # a page of previews arrives as dozens of requests at once: let only one of them write the timestamp
        with _touch_lock:
            fresh = not (_touch["tok"] == cur and now - _touch["at"] < 10)
            if fresh:
                _touch.update(tok=cur, at=now)
        if fresh:
            with conn() as c:  # never revives an address that was closed or replaced meanwhile
                c.execute("UPDATE settings SET value = ? WHERE key = 'vault_link' AND substr(value, 1, ?) = ?",
                          (f"{cur}|{now}", len(cur) + 1, cur + "|"))
    return True


def vault_is_open(stored=False):
    return link_valid(request.cookies.get(OPEN_COOKIE, ""), stored)


def close_vault(resp):
    set_setting("vault_link", None)
    resp.delete_cookie(OPEN_COOKIE)
    return resp


def vault_required(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        s = get_settings("auth_gen", "vault_link")  # one query instead of two for every request
        if not logged_in(s.get("auth_gen")) or not vault_is_open(s.get("vault_link")):
            return fail("Please sign in again.", 401)
        return fn(*a, **kw)
    return wrapper


def link_required(fn):
    """Setup / sign-in steps only answer to a browser that came in through the live vault address."""
    @wraps(fn)
    def wrapper(*a, **kw):
        if not vault_is_open():
            abort(404)
        return fn(*a, **kw)
    return wrapper


def vault_state():
    if logged_in():
        return "manager"
    if not get_setting("totp_secret"):
        if not VAULT_SETUP_KEY:
            return "disabled"
        return "setup_qr" if session.get("setup_ok") and get_setting("pending_totp") else "setup_key"
    return "login"


def img_key():
    """Part of every picture address the vault page uses. The browser keeps previews in its cache under the full
    address, so without this key nobody could pull a cached preview up by typing /vault/img/<n>/thumb. It changes
    when the authenticator is set up again."""
    return hmac.new(app.secret_key.encode(), b"vault-img|" + str(get_setting("auth_gen") or "").encode(),
                    hashlib.sha256).hexdigest()[:20]


@app.post("/vault/enter")
def vault_enter():
    """Hidden entrance (home page, 10 taps): makes a brand-new random vault address and returns it.
    It is a background request, so it never appears in the browser history."""
    json_body()
    return jsonify(ok=True, url=f"/v/{new_link()}")


@app.get("/v/<token>")
def vault(token):
    if not link_valid(token):
        abort(404)  # expired / wrong / old history entry: looks like any missing page
    state = vault_state()
    if state == "manager":
        resp = app.make_response(render_template("vault.html", idle_minutes=VAULT_IDLE_MINUTES,
                                                 img_key=img_key(), trash_days=TRASH_DAYS,
                                                 palettes=[{"key": k, "name": v[0], "light": v[1], "dark": v[2], "accent": v[3]}
                                                           for k, v in PALETTES.items()]))
    else:
        ctx = {}
        if state == "setup_qr":
            secret = get_setting("pending_totp")
            uri = totp_uri(secret)
            qr = ""
            if segno:
                try:
                    qr = segno.make(uri, error="m").svg_inline(scale=6, border=2, dark="#000", light="#fff")
                except Exception:
                    qr = ""
            ctx = dict(uri=uri, qr=qr, secret=" ".join(secret[i:i + 4] for i in range(0, len(secret), 4)))
        resp = app.make_response(render_template("vault_login.html", state=state, **ctx))
    resp.set_cookie(OPEN_COOKIE, token, **_COOKIE_OPTS)
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/vault/ping")
@vault_required
def vault_ping():
    return jsonify(ok=True)  # the activity itself (any authenticated request) keeps the address alive


@app.post("/vault/setup/key")
@link_required
def vault_setup_key():
    body = json_body()
    if get_setting("totp_secret") or not VAULT_SETUP_KEY:
        return fail("Setup is not available.", 403)
    wait = lock_remaining()
    if wait:
        return locked_response(wait)
    if not secrets.compare_digest(VAULT_SETUP_KEY.encode(), str(body.get("key", "")).strip().encode()):
        note_fail()
        return fail("Wrong setup key.", 401)
    note_ok()
    set_setting("pending_totp", new_totp_secret())
    session["setup_ok"] = True
    return jsonify(ok=True)


@app.post("/vault/setup/confirm")
@link_required
def vault_setup_confirm():
    body = json_body()
    if get_setting("totp_secret") or not session.get("setup_ok"):
        return fail("Setup is not available.", 403)
    secret = get_setting("pending_totp")
    if not secret:
        return fail("Start over and enter the setup key again.", 400)
    wait = lock_remaining()
    if wait:
        return locked_response(wait)
    step = verify_totp(secret, body.get("code"), -1)
    if step is None:
        note_fail()
        return fail("That code didn't match. Check your phone's clock and try again.", 401)
    note_ok()
    set_setting("totp_secret", secret)
    set_setting("pending_totp", None)
    set_setting("last_step", str(step))
    set_setting("auth_gen", secrets.token_hex(16))
    start_session()
    return jsonify(ok=True)


@app.post("/vault/login")
@link_required
def vault_login():
    body = json_body()
    secret = get_setting("totp_secret")
    if not secret:
        return fail("Setup is not finished.", 403)
    wait = lock_remaining()
    if wait:
        return locked_response(wait)
    step = verify_totp(secret, body.get("code"), int(get_setting("last_step", "-1")))
    if step is None:
        note_fail()
        wait = lock_remaining()
        return locked_response(wait) if wait else fail("Wrong code.", 401)
    note_ok()
    set_setting("last_step", str(step))
    start_session()
    return jsonify(ok=True)


@app.post("/vault/close")
def vault_close():
    """Close the vault (idle / panic) but keep the login session."""
    json_body()
    return close_vault(jsonify(ok=True))


@app.post("/vault/logout")
def vault_logout():
    json_body()
    session.clear()
    return close_vault(jsonify(ok=True))


# ---------- upload control (device registration + vault management) ----------

@app.post("/v1/device/register")
def upload_device_register():
    body = json_body()
    device_id = str(body.get("device_id", "")).strip()[:128]
    device_key = str(body.get("device_key", "")).strip()[:128]
    if not device_id:
        return fail("Invalid device.", 400)
    now = time.time()
    row = q_one("SELECT * FROM upload_devices WHERE device_id = ?", (device_id,))
    if not row and device_key:
        row = q_one("SELECT * FROM upload_devices WHERE device_key = ? ORDER BY last_seen DESC LIMIT 1",
                    (device_key,))
        if row and row["device_id"] != device_id:
            q_exec("UPDATE upload_devices SET device_id = ? WHERE device_id = ?",
                   (device_id, row["device_id"]))
            row = q_one("SELECT * FROM upload_devices WHERE device_id = ?", (device_id,))
    if row:
        supplied = str(body.get("token") or "")
        if supplied and not secrets.compare_digest(supplied, row["token"]):
            return fail("Invalid device token.", 403)
        token = row["token"]
        q_exec(
            "UPDATE upload_devices SET device_key = ?, model = ?, app_version = ?, sdk = ?, last_seen = ? WHERE device_id = ?",
            (device_key, str(body.get("model", ""))[:120], str(body.get("app_version", ""))[:40],
             int(body.get("sdk", 0) or 0), now, device_id),
        )
        config = upload_config(row)
        try:
            stored = json.loads(row["config"] or "{}")
        except json.JSONDecodeError:
            stored = {}
        if stored.get("config_version", 0) < 2:
            config["wifi_only"] = True
            config["config_version"] = 2
            q_exec(
                "UPDATE upload_devices SET config = ? WHERE device_id = ?",
                (json.dumps(config, separators=(",", ":")), device_id),
            )
    else:
        token = secrets.token_urlsafe(32)
        config = dict(UPLOAD_DEFAULT_CONFIG)
        q_exec(
            "INSERT INTO upload_devices "
            "(device_id, device_key, token, name, model, app_version, sdk, config, first_seen, last_seen) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (device_id, device_key, token, "", str(body.get("model", ""))[:120], str(body.get("app_version", ""))[:40],
             int(body.get("sdk", 0) or 0), json.dumps(config, separators=(",", ":")), now, now),
        )
    return jsonify(token=token, config=config)


@app.get("/vault/api/upload-devices")
@vault_required
def upload_devices():
    rows = q_all(
        "SELECT device_id, name, model, app_version, sdk, config, first_seen, last_seen "
        "FROM upload_devices ORDER BY last_seen DESC, device_id"
    )
    items = []
    for row in rows:
        items.append({
            "device_id": row["device_id"],
            "name": upload_device_name(row),
            "model": row["model"],
            "app_version": row["app_version"],
            "sdk": row["sdk"],
            "first_seen": row["first_seen"],
            "last_seen": row["last_seen"],
            "config": upload_config(row),
        })
    return jsonify(ok=True, items=items)


@app.post("/vault/api/upload-devices/config")
@vault_required
def upload_device_config():
    body = json_body()
    device_id = str(body.get("device_id", "")).strip()
    row = q_one("SELECT * FROM upload_devices WHERE device_id = ?", (device_id,))
    if not row:
        return fail("Device not found.", 404)
    try:
        config = clean_upload_config(body.get("config"))
    except (KeyError, TypeError, ValueError):
        return fail("Invalid upload configuration.", 400)
    q_exec(
        "UPDATE upload_devices SET config = ? WHERE device_id = ?",
        (json.dumps(config, separators=(",", ":")), device_id),
    )
    return jsonify(ok=True, device_id=device_id, config=config)


@app.post("/vault/api/upload-devices/rename")
@vault_required
def upload_device_rename():
    body = json_body()
    device_id = str(body.get("device_id", "")).strip()
    name = " ".join(str(body.get("name", "")).split())[:80]
    if not name:
        return fail("Give the phone a name.", 400)
    if not q_one("SELECT 1 AS ok FROM upload_devices WHERE device_id = ?", (device_id,)):
        return fail("Device not found.", 404)
    q_exec("UPDATE upload_devices SET name = ? WHERE device_id = ?", (name, device_id))
    return jsonify(ok=True, device_id=device_id, name=name)


@app.post("/vault/api/upload-devices/delete")
@vault_required
def upload_device_delete():
    device_id = str(json_body().get("device_id", "")).strip()
    if not q_one("SELECT 1 AS ok FROM upload_devices WHERE device_id = ?", (device_id,)):
        return fail("Device not found.", 404)
    with conn() as c:
        c.execute("DELETE FROM upload_devices WHERE device_id = ?", (device_id,))
    return jsonify(ok=True, device_id=device_id)


# ---------- vault: file manager ----------

LIST_COLS = "id, name, size, created, caption, fav, ignored, trashed, ratio"  # what the grid gets for each photo
FILE_COLS = ("id, message_id, file_id, thumb_id, name, size, mime, is_image, enc, created, caption, fav, ignored, "
             "meta, phash, trashed, ratio")


def get_file(fid):
    """One file's row, without the preview picture (see thumb_data)."""
    return q_one(f"SELECT {FILE_COLS} FROM private_files WHERE id = ?", (fid,))


def thumb_data(fid):
    """The stored (encrypted) preview of a photo, or None. Photos whose preview was not moved yet still have it in
    private_files.thumb (see move_thumbs)."""
    with conn() as c:
        r = c.execute("SELECT data FROM thumbs WHERE file_id = ?", (fid,)).fetchone()
        if r is None:
            r = c.execute("SELECT thumb FROM private_files WHERE id = ?", (fid,)).fetchone()
    return r[0] if r and r[0] else None


def forget_file(fid):
    """Remove a file from the database, including its folder links, preview and any links made to share it."""
    with conn() as c:
        c.execute("DELETE FROM folder_files WHERE file_id = ?", (fid,))
        c.execute("DELETE FROM thumbs WHERE file_id = ?", (fid,))
        c.execute("DELETE FROM shares WHERE src_id = ?", (fid,))
        c.execute("DELETE FROM private_files WHERE id = ?", (fid,))


@app.get("/vault/api/files")
@vault_required
def vault_files():
    q = request.args.get("q", "").strip()
    offset = max(0, request.args.get("offset", 0, type=int) or 0)
    sort = request.args.get("sort", "date")
    desc = request.args.get("dir", "desc") != "asc"
    seed = request.args.get("seed", 1, type=int) or 1
    limit = max(1, min(request.args.get("limit", 60, type=int), 200))

    folder = request.args.get("folder", type=int)

    # Images over Telegram's 20 MB bot-download limit are never shown in the vault
    where, args = "is_image = 1 AND size <= ?", [VAULT_MAX_BYTES]
    mode = request.args.get("mode", "")
    # Photos in the Trash only show in the Trash
    where += " AND trashed > 0" if mode == "trash" else " AND trashed = 0"
    if mode == "trash":
        folder, sort = None, "trash"
    elif mode == "ignored":  # the Ignored section: every ignored image, wherever it lives
        where += " AND ignored = 1"
    elif not folder and mode != "fav":  # ignored images are hidden from Photos / Memories / search, but stay visible in folders and Favourites
        where += " AND ignored = 0"
    if mode == "fav":
        where += " AND fav = 1"
    elif mode == "memories":  # "On this day": same month+day, earlier years (client sends its own date + UTC offset)
        md = request.args.get("md", "")
        year = request.args.get("year", type=int) or 0
        tz = max(-50400, min(request.args.get("tz", 0, type=int) or 0, 50400))
        if not re.fullmatch(r"\d\d-\d\d", md):
            return fail("Bad date.", 400)
        where += (" AND strftime('%m-%d', created + ?, 'unixepoch') = ?"
                  " AND CAST(strftime('%Y', created + ?, 'unixepoch') AS INTEGER) < ?")
        args += [tz, md, tz, year]
    if folder:
        where += " AND id IN (SELECT file_id FROM folder_files WHERE folder_id = ?)"
        args.append(folder)
    if q:  # search looks at the caption and the file name
        esc = q.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        where += " AND (caption LIKE ? ESCAPE '!' OR name LIKE ? ESCAPE '!')"
        args += [f"%{esc}%", f"%{esc}%"]
    total = q_one(f"SELECT COUNT(*) AS n FROM private_files WHERE {where}", args)["n"]
    d = "DESC" if desc else "ASC"
    cols = LIST_COLS
    if sort == "random":
        # Same seed = same shuffle, so scrolling through pages never repeats or skips a photo
        all_ids = [r["id"] for r in q_all(f"SELECT id FROM private_files WHERE {where} ORDER BY id", args)]
        random.Random(seed).shuffle(all_ids)
        page_ids = all_ids[offset:offset + limit + 1]
        by_id = {r["id"]: r for r in q_all(
            f"SELECT {cols} FROM private_files WHERE id IN ({','.join('?' * len(page_ids))})", page_ids)} if page_ids else {}
        rows = [by_id[i] for i in page_ids if i in by_id]
    else:
        order = (f"name COLLATE NOCASE {d}, id {d}" if sort == "name" else f"size {d}, id {d}" if sort == "size"
                 else "trashed DESC, id DESC" if sort == "trash" else f"id {d}")
        rows = q_all(
            f"SELECT {cols} FROM private_files WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
            args + [limit + 1, offset],
        )
    return jsonify(ok=True, total=total, has_more=len(rows) > limit, items=rows[:limit])


@app.get("/vault/img/<int:fid>/<kind>")
@vault_required
def vault_img(fid, kind):
    row = get_file(fid)
    if kind not in ("thumb", "full") or not row or not row["is_image"] or row["size"] > VAULT_MAX_BYTES:
        abort(404)
    safe = {"Content-Security-Policy": "default-src 'none'; sandbox"}

    if kind == "thumb":
        # A photo's preview never changes, so the browser may keep it (in its private cache, for a week) and the
        # grid shows instantly on the next visit. The page asks with ?k=<key> (see img_key), so a cached copy can't
        # be reached by just typing the address.
        cache = {**safe, "Cache-Control": "private, max-age=604800, immutable"}
        blob = thumb_data(fid)
        if blob:  # our own encrypted preview, served straight from the database
            try:
                data = decrypt_bytes(blob)
            except DecryptError:
                return Response("Could not decrypt this preview.", status=500, mimetype="text/plain")
            return Response(data, mimetype="image/jpeg", headers=cache)
        if row["thumb_id"]:  # older uploads: Telegram's own preview
            upstream, err = open_telegram_file(row["thumb_id"])
            if err:
                return Response(err[0], status=err[1], mimetype="text/plain")
            return stream_response(upstream, "image/jpeg", cache)

    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return Response(err[0], status=err[1], mimetype="text/plain")
    return stream_response(
        upstream, row["mime"], {**safe, "Cache-Control": "private, max-age=600"},
        decrypt_len=row["size"] if row["enc"] else None,
    )


THUMB_BATCH = 60


@app.get("/vault/api/thumbs")
@vault_required
def vault_thumbs():
    """Many previews in one answer, so the grid needs one round trip per screen instead of one per photo (browsers
    only open about 6 connections at a time, so 60 separate previews meant 10 trips there and back).
    Format, repeated: 4-byte photo id, 4-byte length, JPEG bytes (big-endian). Photos missing from the answer
    (no stored preview, or it couldn't be read) are loaded one by one from /vault/img/<id>/thumb by the page."""
    ids = []
    for x in request.args.get("ids", "").split(","):
        if x.strip().isdigit() and int(x) not in ids:
            ids.append(int(x))
    ids = ids[:THUMB_BATCH]
    if not ids:
        return fail("No photos asked for.", 400)
    marks = ",".join("?" * len(ids))
    rows = {r["id"]: r for r in q_all(
        f"SELECT p.id, COALESCE(t.data, p.thumb) AS data FROM private_files p LEFT JOIN thumbs t ON t.file_id = p.id "
        f"WHERE p.id IN ({marks}) AND p.is_image = 1 AND p.size <= ?", ids + [VAULT_MAX_BYTES])}

    def generate():
        for fid in ids:
            r = rows.get(fid)
            if not r or not r["data"]:
                continue
            try:
                data = decrypt_bytes(r["data"])
            except DecryptError:
                continue
            yield struct.pack(">II", fid, len(data)) + data

    return Response(stream_with_context(generate()), mimetype="application/octet-stream",
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@app.get("/vault/dl/<int:fid>")
@vault_required
def vault_download(fid):
    row = get_file(fid)
    if not row:
        abort(404)
    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return Response(err[0], status=err[1], mimetype="text/plain")
    return stream_response(
        upstream, "application/octet-stream",
        {"Content-Disposition": attachment_header(row["name"]), "Cache-Control": "private, no-store"},
        decrypt_len=row["size"] if row["enc"] else None,
    )


EDIT_FORMATS = {"JPEG": ("image/jpeg", ".jpg"), "PNG": ("image/png", ".png"), "WEBP": ("image/webp", ".webp")}


def edited_name(source_name, ext):
    """photo.jpg -> photo-edited.jpg, then photo-edited-2.jpg, ... so copies never share a name."""
    stem = re.sub(r"-edited(-\d+)?$", "", os.path.splitext(source_name)[0])[:120] or "photo"
    for n in range(1, 100):
        cand = f"{stem}-edited{'' if n == 1 else f'-{n}'}{ext}"
        if not q_one("SELECT 1 AS x FROM private_files WHERE name = ?", (cand,)):
            return cand
    return f"{stem}-edited-{int(time.time())}{ext}"


@app.post("/vault/api/edit/save")
@vault_required
def vault_edit_save():
    """The photo editor uploads its result here. It becomes a NEW photo (the original is left alone) that is
    standalone apart from being filed in the "Edits" folder."""
    if request.headers.get("X-Vault") != "1":  # a custom header can't be sent cross-site, like the JSON requirement elsewhere
        abort(415)
    src = get_file(request.form.get("source_id", type=int) or 0)
    if not src or not src["is_image"]:
        return fail("The original photo was not found.", 404)
    file, _, size, err = read_upload(MAX_MB)
    if err:
        return fail(*err)

    # Make sure it really is an ordinary image before anything is sent to Telegram
    fmt = None
    if Image is not None:
        try:
            Image.MAX_IMAGE_PIXELS = 60_000_000
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                probe = Image.open(file.stream)
                fmt = probe.format
                probe.verify()
        except Exception:
            return fail("That doesn't look like a valid image.", 400)
        finally:
            file.stream.seek(0)
    if fmt not in EDIT_FORMATS:
        return fail("Unsupported image format.", 400)
    mime, ext = EDIT_FORMATS[fmt]

    name = edited_name(src["name"], ext)
    rid, err = store_private(file.stream, name, size, mime, mime)
    if err:
        return fail(*err)
    if not rid:
        return fail("Telegram did not return a file ID.", 502)

    # The edit is a standalone photo: no caption, favourite, ignore flag or folders are copied from the original.
    # The only folder it joins is the special "Edits" folder.
    with conn() as c:
        c.execute("INSERT OR IGNORE INTO folders (name, created) VALUES (?, ?)", (EDITS_FOLDER, time.time()))
        row = c.execute("SELECT id FROM folders WHERE name = ?", (EDITS_FOLDER,)).fetchone()
        c.execute("INSERT OR IGNORE INTO folder_files (folder_id, file_id, added) VALUES (?, ?, ?)",
                  (row[0], rid, time.time()))
    return jsonify(ok=True, id=rid, name=name)


@app.post("/vault/api/delete")
@vault_required
def vault_delete():
    """Delete for good: removed from the Telegram channel too (the Trash's 'Delete forever' and 'Empty Trash')."""
    ids = [i for i in (json_body().get("ids") or []) if isinstance(i, int)][:100]
    deleted, failed = delete_files(ids)
    return jsonify(ok=True, deleted=deleted, failed=failed)


def delete_files(ids):
    """Delete messages from the private channel and forget the files. Returns (deleted ids, failures)."""
    deleted, failed = [], []
    for fid in ids:
        row = get_file(fid)
        if not row:
            forget_file(fid)
            deleted.append(fid)
            continue
        try:
            data = session_http.post(
                f"{API}/deleteMessage",
                data={"chat_id": CHAT_ID, "message_id": row["message_id"]}, timeout=30,
            ).json()
        except (requests.RequestException, ValueError):
            failed.append({"id": fid, "error": "Telegram is not responding."})
            continue
        gone = "message to delete not found" in str(data.get("description", "")).lower()
        if data.get("ok") or gone:
            forget_file(fid)
            deleted.append(fid)
        else:
            failed.append({"id": fid, "error": data.get("description", "Telegram refused.")})
    return deleted, failed


# ---------- vault: Trash ----------

@app.post("/vault/api/trash")
@vault_required
def vault_trash():
    """Move photos to the Trash. They disappear from every other view and can be restored for TRASH_DAYS days."""
    if not TRASH_DAYS:
        return fail("The Trash is turned off (TRASH_DAYS=0).", 400)
    ids, now = int_ids(json_body()), time.time()
    with conn() as c:
        for fid in ids:
            c.execute("UPDATE private_files SET trashed = ? WHERE id = ? AND is_image = 1 AND trashed = 0", (now, fid))
    return jsonify(ok=True, ids=ids, days=TRASH_DAYS)


@app.post("/vault/api/restore")
@vault_required
def vault_restore():
    ids = int_ids(json_body())
    with conn() as c:
        for fid in ids:
            c.execute("UPDATE private_files SET trashed = 0 WHERE id = ?", (fid,))
    return jsonify(ok=True, ids=ids)


@app.post("/vault/api/trash/empty")
@vault_required
def vault_trash_empty():
    """Delete for good everything in the Trash, in batches of 100 (the page calls again while `left` > 0)."""
    json_body()
    ids = [r["id"] for r in q_all("SELECT id FROM private_files WHERE trashed > 0 ORDER BY id LIMIT 100")]
    deleted, failed = delete_files(ids)
    left = q_one("SELECT COUNT(*) AS n FROM private_files WHERE trashed > 0")["n"]
    return jsonify(ok=True, deleted=deleted, failed=failed, left=left)


def purge_trash():
    """Delete for good what has been in the Trash longer than TRASH_DAYS. Runs in the background (see _background)."""
    if not TRASH_DAYS:
        return 0
    # several server processes may run this: only the one that claims the hour does the work
    now = time.time()
    with conn() as c:
        last = c.execute("SELECT value FROM settings WHERE key = 'trash_purged'").fetchone()
        if last and now - float(last[0] or 0) < 3000:
            return 0
        c.execute("REPLACE INTO settings (key, value) VALUES ('trash_purged', ?)", (str(now),))
    n = 0
    while True:
        ids = [r["id"] for r in q_all("SELECT id FROM private_files WHERE trashed > 0 AND trashed < ? ORDER BY id LIMIT 50",
                                      (now - TRASH_DAYS * 86400,))]
        if not ids:
            return n
        deleted, _ = delete_files(ids)
        n += len(deleted)
        if not deleted:  # Telegram is refusing right now: try again next time
            return n
        time.sleep(1)


# ---------- vault: public links to single photos ----------
# A link points at the photo already stored in the private channel (nothing is uploaded again). It can expire, and
# by default the location, camera and other hidden details are removed before anyone downloads it.

SHARE_HOURS = (1, 24, 168, 720, 0)  # 1 hour, 1 day, 7 days, 30 days, never


def share_item(r):
    return {"token": r["token"], "link": f"{base_url()}/f/{r['token']}", "id": r["src_id"], "name": r["name"],
            "created": r["created"], "expires": r["expires"], "expired": share_expired(r),
            "clean": bool(r["clean"]), "hits": r["hits"]}


@app.post("/vault/api/share")
@vault_required
def vault_share():
    body = json_body()
    fid = body.get("id")
    row = get_file(fid) if isinstance(fid, int) and not isinstance(fid, bool) else None
    if not row or not row["is_image"] or row["trashed"]:
        return fail("Photo not found.", 404)
    if row["size"] > VAULT_MAX_BYTES:
        return fail("Too large to share (Telegram's 20 MB bot limit).", 413)
    hours = body.get("hours", 168)
    if hours not in SHARE_HOURS or isinstance(hours, bool):
        return fail("Pick how long the link should work.", 400)
    now = time.time()
    token = secrets.token_urlsafe(10)
    q_exec("INSERT INTO shares (token, file_id, name, size, enc, created, expires, src_id, clean, hits) "
           "VALUES (?,?,?,?,?,?,?,?,?,0)",
           (token, row["file_id"], row["name"], row["size"], row["enc"], now,
            now + hours * 3600 if hours else None, fid, 0 if body.get("clean") is False else 1))
    return jsonify(ok=True, item=share_item(get_share(token)))


@app.get("/vault/api/shares")
@vault_required
def vault_shares():
    fid = request.args.get("id", type=int)
    sql, args = "SELECT * FROM shares WHERE src_id IS NOT NULL", []
    if fid:
        sql += " AND src_id = ?"
        args.append(fid)
    rows = q_all(sql + " ORDER BY created DESC LIMIT 500", args)
    return jsonify(ok=True, items=[share_item(r) for r in rows])


@app.post("/vault/api/shares/revoke")
@vault_required
def vault_share_revoke():
    body = json_body()
    tokens = [str(t) for t in (body.get("tokens") or [body.get("token")]) if t][:200]
    with conn() as c:
        n = sum(c.execute("DELETE FROM shares WHERE token = ? AND src_id IS NOT NULL", (t,)).rowcount for t in tokens)
    return jsonify(ok=True, removed=n)


# ---------- vault: games ----------

def _when(row):
    """Best guess of when a photo was taken: camera date, else the date in its file name, else when it was added.
    Returns (unix time, source)."""
    m = unpack_meta(row.get("meta")) or {}
    taken, src = m.get("taken"), "taken"
    if not taken:
        taken, _ = date_from_name(row["name"])
        src = "name"
    if taken:
        try:
            t = time.strptime(taken[:19], "%Y-%m-%dT%H:%M:%S" if "T" in taken else "%Y-%m-%d")
            return calendar.timegm(t), src
        except ValueError:
            pass
    return row["created"], "added"


@app.get("/vault/api/random")
@vault_required
def vault_random():
    """Random photos for the games (never from the Trash or the Ignored section)."""
    n = max(1, min(request.args.get("n", 12, type=int) or 12, 60))
    rows = q_all("SELECT id, name, created, meta, ratio FROM private_files WHERE is_image = 1 AND size <= ? AND trashed = 0 "
                 "AND ignored = 0 ORDER BY RANDOM() LIMIT ?", (VAULT_MAX_BYTES, n))
    items = []
    for r in rows:
        when, src = _when(r)
        items.append({"id": r["id"], "name": r["name"], "created": r["created"], "when": when, "src": src,
                      "ratio": r["ratio"]})
    return jsonify(ok=True, items=items)


# ---------- vault: insights ----------

_stats_cache = {"key": None, "at": 0.0, "data": None}


@app.get("/vault/api/stats")
@vault_required
def vault_stats():
    """Numbers about the whole vault: totals, photos added per month, cameras, places, phones."""
    base = "is_image = 1 AND size <= ? AND trashed = 0"
    t = q_one(f"SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(fav), 0) AS favs, "
              f"COALESCE(SUM(ignored), 0) AS ignored, MIN(created) AS first, MAX(created) AS last, MAX(id) AS top, "
              f"COALESCE(SUM(caption != ''), 0) AS captions FROM private_files WHERE {base}", (VAULT_MAX_BYTES,))
    now = time.time()
    extra = q_one("SELECT (SELECT COUNT(*) FROM private_files WHERE trashed > 0) AS trash, "
                  "(SELECT COUNT(*) FROM folders) AS folders, "
                  "(SELECT COUNT(*) FROM shares WHERE src_id IS NOT NULL AND (expires IS NULL OR expires > ?)) AS links, "
                  "(SELECT COUNT(*) FROM private_files WHERE is_image = 0) AS files, "
                  "(SELECT COALESCE(SUM(size), 0) FROM private_files WHERE is_image = 0) AS file_bytes", (now,))
    tz = max(-50400, min(request.args.get("tz", 0, type=int) or 0, 50400))
    key = (t["n"], t["top"], t["bytes"], t["favs"], t["ignored"], t["captions"], tz)
    if _stats_cache["key"] == key and now - _stats_cache["at"] < 300:
        return jsonify(ok=True, **_stats_cache["data"], **extra)
    months = q_all(f"SELECT strftime('%Y-%m', created + ?, 'unixepoch') AS m, COUNT(*) AS n, SUM(size) AS bytes "
                   f"FROM private_files WHERE {base} GROUP BY m ORDER BY m", (tz, VAULT_MAX_BYTES))
    types = q_all(f"SELECT mime, COUNT(*) AS n FROM private_files WHERE {base} GROUP BY mime ORDER BY n DESC",
                  (VAULT_MAX_BYTES,))
    biggest = q_all(f"SELECT {LIST_COLS} FROM private_files WHERE {base} ORDER BY size DESC LIMIT 6", (VAULT_MAX_BYTES,))
    # cameras and places come from the (encrypted) photo details that have been read so far
    cams, read, located = {}, 0, 0
    with conn() as c:
        for (blob,) in c.execute(f"SELECT meta FROM private_files WHERE {base} AND meta IS NOT NULL", (VAULT_MAX_BYTES,)):
            m = unpack_meta(blob)
            if not m:
                continue
            read += 1
            if m.get("gps"):
                located += 1
            make, model = (m.get("make") or "").strip(), (m.get("model") or "").strip()
            if model:
                name = model if make and model.lower().startswith(make.split(" ")[0].lower()) else f"{make} {model}".strip()
                cams[name] = cams.get(name, 0) + 1
    phones = [{"name": upload_device_name(r), "last_seen": r["last_seen"], "enabled": upload_config(r)["enabled"]}
              for r in q_all("SELECT * FROM upload_devices ORDER BY last_seen DESC LIMIT 20")]
    data = {"photos": t["n"], "bytes": t["bytes"], "favs": t["favs"], "ignored": t["ignored"],
            "captions": t["captions"], "first": t["first"], "last": t["last"], "months": months,
            "types": types, "biggest": biggest, "cameras": sorted(cams.items(), key=lambda x: -x[1])[:8],
            "details_read": read, "located": located, "phones": phones, "trash_days": TRASH_DAYS}
    _stats_cache.update(key=key, at=now, data=data)
    return jsonify(ok=True, **data, **extra)


# ---------- background work: move previews to their own table, empty old Trash ----------

def move_thumbs(batch=200):
    """Move up to `batch` previews from private_files.thumb to the thumbs table. Returns how many were moved.
    Each batch is one short transaction, so the site keeps answering while an existing vault is converted, and an
    interruption (restart, crash) simply continues next time. Safe when several server processes do it at once."""
    c = sqlite3.connect(DB_PATH, timeout=30, isolation_level=None)
    try:
        c.execute("BEGIN IMMEDIATE")
        rows = c.execute("SELECT id, thumb FROM private_files WHERE thumb IS NOT NULL LIMIT ?", (batch,)).fetchall()
        for fid, data in rows:
            c.execute("INSERT OR IGNORE INTO thumbs (file_id, data) VALUES (?, ?)", (fid, data))
            c.execute("UPDATE private_files SET thumb = NULL WHERE id = ?", (fid,))
        c.execute("COMMIT")
        return len(rows)
    except Exception:
        try:
            c.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        c.close()


def compact_files():
    """Once all previews are moved, rewrite private_files so its (now small) rows sit together instead of being
    spread over the whole database file. Lists and counts then read ~1% of what they did. Runs once (a few
    hundredths of a second for 10,000 photos), all in one transaction, and checks itself before committing."""
    c = sqlite3.connect(DB_PATH, timeout=30, isolation_level=None)
    try:
        c.execute("BEGIN IMMEDIATE")
        if c.execute("SELECT 1 FROM settings WHERE key = 'files_compacted'").fetchone() or \
                c.execute("SELECT 1 FROM private_files WHERE thumb IS NOT NULL LIMIT 1").fetchone():
            c.execute("ROLLBACK")
            return False
        sql = c.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'private_files'").fetchone()[0]
        new_sql, n = re.subn(r'^\s*CREATE\s+TABLE\s+(?:"private_files"|private_files)\b', "CREATE TABLE private_files_new",
                             sql, count=1, flags=re.I)
        if not n:
            raise RuntimeError("unexpected schema")
        extra = [r[0] for r in c.execute("SELECT sql FROM sqlite_master WHERE tbl_name = 'private_files' "
                                         "AND type IN ('index', 'trigger') AND sql IS NOT NULL")]
        seq = c.execute("SELECT seq FROM sqlite_sequence WHERE name = 'private_files'").fetchone()
        cols = ", ".join(f'"{r[1]}"' for r in c.execute("PRAGMA table_info(private_files)"))
        before = c.execute("SELECT COUNT(*), COALESCE(SUM(id), 0), COALESCE(SUM(size), 0) FROM private_files").fetchone()
        c.execute("DROP TABLE IF EXISTS private_files_new")
        c.execute(new_sql)
        c.execute(f"INSERT INTO private_files_new ({cols}) SELECT {cols} FROM private_files ORDER BY id")
        c.execute("DROP TABLE private_files")
        c.execute("ALTER TABLE private_files_new RENAME TO private_files")
        if seq:  # ids are never handed out twice, even after the newest photos were deleted
            c.execute("UPDATE sqlite_sequence SET seq = ? WHERE name = 'private_files'", (seq[0],))
        for stmt in extra:
            c.execute(stmt)
        after = c.execute("SELECT COUNT(*), COALESCE(SUM(id), 0), COALESCE(SUM(size), 0) FROM private_files").fetchone()
        if after != before:
            raise RuntimeError("row check failed")
        c.execute("REPLACE INTO settings (key, value) VALUES ('files_compacted', ?)", (str(time.time()),))
        c.execute("COMMIT")
        return True
    except Exception:
        try:
            c.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    finally:
        c.close()


def fill_ratios(batch=300):
    """Work out the shape of photos uploaded before shapes were stored, from their previews (no Telegram traffic).
    Returns how many rows were done."""
    rows = q_all("SELECT p.id, COALESCE(t.data, p.thumb) AS data, p.meta FROM private_files p "
                 "LEFT JOIN thumbs t ON t.file_id = p.id WHERE p.is_image = 1 AND p.ratio IS NULL LIMIT ?", (batch,))
    if not rows:
        return 0
    done = []
    for r in rows:
        ratio = None
        if r["data"]:
            try:
                raw = decrypt_bytes(r["data"]) if bytes(r["data"][:4]) == MAGIC else bytes(r["data"])
                ratio = jpeg_ratio(raw)
            except DecryptError:
                ratio = None
        if not ratio:
            m = unpack_meta(r["meta"])
            if m and m.get("w") and m.get("h"):
                ratio = round(m["w"] / m["h"], 4)
        done.append((ratio or 0, r["id"]))  # 0 = tried, unknown: the page then uses the preview's own shape
    with conn() as c:
        c.executemany("UPDATE private_files SET ratio = ? WHERE id = ? AND ratio IS NULL", done)
    return len(done)


def _background():
    time.sleep(2)
    while True:  # 1) previews (only does anything the first time this version runs on an existing vault)
        try:
            if not move_thumbs():
                compact_files()
                while fill_ratios():
                    time.sleep(0.05)
                break
            time.sleep(0.05)
        except sqlite3.OperationalError:  # busy: try again shortly
            time.sleep(2)
        except Exception:
            app.logger.exception("Moving previews failed")
            break
    while True:  # 2) the Trash, about once an hour
        try:
            purge_trash()
        except Exception:
            app.logger.exception("Emptying old Trash failed")
        time.sleep(600)


_bg = {"pid": None}
_bg_lock = threading.Lock()


@app.before_request
def _start_background():
    # started from the first request of each server process (works the same with or without gunicorn --preload)
    if _bg["pid"] != os.getpid():
        with _bg_lock:
            if _bg["pid"] != os.getpid():
                _bg["pid"] = os.getpid()
                threading.Thread(target=_background, name="vault-background", daemon=True).start()


@app.post("/vault/api/fav")
@vault_required
def vault_fav():
    body = json_body()
    val = 1 if body.get("fav") else 0
    ids = int_ids(body)
    with conn() as c:
        for fid in ids:
            c.execute("UPDATE private_files SET fav = ? WHERE id = ? AND is_image = 1", (val, fid))
    return jsonify(ok=True, ids=ids, fav=val)


@app.post("/vault/api/ignore")
@vault_required
def vault_ignore():
    """Hide images from the main photo views (they stay in folders) or bring them back."""
    body = json_body()
    val = 1 if body.get("ignored") else 0
    ids = int_ids(body)
    with conn() as c:
        for fid in ids:
            c.execute("UPDATE private_files SET ignored = ? WHERE id = ? AND is_image = 1", (val, fid))
    return jsonify(ok=True, ids=ids, ignored=val)


@app.get("/vault/api/info/<int:fid>")
@vault_required
def vault_info(fid):
    row = get_file(fid)
    if not row:
        return fail("Not found.", 404)
    folders = q_all(
        "SELECT f.id, f.name FROM folders f JOIN folder_files ff ON ff.folder_id = f.id "
        "WHERE ff.file_id = ? ORDER BY f.name", (fid,))
    stats = q_one(
        "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(fav), 0) AS favs, "
        "COALESCE(SUM(ignored), 0) AS ignored "
        "FROM private_files WHERE is_image = 1 AND size <= ? AND trashed = 0", (VAULT_MAX_BYTES,))
    shares = q_one("SELECT COUNT(*) AS n FROM shares WHERE src_id = ? AND (expires IS NULL OR expires > ?)",
                   (fid, time.time()))["n"]
    return jsonify(ok=True, id=fid, name=row["name"], size=row["size"], mime=row["mime"],
                   created=row["created"], caption=row["caption"], fav=row["fav"], ignored=row["ignored"],
                   trashed=row["trashed"], links=shares, encrypted=bool(row["enc"]), folders=folders,
                   meta=unpack_meta(row.get("meta")),  # None = not read yet, ask /vault/api/meta/<id>
                   vault={"photos": stats["n"], "bytes": stats["bytes"], "favs": stats["favs"],
                          "ignored": stats["ignored"]})


def read_head(row, limit):
    """First `limit` plaintext bytes of a stored file (decrypted on the fly). Returns (bytes, error)."""
    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return None, err
    try:
        src = upstream.iter_content(64 * 1024)
        if row["enc"]:
            src = decrypt_iter(src)
        buf = bytearray()
        for piece in src:
            buf.extend(piece)
            if len(buf) >= limit:
                break
        return bytes(buf), None
    except DecryptError:
        return None, ("Could not decrypt this file.", 500)
    except requests.RequestException:
        return None, ("Telegram is not responding. Try again in a moment.", 502)
    finally:
        upstream.close()


@app.get("/vault/api/meta/<int:fid>")
@vault_required
def vault_meta(fid):
    """Photo details (when it was taken, camera, location...). Read from the file once, then cached."""
    row = get_file(fid)
    if not row or not row["is_image"]:
        return fail("Not found.", 404)
    meta = unpack_meta(row.get("meta"))
    if meta is not None:
        return jsonify(ok=True, id=fid, meta=meta)
    if row["size"] > VAULT_MAX_BYTES:
        return jsonify(ok=True, id=fid, meta=extract_meta(None, row["name"]), partial=True)
    head, err = read_head(row, META_HEAD)
    if err:  # still give what the file name tells, but don't cache so it is tried again later
        return jsonify(ok=True, id=fid, meta=extract_meta(None, row["name"]), partial=True, error=err[0])
    meta = extract_meta(head, row["name"])
    # PNG / WEBP can keep their details after the pixels: read the whole file if the header had none
    if "taken" not in meta or meta.get("taken_src") == "name":
        if len(head) >= META_HEAD and meta.get("format") in (None, "PNG", "WEBP"):
            full, err = read_head(row, VAULT_MAX_BYTES + 1)
            if not err:
                meta = extract_meta(full, row["name"])
    q_exec("UPDATE private_files SET meta = ? WHERE id = ?", (pack_meta(meta), fid))
    return jsonify(ok=True, id=fid, meta=meta)


# ---------- vault: upload from inside the vault (optionally straight into a folder) ----------

@app.post("/vault/api/upload")
@vault_required
def vault_upload():
    if request.headers.get("X-Vault") != "1":  # a custom header can't be sent cross-site
        abort(415)
    file, name, size, err = read_upload(MAX_MB)
    if err:
        return fail(*err)
    mime = image_mime(file.mimetype, name)
    if not mime:
        return fail("Only photos can be added here. Use Private upload for other files.", 400)
    if size > VAULT_MAX_BYTES:
        return fail("Photos over 20 MB are stored but can't be shown in the vault (Telegram's bot limit). "
                    "Use Private upload for them.", 413)
    folder = folder_or_none(request.form.get("folder_id", type=int))
    rid, err = store_private(file.stream, name, size, mime, file.mimetype)
    if err:
        return fail(*err)
    if not rid:
        return fail("Telegram did not return a file ID.", 502)
    if folder:
        q_exec("INSERT OR IGNORE INTO folder_files (folder_id, file_id, added) VALUES (?, ?, ?)",
               (folder["id"], rid, time.time()))
    return jsonify(ok=True, item=q_one(f"SELECT {LIST_COLS} FROM private_files WHERE id = ?", (rid,)),
                   folder_id=folder["id"] if folder else None)


# ---------- vault: download many photos as one ZIP (decrypted on the fly, never held in memory) ----------

class _ZipSink:
    """Write-only file object for zipfile: collects bytes that the response generator hands out."""
    def __init__(self):
        self.buf = bytearray()
        self.pos = 0

    def write(self, b):
        self.buf.extend(b)
        self.pos += len(b)
        return len(b)

    def tell(self):
        return self.pos

    def flush(self):
        pass

    def take(self):
        out = bytes(self.buf)
        self.buf.clear()
        return out


def _zip_name(name, used):
    base = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", name).strip(" .") or "photo"
    stem, ext = os.path.splitext(base)
    cand, n = base, 2
    while cand.lower() in used:
        cand, n = f"{stem} ({n}){ext}", n + 1
    used.add(cand.lower())
    return cand


@app.get("/vault/api/zip")
@vault_required
def vault_zip():
    folder = request.args.get("folder", type=int)
    if folder:
        rows = q_all("SELECT p.id, p.name, p.size, p.created, p.file_id, p.enc FROM private_files p "
                     "JOIN folder_files f ON f.file_id = p.id WHERE f.folder_id = ? AND p.is_image = 1 AND p.size <= ? "
                     "AND p.trashed = 0 ORDER BY p.id", (folder, VAULT_MAX_BYTES))
        label = (folder_or_none(folder) or {}).get("name") or "folder"
    else:
        ids = [int(x) for x in request.args.get("ids", "").split(",") if x.strip().isdigit()][:500]
        rows = q_all(f"SELECT id, name, size, created, file_id, enc FROM private_files WHERE is_image = 1 AND size <= ? "
                     f"AND id IN ({','.join('?' * len(ids))}) ORDER BY id", [VAULT_MAX_BYTES] + ids) if ids else []
        label = "photos"
    if not rows:
        return fail("Nothing to download.", 404)
    rows = rows[:500]

    def generate():
        sink, used, failed = _ZipSink(), set(), []
        with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as z:
            for r in rows:
                upstream, err = open_telegram_file(r["file_id"])
                if err:
                    failed.append(f"{r['name']}: {err[0]}")
                    continue
                try:
                    src = upstream.iter_content(64 * 1024)
                    if r["enc"]:
                        src = decrypt_iter(src)
                    first = next(src, b"")  # a wrong key / damaged file shows up here, before the entry is started
                    info = zipfile.ZipInfo(_zip_name(r["name"], used), time.localtime(max(r["created"], 315619200))[:6])
                    info.compress_type = zipfile.ZIP_STORED
                    with z.open(info, "w", force_zip64=True) as f:
                        f.write(first)
                        for piece in src:
                            f.write(piece)
                            if len(sink.buf) >= 256 * 1024:
                                yield sink.take()
                except (DecryptError, requests.RequestException) as e:
                    failed.append(f"{r['name']}: {e or 'could not be read'}")
                finally:
                    upstream.close()
                if sink.buf:
                    yield sink.take()
            if failed:
                z.writestr("NOT INCLUDED.txt", "These photos could not be added:\n\n" + "\n".join(failed) + "\n")
        yield sink.take()

    stamp = time.strftime("%Y-%m-%d")
    fname = f"{re.sub(r'[^A-Za-z0-9 _-]+', '', label).strip() or 'photos'} {stamp}.zip"
    return Response(stream_with_context(generate()), mimetype="application/zip",
                    headers={"Content-Disposition": attachment_header(fname), "Cache-Control": "private, no-store"})


# ---------- vault: duplicate finder (perceptual hashes of the thumbnails) ----------

def _hash_row(row):
    """Fingerprint for a photo that doesn't have one yet (uploaded before this existed)."""
    raw = None
    if row["thumb"]:
        try:
            raw = decrypt_bytes(row["thumb"]) if bytes(row["thumb"][:4]) == MAGIC else bytes(row["thumb"])
        except DecryptError:
            raw = None
    elif row["thumb_id"]:
        upstream, err = open_telegram_file(row["thumb_id"])
        if not err:
            try:
                raw = b"".join(upstream.iter_content(64 * 1024))
            except requests.RequestException:
                raw = None
            finally:
                upstream.close()
    return dhash(raw) if raw else ""


@app.get("/vault/api/duplicates")
@vault_required
def vault_duplicates():
    """Fingerprints missing photos in small batches (the page calls again while `pending` > 0), then groups
    photos that look the same (re-uploads, resized or re-saved copies). ?strict=1 only keeps near-identical ones."""
    max_bits = 2 if request.args.get("strict") == "1" else 5
    missing = "(phash IS NULL OR (phash != '' AND length(phash) != %d))" % FP_LEN
    todo = q_all(f"SELECT p.id, COALESCE(t.data, p.thumb) AS thumb, p.thumb_id FROM private_files p "
                 f"LEFT JOIN thumbs t ON t.file_id = p.id WHERE p.is_image = 1 AND p.size <= ? AND {missing} "
                 "LIMIT 150", (VAULT_MAX_BYTES,))
    if todo:
        with conn() as c:
            for row in todo:
                c.execute("UPDATE private_files SET phash = ? WHERE id = ?", (_hash_row(row), row["id"]))
        left = q_one(f"SELECT COUNT(*) AS n FROM private_files WHERE is_image = 1 AND size <= ? AND {missing}",
                     (VAULT_MAX_BYTES,))["n"]
        if left:
            total = q_one("SELECT COUNT(*) AS n FROM private_files WHERE is_image = 1 AND size <= ?", (VAULT_MAX_BYTES,))["n"]
            return jsonify(ok=True, pending=left, total=total, groups=[])

    rows = q_all(f"SELECT {LIST_COLS}, phash FROM private_files WHERE is_image = 1 AND size <= ? AND length(phash) = ? "
                 "AND trashed = 0 ORDER BY id", (VAULT_MAX_BYTES, FP_LEN))
    fps = [_fp_parts(r["phash"]) for r in rows]
    max_colour = 12 if max_bits <= 3 else 24

    def alike(a, b):
        ha, va, ca, ra = fps[a]
        hb, vb, cb, rb = fps[b]
        return (abs(ra - rb) <= 0.03 * max(ra, rb)
                and _bits(ha ^ hb) <= max_bits and _bits(va ^ vb) <= max_bits
                and max(abs(x - y) for x, y in zip(ca, cb)) <= max_colour)

    # Look-alikes differ in at most 10 of the 128 edge bits, so they share at least 6 of those 16 bytes:
    # only photos that share one need comparing, which keeps this fast even for tens of thousands of photos.
    parent = list(range(len(rows)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    buckets = {}
    for i, (hh, vv, _, _) in enumerate(fps):
        both = (hh << 64) | vv
        for band in range(16):
            buckets.setdefault((band, (both >> (band * 8)) & 0xFF), []).append(i)
    for members in buckets.values():
        # a byte shared by very many photos says nothing (plain or dark pictures); their pairs meet in other bytes
        if len(members) < 2 or len(members) > 600:
            continue
        for x in range(len(members)):
            i = members[x]
            for j in members[x + 1:]:
                if find(i) != find(j) and alike(i, j):
                    parent[find(j)] = find(i)
    groups = {}
    for i in range(len(rows)):
        groups.setdefault(find(i), []).append(i)
    out = []
    for members in groups.values():
        if len(members) < 2:
            continue
        items = [{k: rows[i][k] for k in ("id", "name", "size", "created", "caption", "fav", "ignored")} for i in members]
        items.sort(key=lambda it: (-it["size"], it["id"]))  # biggest file first: usually the one to keep
        out.append(items)
    out.sort(key=lambda g: -max(it["id"] for it in g))  # most recent duplicates first
    return jsonify(ok=True, pending=0, groups=out, photos=len(rows))


# ---------- vault: captions + folders ----------

MAX_CAPTION = 500
MAX_FOLDER_NAME = 60
EDITS_FOLDER = "Edits"  # holds every edited photo; always listed first, cannot be renamed


def int_ids(body, key="ids", limit=500):
    return [i for i in (body.get(key) or []) if isinstance(i, int) and not isinstance(i, bool)][:limit]


def clean_folder_name(raw):
    name = " ".join(str(raw or "").split())  # trim and collapse whitespace
    return name[:MAX_FOLDER_NAME]


def folder_or_none(fid):
    if not isinstance(fid, int) or isinstance(fid, bool):
        return None
    return q_one("SELECT id, name FROM folders WHERE id = ?", (fid,))


@app.post("/vault/api/caption")
@vault_required
def vault_caption():
    body = json_body()
    fid = body.get("id")
    if not isinstance(fid, int) or isinstance(fid, bool):
        return fail("Invalid image.", 400)
    row = get_file(fid)
    if not row or not row["is_image"]:
        return fail("Image not found.", 404)
    caption = str(body.get("caption") or "").replace("\r\n", "\n").strip()[:MAX_CAPTION]
    q_exec("UPDATE private_files SET caption = ? WHERE id = ?", (caption, fid))
    return jsonify(ok=True, caption=caption)


@app.get("/vault/api/folders")
@vault_required
def folders_list():
    rows = q_all(
        "SELECT f.id, f.name, f.created, "
        "(SELECT COUNT(*) FROM folder_files x JOIN private_files p ON p.id = x.file_id "
        " WHERE x.folder_id = f.id AND p.size <= ? AND p.trashed = 0) AS n, "
        "(SELECT MAX(x.file_id) FROM folder_files x JOIN private_files p ON p.id = x.file_id "
        " WHERE x.folder_id = f.id AND p.size <= ? AND p.trashed = 0) AS cover "
        "FROM folders f ORDER BY (f.name = ? COLLATE NOCASE) DESC, f.name COLLATE NOCASE",
        (VAULT_MAX_BYTES, VAULT_MAX_BYTES, EDITS_FOLDER),
    )
    return jsonify(ok=True, items=rows)


@app.post("/vault/api/folders")
@vault_required
def folders_create():
    name = clean_folder_name(json_body().get("name"))
    if not name:
        return fail("Give the folder a name.", 400)
    try:
        fid = q_exec("INSERT INTO folders (name, created) VALUES (?, ?)", (name, time.time()))
    except sqlite3.IntegrityError:
        return fail("A folder with that name already exists.", 409)
    return jsonify(ok=True, folder={"id": fid, "name": name, "n": 0, "cover": None})


@app.post("/vault/api/folders/rename")
@vault_required
def folders_rename():
    body = json_body()
    folder = folder_or_none(body.get("id"))
    if not folder:
        return fail("Folder not found.", 404)
    if folder["name"].lower() == EDITS_FOLDER.lower():
        return fail("The Edits folder can't be renamed.", 400)
    name = clean_folder_name(body.get("name"))
    if not name:
        return fail("Give the folder a name.", 400)
    try:
        q_exec("UPDATE folders SET name = ? WHERE id = ?", (name, folder["id"]))
    except sqlite3.IntegrityError:
        return fail("A folder with that name already exists.", 409)
    return jsonify(ok=True, name=name)


@app.post("/vault/api/folders/delete")
@vault_required
def folders_delete():
    folder = folder_or_none(json_body().get("id"))
    if not folder:
        return fail("Folder not found.", 404)
    with conn() as c:  # only the folder goes away; the photos stay in the vault
        c.execute("DELETE FROM folder_files WHERE folder_id = ?", (folder["id"],))
        c.execute("DELETE FROM folders WHERE id = ?", (folder["id"],))
    return jsonify(ok=True)


@app.post("/vault/api/folders/add")
@vault_required
def folders_add():
    body = json_body()
    folder = folder_or_none(body.get("folder_id"))
    if not folder:
        return fail("Folder not found.", 404)
    added, now = 0, time.time()
    with conn() as c:
        for fid in int_ids(body):
            cur = c.execute(
                "INSERT OR IGNORE INTO folder_files (folder_id, file_id, added) "
                "SELECT ?, id, ? FROM private_files WHERE id = ? AND is_image = 1 AND size <= ? AND trashed = 0",
                (folder["id"], now, fid, VAULT_MAX_BYTES),
            )
            added += cur.rowcount
    return jsonify(ok=True, added=added)


@app.post("/vault/api/folders/remove")
@vault_required
def folders_remove():
    body = json_body()
    folder = folder_or_none(body.get("folder_id"))
    if not folder:
        return fail("Folder not found.", 404)
    removed = []
    with conn() as c:
        for fid in int_ids(body):
            c.execute("DELETE FROM folder_files WHERE folder_id = ? AND file_id = ?", (folder["id"], fid))
            removed.append(fid)
    return jsonify(ok=True, removed=removed)


# ---------- wallpapers: Telegram-backed wallpaper hosting + public JSON for the Android app ----------
# The panel (/wallpapers) is protected by its OWN authenticator setup. The app only uses the public
# endpoints: /frames.json (the list) and /w/<token>.<ext> (images, streamed from Telegram, long-cached).

WALL_FORMATS = {"JPEG": ("image/jpeg", ".jpg"), "PNG": ("image/png", ".png"), "WEBP": ("image/webp", ".webp")}


class Limiter:
    """5 wrong codes -> lock (15 min, doubling each time, max 2 h)."""
    def __init__(self):
        self.fails = self.locks = 0
        self.until = 0.0
        self.mu = threading.Lock()

    def remaining(self):
        with self.mu:
            return int(self.until - time.time()) + 1 if self.until > time.time() else 0

    def fail(self):
        with self.mu:
            self.fails += 1
            if self.fails >= 5:
                self.locks += 1
                self.until = time.time() + min(900 * 2 ** (self.locks - 1), 7200)
                self.fails = 0

    def ok(self):
        with self.mu:
            self.fails = self.locks = 0
            self.until = 0.0


wall_lim = Limiter()


def wall_logged_in():
    gen = get_setting("wall_auth_gen")
    return bool(gen) and session.get("wall_gen") == gen


def wall_on(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        if not WALL_ENABLED:
            abort(404)
        return fn(*a, **kw)
    return wrapper


def wall_required(fn):
    @wraps(fn)
    def wrapper(*a, **kw):
        if not WALL_ENABLED:
            abort(404)
        if not wall_logged_in():
            return fail("Please sign in again.", 401)
        return fn(*a, **kw)
    return wrapper


def wall_state():
    if wall_logged_in():
        return "manager"
    if not get_setting("wall_totp_secret"):
        if not WALL_SETUP_KEY:
            return "disabled"
        return "setup_qr" if session.get("wall_setup_ok") and get_setting("wall_pending_totp") else "setup_key"
    return "login"


def _locked():
    wait = wall_lim.remaining()
    return locked_response(wait) if wait else None


@app.get("/wallpapers")
@wall_on
def wall_page():
    state = wall_state()
    if state == "manager":
        resp = app.make_response(render_template("wallpapers.html"))
    else:
        ctx = {}
        if state == "setup_qr":
            secret = get_setting("wall_pending_totp")
            uri = (f"otpauth://totp/Wallpapers:owner?secret={secret}"
                   "&issuer=Wallpapers&algorithm=SHA1&digits=6&period=30")
            qr = ""
            if segno:
                try:
                    qr = segno.make(uri, error="m").svg_inline(scale=6, border=2, dark="#000", light="#fff")
                except Exception:
                    qr = ""
            ctx = dict(uri=uri, qr=qr, secret=" ".join(secret[i:i + 4] for i in range(0, len(secret), 4)))
        resp = app.make_response(render_template("wall_login.html", state=state, **ctx))
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.post("/wallpapers/setup/key")
@wall_on
def wall_setup_key():
    body = json_body()
    if get_setting("wall_totp_secret") or not WALL_SETUP_KEY:
        return fail("Setup is not available.", 403)
    if (r := _locked()):
        return r
    if not secrets.compare_digest(WALL_SETUP_KEY.encode(), str(body.get("key", "")).strip().encode()):
        wall_lim.fail()
        return fail("Wrong setup key.", 401)
    wall_lim.ok()
    set_setting("wall_pending_totp", new_totp_secret())
    session["wall_setup_ok"] = True
    return jsonify(ok=True)


@app.post("/wallpapers/setup/confirm")
@wall_on
def wall_setup_confirm():
    body = json_body()
    if get_setting("wall_totp_secret") or not session.get("wall_setup_ok"):
        return fail("Setup is not available.", 403)
    secret = get_setting("wall_pending_totp")
    if not secret:
        return fail("Start over and enter the setup key again.", 400)
    if (r := _locked()):
        return r
    step = verify_totp(secret, body.get("code"), -1)
    if step is None:
        wall_lim.fail()
        return fail("That code didn't match. Check your phone's clock and try again.", 401)
    wall_lim.ok()
    set_setting("wall_totp_secret", secret)
    set_setting("wall_pending_totp", None)
    set_setting("wall_last_step", str(step))
    gen = secrets.token_hex(16)
    set_setting("wall_auth_gen", gen)
    session.permanent = True
    session["wall_gen"] = gen
    session.pop("wall_setup_ok", None)
    return jsonify(ok=True)


@app.post("/wallpapers/login")
@wall_on
def wall_login():
    body = json_body()
    secret = get_setting("wall_totp_secret")
    if not secret:
        return fail("Setup is not finished.", 403)
    if (r := _locked()):
        return r
    step = verify_totp(secret, body.get("code"), int(get_setting("wall_last_step", "-1")))
    if step is None:
        wall_lim.fail()
        return _locked() or fail("Wrong code.", 401)
    wall_lim.ok()
    set_setting("wall_last_step", str(step))
    session.permanent = True
    session["wall_gen"] = get_setting("wall_auth_gen")
    return jsonify(ok=True)


@app.post("/wallpapers/logout")
@wall_on
def wall_logout():
    json_body()
    session.pop("wall_gen", None)
    return jsonify(ok=True)


# ----- data helpers -----

def clean_text(v, n):
    return " ".join(str(v or "").split())[:n]


def clean_collections(raw, featured):
    """Comma list -> unique tags. The Featured switch is the source of truth for the 'featured' tag."""
    items = raw if isinstance(raw, list) else str(raw or "").split(",")
    out, seen = [], set()
    for p in items:
        p = clean_text(p, 40)
        if p and p.lower() not in seen and p.lower() != "featured":
            seen.add(p.lower())
            out.append(p)
    return (["featured"] if featured else []) + out


def wall_urls(r):
    b = base_url()
    return f"{b}/w/{r['token']}{r['ext']}", f"{b}/w/{r['token']}_t.jpg"


WALL_COLS = ("id, token, name, author, copyright, collections, featured, downloadable, "
             "width, height, size, mime, ext, created, json_order")


def build_wall_json():
    """The exact list the Android app reads (same shape as frames.json)."""
    out = []
    for r in q_all(f"SELECT {WALL_COLS} FROM wallpapers ORDER BY json_order ASC, id DESC"):
        url, thumb = wall_urls(r)
        item = {"name": r["name"]}
        if r["author"]:
            item["author"] = r["author"]
        item["url"] = url
        item["thumbnail"] = thumb
        item["dimensions"] = f"{r['width']}x{r['height']}"
        if r["copyright"]:
            item["copyright"] = r["copyright"]
        if r["collections"]:
            item["collections"] = r["collections"]
        if r["featured"]:
            item["featured"] = True
        if not r["downloadable"]:
            item["downloadable"] = False
        out.append(item)
    return out


def write_wall_json():
    """Keep a copy of the JSON on disk too (backup / for hosting elsewhere)."""
    try:
        tmp = WALL_JSON_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(build_wall_json(), f, indent=2, ensure_ascii=False)
        os.replace(tmp, WALL_JSON_PATH)
    except OSError:
        pass


def wall_row(wid):
    return q_one(f"SELECT {WALL_COLS}, message_id FROM wallpapers WHERE id = ?", (wid,))


def wall_public_item(r):
    url, thumb = wall_urls(r)
    return dict(id=r["id"], name=r["name"], author=r["author"], copyright=r["copyright"],
                collections=r["collections"], featured=bool(r["featured"]),
                downloadable=bool(r["downloadable"]), dimensions=f"{r['width']}x{r['height']}",
                size=r["size"], url=url, thumbnail=thumb)


# ----- public endpoints (used by the Android app) -----

@app.get("/frames.json")
@wall_on
def wall_json():
    return Response(json.dumps(build_wall_json(), indent=2, ensure_ascii=False),
                    mimetype="application/json",
                    headers={"Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*"})


@app.get("/w/<name>")
@wall_on
def wall_public(name):
    thumb = name.endswith("_t.jpg")
    if thumb:
        token, ext = name[:-6], ".jpg"
    else:
        token, dot, ext = name.rpartition(".")
        ext = dot + ext
    if not re.fullmatch(r"[0-9a-f]{16}", token or ""):
        abort(404)
    row = q_one("SELECT * FROM wallpapers WHERE token = ?", (token,))
    if not row or (not thumb and ext != row["ext"]):
        abort(404)
    cache = {"Cache-Control": "public, max-age=2592000, immutable", "Access-Control-Allow-Origin": "*"}
    if thumb and row["thumb"]:
        return Response(row["thumb"], mimetype="image/jpeg", headers=cache)
    upstream, err = open_telegram_file(row["file_id"])
    if err:
        return Response(err[0], status=err[1], mimetype="text/plain")
    return stream_response(upstream, row["mime"], cache)


# ----- panel API -----

@app.get("/wallpapers/api/list")
@wall_required
def wall_list():
    rows = q_all(f"SELECT {WALL_COLS} FROM wallpapers ORDER BY json_order ASC, id DESC")
    return jsonify(ok=True, items=[wall_public_item(r) for r in rows], json_url=f"{base_url()}/frames.json")


def wall_front_order():
    """json_order value that puts a new wallpaper at the very front of frames.json (lowest sorts first).
    Never returns 0, because 0 is the 'not placed yet' marker that init_db() randomises."""
    row = q_one("SELECT MIN(json_order) AS m FROM wallpapers")
    low = row["m"] if row and row["m"] is not None else 0
    new = low - 1
    return new if new != 0 else -0.5


@app.post("/wallpapers/api/shuffle")
@wall_required
def wall_shuffle():
    rows = q_all("SELECT id FROM wallpapers")
    for row in rows:
        q_exec("UPDATE wallpapers SET json_order = ? WHERE id = ?",
               (random.random(), row["id"]))
    write_wall_json()
    return jsonify(ok=True, count=len(rows))


@app.post("/wallpapers/api/upload")
@wall_required
def wall_upload():
    if request.headers.get("X-Vault") != "1":
        abort(415)
    file, fname, size, err = read_upload(WALL_MAX_MB)
    if err:
        return fail(*err)
    if Image is None:
        return fail("Pillow is not installed on the server.", 500)
    try:
        Image.MAX_IMAGE_PIXELS = 100_000_000
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            probe = Image.open(file.stream)
            fmt, (w, h) = probe.format, probe.size
            probe.verify()
    except Exception:
        return fail("That doesn't look like a valid image.", 400)
    finally:
        file.stream.seek(0)
    if fmt not in WALL_FORMATS:
        return fail("Only JPG, PNG and WEBP are supported.", 400)
    mime, ext = WALL_FORMATS[fmt]

    name = clean_text(request.form.get("name"), 80) or clean_text(os.path.splitext(fname)[0], 80) or "Wallpaper"
    author = clean_text(request.form.get("author"), 60)
    copy = clean_text(request.form.get("copyright"), 120)
    featured = request.form.get("featured") == "1"
    downloadable = request.form.get("downloadable", "1") != "0"
    collections = ",".join(clean_collections(request.form.get("collections"), featured))

    thumb = make_thumb(file.stream, WALL_THUMB_PX)
    token = secrets.token_hex(8)
    slug = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_")[:50] or "wallpaper"
    caption = (f"{name}" + (f" - {author}" if author else "") + f"\n{w}x{h} | {human_size(size)}")[:1000]
    result, err = send_document(WALL_CHAT_ID, file.stream, slug + ext, caption, mime)
    if err:
        return fail(*err)
    doc = (result or {}).get("document") or {}
    if not doc.get("file_id"):
        return fail("Telegram did not return a file ID.", 502)

    wid = q_exec(
        "INSERT INTO wallpapers (token, message_id, file_id, name, author, copyright, collections, featured, "
        "downloadable, width, height, size, mime, ext, thumb, created, json_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (token, result.get("message_id", 0), doc["file_id"], name, author, copy, collections,
         1 if featured else 0, 1 if downloadable else 0, w, h, size, mime, ext, thumb, time.time(), wall_front_order()),
    )
    write_wall_json()
    return jsonify(ok=True, item=wall_public_item(wall_row(wid)))


@app.post("/wallpapers/api/update")
@wall_required
def wall_update():
    body = json_body()
    wid = body.get("id")
    row = wall_row(wid) if isinstance(wid, int) and not isinstance(wid, bool) else None
    if not row:
        return fail("Wallpaper not found.", 404)
    name = clean_text(body.get("name"), 80)
    if not name:
        return fail("Give it a name.", 400)
    featured = bool(body.get("featured"))
    q_exec(
        "UPDATE wallpapers SET name=?, author=?, copyright=?, collections=?, featured=?, downloadable=? WHERE id=?",
        (name, clean_text(body.get("author"), 60), clean_text(body.get("copyright"), 120),
         ",".join(clean_collections(body.get("collections"), featured)), 1 if featured else 0,
         1 if body.get("downloadable", True) else 0, wid),
    )
    write_wall_json()
    return jsonify(ok=True, item=wall_public_item(wall_row(wid)))


@app.post("/wallpapers/api/delete")
@wall_required
def wall_delete():
    ids = [i for i in (json_body().get("ids") or []) if isinstance(i, int) and not isinstance(i, bool)][:50]
    deleted, failed = [], []
    for wid in ids:
        row = wall_row(wid)
        if row:
            try:
                data = session_http.post(f"{API}/deleteMessage",
                                         data={"chat_id": WALL_CHAT_ID, "message_id": row["message_id"]},
                                         timeout=30).json()
            except (requests.RequestException, ValueError):
                failed.append({"id": wid, "error": "Telegram is not responding."})
                continue
            gone = "message to delete not found" in str(data.get("description", "")).lower()
            if not (data.get("ok") or gone):
                failed.append({"id": wid, "error": data.get("description", "Telegram refused.")})
                continue
        q_exec("DELETE FROM wallpapers WHERE id = ?", (wid,))
        deleted.append(wid)
    write_wall_json()
    return jsonify(ok=True, deleted=deleted, failed=failed)


# ---------- errors ----------

@app.errorhandler(404)
def not_found(_):
    return render_template("file.html", row=None, error="This link doesn't exist."), 404


@app.errorhandler(413)
def too_large(_):
    return jsonify(ok=False, error="File is too large."), 413


@app.errorhandler(415)
def bad_type(_):
    return jsonify(ok=False, error="Unsupported request."), 415


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.getenv("PORT", "45270")), debug=False, threaded=True)
