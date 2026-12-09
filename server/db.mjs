import crypto from 'node:crypto'
import { filterMealIdeas, resolveHealthProfile, sanitizeLabResults, updateLabHistory } from '../src/lib/healthLabs.ts'
import { createInitialSettingsPayload } from './migrate.mjs'
import { getPool, withTransaction } from './pg.mjs'
import { getFoodReference } from './food-references.mjs'
import { getSpeechServiceUrl } from './speech.mjs'
import { getVisionFallbackKey } from './positionapi.mjs'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function resolveSessionSecret() {
  const raw = (process.env.SESSION_SECRET || '').trim()
  const host = (process.env.HOST || '127.0.0.1').trim()
  const external = !LOCAL_HOSTS.has(host)
  const maxMode = process.env.DIETICA_MAX_MODE === '1'
  if ((external || maxMode) && raw.length < 32) {
    throw new Error('Для сетевого запуска или режима MAX задайте переменную SESSION_SECRET (от 32 символов)')
  }
  return crypto
    .createHash('sha256')
    .update(raw || 'dietica-local-dev-session-secret-only-for-127-0-0-1')
    .digest()
}

export function getSessionSecretKey() {
  return resolveSessionSecret()
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return { hash, salt }
}

export function verifyPassword(password, expectedHash, salt) {
  if (!expectedHash || !salt) return false
  const derived = crypto.scryptSync(String(password), salt, 64)
  const expected = Buffer.from(expectedHash, 'hex')
  if (derived.length !== expected.length) return false
  return crypto.timingSafeEqual(derived, expected)
}

export function createSessionToken(payload = { role: 'admin' }, ttlMs = 1000 * 60 * 60 * 24 * 7) {
  const data = { ...payload, exp: Date.now() + ttlMs }
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url')
  const sig = crypto.createHmac('sha256', getSessionSecretKey()).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null
  const [encoded, sig] = token.split('.')
  if (!encoded || !sig) return null
  const expectedSig = crypto.createHmac('sha256', getSessionSecretKey()).update(encoded).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expectedSig)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null
    return parsed
  } catch {
    return null
  }
}

export function getTodayIso() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function createDefaultProfile(name = 'Мой профиль') {
  return {
    name,
    gender: '',
    age: 0,
    heightCm: 0,
    weightKg: 0,
    targetWeightKg: 0,
    activity: 'sedentary',
    goal: 'maintain',
    pace: 'normal',
    waterGoalMl: 2400,
    mealSchedule: {
      breakfast: { start: '06:00', end: '10:00' },
      lunch: { start: '12:00', end: '15:00' },
      dinner: { start: '18:00', end: '23:59' },
    },
    manualTargets: null,
  }
}

export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return ''
  const trimmed = key.trim()
  if (trimmed.length <= 10) return '•'.repeat(trimmed.length)
  return `${trimmed.slice(0, 6)}••••••${trimmed.slice(-4)}`
}

export function sanitizePublicState(userState, settings) {
  const aiConfig = settings?.aiConfig || {}
  const tokenStats = settings?.tokenStats || {}
  const hasStoredKey = Boolean(aiConfig.apiKey && aiConfig.apiKey.trim().length > 0)
  const aiEnabled = aiConfig.aiEnabled !== false
  const hasSpeechService = Boolean(getSpeechServiceUrl())
  return {
    profile: userState.profile,
    diary: userState.diary,
    waterByDate: userState.waterByDate,
    stepsByDate: userState.stepsByDate,
    weightHistory: userState.weightHistory,
    customFoods: userState.customFoods,
    favoriteFoodIds: userState.favoriteFoodIds,
    recentFoodIds: userState.recentFoodIds,
    aiStatus: {
      configured: Boolean(aiEnabled && hasStoredKey),
      photoConfigured: Boolean(aiEnabled && (hasStoredKey || getVisionFallbackKey())),
      voiceConfigured: aiEnabled && (hasSpeechService || hasStoredKey),
      voiceAcceptsRecordedFormat: hasSpeechService,
      aiEnabled,
      hasStoredKey,
      autoLog: Boolean(aiConfig.autoLog),
      autoLogConfidence: Number(aiConfig.autoLogConfidence ?? 0.72),
      visionModel: aiConfig.visionModel,
      textModel: aiConfig.textModel,
      lastCheckStatus: tokenStats.lastCheckStatus,
      remainingTokens: tokenStats.remainingTokens,
      packageTotal: tokenStats.packageTotal,
    },
  }
}

