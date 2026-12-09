-- DevMarket schema for Neon Postgres.
-- `backend/main.py` runs this automatically on startup, so this file is for
-- reference or for running by hand (`neon sql` / psql). It is idempotent.

create extension if not exists pgcrypto; -- for gen_random_uuid()

-- One row per account. Passwords are bcrypt hashes created by the backend.
create table if not exists profiles (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  username text,
  password_hash text not null,
  role text not null default 'customer', -- 'customer' | 'admin'
  created_at timestamptz not null default now()
);

alter table profiles add column if not exists username text;
create unique index if not exists profiles_username_lower_idx
  on profiles (lower(username)) where username is not null;

-- Software catalog
create table if not exists software (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  category text not null,
  price numeric(10,2) not null check (price >= 0),
  description text,
  image_url text,   -- public URL under /media/images
  file_path text,   -- file name inside the installers folder (private)
  file_name text,
  file_size bigint,
  created_at timestamptz not null default now()
);

create index if not exists software_created_at_idx on software (created_at desc);

-- After the backend starts once:
--   1. ADMIN_EMAIL / ADMIN_PASSWORD from .env are created (or promoted) to role = 'admin'.
--   2. Other signups via POST /api/auth/register are 'customer'.
-- To promote someone manually:
--   update profiles set role = 'admin' where email = 'you@example.com';
