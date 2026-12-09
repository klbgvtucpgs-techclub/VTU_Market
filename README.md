<<<<<<< HEAD
=======
# VTU_Market
You can buy the any assets or .exe files and  any other recourse

<<<<<<< HEAD
# VTU_Market
You can buy the any assets or .exe files and  any other recourse
=======
>>>>>>> cd4857938517ab9441289a5b59632c31487292f9
# DevMarket API — FastAPI + Neon Postgres

Backend for the DevMarket storefront in `frontend/`. Data lives in a Neon
Postgres database; login is bcrypt + JWT, icons are stored on disk, and
installer bytes are stored in Postgres so downloads survive redeploys.

## What changed from the Supabase version

| Before (Supabase)            | Now (Neon)                                          |
| ---------------------------- | --------------------------------------------------- |
| `supabase.table(...)`        | plain SQL via `psycopg` + a connection pool          |
| Supabase Auth (`auth.users`) | local `profiles` table, bcrypt hashes, JWT sessions  |
| Supabase Storage buckets     | `backend/uploads/images` (public) + installer bytes in `software.file_data` |
| Signed Storage URLs          | short-lived JWT download links (`/api/download`)     |

## 1. Database

`neon link` (already run) linked project **market** (`mute-feather-20653177`) and
wrote `DATABASE_URL` plus the other Neon variables to `.env.local` in the repo
root. The backend creates its tables on first start — or run
`backend/neon-schema.sql` yourself.

## 2. Configure

`neon link` already created `.env.local` with the Neon variables; the app
settings (`JWT_SECRET`, `ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, …)
are appended there too. For a fresh checkout, copy `env.example` to `.env.local`
and fill it in.

The backend creates three tables on startup (idempotently): `profiles` (accounts,
bcrypt password hashes, `role`), `software` (the catalog plus uploaded file
metadata), and `orders` (one row per checkout, with a snapshot of what was
bought). It also creates the bootstrap admin from `ADMIN_USERNAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD`, promoting it if it already exists, so the
credentials in `.env.local` always work. The admin can sign in with either the
username or the email.

## 3. Run

```
cd backend
python -m venv venv            # Windows: python -m venv venv
venv\Scripts\activate          # macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
python main.py
```

Uvicorn serves on `http://localhost:4000`, with interactive docs at
`http://localhost:4000/docs`. For auto-reload: `uvicorn main:app --reload --port 4000`.

> Note: in this repo the Python virtualenv is `backend/.env`, so the backend
> reads its settings from the repo-root `.env.local` (or `.env`), falling back
> to `backend/.env.local`.

## 4. API

| Method | Path                                  | Auth  |
| ------ | ------------------------------------- | ----- |
| POST   | `/api/auth/register`                  | —     |
| POST   | `/api/auth/login`                     | —     |
| GET    | `/api/auth/me`                        | user  |
| GET    | `/api/software`                       | —     |
| POST   | `/api/software`                       | admin |
| PUT    | `/api/software/{id}`                  | admin |
| DELETE | `/api/software/{id}`                  | admin |
| GET    | `/api/software/{id}/download-url`     | admin |
| POST   | `/api/orders`                         | —     |
| GET    | `/api/orders`                         | admin |
| GET    | `/api/orders/{id}/downloads`          | link  |
| GET    | `/api/download?token=…`               | link  |
| GET    | `/health`                             | —     |

`POST /api/auth/login` accepts `{ "identifier": "VTU_Sellers", "password": "…" }`
where `identifier` is either the username or the email. Admin routes require
`Authorization: Bearer <token>` from that response. Logins are rate-limited to
10/minute per IP; uploads are capped at 10 MB (icons) and 500 MB (installers).

Health checks: `/health`, `/apihealth`, or `/api/health`. Interactive docs:
`/docs` (Swagger UI) or `/redoc`; `/api/docs` redirects to `/docs`. The footer
links to both. If the frontend is opened through a static dev server (e.g. VS
Code Live Server on port 5500) instead of the backend, it automatically targets
`http://localhost:4000` via `frontend/config.js` and the `API_BASE` fallback.

Send the token as `Authorization: Bearer <token>`.

## 5. Frontend

The backend serves the storefront itself: `GET /` returns `frontend/index.html`,
`/frontend/*` serves its CSS/JS, and `/config.js` configures same-origin API
requests (`window.API_BASE_URL = ''`), so `http://localhost:4000/#home` and
`http://127.0.0.1:4000` serve the exact same site. No separate static server is
needed — just open `http://localhost:4000/` (or `http://127.0.0.1:4000/`).

The storefront itself loads the catalog from `GET /api/software` and the admin
panel signs in through `POST /api/auth/login`, sending the returned JWT on every
admin request. Icons/installers are uploaded and deleted through the API, and the
installer download button fetches a short-lived signed URL. Checkout now posts
the cart to `POST /api/orders`, records a real order, and opens a download popup
listing every purchased installer (the `.exe` / `.zip` uploaded with
**Add Software**), so the buyer can save the file(s) to their machine. The
`#downloads` view keeps re-download links for the latest order. Installer bytes
are also kept in the `software.file_data` column, so files uploaded before a
server restart/redeploy stay downloadable; an order whose file is missing shows
as **Unavailable** instead of offering a broken button.

### Theme

The storefront uses a single `black` shades palette (`Pure black/charcoal shades
with white accents`) defined in `frontend/CSS/style.css` and locked via
`<html data-theme="black">` in `frontend/index.html`, ensuring every local
address renders identically.
<<<<<<< HEAD
=======
>>>>>>> d4071ac (host address problem)
>>>>>>> cd4857938517ab9441289a5b59632c31487292f9