export function sanitizeAdminSettings(settings, usageLogs = []) {
  const aiConfig = settings.aiConfig || {}
  const tokenStats = settings.tokenStats || {}
  return {
    aiConfig: {
      hasKey: Boolean(aiConfig.apiKey && aiConfig.apiKey.trim().length > 0),
      aiEnabled: aiConfig.aiEnabled !== false,
      maskedKey: maskApiKey(aiConfig.apiKey),
      baseUrl: aiConfig.baseUrl,
      checkUrl: aiConfig.checkUrl,
      balanceApiUrl: aiConfig.balanceApiUrl || '',
      visionModel: aiConfig.visionModel,
      textModel: aiConfig.textModel,
      autoLog: Boolean(aiConfig.autoLog),
      autoLogConfidence: Number(aiConfig.autoLogConfidence ?? 0.72),
      internalTokenMultiplier: Number(aiConfig.internalTokenMultiplier ?? 1),
    },
    tokenStats,
    usageLogs: usageLogs.slice(0, 80),
    isDefaultPassword: false,
  }
}

// --- Администратор ---

export async function isAdminInitialized() {
  const pool = await getPool()
  const res = await pool.query('SELECT 1 FROM admin_accounts WHERE id = 1')
  return res.rowCount > 0
}

export async function setupFirstAdmin(password) {
  const { hash, salt } = hashPassword(password)
  return withTransaction(async (client) => {
    try {
      await client.query(
        `INSERT INTO admin_accounts (id, password_hash, password_salt, created_at, updated_at)
         VALUES (1, $1, $2, NOW(), NOW())`,
        [hash, salt],
      )
      return true
    } catch (err) {
      if (err?.code === '23505') {
        const conflict = new Error('Первый администратор уже создан. Повторная настройка запрещена.')
        conflict.statusCode = 409
        throw conflict
      }
      throw err
    }
  })
}

export async function verifyAdminCredentials(password) {
  const pool = await getPool()
  const res = await pool.query('SELECT password_hash, password_salt FROM admin_accounts WHERE id = 1')
  if (res.rowCount === 0) return { initialized: false, ok: false }
  const row = res.rows[0]
  return { initialized: true, ok: verifyPassword(password, row.password_hash, row.password_salt) }
}

export async function changeAdminPassword(newPassword) {
  const pool = await getPool()
  const { hash, salt } = hashPassword(newPassword)
  const res = await pool.query(
    'UPDATE admin_accounts SET password_hash = $1, password_salt = $2, updated_at = NOW() WHERE id = 1',
    [hash, salt],
  )
  if (res.rowCount === 0) {
    throw new Error('Администратор не настроен')
  }
}

// --- Глобальные настройки ИИ и MAX ---

export async function loadAppSettings() {
  const pool = await getPool()
  const defaults = createInitialSettingsPayload()
  const res = await pool.query('SELECT ai_config, token_stats, max_config FROM app_settings WHERE id = 1')
  if (res.rowCount === 0) return defaults
  const row = res.rows[0]
  return {
    aiConfig: { ...defaults.aiConfig, ...(row.ai_config || {}) },
    tokenStats: { ...defaults.tokenStats, ...(row.token_stats || {}) },
    maxConfig: { ...(row.max_config || {}) },
  }
}

export async function loadUsageLogs(limit = 80) {
  const pool = await getPool()
  const res = await pool.query(
    `SELECT id, at, action, model, prompt_tokens, completion_tokens, total_tokens, internal_spent, latency_ms, status, summary
     FROM usage_logs ORDER BY at DESC LIMIT $1`,
    [limit],
  )
  return res.rows.map((r) => ({
    id: r.id,
    at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
    action: r.action,
    model: r.model,
    promptTokens: Number(r.prompt_tokens || 0),
    completionTokens: Number(r.completion_tokens || 0),
    totalTokens: Number(r.total_tokens || 0),
    internalSpent: Number(r.internal_spent || 0),
    latencyMs: Number(r.latency_ms || 0),
    status: r.status,
    summary: r.summary || '',
  }))
}

