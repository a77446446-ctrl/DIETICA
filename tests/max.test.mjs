import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { Pool } from 'undici'
import { createMockPgPool } from './helpers/mock-pg.mjs'

const botToken = 'token-for-mocked-max'
const sharedPassword = 'test-password-for-http'
process.env.KALORIUM_APP_PASSWORD = sharedPassword
process.env.SESSION_SECRET = 'test-secret-with-more-than-thirty-two-characters'
process.env.SETUP_TOKEN = 'max-test-setup-token-24-chars'
process.env.DIETICA_MAX_MODE = '1'
process.env.HOST = '127.0.0.1'

const pool = createMockPgPool()
const { setTestPool } = await import('../server/pg.mjs')
setTestPool(pool)
const { runMigrations } = await import('../server/migrate.mjs')
await runMigrations(pool, { appPassword: '' })

const { handleRequest } = await import('../server/index.mjs?max-suite')
const basic = { authorization: 'Basic ' + Buffer.from(`kalorium:${sharedPassword}`).toString('base64') }

test('Диктовка в MAX запрашивает только микрофон и учитывает отказ и отмену', async () => {
  const { requestMaxMicrophoneAccess } = await import('../src/lib/max.ts')
  const app = { location: { hash: '' }, WebApp: undefined }
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: app, configurable: true })
  try {
    const request = new AbortController()
    assert.equal(await requestMaxMicrophoneAccess(request.signal), false)
    app.location.hash = '#WebAppData=test'
    const calls = []
    const permissions = {
      async init() { calls.push('init'); this.isInited = true },
      async requestAccess(scopes) {
        calls.push(scopes)
        return { mic: { appAccessGranted: true, systemAccessGranted: true } }
      },
    }
    app.WebApp = { PermissionsManager: permissions }
    assert.equal(await requestMaxMicrophoneAccess(request.signal), true)
    assert.deepEqual(calls, ['init', ['mic']])
    permissions.requestAccess = async () => {
      throw { error: { code: 'client.permissions_request_access.mic_app_permission_denied' } }
    }
    await assert.rejects(requestMaxMicrophoneAccess(request.signal), /Безопасность → Мини-приложения/)
    permissions.requestAccess = async () => ({ mic: { appAccessGranted: true, systemAccessGranted: false } })
    await assert.rejects(requestMaxMicrophoneAccess(request.signal), /настройках браузера или устройства/)
    request.abort()
    await assert.rejects(requestMaxMicrophoneAccess(request.signal), { name: 'AbortError' })
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else delete globalThis.window
  }
})

async function request(method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1', ...headers }, socket: { remoteAddress: '127.0.0.1' } })
  let status, output, responseHeaders
  await handleRequest(req, {
    writeHead(code, response) { status = code; responseHeaders = response },
    end(data) { output = JSON.parse(data) },
  })
  return { status, output, headers: responseHeaders }
}

function makeLaunch(id, name, queryId, { age = 0, source = 'pilot' } = {}) {
  const values = [
    ['auth_date', String(Math.floor(Date.now() / 1000) - age)], ['query_id', queryId],
    ['start_param', source], ['user', `{"id":${id},"first_name":${JSON.stringify(name)}}`],
  ]
  const key = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const hash = createHmac('sha256', key).update(values.map(([key, value]) => `${key}=${value}`).join('\n')).digest('hex')
  return new URLSearchParams([...values, ['hash', hash]]).toString()
}

