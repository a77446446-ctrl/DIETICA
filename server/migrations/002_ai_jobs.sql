-- Фоновые задачи распознавания блюд для очереди и возврата к результату после закрытия приложения.
CREATE TABLE IF NOT EXISTS ai_food_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  mode TEXT NOT NULL DEFAULT 'camera',
  query_text TEXT NOT NULL DEFAULT '',
  image_base64 TEXT,
  meal_hint TEXT,
  result JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_food_jobs_user ON ai_food_jobs (user_id, created_at DESC);