export async function saveAppSettingsMutate(mutatorFn) {
  return withTransaction(async (client) => {
    const defaults = createInitialSettingsPayload()
    await client.query(
      `INSERT INTO app_settings (id, ai_config, token_stats, max_config)
       VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(defaults.aiConfig), JSON.stringify(defaults.tokenStats), JSON.stringify(defaults.maxConfig)],
    )
    const res = await client.query('SELECT ai_config, token_stats, max_config FROM app_settings WHERE id = 1 FOR UPDATE')
    const row = res.rows[0]
    const current = {
      aiConfig: { ...defaults.aiConfig, ...(row.ai_config || {}) },
      tokenStats: { ...defaults.tokenStats, ...(row.token_stats || {}) },
      maxConfig: { ...(row.max_config || {}) },
    }
    const next = await mutatorFn(current, client)
    await client.query(
      `UPDATE app_settings
       SET ai_config = $1::jsonb, token_stats = $2::jsonb, max_config = $3::jsonb, updated_at = NOW()
       WHERE id = 1`,
      [JSON.stringify(next.aiConfig), JSON.stringify(next.tokenStats), JSON.stringify(next.maxConfig || {})],
    )
    return next
  })
}

export async function insertUsageLog(entry, clientOrPool) {
  const target = clientOrPool || (await getPool())
  await target.query(
    `INSERT INTO usage_logs (id, at, action, model, prompt_tokens, completion_tokens, total_tokens, internal_spent, latency_ms, status, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      entry.id,
      entry.at,
      entry.action,
      entry.model,
      entry.promptTokens,
      entry.completionTokens,
      entry.totalTokens,
      entry.internalSpent,
      entry.latencyMs,
      entry.status,
      entry.summary,
    ],
  )
}

export async function clearUsageLogs() {
  const pool = await getPool()
  await pool.query('DELETE FROM usage_logs')
}

// --- Пользователи (веб-аккаунты и MAX) ---

export function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase()
}

export async function registerWebUser(usernameRaw, password, displayNameRaw) {
  const username = normalizeUsername(usernameRaw)
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    const err = new Error('Логин должен содержать от 3 до 32 символов (латиница, цифры, точка, дефис или _)')
    err.statusCode = 400
    throw err
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    const err = new Error('Пароль должен содержать от 8 символов')
    err.statusCode = 400
    throw err
  }
  const displayName = String(displayNameRaw || username).trim().slice(0, 80) || 'Мой профиль'
  const { hash, salt } = hashPassword(password)
  const id = `usr_${crypto.randomUUID()}`
  const profile = createDefaultProfile(displayName)
  const weightHistory = []

  const pool = await getPool()
  try {
    await pool.query(
      `INSERT INTO users (id, username, password_hash, password_salt, auth_provider, display_name, profile, weight_history)
       VALUES ($1, $2, $3, $4, 'local', $5, $6::jsonb, $7::jsonb)`,
      [id, username, hash, salt, displayName, JSON.stringify(profile), JSON.stringify(weightHistory)],
    )
    return { id, username, displayName }
  } catch (err) {
    if (err?.code === '23505') {
      const conflict = new Error('Пользователь с таким логином уже существует')
      conflict.statusCode = 409
      throw conflict
    }
    throw err
  }
}

export async function authenticateWebUser(usernameRaw, password) {
  const username = normalizeUsername(usernameRaw)
  if (!username || typeof password !== 'string') return null
  const pool = await getPool()
  const res = await pool.query(
    `SELECT id, username, display_name, password_hash, password_salt
     FROM users WHERE username = $1 AND auth_provider = 'local'`,
    [username],
  )
  if (res.rowCount === 0) return null
  const row = res.rows[0]
  if (!verifyPassword(password, row.password_hash, row.password_salt)) return null
  return { id: row.id, username: row.username, displayName: row.display_name }
}

export async function ensureMaxUser(maxUserIdHash, name) {
  if (!/^[a-f0-9]{64}$/.test(maxUserIdHash)) throw new Error('Некорректный идентификатор MAX')
  const id = `max_${maxUserIdHash.slice(0, 32)}`
  const displayName = String(name || 'Мой профиль').trim().slice(0, 80) || 'Мой профиль'
  const profile = createDefaultProfile(displayName)
  const pool = await getPool()
  await pool.query(
    `INSERT INTO users (id, auth_provider, max_user_id_hash, display_name, profile, weight_history)
     VALUES ($1, 'max', $2, $3, $4::jsonb, '[]'::jsonb)
     ON CONFLICT (max_user_id_hash) DO NOTHING`,
    [id, maxUserIdHash, displayName, JSON.stringify(profile)],
  )
  return id
}

