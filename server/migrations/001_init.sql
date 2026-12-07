-- Начальная схема базы данных DIETICA (PostgreSQL)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Единственный аккаунт администратора. Ограничение id = 1 запрещает создание второго на уровне БД.
CREATE TABLE IF NOT EXISTS admin_accounts (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Глобальные настройки ИИ, счётчиков и бота MAX (одна строка id = 1).
CREATE TABLE IF NOT EXISTS app_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ai_config JSONB NOT NULL,
  token_stats JSONB NOT NULL,
  max_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  internal_spent INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_at ON usage_logs (at DESC);

-- Пользователи: как веб-аккаунты (логин + пароль), так и пользователи мини-приложения MAX.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE,
  password_hash TEXT,
  password_salt TEXT,
  auth_provider TEXT NOT NULL DEFAULT 'local' CHECK (auth_provider IN ('local', 'max')),
  max_user_id_hash TEXT UNIQUE,
  display_name TEXT NOT NULL DEFAULT 'Мой профиль',
  profile JSONB NOT NULL,
  water_by_date JSONB NOT NULL DEFAULT '{}'::jsonb,
  steps_by_date JSONB NOT NULL DEFAULT '{}'::jsonb,
  weight_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  favorite_food_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  recent_food_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS diary_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  meal_type TEXT NOT NULL,
  time TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  icon_key TEXT NOT NULL,
  image_data_url TEXT,
  grams INTEGER NOT NULL CHECK (grams > 0),
  kcal_per_100 INTEGER NOT NULL DEFAULT 0,
  protein_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  fat_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  carbs_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  fiber_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  kcal INTEGER NOT NULL DEFAULT 0,
  protein DOUBLE PRECISION NOT NULL DEFAULT 0,
  fat DOUBLE PRECISION NOT NULL DEFAULT 0,
  carbs DOUBLE PRECISION NOT NULL DEFAULT 0,
  fiber DOUBLE PRECISION NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  food_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_diary_entries_user_date ON diary_entries (user_id, date DESC, created_at DESC);

-- Единая таблица продуктов: общие (owner_user_id IS NULL) и личные рецепты пользователей.
CREATE TABLE IF NOT EXISTS foods (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  search_norm TEXT NOT NULL,
  category TEXT NOT NULL,
  icon_key TEXT NOT NULL,
  kcal_per_100 INTEGER NOT NULL DEFAULT 0,
  protein_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  fat_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  carbs_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  fiber_per_100 DOUBLE PRECISION NOT NULL DEFAULT 0,
  default_grams INTEGER NOT NULL DEFAULT 100,
  portions JSONB NOT NULL DEFAULT '[]'::jsonb,
  synonyms JSONB NOT NULL DEFAULT '[]'::jsonb,
  image_url TEXT,
  brand TEXT,
  stores JSONB NOT NULL DEFAULT '[]'::jsonb,
  barcode TEXT,
  source TEXT NOT NULL,
  nutrition_reference JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_foods_owner ON foods (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_foods_source ON foods (source);
CREATE INDEX IF NOT EXISTS idx_foods_barcode ON foods (barcode) WHERE barcode IS NOT NULL AND barcode <> '';

-- Кэш распознанных фотографий (без персональных данных).
CREATE TABLE IF NOT EXISTS photo_analysis_cache (
  fingerprint TEXT PRIMARY KEY,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_photo_cache_created ON photo_analysis_cache (created_at DESC);

-- Защита от повторного учёта одного и того же открытия MAX и суточная статистика.
CREATE TABLE IF NOT EXISTS max_activity_receipts (
  event_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_max_receipts_expires ON max_activity_receipts (expires_at);

CREATE TABLE IF NOT EXISTS max_activity_daily (
  day_msk TEXT NOT NULL,
  user_id_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  opens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_msk, user_id_hash, source)
);
