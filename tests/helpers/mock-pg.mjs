// Лёгкий in-memory SQL-пул для запуска автотестов без внешнего сервера PostgreSQL.
// Повторяет семантику транзакций, ограничений уникальности (23505) и всех запросов DIETICA.

export function createMockPgPool() {
  const tables = {
    schema_migrations: new Map(),
    app_meta: new Map(),
    admin_accounts: new Map(),
    app_settings: new Map(),
    usage_logs: [],
    users: new Map(),
    diary_entries: new Map(),
    foods: new Map(),
    photo_analysis_cache: new Map(),
    max_activity_receipts: new Map(),
    max_activity_daily: new Map(),
    roles: new Set(['dietica_migrator']),
  }

  let txLock = Promise.resolve()

  function cloneState() {
    return {
      schema_migrations: new Map(tables.schema_migrations),
      app_meta: new Map(tables.app_meta),
      admin_accounts: new Map(tables.admin_accounts),
      app_settings: new Map([...tables.app_settings].map(([k, v]) => [k, structuredClone(v)])),
      usage_logs: structuredClone(tables.usage_logs),
      users: new Map([...tables.users].map(([k, v]) => [k, structuredClone(v)])),
      diary_entries: new Map([...tables.diary_entries].map(([k, v]) => [k, structuredClone(v)])),
      foods: new Map([...tables.foods].map(([k, v]) => [k, structuredClone(v)])),
      photo_analysis_cache: new Map([...tables.photo_analysis_cache].map(([k, v]) => [k, structuredClone(v)])),
      max_activity_receipts: new Map(tables.max_activity_receipts),
      max_activity_daily: new Map(tables.max_activity_daily),
      roles: new Set(tables.roles),
    }
  }

  function restoreState(snap) {
    Object.assign(tables, snap)
  }

  function uniqueError(message = 'duplicate key value violates unique constraint') {
    const err = new Error(message)
    err.code = '23505'
    return err
  }

  function executeQuery(sqlRaw, params = []) {
    const sql = sqlRaw
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()

    // Служебные и DDL-команды
    if (/^(BEGIN|COMMIT|ROLLBACK|CREATE TABLE|CREATE INDEX|GRANT|REVOKE|ALTER DEFAULT)/i.test(sql)) {
      return { rows: [], rowCount: 0 }
    }
    if (/SELECT pg_advisory_(?:lock|unlock)/i.test(sql)) {
      return { rows: [{ ok: true }], rowCount: 1 }
    }
    if (/SELECT 1 FROM pg_roles WHERE rolname = \$1/i.test(sql)) {
      const exists = tables.roles.has(params[0])
      return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 }
    }
    if (/^CREATE ROLE "([^"]+)"/i.test(sql)) {
      const m = sql.match(/^CREATE ROLE "([^"]+)"/i)
      if (m) tables.roles.add(m[1])
      return { rows: [], rowCount: 0 }
    }
    if (/^ALTER ROLE /i.test(sql)) {
      return { rows: [], rowCount: 0 }
    }

    // schema_migrations
    if (/SELECT COUNT\(\*\)::int AS cnt FROM schema_migrations/i.test(sql)) {
      return { rows: [{ cnt: tables.schema_migrations.size }], rowCount: 1 }
    }
    if (/SELECT version FROM schema_migrations/i.test(sql)) {
      return {
        rows: [...tables.schema_migrations.keys()].map((version) => ({ version })),
        rowCount: tables.schema_migrations.size,
      }
    }
    if (/INSERT INTO schema_migrations \(version\) VALUES \(\$1\)/i.test(sql)) {
      tables.schema_migrations.set(params[0], new Date().toISOString())
      return { rows: [], rowCount: 1 }
    }

    // app_meta
    if (/SELECT value FROM app_meta WHERE key = 'catalog_checksum'/i.test(sql)) {
      const val = tables.app_meta.get('catalog_checksum')
      return val !== undefined ? { rows: [{ value: val }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/INSERT INTO app_meta \(key, value, updated_at\) VALUES \('catalog_checksum', \$1/i.test(sql)) {
      tables.app_meta.set('catalog_checksum', params[0])
      return { rows: [], rowCount: 1 }
    }

    // admin_accounts
    if (/SELECT 1 FROM admin_accounts WHERE id = 1/i.test(sql)) {
      const has = tables.admin_accounts.has(1)
      return { rows: has ? [{ '?column?': 1 }] : [], rowCount: has ? 1 : 0 }
    }
    if (/INSERT INTO admin_accounts .* ON CONFLICT \(id\) DO UPDATE/i.test(sql)) {
      tables.admin_accounts.set(1, { password_hash: params[0], password_salt: params[1] })
      return { rows: [], rowCount: 1 }
    }
    if (/INSERT INTO admin_accounts \(id, password_hash, password_salt/i.test(sql)) {
      if (tables.admin_accounts.has(1)) throw uniqueError('admin_accounts_pkey')
      tables.admin_accounts.set(1, { password_hash: params[0], password_salt: params[1] })
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT password_hash, password_salt FROM admin_accounts WHERE id = 1/i.test(sql)) {
      const row = tables.admin_accounts.get(1)
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/UPDATE admin_accounts SET password_hash = \$1, password_salt = \$2/i.test(sql)) {
      if (!tables.admin_accounts.has(1)) return { rows: [], rowCount: 0 }
      tables.admin_accounts.set(1, { password_hash: params[0], password_salt: params[1] })
      return { rows: [], rowCount: 1 }
    }

    // app_settings
    if (/INSERT INTO app_settings .* ON CONFLICT \(id\) DO NOTHING/i.test(sql)) {
      if (!tables.app_settings.has(1)) {
        tables.app_settings.set(1, {
          ai_config: JSON.parse(params[0]),
          token_stats: JSON.parse(params[1]),
          max_config: JSON.parse(params[2]),
        })
      }
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT ai_config, token_stats, max_config FROM app_settings WHERE id = 1/i.test(sql)) {
      const row = tables.app_settings.get(1)
      return row ? { rows: [structuredClone(row)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/UPDATE app_settings SET ai_config = \$1::jsonb, token_stats = \$2::jsonb, max_config = \$3::jsonb/i.test(sql)) {
      tables.app_settings.set(1, {
        ai_config: JSON.parse(params[0]),
        token_stats: JSON.parse(params[1]),
        max_config: JSON.parse(params[2]),
      })
      return { rows: [], rowCount: 1 }
    }

    // usage_logs
    if (/SELECT id, at, action, model.* FROM usage_logs ORDER BY at DESC LIMIT \$1/i.test(sql)) {
      const rows = tables.usage_logs.slice(0, Number(params[0] || 80))
      return { rows: structuredClone(rows), rowCount: rows.length }
    }
    if (/INSERT INTO usage_logs /i.test(sql)) {
      tables.usage_logs.unshift({
        id: params[0],
        at: params[1],
        action: params[2],
        model: params[3],
        prompt_tokens: params[4],
        completion_tokens: params[5],
        total_tokens: params[6],
        internal_spent: params[7],
        latency_ms: params[8],
        status: params[9],
        summary: params[10],
      })
      return { rows: [], rowCount: 1 }
    }
    if (/DELETE FROM usage_logs/i.test(sql)) {
      tables.usage_logs.length = 0
      return { rows: [], rowCount: 0 }
    }

    // users
    if (/INSERT INTO users \(id, username, password_hash, password_salt, auth_provider, display_name, profile, weight_history\)/i.test(sql)) {
      for (const u of tables.users.values()) {
        if (u.username && u.username === params[1]) throw uniqueError('users_username_key')
      }
      const user = {
        id: params[0],
        username: params[1],
        password_hash: params[2],
        password_salt: params[3],
        auth_provider: 'local',
        max_user_id_hash: null,
        display_name: params[4],
        profile: JSON.parse(params[5]),
        water_by_date: {},
        steps_by_date: {},
        weight_history: JSON.parse(params[6]),
        favorite_food_ids: [],
        recent_food_ids: [],
      }
      tables.users.set(user.id, user)
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT id, username, display_name, password_hash, password_salt FROM users WHERE username = \$1 AND auth_provider = 'local'/i.test(sql)) {
      const found = [...tables.users.values()].find((u) => u.username === params[0] && u.auth_provider === 'local')
      return found ? { rows: [structuredClone(found)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/INSERT INTO users \(id, auth_provider, max_user_id_hash, display_name, profile, weight_history\)/i.test(sql)) {
      const exists = [...tables.users.values()].find((u) => u.max_user_id_hash === params[1])
      if (!exists) {
        tables.users.set(params[0], {
          id: params[0],
          username: null,
          password_hash: null,
          password_salt: null,
          auth_provider: 'max',
          max_user_id_hash: params[1],
          display_name: params[2],
          profile: JSON.parse(params[3]),
          water_by_date: {},
          steps_by_date: {},
          weight_history: [],
          favorite_food_ids: [],
          recent_food_ids: [],
        })
      }
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT id, username, auth_provider, display_name, profile, water_by_date.* FROM users WHERE id = \$1/i.test(sql)) {
      const u = tables.users.get(params[0])
      return u ? { rows: [structuredClone(u)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/SELECT (profile|water_by_date|steps_by_date|favorite_food_ids|weight_history, profile|profile, recent_food_ids) FROM users WHERE id = \$1/i.test(sql)) {
      const u = tables.users.get(params[0])
      return u ? { rows: [structuredClone(u)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/UPDATE users SET profile = \$1::jsonb, recent_food_ids = \$2::jsonb.* WHERE id = \$3/i.test(sql)) {
      const u = tables.users.get(params[2])
      if (u) {
        u.profile = JSON.parse(params[0])
        u.recent_food_ids = JSON.parse(params[1])
      }
      return { rows: [], rowCount: u ? 1 : 0 }
    }
    if (/UPDATE users SET weight_history = \$1::jsonb, profile = \$2::jsonb.* WHERE id = \$3/i.test(sql)) {
      const u = tables.users.get(params[2])
      if (u) {
        u.weight_history = JSON.parse(params[0])
        u.profile = JSON.parse(params[1])
      }
      return { rows: [], rowCount: u ? 1 : 0 }
    }
    if (/UPDATE users SET (profile|water_by_date|steps_by_date|favorite_food_ids) = \$1::jsonb.* WHERE id = \$2/i.test(sql)) {
      const m = sql.match(/UPDATE users SET (\w+) = \$1::jsonb/i)
      const u = tables.users.get(params[1])
      if (u && m) u[m[1]] = JSON.parse(params[0])
      return { rows: [], rowCount: u ? 1 : 0 }
    }

    // diary_entries
    if (/SELECT \* FROM diary_entries WHERE user_id = \$1 ORDER BY created_at DESC/i.test(sql)) {
      const rows = [...tables.diary_entries.values()].filter((d) => d.user_id === params[0]).reverse()
      return { rows: structuredClone(rows), rowCount: rows.length }
    }
    if (/SELECT id FROM diary_entries WHERE user_id = \$1 AND id = ANY\(\$2::text\[\]\)/i.test(sql)) {
      const set = new Set(params[1])
      const rows = [...tables.diary_entries.values()].filter((d) => d.user_id === params[0] && set.has(d.id))
      return { rows: rows.map((r) => ({ id: r.id })), rowCount: rows.length }
    }
    if (/INSERT INTO diary_entries /i.test(sql)) {
      tables.diary_entries.set(params[0], {
        id: params[0],
        user_id: params[1],
        date: params[2],
        meal_type: params[3],
        time: params[4],
        name: params[5],
        category: params[6],
        icon_key: params[7],
        image_data_url: params[8],
        grams: params[9],
        kcal_per_100: params[10],
        protein_per_100: params[11],
        fat_per_100: params[12],
        carbs_per_100: params[13],
        fiber_per_100: params[14],
        kcal: params[15],
        protein: params[16],
        fat: params[17],
        carbs: params[18],
        fiber: params[19],
        source: params[20],
        confidence: params[21],
        note: params[22],
        food_id: params[23],
        created_at: params[24],
      })
      return { rows: [], rowCount: 1 }
    }
    if (/DELETE FROM diary_entries WHERE user_id = \$1 AND id = ANY\(\$2::text\[\]\)/i.test(sql)) {
      const set = new Set(params[1])
      for (const [id, d] of tables.diary_entries) {
        if (d.user_id === params[0] && set.has(id)) tables.diary_entries.delete(id)
      }
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT \* FROM diary_entries WHERE id = \$1 AND user_id = \$2/i.test(sql)) {
      const d = tables.diary_entries.get(params[0])
      return d && d.user_id === params[1] ? { rows: [structuredClone(d)], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/UPDATE diary_entries SET /i.test(sql)) {
      const d = tables.diary_entries.get(params[18])
      if (!d || d.user_id !== params[19]) return { rows: [], rowCount: 0 }
      Object.assign(d, {
        date: params[0],
        meal_type: params[1],
        time: params[2],
        name: params[3],
        category: params[4],
        icon_key: params[5],
        grams: params[6],
        kcal_per_100: params[7],
        protein_per_100: params[8],
        fat_per_100: params[9],
        carbs_per_100: params[10],
        fiber_per_100: params[11],
        kcal: params[12],
        protein: params[13],
        fat: params[14],
        carbs: params[15],
        fiber: params[16],
        note: params[17],
      })
      return { rows: [], rowCount: 1 }
    }
    if (/DELETE FROM diary_entries WHERE id = \$1 AND user_id = \$2/i.test(sql)) {
      const d = tables.diary_entries.get(params[0])
      if (d && d.user_id === params[1]) tables.diary_entries.delete(params[0])
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT \* FROM diary_entries WHERE user_id = \$1 AND date = \$2 AND meal_type = \$3/i.test(sql)) {
      const rows = [...tables.diary_entries.values()].filter(
        (d) => d.user_id === params[0] && d.date === params[1] && d.meal_type === params[2],
      )
      return { rows: structuredClone(rows), rowCount: rows.length }
    }
    if (/SELECT \* FROM diary_entries WHERE user_id = \$1 AND date = \$2 ORDER BY/i.test(sql)) {
      const rows = [...tables.diary_entries.values()].filter((d) => d.user_id === params[0] && d.date === params[1])
      return { rows: structuredClone(rows), rowCount: rows.length }
    }

    // foods
    if (/SELECT \* FROM foods WHERE owner_user_id IS NULL/i.test(sql)) {
      const rows = [...tables.foods.values()].filter((f) => f.owner_user_id === null)
      return { rows, rowCount: rows.length }
    }
    if (/SELECT \* FROM foods WHERE owner_user_id = \$1 ORDER BY created_at DESC/i.test(sql)) {
      const rows = [...tables.foods.values()].filter((f) => f.owner_user_id === params[0]).reverse()
      return { rows: structuredClone(rows), rowCount: rows.length }
    }
    if (/INSERT INTO foods .* ON CONFLICT \(id\) DO UPDATE/i.test(sql)) {
      const stride = 20
      for (let i = 0; i < params.length; i += stride) {
        const id = params[i]
        const prev = tables.foods.get(id)
        if (prev && !['builtin', 'catalog', 'reference'].includes(prev.source)) continue
        tables.foods.set(id, {
          id,
          owner_user_id: null,
          name: params[i + 1],
          name_norm: params[i + 2],
          search_norm: params[i + 3],
          category: params[i + 4],
          icon_key: params[i + 5],
          kcal_per_100: params[i + 6],
          protein_per_100: params[i + 7],
          fat_per_100: params[i + 8],
          carbs_per_100: params[i + 9],
          fiber_per_100: params[i + 10],
          default_grams: params[i + 11],
          portions: JSON.parse(params[i + 12]),
          synonyms: JSON.parse(params[i + 13]),
          image_url: params[i + 14],
          brand: params[i + 15],
          stores: JSON.parse(params[i + 16]),
          barcode: params[i + 17],
          source: params[i + 18],
          nutrition_reference: params[i + 19] ? JSON.parse(params[i + 19]) : null,
        })
      }
      return { rows: [], rowCount: Math.floor(params.length / stride) }
    }
    if (/INSERT INTO foods .* VALUES \(\$1, NULL,/i.test(sql)) {
      if (!tables.foods.has(params[0])) {
        tables.foods.set(params[0], {
          id: params[0],
          owner_user_id: null,
          name: params[1],
          name_norm: params[2],
          search_norm: params[3],
          category: params[4],
          icon_key: params[5],
          kcal_per_100: params[6],
          protein_per_100: params[7],
          fat_per_100: params[8],
          carbs_per_100: params[9],
          fiber_per_100: params[10],
          default_grams: params[11],
          portions: JSON.parse(params[12]),
          synonyms: JSON.parse(params[13]),
          image_url: params[14],
          brand: params[15],
          stores: JSON.parse(params[16]),
          barcode: params[17],
          source: params[18],
          nutrition_reference: null,
        })
      }
      return { rows: [], rowCount: 1 }
    }
    if (/INSERT INTO foods .* VALUES \(\$1, \$2,/i.test(sql)) {
      tables.foods.set(params[0], {
        id: params[0],
        owner_user_id: params[1],
        name: params[2],
        name_norm: params[3],
        search_norm: params[4],
        category: params[5],
        icon_key: params[6],
        kcal_per_100: params[7],
        protein_per_100: params[8],
        fat_per_100: params[9],
        carbs_per_100: params[10],
        fiber_per_100: params[11],
        default_grams: params[12],
        portions: JSON.parse(params[13]),
        synonyms: JSON.parse(params[14]),
        image_url: params[15],
        brand: params[16],
        stores: JSON.parse(params[17]),
        barcode: params[18],
        source: 'custom',
        nutrition_reference: null,
      })
      return { rows: [], rowCount: 1 }
    }
    if (/UPDATE foods SET brand = \$1, stores = \$2::jsonb, image_url = \$3 WHERE id = \$4/i.test(sql)) {
      const f = tables.foods.get(params[3])
      if (f && f.owner_user_id === null) {
        f.brand = params[0]
        f.stores = JSON.parse(params[1])
        f.image_url = params[2]
      }
      return { rows: [], rowCount: f ? 1 : 0 }
    }
    if (/DELETE FROM foods WHERE id = \$1 AND owner_user_id = \$2/i.test(sql)) {
      const f = tables.foods.get(params[0])
      if (f && f.owner_user_id === params[1]) tables.foods.delete(params[0])
      return { rows: [], rowCount: 1 }
    }

    // photo_analysis_cache
    if (/SELECT result FROM photo_analysis_cache WHERE fingerprint = \$1/i.test(sql)) {
      const row = tables.photo_analysis_cache.get(params[0])
      return row ? { rows: [{ result: structuredClone(row) }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (/INSERT INTO photo_analysis_cache/i.test(sql)) {
      tables.photo_analysis_cache.set(params[0], JSON.parse(params[1]))
      return { rows: [], rowCount: 1 }
    }

    // max_activity
    if (/DELETE FROM max_activity_receipts WHERE expires_at < \$1/i.test(sql)) {
      for (const [k, exp] of tables.max_activity_receipts) {
        if (exp < params[0]) tables.max_activity_receipts.delete(k)
      }
      return { rows: [], rowCount: 0 }
    }
    if (/INSERT INTO max_activity_receipts /i.test(sql)) {
      if (tables.max_activity_receipts.has(params[0])) return { rows: [], rowCount: 0 }
      tables.max_activity_receipts.set(params[0], params[1])
      return { rows: [{ event_id: params[0] }], rowCount: 1 }
    }
    if (/INSERT INTO max_activity_daily /i.test(sql)) {
      const key = `${params[0]}|${params[1]}|${params[2]}`
      const prev = tables.max_activity_daily.get(key)
      tables.max_activity_daily.set(key, {
        day_msk: params[0],
        user_id_hash: params[1],
        source: params[2],
        opens: (prev?.opens || 0) + 1,
      })
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT user_id_hash, source, opens FROM max_activity_daily/i.test(sql)) {
      const rows = [...tables.max_activity_daily.values()].filter(
        (r) => r.day_msk >= params[0] && r.day_msk <= params[1],
      )
      return { rows, rowCount: rows.length }
    }

    throw new Error(`Неподдерживаемый тестовый SQL: ${sql}`)
  }

  return {
    tables,
    async query(sql, params) {
      return executeQuery(sql, params)
    },
    async connect() {
      let releaseLock
      const prev = txLock
      txLock = new Promise((resolve) => {
        releaseLock = resolve
      })
      await prev

      let snapshot = null
      let released = false
      return {
        async query(sql, params) {
          if (/^BEGIN\b/i.test(sql.trim())) {
            snapshot = cloneState()
            return { rows: [], rowCount: 0 }
          }
          if (/^COMMIT\b/i.test(sql.trim())) {
            snapshot = null
            return { rows: [], rowCount: 0 }
          }
          if (/^ROLLBACK\b/i.test(sql.trim())) {
            if (snapshot) restoreState(snapshot)
            snapshot = null
            return { rows: [], rowCount: 0 }
          }
          return executeQuery(sql, params)
        },
        release() {
          if (!released) {
            released = true
            releaseLock()
          }
        },
      }
    },
    async end() {},
  }
}