function mapDiaryRow(row) {
  return {
    id: row.id,
    date: row.date,
    mealType: row.meal_type,
    time: row.time,
    name: row.name,
    category: row.category,
    iconKey: row.icon_key,
    imageDataUrl: row.image_data_url || null,
    grams: Number(row.grams),
    kcalPer100: Number(row.kcal_per_100),
    proteinPer100: Number(row.protein_per_100),
    fatPer100: Number(row.fat_per_100),
    carbsPer100: Number(row.carbs_per_100),
    fiberPer100: Number(row.fiber_per_100),
    kcal: Number(row.kcal),
    protein: Number(row.protein),
    fat: Number(row.fat),
    carbs: Number(row.carbs),
    fiber: Number(row.fiber),
    source: row.source,
    confidence: Number(row.confidence ?? 1),
    note: row.note || '',
    foodId: row.food_id || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }
}

export function mapFoodRow(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    iconKey: row.icon_key,
    kcalPer100: Number(row.kcal_per_100),
    proteinPer100: Number(row.protein_per_100),
    fatPer100: Number(row.fat_per_100),
    carbsPer100: Number(row.carbs_per_100),
    fiberPer100: Number(row.fiber_per_100),
    defaultGrams: Number(row.default_grams || 100),
    portions: Array.isArray(row.portions) ? row.portions : [{ label: '100 г', grams: 100 }],
    synonyms: Array.isArray(row.synonyms) && row.synonyms.length ? row.synonyms : undefined,
    isCustom: Boolean(row.owner_user_id),
    imageUrl: row.image_url || undefined,
    brand: row.brand || undefined,
    stores: Array.isArray(row.stores) && row.stores.length ? row.stores : undefined,
    barcode: row.barcode || undefined,
    source: row.source,
    nutritionReference: row.nutrition_reference || undefined,
  }
}

export async function loadUserState(userId) {
  const pool = await getPool()
  const userRes = await pool.query(
    `SELECT id, username, auth_provider, display_name, profile, water_by_date, steps_by_date,
            weight_history, favorite_food_ids, recent_food_ids
     FROM users WHERE id = $1`,
    [userId],
  )
  if (userRes.rowCount === 0) return null
  const u = userRes.rows[0]
  const defaults = createDefaultProfile(u.display_name || 'Мой профиль')
  const profile = { ...defaults, ...(u.profile || {}) }

  const [diaryRes, foodsRes] = await Promise.all([
    pool.query('SELECT * FROM diary_entries WHERE user_id = $1 ORDER BY created_at DESC', [userId]),
    pool.query('SELECT * FROM foods WHERE owner_user_id = $1 ORDER BY created_at DESC', [userId]),
  ])

  const savedRefIds = Array.isArray(profile.savedReferenceIds) ? profile.savedReferenceIds : []
  const refFoods = savedRefIds
    .map((refId) => getFoodReference(refId))
    .filter(Boolean)
    .map((ref) => ({ ...ref, isCustom: true }))

  const customFoods = [...foodsRes.rows.map(mapFoodRow), ...refFoods]

  return {
    userId: u.id,
    username: u.username || null,
    authProvider: u.auth_provider,
    profile,
    diary: diaryRes.rows.map(mapDiaryRow),
    waterByDate: u.water_by_date || {},
    stepsByDate: u.steps_by_date || {},
    weightHistory: Array.isArray(u.weight_history) ? u.weight_history : [],
    customFoods,
    favoriteFoodIds: Array.isArray(u.favorite_food_ids) ? u.favorite_food_ids : [],
    recentFoodIds: Array.isArray(u.recent_food_ids) ? u.recent_food_ids : [],
  }
}

