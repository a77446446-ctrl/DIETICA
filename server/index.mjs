import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, timingSafeEqual } from 'node:crypto'
import { isLabDate } from '../src/lib/healthLabs.ts'
import {
  ROOT_DIR,
  buildDatabaseUrlFromEnv,
  checkDatabaseReady,
  setTestPool,
} from './pg.mjs'
import { runMigrations } from './migrate.mjs'
import { createInMemorySqlPool } from './local-dev-pg.mjs'
import {
  addUserDiaryItems,
  addUserWeight,
  authenticateWebUser,
  changeAdminPassword,
  clearUsageLogs,
  copyUserDiaryMeal,
  createAiFoodJob,
  createSessionToken,
  createUserCustomFood,
  deleteAiFoodJob,
  deleteUserCustomFood,
  deleteUserDiaryEntry,
  ensureMaxUser,
  filterMealIdeas,
  getAiFoodJobById,
  getLatestAiFoodJob,
  insertUsageLog,
  isAdminInitialized,
  loadAppSettings,
  loadUsageLogs,
  loadUserState,
  registerWebUser,
  resolveHealthProfile,
  sanitizeAdminSettings,
  sanitizePublicState,
  saveAppSettingsMutate,
  setUserSteps,
  setUserWater,
  setupFirstAdmin,
  toggleUserFavorite,
  updateAiFoodJob,
  updateUserDiaryEntry,
  updateUserProfile,
  verifyAdminCredentials,
  verifySessionToken,
} from './db.mjs'
import {
  checkPositionApiKey,
  analyzeFoodWithPositionApi,
  generateRecommendationsWithPositionApi,
  applyTokenUsageToStats,
  getAiQueuePosition,
  getAiQueueStatus,
  getVisionFallbackKey,
  pickPreferredModel,
  readFoodLabelWithPositionApi,
  transcribeAudioWithPositionApi,
} from './positionapi.mjs'
import {
  findCatalogHintsForPrompt,
  getCatalogCounts,
  getFoodsByIds,
  getPhotoAnalysisCache,
  groundAnalyzeResultWithCatalog,
  lookupBarcodeWithCache,
  getVerifiedNonFood,
  listPendingFoods,
  matchTextWithFoodReferences,
  matchTextWithFullCatalog,
  moderateFood,
  savePhotoAnalysisCache,
  searchCatalog,
  validateFoodForPublication,
} from './catalog.mjs'
import { getFoodReference } from './food-references.mjs'
import { getSpeechServiceUrl, transcribeWithWhisper } from './speech.mjs'
import {
  adminMaxConfig,
  inspectMaxBot,
  maxMode,
  maxStats,
  publicMaxConfig,
  readMaxToken,
  recordMaxOpen,
  sealMaxToken,
  validateMaxLaunch,
} from './max.mjs'

const PORT = Number(process.env.PORT || 3001)
const HOST = process.env.HOST || '127.0.0.1'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const external = !LOCAL_HOSTS.has(HOST)
const secureCookies = process.env.COOKIE_SECURE === 'true' || (external && process.env.COOKIE_SECURE !== 'false')
const appPassword = (process.env.KALORIUM_APP_PASSWORD || '').trim()

let localDevPool = null
let localDevDefaultUserId = null

function getLocalDevUserId(req) {
  if (!localDevDefaultUserId || maxMode) return null
  const cookies = parseCookies(req)
  if (cookies.dietica_local_logged_out === '1') return null
  return localDevDefaultUserId
}

export async function enableLocalDevStorageIfNeeded({
  dataDir = path.join(ROOT_DIR, 'data'),
  persistPath = path.join(ROOT_DIR, 'data', 'local-pg-state.json'),
} = {}) {
  if (external || maxMode || buildDatabaseUrlFromEnv({ migrator: false }) || (process.env.SETUP_TOKEN || '').trim()) {
    return false
  }
  const pool = createInMemorySqlPool({ persistPath })
  setTestPool(pool)
  await runMigrations(pool, { appPassword })
  pool.importLegacyData(dataDir)
  pool.flushPersistSync()
  localDevPool = pool
  localDevDefaultUserId = pool.tables.users.has('local_dev_user') ? 'local_dev_user' : null
  console.log('Локальный режим без PostgreSQL: данные сохраняются в data/local-pg-state.json')
  return true
}

export function validateStartupEnv() {
  const missing = []
  if ((external || maxMode) && (process.env.SESSION_SECRET || '').trim().length < 32) {
    missing.push('SESSION_SECRET (от 32 символов)')
  }
  if (external && (process.env.SETUP_TOKEN || '').trim().length < 24) {
    missing.push('SETUP_TOKEN (от 24 символов)')
  }
  if (external && !buildDatabaseUrlFromEnv({ migrator: false })) {
    missing.push('DATABASE_URL (или POSTGRES_HOST и POSTGRES_APP_PASSWORD)')
  }
  if (appPassword && appPassword.length < 16) {
    missing.push('KALORIUM_APP_PASSWORD (должен быть от 16 символов, если задан)')
  }
  if (missing.length > 0) {
    throw new Error(`Не заданы обязательные настройки запуска: ${missing.join(', ')}`)
  }
}

const accessHash = appPassword && appPassword.length >= 16
  ? createHash('sha256').update(`kalorium:${appPassword}`).digest()
  : null

const DIST_DIR = path.join(ROOT_DIR, 'dist')
const MAX_BODY_BYTES = 12 * 1024 * 1024

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
}

// Ограничитель частоты попыток (rate limiter) в памяти для защиты эндпоинтов входа и настройки
const rateBuckets = new Map()
function checkRateLimit(bucketKey, maxAttempts, windowMs = 15 * 60 * 1000) {
  const now = Date.now()
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (v.resetAt <= now) rateBuckets.delete(k)
    }
  }
  let record = rateBuckets.get(bucketKey)
  if (!record || record.resetAt <= now) {
    record = { count: 0, resetAt: now + windowMs }
    rateBuckets.set(bucketKey, record)
  }
  record.count += 1
  return record.count <= maxAttempts
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for']
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim()
  }
  return req.socket?.remoteAddress || '127.0.0.1'
}

function isSameOriginMutation(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  const host = req.headers.host
  if (origin && host) {
    try {
      const originHost = new URL(origin).host
      if (originHost !== host) return false
    } catch {
      return false
    }
  }
  return true
}

function syncConfiguredModelsWithAvailable(settings) {
  const avail = settings.tokenStats?.availableModels || []
  const nextVision = pickPreferredModel(avail, settings.aiConfig.visionModel, 'vision')
  const nextText = pickPreferredModel(avail, settings.aiConfig.textModel, 'text')
  if (nextVision !== settings.aiConfig.visionModel || nextText !== settings.aiConfig.textModel) {
    settings.aiConfig.visionModel = nextVision
    settings.aiConfig.textModel = nextText
    return true
  }
  return false
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(data))
}

function parseCookies(req) {
  const header = req.headers.cookie || ''
  const result = {}
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) result[k] = decodeURIComponent(v)
  }
  return result
}

function buildCookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookies ? '; Secure' : ''}`
}

function getAdminSession(req) {
  const session = verifySessionToken(parseCookies(req).nutri_admin_session)
  return session?.role === 'admin' ? session : null
}

function getWebUserSession(req) {
  const session = verifySessionToken(parseCookies(req).dietica_user_session)
  return session?.role === 'user' && session.userId ? session : null
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Слишком большой размер запроса'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('Некорректный JSON'))
      }
    })
    req.on('error', reject)
  })
}

function computeNutrition(entry, reference) {
  const grams = Math.max(1, Number(entry.grams || 100))
  const factor = grams / 100
  const per100 = reference || entry
  const kcalPer100 = Math.max(0, Number(per100.kcalPer100 || 0))
  const proteinPer100 = Math.max(0, Number(per100.proteinPer100 || 0))
  const fatPer100 = Math.max(0, Number(per100.fatPer100 || 0))
  const carbsPer100 = Math.max(0, Number(per100.carbsPer100 || 0))
  const fiberPer100 = Math.max(0, Number(per100.fiberPer100 || 0))
  const precision = reference ? 100 : 10
  return {
    grams: Math.round(grams),
    kcalPer100: Math.round(kcalPer100),
    proteinPer100: Math.round(proteinPer100 * precision) / precision,
    fatPer100: Math.round(fatPer100 * precision) / precision,
    carbsPer100: Math.round(carbsPer100 * precision) / precision,
    fiberPer100: Math.round(fiberPer100 * precision) / precision,
    kcal: Math.round(kcalPer100 * factor),
    protein: Math.round(proteinPer100 * factor * 10) / 10,
    fat: Math.round(fatPer100 * factor * 10) / 10,
    carbs: Math.round(carbsPer100 * factor * 10) / 10,
    fiber: Math.round(fiberPer100 * factor * 10) / 10,
  }
}

async function saveAiUsage(snapshot, providerUsage, failure) {
  let savedLog = null
  const updated = await saveAppSettingsMutate(async (current, client) => {
    const sameProvider =
      current.aiConfig.apiKey === snapshot.aiConfig.apiKey && current.aiConfig.baseUrl === snapshot.aiConfig.baseUrl
    if (!sameProvider) return current
    const meta = maxMode
      ? {
          ...providerUsage.meta,
          summary:
            providerUsage.meta?.status === 'error' && providerUsage.meta?.summary
              ? `MAX · ${providerUsage.meta.summary}`
              : 'Запрос из личного дневника MAX',
        }
      : providerUsage.meta
    const tmpHolder = { aiConfig: current.aiConfig, tokenStats: { ...current.tokenStats }, usageLogs: [] }
    const logEntry = applyTokenUsageToStats(tmpHolder, providerUsage.tokens, meta)
    if (failure?.statusCode === 402 && failure.provider !== 'openai') {
      tmpHolder.tokenStats.lastCheckStatus = 'no_balance'
      tmpHolder.tokenStats.lastCheckMessage = 'Закончился баланс токенов на ключе (код 402)'
      tmpHolder.tokenStats.remainingTokens = 0
    }
    await insertUsageLog(logEntry, client)
    savedLog = logEntry
    return { ...current, tokenStats: tmpHolder.tokenStats }
  })
  return { settings: updated, usage: savedLog }
}

function describeAiFailureSummary(err) {
  if (err?.attempts?.length) return err.attempts.join(' · ')
  if (err?.isTimeout) return 'Истекло время ожидания PositionAPI'
  if (err?.statusCode === 429) return 'PositionAPI ограничил запросы (429)'
  if (err?.statusCode === 402) return 'Исчерпан баланс PositionAPI (402)'
  if (err?.statusCode === 401 || err?.statusCode === 403) return `Ошибка авторизации PositionAPI (${err.statusCode})`
  if (err?.statusCode) return `Ошибка ответа PositionAPI (HTTP ${err.statusCode})`
  return 'Ошибка ответа PositionAPI'
}

const QUIET_AI_UNAVAILABLE = 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.'
const PHOTO_AI_UNAVAILABLE = 'Сервис распознавания фото не ответил. Повторите попытку или найдите блюдо по подписи.'
const activeBackgroundJobIds = new Set()

function sendAiFailure(res, error) {
  if (error.isTimeout) return sendJson(res, 504, { error: QUIET_AI_UNAVAILABLE, code: 'AI_TIMEOUT' })
  if (error.statusCode === 429) {
    return sendJson(res, 429, { error: QUIET_AI_UNAVAILABLE, code: 'AI_RATE_LIMIT' })
  }
  if (error.statusCode === 402) return sendJson(res, 402, { error: QUIET_AI_UNAVAILABLE, code: 'AI_NO_BALANCE' })
  if (error.statusCode === 401 || error.statusCode === 403) {
    return sendJson(res, 502, { error: QUIET_AI_UNAVAILABLE, code: 'AI_PROVIDER_AUTH' })
  }
  return sendJson(res, 502, { error: QUIET_AI_UNAVAILABLE, code: 'AI_UNAVAILABLE' })
}

function serveStatic(req, res, pathname) {
  let targetPath = path.join(DIST_DIR, pathname === '/' ? 'index.html' : pathname)
  if (!targetPath.startsWith(`${DIST_DIR}${path.sep}`)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }

  if (!fs.statSync(targetPath, { throwIfNoEntry: false })?.isFile()) {
    targetPath = path.join(DIST_DIR, 'index.html')
  }

  const ext = path.extname(targetPath).toLowerCase()
  const mime = MIME_TYPES[ext] || 'application/octet-stream'
  const stream = fs.createReadStream(targetPath)
  stream.once('error', (error) => {
    if (res.headersSent) {
      res.destroy()
      return
    }
    const rebuilding = error.code === 'ENOENT'
    res.writeHead(rebuilding ? 503 : 500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(rebuilding ? 'Интерфейс обновляется. Повторите через несколько секунд.' : 'Не удалось прочитать файл интерфейса.')
  })
  stream.once('open', () => {
    res.writeHead(200, { 'Content-Type': mime, ...(accessHash ? { 'Cache-Control': 'private, no-store' } : {}) })
    stream.pipe(res)
  })
  res.once('close', () => stream.destroy())
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname
  const method = req.method || 'GET'
  const clientIp = getClientIp(req)

  // --- Жизнеспособность и готовность ---
  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, time: new Date().toISOString() })
  }

  if (pathname === '/api/health/ready' && method === 'GET') {
    try {
      const dbStatus = await checkDatabaseReady(2000)
      return sendJson(res, 200, { ok: true, database: 'ready', migrations: dbStatus.migrations })
    } catch {
      return sendJson(res, 503, { ok: false, error: 'База данных не готова' })
    }
  }

  // --- Конфигурация и вход ---
  if (pathname === '/api/max/config' && method === 'GET') {
    const settings = await loadAppSettings()
    return sendJson(res, 200, maxMode ? publicMaxConfig(settings) : { enabled: false, launchUrl: null })
  }

  if (pathname === '/api/auth/session' && method === 'GET') {
    const [initialized, maxConfig] = await Promise.all([
      isAdminInitialized(),
      maxMode ? loadAppSettings().then(publicMaxConfig) : null,
    ])
    const webSession = !maxMode ? getWebUserSession(req) : null
    const effectiveUserId = webSession?.userId || getLocalDevUserId(req)
    const userState = effectiveUserId ? await loadUserState(effectiveUserId) : null
    return sendJson(res, 200, {
      adminInitialized: initialized,
      maxMode,
      localDevAvailable: Boolean(localDevDefaultUserId && !maxMode),
      launchUrl: maxConfig?.launchUrl || null,
      authenticated: Boolean(userState),
      user: userState
        ? { id: userState.userId, username: userState.username, displayName: userState.profile.name }
        : null,
    })
  }

  if (pathname === '/api/auth/register' && method === 'POST' && !maxMode) {
    if (!checkRateLimit(`auth-reg:${clientIp}`, 15)) {
      return sendJson(res, 429, { error: 'Слишком много попыток регистрации. Повторите позже.' })
    }
    const body = await readJsonBody(req)
    try {
      const created = await registerWebUser(body?.username, body?.password, body?.displayName)
      const token = createSessionToken({ role: 'user', userId: created.id })
      const cookies = [
        buildCookie('dietica_user_session', token, 60 * 60 * 24 * 30),
        ...(localDevPool ? [buildCookie('dietica_local_logged_out', '', 0)] : []),
      ]
      return sendJson(
        res,
        201,
        { ok: true, user: created },
        { 'Set-Cookie': cookies.length === 1 ? cookies[0] : cookies },
      )
    } catch (err) {
      return sendJson(res, err?.statusCode || 400, { error: err instanceof Error ? err.message : 'Ошибка регистрации' })
    }
  }

  if (pathname === '/api/auth/login' && method === 'POST' && !maxMode) {
    if (!checkRateLimit(`auth-login:${clientIp}`, 15)) {
      return sendJson(res, 429, { error: 'Слишком много попыток входа. Подождите 15 минут.' })
    }
    const body = await readJsonBody(req)
    const user = await authenticateWebUser(body?.username, body?.password)
    if (!user) {
      return sendJson(res, 401, { error: 'Неверный логин или пароль' })
    }
    const token = createSessionToken({ role: 'user', userId: user.id })
    const cookies = [
      buildCookie('dietica_user_session', token, 60 * 60 * 24 * 30),
      ...(localDevPool ? [buildCookie('dietica_local_logged_out', '', 0)] : []),
    ]
    return sendJson(
      res,
      200,
      { ok: true, user },
      { 'Set-Cookie': cookies.length === 1 ? cookies[0] : cookies },
    )
  }

  if (pathname === '/api/auth/local-enter' && method === 'POST' && localDevDefaultUserId && !maxMode) {
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildCookie('dietica_local_logged_out', '', 0) },
    )
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const cookies = [
      buildCookie('dietica_user_session', '', 0),
      ...(localDevPool ? [buildCookie('dietica_local_logged_out', '1', 60 * 60 * 24 * 30)] : []),
    ]
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': cookies.length === 1 ? cookies[0] : cookies },
    )
  }

  if (pathname === '/api/max/session' && method === 'POST' && maxMode) {
    const body = await readJsonBody(req)
    const settings = await loadAppSettings()
    let token
    try { token = readMaxToken(settings) } catch { token = '' }
    if (!token) return sendJson(res, 503, { error: 'Подключение MAX ещё не настроено' })
    const launch = validateMaxLaunch(body?.initData, token)
    if (!launch) return sendJson(res, 401, { error: 'Откройте DIETICA заново через бота MAX', code: 'MAX_REOPEN' })
    const userId = await ensureMaxUser(launch.userId, launch.name)
    await recordMaxOpen(launch)
    return sendJson(res, 200, {
      token: createSessionToken({ role: 'max-user', userId }, 12 * 60 * 60 * 1000),
    })
  }

  // --- АДМИН-РОУТЫ (до проверки пользовательской сессии) ---
  if (pathname === '/api/admin/session' && method === 'GET') {
    const [initialized, session] = await Promise.all([isAdminInitialized(), Promise.resolve(getAdminSession(req))])
    return sendJson(res, 200, {
      initialized,
      authenticated: Boolean(session && initialized),
      isDefaultPassword: false,
      secureCookies,
    })
  }

  if (pathname === '/api/admin/setup' && method === 'POST') {
    if (urlObj.searchParams.has('setupToken') || urlObj.searchParams.has('token')) {
      return sendJson(res, 400, { error: 'Передавайте ключ установки в теле запроса, а не в адресе' })
    }
    if (!checkRateLimit(`admin-setup:${clientIp}`, 5)) {
      return sendJson(res, 429, { error: 'Слишком много попыток настройки. Подождите 15 минут.' })
    }
    if (await isAdminInitialized()) {
      return sendJson(res, 409, { error: 'Первый администратор уже создан. Повторная настройка запрещена.' })
    }
    const expectedSetupToken = (process.env.SETUP_TOKEN || (localDevPool ? 'local-dev-setup-24-chars' : '')).trim()
    if (!expectedSetupToken) {
      return sendJson(res, 503, { error: 'На сервере не задан ключ установки SETUP_TOKEN' })
    }
    const body = await readJsonBody(req)
    const providedToken = typeof body?.setupToken === 'string' ? body.setupToken.trim() : ''
    const password = typeof body?.password === 'string' ? body.password : ''

    const expectedHash = createHash('sha256').update(expectedSetupToken).digest()
    const providedHash = createHash('sha256').update(providedToken).digest()
    if (!providedToken || !timingSafeEqual(expectedHash, providedHash)) {
      return sendJson(res, 403, { error: 'Неверный ключ установки' })
    }
    if (password.trim().length < 12 || password.length > 256) {
      return sendJson(res, 400, { error: 'Пароль администратора должен содержать не менее 12 символов' })
    }

    try {
      await setupFirstAdmin(password.trim())
    } catch (err) {
      if (err?.statusCode === 409) return sendJson(res, 409, { error: err.message })
      throw err
    }

    const [settings, logs] = await Promise.all([loadAppSettings(), loadUsageLogs(80)])
    const token = createSessionToken({ role: 'admin' })
    return sendJson(
      res,
      201,
      { ok: true, ...sanitizeAdminSettings(settings, logs) },
      { 'Set-Cookie': buildCookie('nutri_admin_session', token, 604800) },
    )
  }

  if (pathname === '/api/admin/login' && method === 'POST') {
    if (!checkRateLimit(`admin-login:${clientIp}`, 10)) {
      return sendJson(res, 429, { error: 'Слишком много попыток входа. Подождите 15 минут.' })
    }
    const body = await readJsonBody(req)
    if (typeof body?.password !== 'string' || body.password.length > 1024) {
      return sendJson(res, 401, { error: 'Неверный пароль администратора' })
    }
    const check = await verifyAdminCredentials(body.password)
    if (!check.initialized) {
      return sendJson(res, 409, { error: 'Администратор ещё не создан. Завершите первоначальную настройку.', code: 'ADMIN_SETUP_REQUIRED' })
    }
    if (!check.ok) {
      return sendJson(res, 401, { error: 'Неверный пароль администратора' })
    }

    const token = createSessionToken({ role: 'admin' })
    const settings = await saveAppSettingsMutate(async (current) => {
      syncConfiguredModelsWithAvailable(current)
      return current
    })
    const logs = await loadUsageLogs(80)
    return sendJson(
      res,
      200,
      { ok: true, ...sanitizeAdminSettings(settings, logs) },
      { 'Set-Cookie': buildCookie('nutri_admin_session', token, 604800) },
    )
  }

  if (pathname === '/api/admin/logout' && method === 'POST') {
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildCookie('nutri_admin_session', '', 0) },
    )
  }

  if (pathname.startsWith('/api/admin/')) {
    const session = getAdminSession(req)
    if (!session) {
      return sendJson(res, 401, { error: 'Требуется вход в админ-аккаунт' })
    }

    if (pathname === '/api/admin/catalog' && method === 'GET') {
      const params = urlObj.searchParams
      if (params.get('source') === 'pending') {
        return sendJson(res, 200, {
          ...await listPendingFoods(params.get('q'), params.get('offset')),
          ...await getCatalogCounts(null),
        })
      }
      return sendJson(
        res,
        200,
        await searchCatalog(null, {
          q: params.get('q'),
          source: params.get('source'),
          offset: params.get('offset'),
          limit: 24,
        }),
      )
    }

    if (pathname === '/api/admin/catalog/review' && method === 'POST') {
      const body = await readJsonBody(req)
      if (!body?.id || typeof body.approve !== 'boolean') return sendJson(res, 400, { error: 'Укажите решение по карточке' })
      try {
        if (!await moderateFood(String(body.id), body.approve)) {
          return sendJson(res, 409, { error: 'Карточку уже проверили или удалили' })
        }
        return sendJson(res, 200, { ok: true })
      } catch (error) {
        return sendJson(res, 400, { error: error.message })
      }
    }

    if (pathname === '/api/admin/max' && method === 'GET') {
      return sendJson(res, 200, adminMaxConfig(await loadAppSettings()))
    }

    if (pathname === '/api/admin/max' && method === 'PUT') {
      const body = await readJsonBody(req)
      const tokenInput = typeof body?.token === 'string' ? body.token.trim() : ''
      if (tokenInput && !/^[\x21-\x7e]{8,512}$/.test(tokenInput)) {
        return sendJson(res, 400, { error: 'Проверьте токен бота MAX' })
      }
      if ((process.env.SESSION_SECRET || '').length < 32) {
        return sendJson(res, 400, { error: 'Для хранения токена MAX задайте SESSION_SECRET от 32 символов' })
      }
      const settingsBefore = await loadAppSettings()
      let token
      try { token = tokenInput || readMaxToken(settingsBefore) } catch { token = '' }
      if (!token) return sendJson(res, 400, { error: 'Укажите токен бота MAX' })
      let bot
      try {
        bot = await inspectMaxBot(token)
      } catch (error) {
        return sendJson(res, 502, {
          error: error instanceof Error && error.message.startsWith('MAX ')
            ? error.message
            : 'Не удалось связаться с API MAX',
        })
      }
      const updated = await saveAppSettingsMutate(async (latest) => {
        if (latest.maxConfig?.encryptedToken !== settingsBefore.maxConfig?.encryptedToken) {
          const conflict = new Error('Токен MAX изменился. Обновите настройки.')
          conflict.statusCode = 409
          throw conflict
        }
        return {
          ...latest,
          maxConfig: {
            encryptedToken: tokenInput ? sealMaxToken(token) : latest.maxConfig.encryptedToken,
            username: bot.username,
            botName: bot.name,
            checkedAt: new Date().toISOString(),
          },
        }
      })
      return sendJson(res, 200, adminMaxConfig(updated))
    }

    if (pathname === '/api/admin/max/stats' && method === 'GET') {
      const days = Number(urlObj.searchParams.get('days'))
      return sendJson(res, 200, await maxStats([7, 30, 90].includes(days) ? days : 30))
    }

    if (pathname === '/api/admin/settings' && method === 'GET') {
      const settings = await saveAppSettingsMutate(async (current) => {
        syncConfiguredModelsWithAvailable(current)
        return current
      })
      const logs = await loadUsageLogs(80)
      return sendJson(res, 200, sanitizeAdminSettings(settings, logs))
    }

    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const body = await readJsonBody(req)
      const updated = await saveAppSettingsMutate(async (current) => {
        const aiConfig = { ...current.aiConfig }
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) aiConfig.apiKey = body.apiKey.trim()
        if (body.clearApiKey === true) aiConfig.apiKey = ''
        if (typeof body.aiEnabled === 'boolean') aiConfig.aiEnabled = body.aiEnabled
        if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) aiConfig.baseUrl = body.baseUrl.trim()
        if (typeof body.checkUrl === 'string' && body.checkUrl.trim()) aiConfig.checkUrl = body.checkUrl.trim()
        if (typeof body.balanceApiUrl === 'string') aiConfig.balanceApiUrl = body.balanceApiUrl.trim()
        if (typeof body.visionModel === 'string' && body.visionModel.trim()) aiConfig.visionModel = body.visionModel.trim()
        if (typeof body.textModel === 'string' && body.textModel.trim()) aiConfig.textModel = body.textModel.trim()
        if (typeof body.autoLog === 'boolean') aiConfig.autoLog = body.autoLog
        if (typeof body.autoLogConfidence === 'number') {
          aiConfig.autoLogConfidence = Math.min(0.99, Math.max(0.4, body.autoLogConfidence))
        }
        if (typeof body.internalTokenMultiplier === 'number') {
          aiConfig.internalTokenMultiplier = Math.min(1000, Math.max(0.01, body.internalTokenMultiplier))
        }
        const next = { ...current, aiConfig }
        syncConfiguredModelsWithAvailable(next)
        return next
      })
      const logs = await loadUsageLogs(80)
      return sendJson(res, 200, sanitizeAdminSettings(updated, logs))
    }

    if (pathname === '/api/admin/check-key' && method === 'POST') {
      const body = await readJsonBody(req)
      const before = await loadAppSettings()
      const candidateAi = { ...before.aiConfig }
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) candidateAi.apiKey = body.apiKey.trim()
      if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) candidateAi.baseUrl = body.baseUrl.trim()
      if (typeof body.checkUrl === 'string' && body.checkUrl.trim()) candidateAi.checkUrl = body.checkUrl.trim()
      if (typeof body.balanceApiUrl === 'string') candidateAi.balanceApiUrl = body.balanceApiUrl.trim()

      const checkResult = await checkPositionApiKey(candidateAi, before.tokenStats)
      const updated = await saveAppSettingsMutate(async (current) => {
        if (
          JSON.stringify(before.aiConfig) !== JSON.stringify(current.aiConfig) ||
          JSON.stringify(before.tokenStats) !== JSON.stringify(current.tokenStats)
        ) {
          const conflict = new Error('Настройки или баланс изменились во время проверки. Повторите проверку.')
          conflict.statusCode = 409
          throw conflict
        }
        const nextAi = { ...candidateAi }
        if (checkResult.suggestedModels) {
          nextAi.visionModel = checkResult.suggestedModels.visionModel
          nextAi.textModel = checkResult.suggestedModels.textModel
        }
        return {
          ...current,
          aiConfig: nextAi,
          tokenStats: { ...current.tokenStats, ...checkResult.statsPatch },
        }
      })
      const logs = await loadUsageLogs(80)
      return sendJson(res, 200, { ...checkResult, ...sanitizeAdminSettings(updated, logs) })
    }

    if (pathname === '/api/admin/sync-balance' && method === 'POST') {
      const body = await readJsonBody(req)
      const updated = await saveAppSettingsMutate(async (current) => {
        const stats = { ...current.tokenStats }
        const packageTotal = Math.max(1, Math.round(Number(body.packageTotal ?? stats.packageTotal ?? 100000000)))
        const remainingTokens = Math.max(0, Math.round(Number(body.remainingTokens ?? 0)))
        const usedTokens =
          body.usedTokens !== undefined
            ? Math.max(0, Math.round(Number(body.usedTokens)))
            : Math.max(0, packageTotal - remainingTokens)
        stats.packageTotal = packageTotal
        stats.remainingTokens = remainingTokens
        stats.usedTokens = usedTokens
        if (body.requestsTotal !== undefined) stats.requestsTotal = Math.max(0, Math.round(Number(body.requestsTotal)))
        if (body.dailyAvgTokens !== undefined) {
          const avg = Math.max(0, Math.round(Number(body.dailyAvgTokens)))
          stats.dailyAvgTokens = avg
          stats.estimatedDaysLeft = avg > 0 ? Math.round((remainingTokens / avg) * 10) / 10 : null
        }
        if (typeof body.tierLabel === 'string' && body.tierLabel.trim()) stats.tierLabel = body.tierLabel.trim()
        stats.lastBalanceSource = 'manual_synced'
        if (stats.lastCheckStatus === 'sync_needed') {
          stats.lastCheckStatus = 'ok'
          stats.lastCheckMessage = 'Ключ активен · шкала откалибрована по вашему остатку'
        }
        return { ...current, tokenStats: stats }
      })
      const logs = await loadUsageLogs(80)
      return sendJson(res, 200, sanitizeAdminSettings(updated, logs))
    }

    if (pathname === '/api/admin/change-password' && method === 'POST') {
      const body = await readJsonBody(req)
      const newPassword = String(body.newPassword || '').trim()
      if (newPassword.length < 12 || (appPassword && newPassword === appPassword)) {
        return sendJson(res, 400, { error: 'Укажите отдельный пароль администратора от 12 символов' })
      }
      await changeAdminPassword(newPassword)
      return sendJson(res, 200, { ok: true, isDefaultPassword: false })
    }

    if (pathname === '/api/admin/clear-logs' && method === 'POST') {
      await clearUsageLogs()
      const settings = await loadAppSettings()
      return sendJson(res, 200, sanitizeAdminSettings(settings, []))
    }

    return sendJson(res, 404, { error: 'Метод не найден' })
  }

  // --- АВТОРИЗАЦИЯ ПОЛЬЗОВАТЕЛЯ ДЛЯ ВСЕХ ЛИЧНЫХ ДАННЫХ ---
  let userId = null
  if (maxMode) {
    const bearer = req.headers.authorization?.startsWith('Bearer ')
      ? verifySessionToken(req.headers.authorization.slice(7))
      : null
    userId = bearer?.role === 'max-user' ? bearer.userId : null
    if (!userId) {
      return sendJson(res, 401, { error: 'Войдите через MAX, чтобы открыть личный дневник', code: 'MAX_REQUIRED' })
    }
  } else {
    const webSess = getWebUserSession(req)
    userId = webSess?.userId || getLocalDevUserId(req)
    if (!userId) {
      return sendJson(res, 401, { error: 'Войдите или создайте личный аккаунт дневника', code: 'AUTH_REQUIRED' })
    }
  }

  const userState = await loadUserState(userId)
  if (!userState) {
    return sendJson(res, 401, { error: 'Сессия пользователя недействительна. Войдите заново.', code: maxMode ? 'MAX_REQUIRED' : 'AUTH_REQUIRED' })
  }
  const settings = await loadAppSettings()

  if (pathname === '/api/state' && method === 'GET') {
    return sendJson(res, 200, {
      ...sanitizePublicState(userState, settings),
      personalMode: maxMode,
      user: { id: userState.userId, username: userState.username, displayName: userState.profile.name },
      ...(await getCatalogCounts(userState)),
    })
  }

  if (pathname === '/api/profile' && method === 'PUT') {
    const body = await readJsonBody(req)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'Проверьте параметры профиля' })
    }
    try {
      return sendJson(res, 200, await updateUserProfile(userId, body))
    } catch (error) {
      return sendJson(res, error?.statusCode || 400, { error: error.message })
    }
  }

  if (pathname === '/api/diary' && method === 'POST') {
    const body = await readJsonBody(req)
    const items = Array.isArray(body.items) ? body.items : [body]
    const replaceIds = Array.isArray(body.replaceIds) ? body.replaceIds : []
    try {
      const result = await addUserDiaryItems(userId, items, replaceIds, computeNutrition)
      const nextState = await loadUserState(userId)
      return sendJson(res, 201, {
        ...result,
        ...(await getCatalogCounts(nextState)),
      })
    } catch (err) {
      return sendJson(res, err?.statusCode || 400, { error: err instanceof Error ? err.message : 'Ошибка записи в дневник' })
    }
  }

  if (pathname.startsWith('/api/diary/') && pathname !== '/api/diary/copy' && method === 'PATCH') {
    const id = decodeURIComponent(pathname.slice('/api/diary/'.length))
    const body = await readJsonBody(req)
    const updated = await updateUserDiaryEntry(userId, id, body, computeNutrition)
    if (!updated) return sendJson(res, 404, { error: 'Запись не найдена' })
    return sendJson(res, 200, { entry: updated })
  }

  if (pathname.startsWith('/api/diary/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/diary/'.length))
    await deleteUserDiaryEntry(userId, id)
    return sendJson(res, 200, { ok: true })
  }

  if (pathname === '/api/diary/copy' && method === 'POST') {
    const body = await readJsonBody(req)
    const copied = await copyUserDiaryMeal(userId, body.fromDate, body.toDate, body.mealType)
    return sendJson(res, 201, { copied })
  }

  if (pathname === '/api/water' && method === 'PUT') {
    const body = await readJsonBody(req)
    const date = String(body.date)
    const ml = Math.max(0, Math.round(Number(body.ml || 0)))
    const waterByDate = await setUserWater(userId, date, ml)
    return sendJson(res, 200, { waterByDate })
  }

  if (pathname === '/api/steps' && method === 'PUT') {
    const body = await readJsonBody(req)
    const date = String(body.date)
    const steps = Math.max(0, Math.round(Number(body.steps || 0)))
    const runKm = body.runKm !== undefined ? Math.max(0, Math.min(200, Math.round(Number(body.runKm || 0) * 10) / 10)) : undefined
    const workoutMin = body.workoutMin !== undefined ? Math.max(0, Math.min(600, Math.round(Number(body.workoutMin || 0)))) : undefined
    const weightKg = Number(userState.profile?.weightKg) > 20 ? Number(userState.profile.weightKg) : 75
    const prevDay = userState.stepsByDate?.[date] || {}
    const effRunKm = runKm !== undefined ? runKm : Number(prevDay.runKm || 0)
    const effWorkoutMin = workoutMin !== undefined ? workoutMin : Number(prevDay.workoutMin || 0)
    const autoBurned = Math.round(steps * (weightKg * 0.00055) + effRunKm * weightKg + effWorkoutMin * ((7 * weightKg) / 60))
    const burnedKcal = Math.max(0, Math.round(Number(body.burnedKcal ?? autoBurned)))
    const stepsByDate = await setUserSteps(userId, date, steps, burnedKcal, {
      ...(runKm !== undefined ? { runKm } : {}),
      ...(workoutMin !== undefined ? { workoutMin } : {}),
    })
    return sendJson(res, 200, { stepsByDate })
  }

  if (pathname === '/api/weight' && method === 'POST') {
    const body = await readJsonBody(req)
    const date = String(body.date)
    const weightKg = Math.round(Number(body.weightKg || 0) * 10) / 10
    const resWeight = await addUserWeight(userId, date, weightKg)
    return sendJson(res, 200, resWeight)
  }

  if (pathname === '/api/foods/search' && method === 'GET') {
    const sp = urlObj.searchParams
    return sendJson(
      res,
      200,
      await searchCatalog(userState, {
        q: sp.get('q') || '',
        category: sp.get('category') || 'Все',
        store: sp.get('store') || 'Все',
        tab: sp.get('tab') || 'all',
        sort: sp.get('sort') || 'default',
        limit: sp.get('limit') || 60,
        offset: sp.get('offset') || 0,
      }),
    )
  }

  if (pathname === '/api/foods/by-ids' && method === 'POST') {
    const body = await readJsonBody(req)
    const ids = Array.isArray(body?.ids) ? body.ids.slice(0, 200).map(String) : []
    return sendJson(res, 200, { items: await getFoodsByIds(userState, ids) })
  }

  if (pathname === '/api/foods/match-text' && method === 'POST') {
    const body = await readJsonBody(req)
    const text = String(body?.text || '').trim()
    if (!text) return sendJson(res, 400, { error: 'Передайте название или описание блюда' })
    return sendJson(res, 200, await matchTextWithFullCatalog(userState, text, body?.mealHint))
  }

  if ((pathname === '/api/custom-foods' || pathname === '/api/foods/contribute') && method === 'POST') {
    const body = (await readJsonBody(req)) || {}
    const submitted = pathname === '/api/foods/contribute' || body.shareToCatalog === true
    const name = String(body.name || '').trim().slice(0, 140)
    if (name.length < 2) return sendJson(res, 400, { error: 'Укажите название продукта' })
    if (body.source === 'ai') return sendJson(res, 400, { error: 'Оценки ассистента нельзя публиковать как данные с этикетки' })
    const brand = body.brand ? String(body.brand).trim().slice(0, 80) : undefined
    const barcode = body.barcode ? String(body.barcode).replace(/\D/g, '') : undefined
    const stores = Array.isArray(body.stores)
      ? body.stores.map(String).filter(Boolean).slice(0, 6)
      : typeof body.stores === 'string' && body.stores.trim()
        ? body.stores.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6)
        : undefined
    const food = {
      id: `custom_${crypto.randomUUID()}`,
      name,
      category: String(body.category || 'Мои рецепты'),
      iconKey: String(body.iconKey || 'dish'),
      kcalPer100: Math.max(0, Math.round(Number(body.kcalPer100 || 0))),
      proteinPer100: Math.max(0, Math.round(Number(body.proteinPer100 || 0) * 10) / 10),
      fatPer100: Math.max(0, Math.round(Number(body.fatPer100 || 0) * 10) / 10),
      carbsPer100: Math.max(0, Math.round(Number(body.carbsPer100 || 0) * 10) / 10),
      fiberPer100: Math.max(0, Math.round(Number(body.fiberPer100 || 0) * 10) / 10),
      defaultGrams: Math.max(1, Math.round(Number(body.defaultGrams || 100))),
      synonyms: Array.isArray(body.synonyms) ? body.synonyms : [],
      portions: Array.isArray(body.portions) ? body.portions : [{ label: '1 порция', grams: Math.round(Number(body.defaultGrams || 100)) }],
      brand,
      stores,
      barcode: barcode || undefined,
      isCustom: true,
      source: submitted ? 'pending' : 'custom',
    }
    try {
      if (barcode && !/^(?:\d{8}|\d{12,14})$/.test(barcode)) throw new Error('Проверьте штрихкод с упаковки')
      if (barcode && getVerifiedNonFood(barcode)) throw new Error('Этот штрихкод относится к непищевому товару')
      if (submitted) validateFoodForPublication({ ...body, name })
      if (!Number.isFinite(food.defaultGrams) || food.defaultGrams > 5000 ||
        [food.kcalPer100, food.proteinPer100, food.fatPer100, food.carbsPer100, food.fiberPer100].some((value) => !Number.isFinite(value))) {
        throw new Error('Проверьте вес порции и значения КБЖУ')
      }
    } catch (error) {
      return sendJson(res, 400, { error: error.message })
    }
    const customFoods = await createUserCustomFood(userId, food)

    return sendJson(res, 201, {
      food,
      item: food,
      added: true,
      customFoods,
      submitted,
      ...(await getCatalogCounts({ ...userState, customFoods })),
    })
  }

  if (pathname.startsWith('/api/custom-foods/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/custom-foods/'.length))
    const customFoods = await deleteUserCustomFood(userId, id)
    return sendJson(res, 200, { customFoods })
  }

  if (pathname === '/api/favorites/toggle' && method === 'POST') {
    const body = await readJsonBody(req)
    const foodId = String(body.foodId || '')
    if (!foodId) return sendJson(res, 400, { error: 'Нет идентификатора продукта' })
    const favoriteFoodIds = await toggleUserFavorite(userId, foodId)
    return sendJson(res, 200, { favoriteFoodIds })
  }

  if (pathname.startsWith('/api/barcode/') && method === 'GET') {
    const code = pathname.slice('/api/barcode/'.length).replace(/\D/g, '')
    if (!/^(?:\d{8}|\d{12,14})$/.test(code)) return sendJson(res, 400, { error: 'Проверьте цифры штрихкода' })
    try {
      const found = await lookupBarcodeWithCache(userState, code)
      if (!found) {
        return sendJson(res, 404, { error: 'Товар с этим кодом не найден в пищевых каталогах.', code: 'BARCODE_NOT_FOUND' })
      }
      return sendJson(res, 200, {
        ...found,
        ...(await getCatalogCounts(userState)),
      })
    } catch {
      return sendJson(res, 502, { error: 'Внешний каталог штрихкодов сейчас недоступен.', code: 'BARCODE_UNAVAILABLE' })
    }
  }

  if (pathname === '/api/ai/read-food-label' && method === 'POST') {
    const body = await readJsonBody(req)
    if (typeof body?.imageBase64 !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(body.imageBase64)) {
      return sendJson(res, 400, { error: 'Выберите чёткое фото пищевой этикетки.' })
    }
    if (settings.aiConfig.aiEnabled === false || !(settings.aiConfig.apiKey?.trim() || getVisionFallbackKey())) {
      return sendJson(res, 503, { error: 'Чтение этикетки по фото недоступно. Заполните данные с упаковки вручную.' })
    }
    try {
      const { isFood, draft, providerUsage } = await readFoodLabelWithPositionApi(settings, body.imageBase64)
      await saveAiUsage(settings, providerUsage)
      if (isFood !== true || !Object.values(draft).some((value) => value !== null && value !== '')) {
        return sendJson(res, 422, { error: isFood === false ? 'На снимке нет этикетки пищевого продукта.' : 'Этикетка не читается. Сфотографируйте название и таблицу КБЖУ крупнее.' })
      }
      return sendJson(res, 200, { draft })
    } catch (error) {
      return sendAiFailure(res, error)
    }
  }

  async function runFoodAnalysisPipeline(body, queueHooks = {}) {
    const hasImage = Boolean(body.imageBase64 && String(body.imageBase64).startsWith('data:image/'))
    const hasHistory = Array.isArray(body.history) && body.history.length > 0
    const hasCurrentItems = Array.isArray(body.currentItems) && body.currentItems.length > 0
    const isClarificationTurn = hasHistory || hasCurrentItems
    const currentNames = hasCurrentItems
      ? body.currentItems.map((it) => String(it?.name || '').trim()).filter(Boolean).join(' ')
      : ''
    const groundingOptions = {
      hasImage,
      mealHint: body.mealHint,
      localHour: body.localHour,
      localMinutes: body.localMinutes,
      text: String(body.text || '').trim(),
    }
    if (!hasImage && !isClarificationTurn) {
      const referenceMatch = matchTextWithFoodReferences(userState, groundingOptions.text, body.mealHint)
      if (referenceMatch) return { status: 200, payload: referenceMatch }
    }
    if (!maxMode && hasImage && !hasHistory && !body.bypassCache) {
      const cached = await getPhotoAnalysisCache(body.imageBase64, body.text || '')
      if (cached) {
        const groundedCached = await groundAnalyzeResultWithCatalog(userState, cached, groundingOptions)
        const { settings: curSettings, usage } = await saveAiUsage(settings, {
          tokens: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          meta: {
            action: 'photo_recognition',
            model: 'photo-cache',
            latencyMs: 1,
            status: 'ok',
            summary: 'Повторное фото (точный эталон из кэша)',
          },
        })
        return {
          status: 200,
          payload: {
            ...groundedCached,
            usage,
            ...(await getCatalogCounts(userState)),
            aiStatus: sanitizePublicState(userState, curSettings).aiStatus,
          },
        }
      }
    }

    if (settings.aiConfig.aiEnabled === false) {
      return {
        status: 400,
        error: 'Ассистент «Диетика» на данный момент ограничен в работе. Повторите позже или введите блюдо вручную для расчёта по базе.',
        code: 'AI_DISABLED',
      }
    }
    if (!settings.aiConfig.apiKey?.trim() && !(hasImage && getVisionFallbackKey())) {
      return {
        status: 400,
        error: 'Ассистент «Диетика» сейчас не активирован. Подключите его в разделе Админ.',
        code: 'NO_API_KEY',
      }
    }

    const aiDbView = {
      aiConfig: settings.aiConfig,
      tokenStats: settings.tokenStats,
      profile: userState.profile,
      diary: userState.diary,
    }
    const hintsQuery = [currentNames, groundingOptions.text].filter(Boolean).join(' ')
    const catalogHints = hintsQuery
      ? await findCatalogHintsForPrompt(userState, hintsQuery, 30)
      : []

    const { providerUsage, ...rawResult } = await analyzeFoodWithPositionApi(aiDbView, body, catalogHints, queueHooks)
    const result = await groundAnalyzeResultWithCatalog(userState, rawResult, groundingOptions)
    const { settings: curSettings, usage } = await saveAiUsage(settings, providerUsage)

    if (!maxMode && hasImage && !hasHistory && !result.needsClarification && result.items.length > 0
      && !result.items.some((item) => item.estimateSource)) {
      await savePhotoAnalysisCache(body.imageBase64, body.text || '', result)
    }

    return {
      status: 200,
      payload: {
        ...result,
        usage,
        ...(await getCatalogCounts(userState)),
        aiStatus: sanitizePublicState(userState, curSettings).aiStatus,
      },
    }
  }

  function formatAiJobResponse(job, { includeImage = true } = {}) {
    if (!job) return null
    return {
      id: job.id,
      status: job.status,
      mode: job.mode === 'text' || job.mode === 'voice' ? job.mode : 'camera',
      queryText: job.queryText || '',
      imageBase64: includeImage ? job.imageBase64 : null,
      mealHint: job.mealHint || undefined,
      result: job.result || undefined,
      errorMessage: job.errorMessage || undefined,
      queuePosition: job.status === 'queued' ? getAiQueuePosition(job.id) : 0,
      queueInfo: getAiQueueStatus(),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    }
  }

  if (pathname === '/api/ai/analyze-food-jobs/latest' && method === 'GET') {
    const job = await getLatestAiFoodJob(userId)
    if (!job) return sendJson(res, 200, { job: null })
    const ageMs = Date.now() - new Date(job.updatedAt || job.createdAt).getTime()
    if (ageMs > 24 * 60 * 60 * 1000) {
      await deleteAiFoodJob(userId, job.id)
      return sendJson(res, 200, { job: null })
    }
    if ((job.status === 'queued' || job.status === 'processing') && !activeBackgroundJobIds.has(job.id) && ageMs > 15000) {
      const stale = await updateAiFoodJob(job.id, { status: 'failed', errorMessage: QUIET_AI_UNAVAILABLE })
      return sendJson(res, 200, { job: formatAiJobResponse(stale) })
    }
    return sendJson(res, 200, { job: formatAiJobResponse(job) })
  }

  if (pathname.startsWith('/api/ai/analyze-food-jobs/') && method === 'GET') {
    const jobId = decodeURIComponent(pathname.slice('/api/ai/analyze-food-jobs/'.length))
    const job = await getAiFoodJobById(userId, jobId)
    if (!job) return sendJson(res, 404, { error: 'Задача не найдена' })
    const ageMs = Date.now() - new Date(job.updatedAt || job.createdAt).getTime()
    if ((job.status === 'queued' || job.status === 'processing') && !activeBackgroundJobIds.has(job.id) && ageMs > 15000) {
      const stale = await updateAiFoodJob(job.id, { status: 'failed', errorMessage: QUIET_AI_UNAVAILABLE })
      return sendJson(res, 200, { job: formatAiJobResponse(stale) })
    }
    return sendJson(res, 200, { job: formatAiJobResponse(job) })
  }

  if (pathname.startsWith('/api/ai/analyze-food-jobs/') && method === 'DELETE') {
    const jobId = decodeURIComponent(pathname.slice('/api/ai/analyze-food-jobs/'.length))
    await deleteAiFoodJob(userId, jobId)
    return sendJson(res, 200, { ok: true })
  }

  if (pathname === '/api/ai/analyze-food-jobs' && method === 'POST') {
    const body = await readJsonBody(req)
    if (!body || (!String(body.text || '').trim() && !String(body.imageBase64 || '').startsWith('data:image/'))) {
      return sendJson(res, 400, { error: 'Передайте изображение или описание блюда' })
    }
    const hasImage = Boolean(body.imageBase64 && String(body.imageBase64).startsWith('data:image/'))
    const hasHistory = Array.isArray(body.history) && body.history.length > 0
    const hasCurrentItems = Array.isArray(body.currentItems) && body.currentItems.length > 0
    const isClarificationTurn = hasHistory || hasCurrentItems
    const queryText = String(body.text || '').trim()
    const jobMode = hasImage ? 'camera' : body.mode === 'text' ? 'text' : 'voice'

    if (!hasImage && !isClarificationTurn) {
      const referenceMatch = matchTextWithFoodReferences(userState, queryText, body.mealHint)
      if (referenceMatch) {
        const job = await createAiFoodJob({
          id: `job_${crypto.randomUUID()}`,
          userId,
          status: 'completed',
          mode: jobMode,
          queryText,
          imageBase64: null,
          mealHint: body.mealHint || null,
        })
        const done = await updateAiFoodJob(job.id, { status: 'completed', result: referenceMatch })
        return sendJson(res, 200, { job: formatAiJobResponse(done, { includeImage: false }) })
      }
    }
    if (!maxMode && hasImage && !hasHistory && !body.bypassCache) {
      const cached = await getPhotoAnalysisCache(body.imageBase64, body.text || '')
      if (cached) {
        const out = await runFoodAnalysisPipeline(body)
        const job = await createAiFoodJob({
          id: `job_${crypto.randomUUID()}`,
          userId,
          status: 'completed',
          mode: jobMode,
          queryText,
          imageBase64: body.imageBase64,
          mealHint: body.mealHint || null,
        })
        const done = await updateAiFoodJob(job.id, { status: 'completed', result: out.payload })
        return sendJson(res, 200, { job: formatAiJobResponse(done, { includeImage: false }) })
      }
    }

    if (settings.aiConfig.aiEnabled === false) {
      return sendJson(res, 400, {
        error: 'Ассистент «Диетика» на данный момент ограничен в работе. Повторите позже или введите блюдо вручную для расчёта по базе.',
        code: 'AI_DISABLED',
      })
    }
    if (!settings.aiConfig.apiKey?.trim() && !(hasImage && getVisionFallbackKey())) {
      return sendJson(res, 400, {
        error: 'Ассистент «Диетика» сейчас не активирован. Подключите его в разделе Админ.',
        code: 'NO_API_KEY',
      })
    }

    const job = await createAiFoodJob({
      id: `job_${crypto.randomUUID()}`,
      userId,
      status: 'queued',
      mode: jobMode,
      queryText,
      imageBase64: hasImage ? body.imageBase64 : null,
      mealHint: body.mealHint || null,
    })
    activeBackgroundJobIds.add(job.id)

    void (async () => {
      try {
        const out = await runFoodAnalysisPipeline(body, {
          queueJobId: job.id,
          onQueueStarted: async () => {
            await updateAiFoodJob(job.id, { status: 'processing' })
          },
        })
        if (out.status === 200) {
          await updateAiFoodJob(job.id, { status: 'completed', result: out.payload })
        } else {
          await updateAiFoodJob(job.id, { status: 'failed', errorMessage: out.error || QUIET_AI_UNAVAILABLE })
        }
      } catch (err) {
        try {
          await saveAiUsage(settings, {
            tokens: {},
            meta: {
              action: hasImage ? 'photo_recognition' : 'voice_or_text',
              model: err?.model || (hasImage ? settings.aiConfig.visionModel : settings.aiConfig.textModel),
              latencyMs: err?.latencyMs || 0,
              status: 'error',
              summary: describeAiFailureSummary(err),
            },
          }, err)
        } catch {
          // ignore logging failure
        }
        await updateAiFoodJob(job.id, { status: 'failed', errorMessage: hasImage ? PHOTO_AI_UNAVAILABLE : QUIET_AI_UNAVAILABLE })
      } finally {
        activeBackgroundJobIds.delete(job.id)
      }
    })()

    return sendJson(res, 202, { job: formatAiJobResponse(job, { includeImage: false }) })
  }

  if (pathname === '/api/ai/analyze-food' && method === 'POST') {
    const body = await readJsonBody(req)
    if (!body || (!String(body.text || '').trim() && !String(body.imageBase64 || '').startsWith('data:image/'))) {
      return sendJson(res, 400, { error: 'Передайте изображение или описание блюда' })
    }
    try {
      const out = await runFoodAnalysisPipeline(body)
      if (out.status !== 200) {
        return sendJson(res, out.status, { error: out.error, code: out.code })
      }
      return sendJson(res, 200, out.payload)
    } catch (err) {
      await saveAiUsage(settings, {
        tokens: {},
        meta: {
          action: body.imageBase64 ? 'photo_recognition' : 'voice_or_text',
          model: err.model || (body.imageBase64 ? settings.aiConfig.visionModel : settings.aiConfig.textModel),
          latencyMs: err.latencyMs || 0,
          status: 'error',
          summary: describeAiFailureSummary(err),
        },
      }, err)
      return sendAiFailure(res, err)
    }
  }

  if (pathname === '/api/ai/transcribe' && method === 'POST') {
    const body = await readJsonBody(req)
    const audioBase64 = typeof body?.audioBase64 === 'string' ? body.audioBase64.trim() : ''
    const format = typeof body?.format === 'string' ? body.format.trim().toLowerCase() : 'wav'
    if (!audioBase64 || audioBase64.length > 6 * 1024 * 1024) {
      return sendJson(res, 400, { error: 'Запись голоса пустая или слишком длинная. Попробуйте продиктовать короче.' })
    }
    if (settings.aiConfig.aiEnabled === false) {
      return sendJson(res, 400, {
        error: 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.',
        code: 'AI_DISABLED',
      })
    }
    const speechServiceUrl = getSpeechServiceUrl()
    if (!speechServiceUrl && !settings.aiConfig.apiKey?.trim()) {
      return sendJson(res, 400, {
        error: 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.',
        code: 'NO_API_KEY',
      })
    }
    try {
      const { text, providerUsage } = speechServiceUrl
        ? await transcribeWithWhisper(speechServiceUrl, { audioBase64, format })
        : await transcribeAudioWithPositionApi(
          { aiConfig: settings.aiConfig, tokenStats: settings.tokenStats },
          { audioBase64, format },
        )
      await saveAiUsage(settings, providerUsage)
      return sendJson(res, 200, { text })
    } catch (err) {
      if (speechServiceUrl) {
        if (err.statusCode !== 400) {
          await saveAiUsage(settings, {
            tokens: {},
            meta: {
              action: 'voice_transcribe', model: 'faster-whisper', latencyMs: err.latencyMs || 0, status: 'error',
              summary: err.statusCode === 504 ? 'Истекло время ожидания Faster Whisper' : 'Сервис Faster Whisper недоступен',
            },
          }).catch(() => {})
        }
        return sendJson(res, err.statusCode || 503, { error: err.message, code: 'VOICE_TRANSCRIBE_FAILED' })
      }
      await saveAiUsage(settings, {
        tokens: {},
        meta: {
          action: 'voice_transcribe',
          model: settings.aiConfig.visionModel || settings.aiConfig.textModel,
          latencyMs: err.latencyMs || 0,
          status: 'error',
          summary: describeAiFailureSummary(err),
        },
      }, err)
      return sendAiFailure(res, err)
    }
  }

  if (pathname === '/api/ai/recommendations' && method === 'POST') {
    const body = await readJsonBody(req)
    if (resolveHealthProfile(userState.profile).requiresReviewBeforeMenu) {
      return sendJson(res, 422, { error: 'Сначала обсудите отмеченные показатели с врачом.' })
    }
    const { todayDate, targets } = body || {}
    const goalFields = ['kcal', 'protein', 'fat', 'carbs']
    if (!isLabDate(todayDate) || !targets || targets.kcal <= 0 || !goalFields.every((field) => Number.isFinite(targets[field]) && targets[field] >= 0 && targets[field] <= 20000)) {
      return sendJson(res, 400, { error: 'Проверьте выбранный день и дневные цели' })
    }
    if (settings.aiConfig.aiEnabled === false) {
      return sendJson(res, 400, {
        error: 'Ассистент «Диетика» сейчас ограничен в работе — используются средние расчётные рекомендации.',
        code: 'AI_DISABLED',
      })
    }
    if (!settings.aiConfig.apiKey || !settings.aiConfig.apiKey.trim()) {
      return sendJson(res, 400, { error: 'Ассистент «Диетика» сейчас не активирован', code: 'NO_API_KEY' })
    }
    const aiDbView = {
      aiConfig: settings.aiConfig,
      tokenStats: settings.tokenStats,
      profile: userState.profile,
      diary: userState.diary,
    }
    try {
      const { providerUsage, ...result } = await generateRecommendationsWithPositionApi(aiDbView, {
        todayDate,
        localMinutes: body.localMinutes,
        targets: Object.fromEntries(goalFields.map((field) => [field, targets[field]])),
      })
      const { settings: curSettings } = await saveAiUsage(settings, providerUsage)
      return sendJson(res, 200, {
        ...result,
        mealIdeas: filterMealIdeas(result.mealIdeas, userState.profile),
        aiStatus: sanitizePublicState(userState, curSettings).aiStatus,
      })
    } catch (err) {
      await saveAiUsage(settings, {
        tokens: {},
        meta: {
          action: 'recommendations',
          model: settings.aiConfig.textModel,
          status: 'error',
          summary: describeAiFailureSummary(err),
        },
      }, err)
      return sendAiFailure(res, err)
    }
  }

  return sendJson(res, 404, { error: 'Метод не найден' })
}

export async function handleRequest(req, res) {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const requestHost = new URL(`http://${req.headers.host || '127.0.0.1'}`).hostname
    if (!external && !LOCAL_HOSTS.has(requestHost)) {
      return sendJson(res, 403, { error: 'Доступ разрешён с локального адреса' })
    }
    const healthCheck = req.method === 'GET' && (urlObj.pathname === '/api/health' || urlObj.pathname === '/api/health/ready')
    const adminPath = /^\/(?:api\/admin(?:\/|$)|admin(?:\/|$))/.test(urlObj.pathname)
    if (accessHash && !healthCheck && (!maxMode || adminPath)) {
      const auth = req.headers.authorization || ''
      const credentials = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64') : Buffer.alloc(0)
      if (!timingSafeEqual(accessHash, createHash('sha256').update(credentials).digest())) {
        return sendJson(res, 401, { error: 'Для доступа к DIETICA требуется вход' }, { 'WWW-Authenticate': 'Basic realm="DIETICA", charset="UTF-8"' })
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginMutation(req)) {
      return sendJson(res, 403, { error: 'Запрос с другого сайта отклонён' })
    }
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj)
    } else {
      serveStatic(req, res, urlObj.pathname)
    }
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Внутренняя ошибка сервера' })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  validateStartupEnv()
  await enableLocalDevStorageIfNeeded()
  const server = http.createServer(handleRequest)
  server.listen(PORT, HOST, () => {
    console.log(`Сервер DIETICA запущен на ${HOST}:${PORT}`)
  })
  const shutdown = () => {
    localDevPool?.flushPersistSync?.()
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('exit', () => {
    localDevPool?.flushPersistSync?.()
  })
}