test('MAX защищает дневники, хранит их раздельно и считает подтверждённые открытия', async (t) => {
  assert.equal((await request('GET', '/api/state')).status, 401)
  assert.equal((await request('GET', '/api/state', undefined, basic)).status, 401)
  assert.equal((await request('POST', '/api/max/session', { initData: 'test' })).status, 503)
  assert.equal((await request('GET', '/api/admin/max', undefined, basic)).status, 401)

  const setup = await request('POST', '/api/admin/setup', {
    setupToken: process.env.SETUP_TOKEN,
    password: 'StrongMaxAdminPassword123',
  }, basic)
  assert.equal(setup.status, 201)
  const admin = { ...basic, cookie: setup.headers['Set-Cookie'].split(';')[0] }
  const sessionBeforeBot = await request('GET', '/api/auth/session')
  assert.equal(sessionBeforeBot.output.adminInitialized, true)
  assert.equal(sessionBeforeBot.output.maxMode, true)
  assert.equal(sessionBeforeBot.output.launchUrl, null)
  assert.equal((await request('POST', '/api/auth/register', { username: 'test-max', password: 'TestPassword123' })).status, 401)
  assert.equal((await request('GET', '/api/admin/session', undefined, admin)).output.authenticated, true)

  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://platform-api2.max.ru/me')
    assert.ok(opts.dispatcher instanceof Pool)
    assert.equal(opts.redirect, 'error')
    if (opts.headers.Authorization === 'test-tls-failure') {
      throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
    }
    if (opts.headers.Authorization === 'test-dns-failure') {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
    }
    if (opts.headers.Authorization === 'test-max-timeout') {
      throw new DOMException('Timed out', 'TimeoutError')
    }
    return opts.headers.Authorization === botToken
      ? Response.json({ username: 'DieticaTestBot', first_name: 'DIETICA' })
      : Response.json({}, { status: 401 })
  })
  for (const [token, expected] of [
    ['test-tls-failure', /сертификаты Минцифры/],
    ['test-dns-failure', /через DNS/],
    ['test-max-timeout', /не ответил за 7 секунд/],
  ]) {
    const failed = await request('PUT', '/api/admin/max', { token }, admin)
    assert.equal(failed.status, 502)
    assert.match(failed.output.error, expected)
    assert.equal(failed.output.error.includes(token), false)
  }
  assert.equal((await request('GET', '/api/admin/max', undefined, admin)).output.configured, false)
  const saved = await request('PUT', '/api/admin/max', { token: botToken }, admin)
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.output.launchUrl, 'https://max.ru/DieticaTestBot?startapp')
  assert.equal((await request('GET', '/api/auth/session')).output.launchUrl, saved.output.launchUrl)
  assert.equal(JSON.stringify(saved.output).includes(botToken), false)
  const rejected = await request('PUT', '/api/admin/max', { token: 'invalid-test-token' }, admin)
  assert.equal(rejected.status, 502)
  assert.equal(rejected.output.error, 'MAX отклонил токен бота')
  assert.equal((await request('PUT', '/api/admin/max', { token: '' }, admin)).status, 200)

  const firstId = '9007199254740992'
  const secondId = '9007199254740993'
  const launch = makeLaunch(firstId, 'Наталья', 'q1')
  for (const invalid of [launch + '&auth_date=0', launch.replace('pilot', 'tampered'), makeLaunch(firstId, 'Наталья', 'old', { age: 700 })]) {
    assert.equal((await request('POST', '/api/max/session', { initData: invalid })).status, 401)
  }
  const open = async (initData) => {
    const response = await request('POST', '/api/max/session', { initData })
    assert.equal(response.status, 200)
    return { authorization: `Bearer ${response.output.token}` }
  }
  const first = await open(launch)
  const second = await open(makeLaunch(secondId, 'Павел', 'q2', { source: 'direct' }))
  const state = (headers) => request('GET', '/api/state', undefined, headers).then((response) => response.output)
  assert.equal((await state(first)).profile.name, 'Наталья')
  assert.equal((await state(second)).profile.name, 'Павел')
  assert.deepEqual((await state(first)).diary, [])
  assert.equal((await request('GET', '/api/admin/max/stats', undefined, first)).status, 401)

  await request('PUT', '/api/profile', { name: 'Личный профиль' }, first)
  const diary = await request('POST', '/api/diary', { name: 'Личная запись', grams: 100 }, first)
  assert.equal(diary.status, 201)
  const id = diary.output.created[0].id
  assert.equal((await request('PATCH', `/api/diary/${id}`, { name: 'Подмена' }, second)).status, 404)
  const food = await request('POST', '/api/custom-foods', { name: 'Личный рецепт', barcode: '9871234567893' }, first)
  assert.equal(food.status, 201)
  assert.equal(food.output.contributed, false)
  assert.deepEqual((await state(second)).customFoods, [])
  assert.deepEqual((await state(second)).diary, [])

  await open(launch)
  const reopened = await open(makeLaunch(firstId, 'Новое имя из MAX', 'q3'))
  assert.equal((await state(reopened)).profile.name, 'Личный профиль')
  assert.equal((await state(reopened)).diary[0].id, id)
  assert.equal((await state(reopened)).customFoods[0].name, 'Личный рецепт')
  const stats = await request('GET', '/api/admin/max/stats?days=7', undefined, admin)
  assert.deepEqual(stats.output, { days: 7, uniqueUsers: 2, opens: 3, sources: [
    { source: 'pilot', uniqueUsers: 1, opens: 2 }, { source: 'direct', uniqueUsers: 1, opens: 1 },
  ] })

  const catalog = await request('GET', '/api/admin/catalog?source=catalog', undefined, admin)
  assert.equal(catalog.status, 200)
  assert.ok(catalog.output.catalogTotal > 16000)
  assert.equal(catalog.output.items.length, 24)
  assert.ok(catalog.output.items.every(({ source }) => source === 'catalog'))
})