export async function updateUserProfile(userId, body) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT weight_history, profile FROM users WHERE id = $1 FOR UPDATE', [userId])
    if (res.rowCount === 0) throw new Error('Пользователь не найден')
    const current = { ...createDefaultProfile(), ...(res.rows[0].profile || {}) }
    const { labResults, labHistory: _ignored, savedReferenceIds: _ignoredRefs, ...profilePatch } = body
    if (profilePatch.useLabResults !== undefined) {
      profilePatch.useLabResults = Boolean(profilePatch.useLabResults)
    }
    const nextProfile = { ...current, ...profilePatch }
    for (const [field, min, max] of [
      ['age', 14, 120], ['heightCm', 100, 250], ['weightKg', 30, 350], ['targetWeightKg', 30, 350],
    ]) {
      if (!Object.hasOwn(profilePatch, field)) continue
      const value = profilePatch[field]
      if (value !== 0 && (!Number.isFinite(value) || value < min || value > max)) {
        throw Object.assign(new Error('Проверьте возраст, рост и вес в профиле'), { statusCode: 400 })
      }
    }
    if (labResults !== undefined) {
      const sanitized = sanitizeLabResults(labResults)
      if (sanitized.sampleDate && sanitized.sampleDate > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) {
        const err = new Error('Дата анализа не может быть в будущем')
        err.statusCode = 400
        throw err
      }
      Object.assign(nextProfile, updateLabHistory(nextProfile.labHistory || [], sanitized))
    }
    let weightHistory = res.rows[0].weight_history || []
    if (weightHistory.length === 0 && profilePatch.weightKg > 0) {
      weightHistory = [{ date: getTodayIso(), weightKg: profilePatch.weightKg }]
      await client.query('UPDATE users SET weight_history = $1::jsonb, profile = $2::jsonb, updated_at = NOW() WHERE id = $3', [
        JSON.stringify(weightHistory), JSON.stringify(nextProfile), userId,
      ])
    } else {
      await client.query('UPDATE users SET profile = $1::jsonb, updated_at = NOW() WHERE id = $2', [
        JSON.stringify(nextProfile), userId,
      ])
    }
    return { profile: nextProfile, weightHistory }
  })
}

export async function addUserDiaryItems(userId, rawItems, replaceIds, computeNutrition) {
  return withTransaction(async (client) => {
    const userRes = await client.query(
      'SELECT profile, recent_food_ids FROM users WHERE id = $1 FOR UPDATE',
      [userId],
    )
    if (userRes.rowCount === 0) throw new Error('Пользователь не найден')
    const profile = { ...createDefaultProfile(), ...(userRes.rows[0].profile || {}) }
    let recentFoodIds = Array.isArray(userRes.rows[0].recent_food_ids) ? userRes.rows[0].recent_food_ids : []
    const savedRefIds = new Set(Array.isArray(profile.savedReferenceIds) ? profile.savedReferenceIds : [])

    const replaceSet = new Set(Array.isArray(replaceIds) ? replaceIds.map(String) : [])
    if (replaceSet.size > 0) {
      const checkRes = await client.query(
        'SELECT id FROM diary_entries WHERE user_id = $1 AND id = ANY($2::text[])',
        [userId, [...replaceSet]],
      )
      if (checkRes.rowCount !== replaceSet.size || rawItems.some((item) => !item?.name)) {
        const conflict = new Error('Исходные записи изменились. Обновите дневник перед повторным сохранением.')
        conflict.statusCode = 409
        throw conflict
      }
    }

    const created = []
    const addedFoods = []

    for (const rawItem of rawItems) {
      if (!rawItem || !rawItem.name) continue
      const reference = getFoodReference(rawItem.foodId)
      const calc = computeNutrition(rawItem, reference)
      if (reference && !savedRefIds.has(reference.id)) {
        savedRefIds.add(reference.id)
        addedFoods.push({ ...reference, isCustom: true })
      }
      const now = new Date()
      const time =
        rawItem.time ||
        `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      const entry = {
        id: `entry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        date: rawItem.date || now.toISOString().slice(0, 10),
        mealType: rawItem.mealType || 'snack',
        time,
        name: reference?.name || String(rawItem.name),
        category: reference?.category || String(rawItem.category || 'Готовые блюда'),
        iconKey: reference?.iconKey || String(rawItem.iconKey || 'dish'),
        imageDataUrl: rawItem.imageDataUrl || null,
        source: rawItem.source || 'database',
        confidence: typeof rawItem.confidence === 'number' ? rawItem.confidence : 1,
        note: String(rawItem.note || ''),
        foodId: rawItem.foodId || null,
        createdAt: now.toISOString(),
        ...calc,
      }
      await client.query(
        `INSERT INTO diary_entries (
          id, user_id, date, meal_type, time, name, category, icon_key, image_data_url,
          grams, kcal_per_100, protein_per_100, fat_per_100, carbs_per_100, fiber_per_100,
          kcal, protein, fat, carbs, fiber, source, confidence, note, food_id, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21, $22, $23, $24, $25
        )`,
        [
          entry.id,
          userId,
          entry.date,
          entry.mealType,
          entry.time,
          entry.name,
          entry.category,
          entry.iconKey,
          entry.imageDataUrl,
          entry.grams,
          entry.kcalPer100,
          entry.proteinPer100,
          entry.fatPer100,
          entry.carbsPer100,
          entry.fiberPer100,
          entry.kcal,
          entry.protein,
          entry.fat,
          entry.carbs,
          entry.fiber,
          entry.source,
          entry.confidence,
          entry.note,
          entry.foodId,
          entry.createdAt,
        ],
      )
      created.push(entry)
      if (entry.foodId) {
        recentFoodIds = [entry.foodId, ...recentFoodIds.filter((id) => id !== entry.foodId)].slice(0, 25)
      }
    }

    if (!created.length) {
      const bad = new Error('Добавьте хотя бы одно блюдо')
      bad.statusCode = 400
      throw bad
    }

    if (replaceSet.size > 0) {
      await client.query('DELETE FROM diary_entries WHERE user_id = $1 AND id = ANY($2::text[])', [
        userId,
        [...replaceSet],
      ])
    }

    profile.savedReferenceIds = [...savedRefIds]
    await client.query(
      'UPDATE users SET profile = $1::jsonb, recent_food_ids = $2::jsonb, updated_at = NOW() WHERE id = $3',
      [JSON.stringify(profile), JSON.stringify(recentFoodIds), userId],
    )

    return { created, recentFoodIds, addedFoods }
  })
}

