import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT_DIR = path.resolve(__dirname, '..')

let injectedPool = null
let sharedPool = null

export function setTestPool(pool) {
  injectedPool = pool
  sharedPool = pool
}

export function buildDatabaseUrlFromEnv({ migrator = false } = {}) {
  const direct = migrator ? process.env.DATABASE_MIGRATE_URL : process.env.DATABASE_URL
  if (direct && direct.trim()) return direct.trim()

  const host = (process.env.POSTGRES_HOST || '').trim()
  const db = (process.env.POSTGRES_DB || 'dietica').trim()
  const port = (process.env.POSTGRES_PORT || '5432').trim()
  const user = migrator
    ? (process.env.POSTGRES_MIGRATOR_USER || 'dietica_migrator').trim()
    : (process.env.POSTGRES_APP_USER || 'dietica_app').trim()
  const password = migrator
    ? (process.env.POSTGRES_MIGRATOR_PASSWORD || '').trim()
    : (process.env.POSTGRES_APP_PASSWORD || '').trim()

  if (!host || !password) return ''
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`
}

export async function createPgPool(connectionString, opts = {}) {
  let pgMod
  try {
    pgMod = await import('pg')
  } catch (err) {
    throw new Error('Драйвер PostgreSQL (пакет pg) не установлен. Выполните npm install.', { cause: err })
  }
  const Pool = pgMod.Pool || pgMod.default?.Pool
  return new Pool({
    connectionString,
    max: opts.max ?? 12,
    idleTimeoutMillis: opts.idleTimeoutMillis ?? 30000,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 5000,
  })
}

export async function getPool() {
  if (injectedPool) return injectedPool
  if (sharedPool) return sharedPool
  const conn = buildDatabaseUrlFromEnv({ migrator: false })
  if (!conn) {
    throw new Error('Не задано подключение к PostgreSQL (укажите DATABASE_URL или POSTGRES_HOST и POSTGRES_APP_PASSWORD)')
  }
  sharedPool = await createPgPool(conn)
  return sharedPool
}

export async function withTransaction(fn, customPool) {
  const pool = customPool || (await getPool())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // Игнорируем ошибку отката при разорванном соединении
    }
    throw err
  } finally {
    client.release()
  }
}

export async function checkDatabaseReady(timeoutMs = 2000) {
  const pool = await getPool()
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Таймаут проверки базы данных')), timeoutMs),
  )
  const probe = (async () => {
    const res = await pool.query('SELECT COUNT(*)::int AS cnt FROM schema_migrations')
    const count = Number(res.rows?.[0]?.cnt || 0)
    if (count < 1) {
      throw new Error('Схема базы данных не инициализирована (нет применённых миграций)')
    }
    return { ok: true, migrations: count }
  })()
  return Promise.race([probe, timer])
}
