"""
DevMarket API — FastAPI + Neon Postgres (Auth + local file storage)

Run: pip install -r requirements.txt && python main.py

Env lives in the repo-root `.env` (written by `neon init`) or in
`backend/.env.local` — see the root `env.example`. Same routes and JSON
shape as before, so the frontend (index.html / script.js) is unchanged.
"""
import os
import re
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import bcrypt
import jwt
import psycopg
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIMiddleware
from slowapi.util import get_remote_address

try:
    from psycopg_pool import ConnectionPool
except ModuleNotFoundError as exc:
    raise RuntimeError(
        "Missing dependency 'psycopg_pool'. Install backend dependencies with: "
        "pip install -r backend/requirements.txt"
    ) from exc

# `backend/.env` is the Python virtualenv in this repo, so the real env file
# lives one level up (repo root, written by `neon init`) or in .env.local.
HERE = Path(__file__).resolve().parent
for _candidate in (HERE / ".env.local", HERE.parent / ".env.local", HERE.parent / ".env"):
    if _candidate.is_file():
        load_dotenv(_candidate, override=False)

DATABASE_URL = os.environ.get("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError(
        "Missing DATABASE_URL — run `neon init` in the repo root, or add it to backend/.env.local."
    )

JWT_SECRET = os.environ.get("JWT_SECRET")
if not JWT_SECRET:
    raise RuntimeError(
        "Missing JWT_SECRET — add a long random string to the repo-root .env (see env.example)."
    )

JWT_ALGORITHM = "HS256"
JWT_TTL_MINUTES = int(os.environ.get("JWT_TTL_MINUTES", 60 * 12))
DOWNLOAD_TTL_SECONDS = 300

ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "*")
PORT = int(os.environ.get("PORT", 4000))
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", f"http://localhost:{PORT}").rstrip("/")

UPLOAD_ROOT = Path(os.environ.get("UPLOAD_ROOT", HERE / "uploads")).resolve()
IMAGE_DIR = UPLOAD_ROOT / "images"      # served publicly at /media/images/*
INSTALLER_DIR = UPLOAD_ROOT / "installers"  # private, only via signed download URLs
IMAGE_DIR.mkdir(parents=True, exist_ok=True)
INSTALLER_DIR.mkdir(parents=True, exist_ok=True)

# Set to 0 (or a negative value) to disable the size limit.
MAX_IMAGE_BYTES = int(os.environ.get("MAX_IMAGE_BYTES", 0))       # 0 = no limit
MAX_INSTALLER_BYTES = int(os.environ.get("MAX_INSTALLER_BYTES", 0))  # 0 = no limit
# Control whether installer bytes are also copied into Postgres (durable across redeploys).
# >0 = store in DB only when file size <= this many bytes (default 100 MB).
# 0  = never store in DB (disk only; best for very large files / no limit).
# -1 = always store in DB (not recommended for very large files).
MAX_INSTALLER_DB_BYTES = int(os.environ.get("MAX_INSTALLER_DB_BYTES", 100 * 1024 * 1024))

# Static storefront (served at / and /frontend/*). Anchored to this file, not cwd.
FRONTEND_DIR = (HERE.parent / "frontend").resolve()

# Neon (Postgres) connection pool. Every query below goes through this.
pool = ConnectionPool(
    conninfo=DATABASE_URL,
    min_size=1,
    max_size=int(os.environ.get("DB_POOL_SIZE", 5)),
    kwargs={"row_factory": dict_row},
    open=False,
)


# ---- Tiny query helpers -------------------------------------------------
def fetch_all(sql: str, params: tuple = ()) -> list[dict]:
    with pool.connection() as conn:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall()


def fetch_one(sql: str, params: tuple = ()) -> Optional[dict]:
    rows = fetch_all(sql, params)
    return rows[0] if rows else None


def execute(sql: str, params: tuple = ()) -> list[dict]:
    """Run a write; returns RETURNING rows when the statement has any."""
    with pool.connection() as conn:
        with conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall() if cur.description else []


