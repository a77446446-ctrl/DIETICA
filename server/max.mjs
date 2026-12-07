import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { getCACertificates } from 'node:tls'
import { Pool } from 'undici'
import { getPool, withTransaction } from './pg.mjs'

export const maxMode = process.env.DIETICA_MAX_MODE === '1'
const maxApiOrigin = 'https://platform-api2.max.ru'
// Дополнительные сертификаты Минцифры используются только в соединениях с MAX.
const maxApiPool = new Pool(maxApiOrigin, {
  connect: { ca: [...getCACertificates('default'), readFileSync(new URL('./max-ca.pem', import.meta.url), 'utf8')] },
})
const launchTtl = 5 * 60
const moscowCalendar = new Intl.DateTimeFormat('en', {
  timeZone: 'Europe/Moscow',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function moscowDay(now) {
  const parts = Object.fromEntries(moscowCalendar.formatToParts(now).map(({ type, value }) => [type, value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function tokenKey() {
  const secret = process.env.SESSION_SECRET || ''
  if (secret.length < 32) throw new Error('Для хранения токена MAX задайте SESSION_SECRET от 32 символов')
  return createHmac('sha256', secret).update('dietica/max-token/v1').digest()
}

export function sealMaxToken(token) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', tokenKey(), nonce)
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url')
}

export function readMaxToken(settings) {
  if (!settings?.maxConfig?.encryptedToken) return ''
  const bytes = Buffer.from(settings.maxConfig.encryptedToken, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', tokenKey(), bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
}

export async function inspectMaxBot(token) {
  const signal = AbortSignal.timeout(7000)
  let response
  let data
  try {
    response = await fetch(`${maxApiOrigin}/me`, {
      headers: { Authorization: token },
      dispatcher: maxApiPool,
      redirect: 'error',
      signal,
    })
    if (response.ok) data = await response.json()
  } catch (error) {
    const code = error?.cause?.code
    if (signal.aborted || error?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
      throw new Error('MAX не ответил за 7 секунд. Проверьте исходящее HTTPS-подключение контейнера app.')
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      throw new Error('MAX недоступен. Контейнер app не смог разрешить platform-api2.max.ru через DNS.')
    }
    if (['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(code)) {
      throw new Error('MAX недоступен. Node.js не доверяет цепочке TLS. Проверьте сертификаты Минцифры в server/max-ca.pem.')
    }
    if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
      throw new Error('MAX недоступен. Проверьте срок действия, домен сертификата TLS и время сервера.')
    }
    if (error instanceof SyntaxError) throw new Error('MAX вернул ответ в неожиданном формате')
    throw new Error('MAX недоступен. Проверьте исходящее подключение контейнера app к platform-api2.max.ru:443.')
  }
  if (!response.ok) {
    throw new Error(
      response.status === 401
        ? 'MAX отклонил токен бота'
        : `MAX вернул код ${response.status}`,
    )
  }
  const username = String(data?.username || '')
  if (!/^[A-Za-z0-9_]{2,64}$/.test(username)) throw new Error('MAX не вернул имя бота для ссылки')
  return { username, name: String(data.first_name || username).slice(0, 140) }
}

export function publicMaxConfig(settings) {
  const username = settings?.maxConfig?.username
  return { enabled: maxMode, launchUrl: username ? `https://max.ru/${username}?startapp` : null }
}

export function adminMaxConfig(settings) {
  return {
    ...publicMaxConfig(settings),
    configured: Boolean(settings?.maxConfig?.encryptedToken),
    username: settings?.maxConfig?.username || '',
    botName: settings?.maxConfig?.botName || '',
    checkedAt: settings?.maxConfig?.checkedAt || null,
  }
}

export function validateMaxLaunch(initData, token, now = Date.now()) {
  if (typeof initData !== 'string' || !initData || initData.length > 16000 || !token) return null
  const params = new URLSearchParams(initData)
  const fields = [...params.keys()]
  if (new Set(fields).size !== fields.length) return null
  const signature = params.get('hash') || ''
  if (!/^[a-f0-9]{64}$/i.test(signature)) return null
  params.delete('hash')
  params.sort()
  const message = [...params].map(([key, value]) => `${key}=${value}`).join('\n')
  const key = createHmac('sha256', 'WebAppData').update(token).digest()
  const expected = createHmac('sha256', key).update(message).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return null

  const timestamp = params.get('auth_date') || ''
  const age = Math.floor(now / 1000) - Number(timestamp)
  if (!/^\d{1,12}$/.test(timestamp) || age < -30 || age > launchTtl) return null
  const userJson = params.get('user')
  if (!userJson) return null
  let user
  try {
    user = JSON.parse(userJson, (field, value, context) =>
      field === 'id' && typeof value === 'number' ? context.source : value,
    )
  } catch {
    return null
  }
  // ID MAX может быть 64-битным. Сохраняем исходные цифры без преобразования в Number.
  if (!/^[1-9]\d{0,19}$/.test(user?.id || '')) return null
  const source = params.get('start_param') || ''
  return {
    userId: createHash('sha256').update(`max:${user.id}`).digest('hex'),
    name: typeof user.first_name === 'string' ? user.first_name.trim().slice(0, 80) : '',
    source: /^[a-zA-Z0-9_-]{1,64}$/.test(source) ? source : 'direct',
    eventId: expected.toString('hex'),
  }
}

export async function recordMaxOpen(launch, now = Date.now()) {
  const expiresAt = new Date(now + (launchTtl + 30) * 1000).toISOString()
  const date = moscowDay(now)
  await withTransaction(async (client) => {
    await client.query('DELETE FROM max_activity_receipts WHERE expires_at < $1', [new Date(now).toISOString()])
    const inserted = await client.query(
      `INSERT INTO max_activity_receipts (event_id, expires_at) VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [launch.eventId, expiresAt],
    )
    if (inserted.rowCount === 0) return
    await client.query(
      `INSERT INTO max_activity_daily (day_msk, user_id_hash, source, opens)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (day_msk, user_id_hash, source) DO UPDATE SET opens = max_activity_daily.opens + 1`,
      [date, launch.userId, launch.source],
    )
  })
}

export async function maxStats(days, now = Date.now()) {
  const today = moscowDay(now)
  const lastDay = new Date(`${today}T00:00:00Z`)
  lastDay.setUTCDate(lastDay.getUTCDate() - days + 1)
  const firstDay = lastDay.toISOString().slice(0, 10)
  const pool = await getPool()
  const res = await pool.query(
    `SELECT user_id_hash, source, opens FROM max_activity_daily
     WHERE day_msk >= $1 AND day_msk <= $2`,
    [firstDay, today],
  )
  const users = new Set()
  const sources = new Map()
  let opens = 0
  for (const row of res.rows) {
    const count = Number(row.opens || 0)
    users.add(row.user_id_hash)
    opens += count
    const totals = sources.get(row.source) || { source: row.source, opens: 0, users: new Set() }
    totals.opens += count
    totals.users.add(row.user_id_hash)
    sources.set(row.source, totals)
  }
  return {
    days,
    opens,
    uniqueUsers: users.size,
    sources: [...sources.values()]
      .map((row) => ({ source: row.source, opens: row.opens, uniqueUsers: row.users.size }))
      .sort((a, b) => b.opens - a.opens || a.source.localeCompare(b.source)),
  }
}