export async function updateUserDiaryEntry(userId, entryId, patch, computeNutrition) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT * FROM diary_entries WHERE id = $1 AND user_id = $2 FOR UPDATE', [
      entryId,
      userId,
    ])
    if (res.rowCount === 0) return null
    const prev = mapDiaryRow(res.rows[0])
    const merged = { ...prev, ...patch }
    const calc = computeNutrition(merged, getFoodReference(merged.foodId))
    const next = { ...merged, ...calc }
    await client.query(
      `UPDATE diary_entries SET
        date = $1, meal_type = $2, time = $3, name = $4, category = $5, icon_key = $6,
        grams = $7, kcal_per_100 = $8, protein_per_100 = $9, fat_per_100 = $10, carbs_per_100 = $11, fiber_per_100 = $12,
        kcal = $13, protein = $14, fat = $15, carbs = $16, fiber = $17, note = $18
       WHERE id = $19 AND user_id = $20`,
      [
        next.date,
        next.mealType,
        next.time,
        next.name,
        next.category,
        next.iconKey,
        next.grams,
        next.kcalPer100,
        next.proteinPer100,
        next.fatPer100,
        next.carbsPer100,
        next.fiberPer100,
        next.kcal,
        next.protein,
        next.fat,
        next.carbs,
        next.fiber,
        next.note || '',
        entryId,
        userId,
      ],
    )
    return next
  })
}

export async function deleteUserDiaryEntry(userId, entryId) {
  const pool = await getPool()
  await pool.query('DELETE FROM diary_entries WHERE id = $1 AND user_id = $2', [entryId, userId])
}