SCHEMA_SQL = """
create extension if not exists pgcrypto;

create table if not exists profiles (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  username text,
  password_hash text not null,
  role text not null default 'customer',   -- 'customer' | 'admin'
  created_at timestamptz not null default now()
);

-- Added after the first release: keep this so existing databases migrate too.
alter table profiles add column if not exists username text;
create unique index if not exists profiles_username_lower_idx
  on profiles (lower(username)) where username is not null;

create table if not exists software (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null,
  price numeric(10,2) not null check (price >= 0),
  description text,
  image_url text,    -- public URL under /media/images
  file_path text,    -- file name inside the installers folder (private)
  file_name text,
  file_size bigint,
  created_at timestamptz not null default now()
);

create index if not exists software_created_at_idx on software (created_at desc);

-- Installer bytes live in Postgres so downloads survive restarts/redeploys
-- (a deployed server's local disk is ephemeral). file_path is kept as a
-- fallback for rows uploaded before this column existed.
alter table software add column if not exists file_data bytea;

-- One row per completed checkout. `items` snapshots the purchased titles so a
-- later edit/delete of a catalog row never breaks an old receipt.
create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references profiles(id) on delete set null,
  customer_email text,
  items jsonb not null default '[]'::jsonb,
  total numeric(10,2) not null default 0,
  status text not null default 'paid',
  created_at timestamptz not null default now()
);

create index if not exists orders_created_at_idx on orders (created_at desc);
"""


def _with_retry(fn, attempts: int = 4, base_delay: float = 1.0) -> None:
    """Neon compute sleeps when idle; a cold first connection can be dropped."""
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except psycopg.OperationalError:
            if attempt == attempts:
                raise
            time.sleep(base_delay * attempt)


def init_schema() -> None:
    with pool.connection() as conn:
        with conn.cursor() as cur:
            cur.execute(SCHEMA_SQL)


def migrate_installers_to_db() -> None:
    """Copy installers that only exist on local disk into Postgres (one-time, idempotent)."""
    rows = fetch_all(
        "select id, file_path from software where file_path is not null and file_data is null"
    )
    for row in rows:
        target = (INSTALLER_DIR / Path(row["file_path"]).name).resolve()
        if INSTALLER_DIR in target.parents and target.is_file():
            execute(
                "update software set file_data = %s where id = %s",
                (target.read_bytes(), row["id"]),
            )


def ensure_bootstrap_admin() -> None:
    """Create (or promote) the admin account from ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD."""
    username = (os.environ.get("ADMIN_USERNAME") or "VTU_Sellers").strip()
    email = (os.environ.get("ADMIN_EMAIL") or f"{username.lower()}@devmarket.local").strip().lower()
    password = os.environ.get("ADMIN_PASSWORD") or ""
    if not email or not password:
        return
    existing = fetch_one(
        "select id from profiles where email = %s "
        "or (username is not null and lower(username) = lower(%s))",
        (email, username),
    )
    if existing:
        # .env.local is the source of truth, so a lost/rotated password still works.
        execute(
            "update profiles set role = 'admin', email = %s, username = %s, password_hash = %s "
            "where id = %s",
            (email, username, hash_password(password), existing["id"]),
        )
    else:
        execute(
            "insert into profiles (email, username, password_hash, role) "
            "values (%s, %s, %s, 'admin')",
            (email, username, hash_password(password)),
        )


