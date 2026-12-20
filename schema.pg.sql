CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE tiktok_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  open_id TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT 'user.info.basic',
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, open_id)
);

CREATE TABLE hook_library (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  niche TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT 'direct',
  hook_text TEXT NOT NULL,
  script_text TEXT NOT NULL DEFAULT '',
  source_mode TEXT NOT NULL DEFAULT 'manual' CHECK (source_mode IN ('audit', 'generator', 'manual')),
  views_before INTEGER CHECK (views_before IS NULL OR views_before >= 0),
  views_after INTEGER CHECK (views_after IS NULL OR views_after >= 0),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_hook_library_user_created ON hook_library (user_id, created_at DESC);