export async function copyUserDiaryMeal(userId, fromDate, toDate, mealType) {
  return withTransaction(async (client) => {
    const res = mealType
      ? await client.query(
          'SELECT * FROM diary_entries WHERE user_id = $1 AND date = $2 AND meal_type = $3 ORDER BY created_at DESC',
          [userId, fromDate, mealType],
        )
      : await client.query('SELECT * FROM diary_entries WHERE user_id = $1 AND date = $2 ORDER BY created_at DESC', [
          userId,
          fromDate,
        ])
    const copied = []
    for (const row of res.rows) {
      const item = mapDiaryRow(row)
      const next = {
        ...item,
        id: `entry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        date: toDate,
        createdAt: new Date().toISOString(),
      }
      await client.query(
        `INSERT INTO diary_entries (
          id, user_id, date, meal_type, time, name, category, icon_key, image_data_url,
          grams, kcal_per_100, protein_per_100, fat_per_100, carbs_per_100, fiber_per_100,
          kcal, protein, fat, carbs, fiber, source, confidence, note, food_id, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21, $22, $23, $24, $25
        )`,
        [
          next.id,
          userId,
          next.date,
          next.mealType,
          next.time,
          next.name,
          next.category,
          next.iconKey,
          next.imageDataUrl,
          next.grams,
          next.kcalPer100,
          next.proteinPer100,
          next.fatPer100,
          next.carbsPer100,
          next.fiberPer100,
          next.kcal,
          next.protein,
          next.fat,
          next.carbs,
          next.fiber,
          next.source,
          next.confidence,
          next.note,
          next.foodId,
          next.createdAt,
        ],
      )
      copied.push(next)
    }
    return copied
  })
}

export async function setUserWater(userId, date, ml) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT water_by_date FROM users WHERE id = $1 FOR UPDATE', [userId])
    const waterByDate = { ...(res.rows[0]?.water_by_date || {}), [date]: ml }
    await client.query('UPDATE users SET water_by_date = $1::jsonb, updated_at = NOW() WHERE id = $2', [
      JSON.stringify(waterByDate),
      userId,
    ])
    return waterByDate
  })
}

export async function setUserSteps(userId, date, steps, burnedKcal, extras = {}) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT steps_by_date FROM users WHERE id = $1 FOR UPDATE', [userId])
    const prevDay = res.rows[0]?.steps_by_date?.[date] || {}
    const runKm = extras.runKm !== undefined ? extras.runKm : Number(prevDay.runKm || 0)
    const workoutMin = extras.workoutMin !== undefined ? extras.workoutMin : Number(prevDay.workoutMin || 0)
    const entry = {
      steps,
      burnedKcal,
      ...(runKm > 0 ? { runKm } : {}),
      ...(workoutMin > 0 ? { workoutMin } : {}),
    }
    const stepsByDate = { ...(res.rows[0]?.steps_by_date || {}), [date]: entry }
    await client.query('UPDATE users SET steps_by_date = $1::jsonb, updated_at = NOW() WHERE id = $2', [
      JSON.stringify(stepsByDate),
      userId,
    ])
    return stepsByDate
  })
}

export async function addUserWeight(userId, date, weightKg) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT weight_history, profile FROM users WHERE id = $1 FOR UPDATE', [userId])
    const history = Array.isArray(res.rows[0]?.weight_history) ? res.rows[0].weight_history : []
    const profile = { ...createDefaultProfile(), ...(res.rows[0]?.profile || {}) }
    if (weightKg > 20 && weightKg < 400) {
      const now = new Date()
      const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
      const sameDayPoints = history.filter((w) => w.date === date)
      const lastSameDay = sameDayPoints[sameDayPoints.length - 1]
      const otherDays = history.filter((w) => w.date !== date)
      const nextSameDay =
        lastSameDay && lastSameDay.weightKg === weightKg
          ? sameDayPoints
          : [...sameDayPoints.slice(-9), { date, weightKg, time }]
      const nextHistory = [...otherDays, ...nextSameDay].sort((a, b) => a.date.localeCompare(b.date))
      profile.weightKg = weightKg
      await client.query(
        'UPDATE users SET weight_history = $1::jsonb, profile = $2::jsonb, updated_at = NOW() WHERE id = $3',
        [JSON.stringify(nextHistory), JSON.stringify(profile), userId],
      )
      return { weightHistory: nextHistory, profile }
    }
    return { weightHistory: history, profile }
  })
}

export async function toggleUserFavorite(userId, foodId) {
  return withTransaction(async (client) => {
    const res = await client.query('SELECT favorite_food_ids FROM users WHERE id = $1 FOR UPDATE', [userId])
    const current = Array.isArray(res.rows[0]?.favorite_food_ids) ? res.rows[0].favorite_food_ids : []
    const next = current.includes(foodId) ? current.filter((id) => id !== foodId) : [foodId, ...current]
    await client.query('UPDATE users SET favorite_food_ids = $1::jsonb, updated_at = NOW() WHERE id = $2', [
      JSON.stringify(next),
      userId,
    ])
    return next
  })
}

export async function createUserCustomFood(userId, food) {
  const pool = await getPool()
  const norm = `${food.name} ${food.brand || ''} ${(food.stores || []).join(' ')} ${food.barcode || ''}`
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
  await pool.query(
    `INSERT INTO foods (
      id, owner_user_id, name, name_norm, search_norm, category, icon_key,
      kcal_per_100, protein_per_100, fat_per_100, carbs_per_100, fiber_per_100,
      default_grams, portions, synonyms, image_url, brand, stores, barcode, source
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17, $18::jsonb, $19, $20)`,
    [
      food.id,
      userId,
      food.name,
      norm,
      norm,
      food.category,
      food.iconKey,
      food.kcalPer100,
      food.proteinPer100,
      food.fatPer100,
      food.carbsPer100,
      food.fiberPer100,
      food.defaultGrams,
      JSON.stringify(food.portions || []),
      JSON.stringify(food.synonyms || []),
      food.imageUrl || null,
      food.brand || null,
      JSON.stringify(food.stores || []),
      food.barcode || null,
      food.source === 'pending' ? 'pending' : 'custom',
    ],
  )
  const listRes = await pool.query('SELECT * FROM foods WHERE owner_user_id = $1 ORDER BY created_at DESC', [userId])
  return listRes.rows.map(mapFoodRow)
}

export async function deleteUserCustomFood(userId, foodId) {
  return withTransaction(async (client) => {
    await client.query('DELETE FROM foods WHERE id = $1 AND owner_user_id = $2', [foodId, userId])
    const res = await client.query('SELECT favorite_food_ids FROM users WHERE id = $1 FOR UPDATE', [userId])
    const favs = (Array.isArray(res.rows[0]?.favorite_food_ids) ? res.rows[0].favorite_food_ids : []).filter(
      (id) => id !== foodId,
    )
    await client.query('UPDATE users SET favorite_food_ids = $1::jsonb, updated_at = NOW() WHERE id = $2', [
      JSON.stringify(favs),
      userId,
    ])
    const listRes = await client.query('SELECT * FROM foods WHERE owner_user_id = $1 ORDER BY created_at DESC', [userId])
    return listRes.rows.map(mapFoodRow)
  })
}

function mapAiFoodJobRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    mode: row.mode || 'camera',
    queryText: row.query_text || '',
    imageBase64: row.image_base64 || null,
    mealHint: row.meal_hint || null,
    result: row.result || null,
    errorMessage: row.error_message || null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }
}

export async function createAiFoodJob({ id, userId, status = 'queued', mode = 'camera', queryText = '', imageBase64 = null, mealHint = null }) {
  return withTransaction(async (client) => {
    await client.query('DELETE FROM ai_food_jobs WHERE user_id = $1', [userId])
    const res = await client.query(
      `INSERT INTO ai_food_jobs (id, user_id, status, mode, query_text, image_base64, meal_hint)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [id, userId, status, mode, queryText, imageBase64, mealHint],
    )
    return mapAiFoodJobRow(res.rows[0])
  })
}

export async function updateAiFoodJob(id, { status, result = null, errorMessage = null }) {
  const pool = await getPool()
  const res = await pool.query(
    `UPDATE ai_food_jobs SET status = $1, result = $2::jsonb, error_message = $3, updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [status, result ? JSON.stringify(result) : null, errorMessage, id],
  )
  return res.rowCount > 0 ? mapAiFoodJobRow(res.rows[0]) : null
}

export async function getLatestAiFoodJob(userId) {
  const pool = await getPool()
  const res = await pool.query(
    'SELECT * FROM ai_food_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [userId],
  )
  return res.rowCount > 0 ? mapAiFoodJobRow(res.rows[0]) : null
}

export async function getAiFoodJobById(userId, id) {
  const pool = await getPool()
  const res = await pool.query(
    'SELECT * FROM ai_food_jobs WHERE user_id = $1 AND id = $2',
    [userId, id],
  )
  return res.rowCount > 0 ? mapAiFoodJobRow(res.rows[0]) : null
}

export async function deleteAiFoodJob(userId, id) {
  const pool = await getPool()
  if (id) {
    await pool.query('DELETE FROM ai_food_jobs WHERE user_id = $1 AND id = $2', [userId, id])
  } else {
    await pool.query('DELETE FROM ai_food_jobs WHERE user_id = $1', [userId])
  }
}

export { filterMealIdeas, resolveHealthProfile }