# ---- Auth helpers -------------------------------------------------------
def hash_password(password: str) -> str:
    raw = password.encode("utf-8")
    if len(raw) > 72:
        raise HTTPException(status_code=400, detail="Password is too long (72 bytes max)")
    return bcrypt.hashpw(raw, bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except ValueError:
        return False


def _encode(payload: dict) -> str:
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def _decode(token: str) -> Optional[dict]:
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.PyJWTError:
        return None


def make_access_token(profile_id: str) -> str:
    now = datetime.now(timezone.utc)
    return _encode({
        "sub": str(profile_id),
        "kind": "access",
        "iat": now,
        "exp": now + timedelta(minutes=JWT_TTL_MINUTES),
    })


def public_user(row: dict) -> dict:
    return {
        "id": str(row["id"]),
        "email": row["email"],
        "username": row.get("username"),
        "role": row["role"],
        "created_at": row["created_at"],
    }


async def get_current_user(authorization: Optional[str] = Header(None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing token")
    payload = _decode(authorization.split(" ", 1)[1].strip())
    if not payload or payload.get("kind") != "access":
        raise HTTPException(status_code=401, detail="Invalid or expired session")
    profile = fetch_one(
        "select id, email, username, role, created_at from profiles where id = %s",
        (payload.get("sub"),),
    )
    if not profile:
        raise HTTPException(status_code=401, detail="Invalid or expired session")
    return profile


async def get_optional_user(authorization: Optional[str] = Header(None)) -> Optional[dict]:
    """Like get_current_user, but anonymous visitors are allowed (orders are public)."""
    if not authorization or not authorization.startswith("Bearer "):
        return None
    payload = _decode(authorization.split(" ", 1)[1].strip())
    if not payload or payload.get("kind") != "access":
        return None
    return fetch_one(
        "select id, email, username, role, created_at from profiles where id = %s",
        (payload.get("sub"),),
    )


async def require_admin(user: dict = Depends(get_current_user)) -> dict:
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Admin role required")
    return user


# ---- Upload helpers -----------------------------------------------------
def _safe_suffix(filename: Optional[str]) -> str:
    suffix = Path(filename or "").suffix.lower()
    return suffix if 1 < len(suffix) <= 12 and suffix[1:].isalnum() else ""


def _unique_name(filename: Optional[str]) -> str:
    return f"{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}{_safe_suffix(filename)}"


async def _store(file: UploadFile, directory: Path, max_bytes: int) -> tuple[str, int]:
    """Stream an upload to disk. Returns (stored_name, size_bytes).

    max_bytes <= 0 means no size limit.
    """
    if max_bytes > 0 and file.size is not None and file.size > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"File is too large (limit {max_bytes // (1024 * 1024)} MB)",
        )
    name = _unique_name(file.filename)
    target = directory / name
    size = 0
    chunk_size = 1024 * 1024  # 1 MB
    try:
        with target.open("wb") as out:
            while True:
                chunk = await file.read(chunk_size)
                if not chunk:
                    break
                size += len(chunk)
                if max_bytes > 0 and size > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"File is too large (limit {max_bytes // (1024 * 1024)} MB)",
                    )
                out.write(chunk)
    except Exception:
        # Don't leave a partial file behind on error/cancel.
        target.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    return name, size


async def _upload_image(file: UploadFile) -> dict:
    name, _ = await _store(file, IMAGE_DIR, MAX_IMAGE_BYTES)
    return {"image_url": f"/media/images/{name}"}


async def _upload_installer(file: UploadFile) -> dict:
    name, size = await _store(file, INSTALLER_DIR, MAX_INSTALLER_BYTES)
    target = (INSTALLER_DIR / name).resolve()
    file_data = None
    if target.is_file():
        should_store = (
            MAX_INSTALLER_DB_BYTES == -1
            or (MAX_INSTALLER_DB_BYTES > 0 and size <= MAX_INSTALLER_DB_BYTES)
        )
        if should_store:
            try:
                file_data = target.read_bytes()
            except (MemoryError, OSError):
                # Very large file: keep the on-disk copy; DB copy is skipped.
                file_data = None
    return {
        "file_path": name,
        "file_name": file.filename,
        "file_size": size,
        "file_data": file_data,   # durable copy in Postgres (when possible)
    }


def _delete_image(image_url: Optional[str]) -> None:
    if not image_url:
        return
    candidate = (IMAGE_DIR / Path(image_url).name).resolve()
    if IMAGE_DIR in candidate.parents and candidate.is_file():
        candidate.unlink(missing_ok=True)


def _uuid_or_404(item_id: str) -> str:
    try:
        return str(uuid.UUID(item_id))
    except (ValueError, AttributeError):
        raise HTTPException(status_code=404, detail="Not found")


# ---- App ----------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    pool.open()
    pool.wait(timeout=20)
    _with_retry(init_schema)
    _with_retry(ensure_bootstrap_admin)
    _with_retry(migrate_installers_to_db)
    yield
    pool.close()


app = FastAPI(title="DevMarket API", lifespan=lifespan)


@app.get("/", include_in_schema=False)
def homepage():
    index = FRONTEND_DIR / "index.html"
    if not index.is_file():
        raise HTTPException(status_code=404, detail="Frontend not found")
    return FileResponse(index, headers={"Cache-Control": "no-store"})


@app.get("/config.js", include_in_schema=False)
def frontend_config():
    """Use same-origin API calls when the storefront is served by this backend."""
    return Response(
        content="window.API_BASE_URL = '';\n",
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


if FRONTEND_DIR.is_dir():
    app.mount("/frontend", StaticFiles(directory=FRONTEND_DIR), name="frontend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"] if ALLOWED_ORIGIN == "*" else [ALLOWED_ORIGIN],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/media/images", StaticFiles(directory=IMAGE_DIR), name="images")

# ---- Rate limiting ------------------------------------------------------
limiter = Limiter(key_func=get_remote_address, default_limits=["300/15minutes"])
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
app.add_middleware(SlowAPIMiddleware)


# ---- Basic secure headers ----------------------------------------------
@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


# ---- Auth routes --------------------------------------------------------
class Credentials(BaseModel):
    email: Optional[str] = None
    username: Optional[str] = None
    identifier: Optional[str] = None   # email or username — what the login form sends
    password: str


USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,32}$")


def _clean_username(value: Optional[str]) -> Optional[str]:
    username = (value or "").strip()
    if not username:
        return None
    if not USERNAME_RE.fullmatch(username):
        raise HTTPException(
            status_code=400,
            detail="Username must be 3-32 characters (letters, numbers, dot, dash, underscore)",
        )
    return username


@app.post("/api/auth/register", status_code=201)
@limiter.limit("5/minute")
def register(request: Request, body: Credentials):
    email = (body.email or "").strip().lower()
    if "@" not in email or len(email) < 3:
        raise HTTPException(status_code=400, detail="A valid email is required")
    if len(body.password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters")
    username = _clean_username(body.username)
    if fetch_one("select id from profiles where email = %s", (email,)):
        raise HTTPException(status_code=409, detail="An account with that email already exists")
    if username and fetch_one(
        "select id from profiles where lower(username) = lower(%s)", (username,)
    ):
        raise HTTPException(status_code=409, detail="That username is already taken")

    rows = execute(
        "insert into profiles (email, username, password_hash) values (%s, %s, %s) "
        "returning id, email, username, role, created_at",
        (email, username, hash_password(body.password)),
    )
    profile = rows[0]
    return {"token": make_access_token(profile["id"]), "user": public_user(profile)}


@app.post("/api/auth/login")
@limiter.limit("10/minute")
def login(request: Request, body: Credentials):
    identifier = (body.identifier or body.email or body.username or "").strip()
    if not identifier:
        raise HTTPException(status_code=400, detail="Email or username is required")
    profile = fetch_one(
        "select * from profiles where lower(email) = lower(%s) "
        "or (username is not null and lower(username) = lower(%s))",
        (identifier, identifier),
    )
    if not profile or not verify_password(body.password, profile["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid email/username or password")
    return {"token": make_access_token(profile["id"]), "user": public_user(profile)}


@app.get("/api/auth/me")
def me(user: dict = Depends(get_current_user)):
    return public_user(user)


# ---- Public: read the catalog ------------------------------------------
# Never `select *` here: it would pull the (potentially huge) installer bytes.
CATALOG_COLUMNS = (
    "id, name, category, price, description, image_url, file_name, file_size, created_at"
)


def public_software(row: dict) -> dict:
    """Catalog shape for the browser — never exposes the private file path."""
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "category": row["category"],
        "price": row["price"],
        "description": row.get("description"),
        "image_url": row.get("image_url"),
        "file_name": row.get("file_name"),
        "file_size": row.get("file_size"),
        "created_at": row.get("created_at"),
    }


@app.get("/api/software")
def list_software():
    return [
        public_software(r)
        for r in fetch_all(f"select {CATALOG_COLUMNS} from software order by created_at desc")
    ]


# ---- Admin: create ------------------------------------------------------
@app.post("/api/software", status_code=201)
async def create_software(
    name: str = Form(...),
    category: str = Form(...),
    price: float = Form(...),
    description: str = Form(""),
    image: Optional[UploadFile] = File(None),
    installer: Optional[UploadFile] = File(None),
    user: dict = Depends(require_admin),
):
    row = {"name": name, "category": category, "price": price, "description": description}
    if image is not None:
        row.update(await _upload_image(image))
    if installer is not None:
        row.update(await _upload_installer(installer))

    columns = ", ".join(row)
    placeholders = ", ".join(["%s"] * len(row))
    result = execute(
        f"insert into software ({columns}) values ({placeholders}) "
        f"returning {CATALOG_COLUMNS}",
        tuple(row.values()),
    )
    if not result:
        raise HTTPException(status_code=500, detail="Insert failed")
    return public_software(result[0])


# ---- Admin: update (only replaces image/installer if a new file is sent) -
@app.put("/api/software/{item_id}")
async def update_software(
    item_id: str,
    name: str = Form(...),
    category: str = Form(...),
    price: float = Form(...),
    description: str = Form(""),
    image: Optional[UploadFile] = File(None),
    installer: Optional[UploadFile] = File(None),
    user: dict = Depends(require_admin),
):
    item_id = _uuid_or_404(item_id)
    patch = {"name": name, "category": category, "price": price, "description": description}
    if image is not None:
        previous = fetch_one("select image_url from software where id = %s", (item_id,))
        if previous:
            _delete_image(previous["image_url"])
        patch.update(await _upload_image(image))
    if installer is not None:
        patch.update(await _upload_installer(installer))

    assignments = ", ".join(f"{col} = %s" for col in patch)
    result = execute(
        f"update software set {assignments} where id = %s returning {CATALOG_COLUMNS}",
        (*patch.values(), item_id),
    )
    if not result:
        raise HTTPException(status_code=404, detail="Not found")
    return public_software(result[0])


# ---- Admin: delete (and clean up its files) ----------------------------
@app.delete("/api/software/{item_id}", status_code=204)
def delete_software(item_id: str, user: dict = Depends(require_admin)):
    item_id = _uuid_or_404(item_id)
    row = fetch_one("select image_url, file_path from software where id = %s", (item_id,))
    if row:
        _delete_image(row.get("image_url"))
        if row.get("file_path"):
            (INSTALLER_DIR / row["file_path"]).unlink(missing_ok=True)
    execute("delete from software where id = %s", (item_id,))
    return None


# ---- Signed download URLs (admin preview + customer receipts) ----------
def _request_base_url(request: Request) -> str:
    """Prefer the incoming request origin for local dev so localhost and 127.0.0.1 match."""
    if PUBLIC_BASE_URL.startswith(("http://localhost:", "http://127.0.0.1:", "http://[::1]:")) or PUBLIC_BASE_URL in ("http://localhost", "http://127.0.0.1", "http://[::1]"):
        return str(request.base_url).rstrip("/")
    return PUBLIC_BASE_URL


def _uuid_or_none(value) -> Optional[str]:
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError, TypeError):
        return None


def _disk_installer(file_path: Optional[str]) -> Optional[Path]:
    """Return the on-disk installer if it still exists (fallback for pre-Postgres rows)."""
    if not file_path:
        return None
    candidate = (INSTALLER_DIR / Path(file_path).name).resolve()
    if INSTALLER_DIR in candidate.parents and candidate.is_file():
        return candidate
    return None


def _installer_row(item_id: str) -> Optional[dict]:
    return fetch_one(
        "select id, file_path, file_name, file_size, (file_data is not null) as has_data "
        "from software where id = %s",
        (item_id,),
    )


def _installer_available(row: Optional[dict]) -> bool:
    if not row:
        return False
    return bool(row.get("has_data")) or _disk_installer(row.get("file_path")) is not None


def _signed_download_url(request: Request, row: dict, order_id: Optional[str] = None) -> str:
    """Short-lived link that streams one private installer from the server."""
    payload = {
        "sub": str(row["id"]),
        "filename": row.get("file_name") or row.get("file_path") or "installer",
        "kind": "download",
        "exp": datetime.now(timezone.utc) + timedelta(seconds=DOWNLOAD_TTL_SECONDS),
    }
    if order_id:
        payload["order"] = str(order_id)
    token = _encode(payload)
    return f"{_request_base_url(request)}/api/download?token={token}"


def _order_downloads(
    request: Request, items: list[dict], order_id: str
) -> tuple[list[dict], list[dict]]:
    """Split purchased titles into downloadable files and missing/incomplete ones."""
    downloads: list[dict] = []
    missing: list[dict] = []
    for item in items:
        item_id = _uuid_or_none(item.get("id"))
        row = _installer_row(item_id) if item_id else None
        base = {
            "softwareId": str(item.get("id")),
            "name": item.get("name"),
            "fileName": (row or {}).get("file_name") or "installer",
        }
        if not _installer_available(row):
            missing.append({
                **base,
                "reason": "The installer file is missing on the server — ask the admin to re-upload it.",
            })
            continue
        downloads.append({
            **base,
            "fileSize": row.get("file_size"),
            "url": _signed_download_url(request, row, order_id),
        })
    return downloads, missing


@app.get("/api/software/{item_id}/download-url")
def get_download_url(item_id: str, request: Request, user: dict = Depends(require_admin)):
    item_id = _uuid_or_404(item_id)
    row = _installer_row(item_id)
    if not _installer_available(row):
        raise HTTPException(status_code=404, detail="No installer on file")
    return {
        "url": _signed_download_url(request, row),
        "expiresInSeconds": DOWNLOAD_TTL_SECONDS,
    }


# ---- Checkout: create an order, return the buyer's installer links ------
class OrderItemIn(BaseModel):
    id: str
    qty: int = 1


class OrderCreate(BaseModel):
    items: list[OrderItemIn]


def _order_payload(row: dict) -> dict:
    return {
        "id": str(row["id"]),
        "date": row["created_at"],
        "total": row["total"],
        "status": row["status"],
        "items": row.get("items") or [],
        "customerEmail": row.get("customer_email"),
    }


@app.post("/api/orders", status_code=201)
@limiter.limit("20/minute")
def create_order(
    request: Request,
    body: OrderCreate,
    user: Optional[dict] = Depends(get_optional_user),
):
    if not body.items:
        raise HTTPException(status_code=400, detail="Your cart is empty")

    lines: list[dict] = []
    total = 0.0
    for raw in body.items:
        try:
            item_id = str(uuid.UUID(raw.id))
        except (ValueError, AttributeError):
            raise HTTPException(
                status_code=404,
                detail="One of the titles in your cart is no longer available",
            )
        qty = max(1, min(10, int(raw.qty or 1)))
        row = fetch_one(
            "select id, name, category, price, file_name, file_size, file_path "
            "from software where id = %s",
            (item_id,),
        )
        if not row:
            raise HTTPException(
                status_code=404,
                detail="One of the titles in your cart is no longer available",
            )
        price = float(row["price"])
        total += price * qty
        lines.append({
            "id": str(row["id"]),
            "name": row["name"],
            "category": row["category"],
            "price": price,
            "qty": qty,
        })

    result = execute(
        "insert into orders (profile_id, customer_email, items, total, status) "
        "values (%s, %s, %s, %s, 'paid') "
        "returning id, customer_email, items, total, status, created_at",
        (
            user["id"] if user else None,
            user["email"] if user else None,
            Jsonb(lines),
            total,
        ),
    )
    if not result:
        raise HTTPException(status_code=500, detail="Could not place the order")
    order = result[0]
    downloads, missing = _order_downloads(request, lines, str(order["id"]))
    return {
        "order": _order_payload(order),
        "downloads": downloads,
        "missing": missing,
    }


@app.get("/api/orders")
def list_orders(user: dict = Depends(require_admin)):
    rows = fetch_all(
        "select id, customer_email, items, total, status, created_at "
        "from orders order by created_at desc limit 200"
    )
    return [_order_payload(r) for r in rows]


@app.get("/api/orders/{order_id}/downloads")
def get_order_downloads(order_id: str, request: Request):
    """Re-issue fresh links from a receipt id (the random UUID is the access key)."""
    order_id = _uuid_or_404(order_id)
    order = fetch_one(
        "select id, customer_email, items, total, status, created_at "
        "from orders where id = %s",
        (order_id,),
    )
    if not order:
        raise HTTPException(status_code=404, detail="Order not found")
    downloads, missing = _order_downloads(request, order.get("items") or [], order_id)
    return {
        "order": _order_payload(order),
        "downloads": downloads,
        "missing": missing,
    }


def _attachment_disposition(filename: str) -> str:
    safe = Path(filename).name.replace("\r", "").replace("\n", "").replace('"', "")
    safe = safe or "installer"
    try:
        safe.encode("ascii")
        return f'attachment; filename="{safe}"'
    except UnicodeEncodeError:
        from urllib.parse import quote
        return f"attachment; filename*=utf-8''{quote(safe)}"


@app.get("/api/download")
def download_installer(token: str):
    payload = _decode(token)
    if not payload or payload.get("kind") != "download":
        raise HTTPException(status_code=401, detail="Invalid or expired link")

    filename = Path(str(payload.get("filename") or "installer")).name or "installer"
    subject = str(payload.get("sub") or "")
    item_id = _uuid_or_none(subject)

    if item_id:
        row = fetch_one(
            "select file_path, file_name, file_data from software where id = %s",
            (item_id,),
        )
        if row:
            if row.get("file_data") is not None:
                return Response(
                    content=bytes(row["file_data"]),
                    media_type="application/octet-stream",
                    headers={"Content-Disposition": _attachment_disposition(filename)},
                )
            target = _disk_installer(row.get("file_path"))
            if target:
                return FileResponse(target, filename=row.get("file_name") or filename)
    else:
        # Older links embedded the file name instead of the software id.
        target = _disk_installer(subject)
        if target:
            return FileResponse(target, filename=filename)

    raise HTTPException(
        status_code=404,
        detail="The installer file is missing on the server — ask the admin to re-upload it",
    )


@app.get("/health")
def health():
    fetch_one("select 1 as ok")
    return {"ok": True}


# Friendly aliases (health checks and docs are often looked for under /api).
@app.get("/apihealth", include_in_schema=False)
@app.get("/api/health", include_in_schema=False)
def health_alias():
    return health()


@app.get("/api/docs", include_in_schema=False)
def docs_alias():
    return RedirectResponse(url="/docs")


@app.get("/api/openapi.json", include_in_schema=False)
def openapi_alias():
    return RedirectResponse(url="/openapi.json")


@app.get("/api", include_in_schema=False)
def api_root():
    return {
        "service": "DevMarket API",
        "health": "/health",
        "docs": "/docs",
        "openapi": "/openapi.json",
    }


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=PORT, reload=True)
