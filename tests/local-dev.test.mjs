import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'

process.env.HOST = '127.0.0.1'
delete process.env.DATABASE_URL
delete process.env.POSTGRES_HOST
delete process.env.SETUP_TOKEN
delete process.env.DIETICA_MAX_MODE

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dietica-local-dev-'))
const dataDir = path.join(tempDir, 'data')
const persistPath = path.join(dataDir, 'local-pg-state.json')
fs.mkdirSync(dataDir, { recursive: true })
fs.writeFileSync(
  path.join(dataDir, 'db.json'),
  JSON.stringify({
    profile: { name: 'Локальный профиль', dailyCalories: 2100 },
    diary: [
      {
        id: 'legacy-1',
        foodId: 'dish-omlet',
        name: 'Омлет',
        mealType: 'breakfast',
        grams: 180,
        kcalPer100: 154,
        proteinPer100: 10.6,
        fatPer100: 11.4,
        carbsPer100: 1.9,
        fiberPer100: 0,
        kcal: 277,
        protein: 19.1,
        fat: 20.5,
        carbs: 3.4,
        fiber: 0,
        date: '2026-12-06',
        createdAt: '2026-12-06T08:00:00.000Z',
        source: 'manual',
      },
    ],
    customFoods: [],
    favorites: ['dish-omlet'],
    aiConfig: { baseUrl: 'https://api.positionapi.ru/v1', model: 'gemini-2.5-flash' },
    admin: { passwordHash: 'scrypt_hash', salt: 'testsalt', isDefaultPassword: false },
  }),
)

const { handleRequest, enableLocalDevStorageIfNeeded } = await import('../server/index.mjs')
const { createInMemorySqlPool } = await import('../server/local-dev-pg.mjs')

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function request(method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1', ...headers }, socket: { remoteAddress: '127.0.0.1' } })
  let status
  let responseHeaders
  let result
  await handleRequest(req, {
    writeHead(code, outgoing) { status = code; responseHeaders = outgoing },
    end(data) { result = JSON.parse(data) },
  })
  return { status, result, headers: responseHeaders }
}

test('Локальный Windows-режим без PostgreSQL импортирует данные, работает на localhost и сохраняет файл состояния', async () => {
  const enabled = await enableLocalDevStorageIfNeeded({ dataDir, persistPath })
  assert.equal(enabled, true)
  assert.equal(fs.existsSync(persistPath), true)

  const sess = await request('GET', '/api/auth/session')
  assert.equal(sess.status, 200)
  assert.equal(sess.result.authenticated, true)
  assert.equal(sess.result.adminInitialized, true)
  assert.equal(sess.result.user.displayName, 'Локальный профиль')

  const state = await request('GET', '/api/state')
  assert.equal(state.status, 200)
  assert.equal(state.result.diary.length, 1)
  assert.equal(state.result.diary[0].name, 'Омлет')

  const logout = await request('POST', '/api/auth/logout')
  assert.equal(logout.status, 200)
  const setCookie = Array.isArray(logout.headers['Set-Cookie']) ? logout.headers['Set-Cookie'].join('; ') : logout.headers['Set-Cookie']
  assert.match(setCookie, /dietica_local_logged_out=1/)

  const afterLogoutState = await request('GET', '/api/state', undefined, { cookie: 'dietica_local_logged_out=1' })
  assert.equal(afterLogoutState.status, 401)

  const reloadedPool = createInMemorySqlPool({ persistPath })
  assert.equal(reloadedPool.tables.diary_entries.size, 1)

  // При явной настройке PostgreSQL или SETUP_TOKEN локальный fallback никогда не включается
  process.env.SETUP_TOKEN = 'prod-setup-token-more-than-24-chars'
  assert.equal(await enableLocalDevStorageIfNeeded({ dataDir, persistPath }), false)
  delete process.env.SETUP_TOKEN
})
