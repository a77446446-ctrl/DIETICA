import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BUILTIN_FOODS } from '../src/data/foods.ts'
import { FOOD_REFERENCES } from './food-references.mjs'
import { buildDatabaseUrlFromEnv, createPgPool, ROOT_DIR } from './pg.mjs'

const MIGRATIONS_DIR = path.join(ROOT_DIR, 'server', 'migrations')
const ADVISORY_LOCK_KEY = 74291042

function decodeEntities(str) {
  return String(str || '')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#0?39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeText(str) {
  return decodeEntities(str)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9.%+\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Недопустимое имя роли PostgreSQL: ${name}`)
  }
  return `"${name}"`
}

function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function resolveCatalogPath() {
  const candidates = [
    path.join(ROOT_DIR, 'catalog', 'catalog.json'),
    path.join(ROOT_DIR, 'data', 'catalog.json'),
  ]
  return candidates.find((p) => fs.existsSync(p)) || ''
}

export function buildCatalogSeedRows() {
  const seen = new Set()
  const rows = []
  const push = (item, defaultSource) => {
    if (!item?.id || !item?.name || seen.has(item.id)) return
    seen.add(item.id)
    const stores = Array.isArray(item.stores) ? item.stores : []
    const synonyms = Array.isArray(item.synonyms) ? item.synonyms : []
    const nameNorm = normalizeText(item.name)
    const brandNorm = normalizeText(item.brand || '')
    const storeNorm = stores.map((s) => normalizeText(s)).join(' ')
    const synNorm = synonyms.map((s) => normalizeText(s)).join(' ')
    const searchNorm = `${nameNorm} ${brandNorm} ${storeNorm} ${synNorm} ${item.barcode || ''}`.trim()
    rows.push({
      id: String(item.id),
      name: String(item.name).slice(0, 140),
      name_norm: nameNorm,
      search_norm: searchNorm,
      category: String(item.category || 'Готовые блюда'),
      icon_key: String(item.iconKey || 'dish'),
      kcal_per_100: Math.round(Number(item.kcalPer100 || 0)),
      protein_per_100: Number(item.proteinPer100 || 0),
      fat_per_100: Number(item.fatPer100 || 0),
      carbs_per_100: Number(item.carbsPer100 || 0),
      fiber_per_100: Number(item.fiberPer100 || 0),
      default_grams: Math.max(1, Math.round(Number(item.defaultGrams || 100))),
      portions: Array.isArray(item.portions) ? item.portions : [{ label: '100 г', grams: 100 }],
      synonyms,
      image_url: item.imageUrl || null,
      brand: item.brand || null,
      stores,
      barcode: item.barcode ? String(item.barcode).replace(/\D/g, '') : null,
      source: item.source || defaultSource,
      nutrition_reference: item.nutritionReference || null,
    })
  }

  for (const item of BUILTIN_FOODS) push(item, 'builtin')
  for (const item of FOOD_REFERENCES) push(item, 'reference')

  const catPath = resolveCatalogPath()
  let catalogHashInput = `builtin:${BUILTIN_FOODS.length}|ref:${FOOD_REFERENCES.length}`
  if (catPath) {
    const rawText = fs.readFileSync(catPath, 'utf8')
    const parsed = JSON.parse(rawText)
    const list = Array.isArray(parsed?.items) ? parsed.items : []
    for (const item of list) push(item, 'catalog')
    catalogHashInput += `|cat:${crypto.createHash('sha256').update(rawText).digest('hex')}`
  }

  const checksum = crypto.createHash('sha256').update(catalogHashInput).digest('hex')
  return { rows, checksum }
}

export function createInitialSettingsPayload() {
  return {
    aiConfig: {
      apiKey: '',
      aiEnabled: true,
      baseUrl: 'https://positionapi.top/v1',
      checkUrl: 'https://positionapi.top/check',
      balanceApiUrl: '',
      visionModel: 'gemini-3.8-flash',
      textModel: 'gpt-5.4-mini',
      autoLog: true,
      autoLogConfidence: 0.72,
      internalTokenMultiplier: 1,
    },
    tokenStats: {
      packageTotal: 100000000,
      remainingTokens: null,
      usedTokens: 0,
      requestsTotal: 0,
      appRequests: 0,
      appTokensUsed: 0,
      firstRequestAt: null,
      lastRequestAt: null,
      dailyAvgTokens: 0,
      estimatedDaysLeft: null,
      tierLabel: 'Не подключён',
      lastCheckStatus: 'not_configured',
      lastCheckMessage: 'API-ключ ещё не указан в админ-панели',
      lastCheckedAt: null,
      lastLatencyMs: null,
      lastBalanceSource: 'none',
      availableModels: [],
    },
    maxConfig: {},
  }
}

export async function runMigrations(pool, options = {}) {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY])

    // 1. Гарантируем существование таблицы версий до проверки списка миграций
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    const appliedRes = await client.query('SELECT version FROM schema_migrations')
    const applied = new Set(appliedRes.rows.map((r) => r.version))

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort()

    for (const file of files) {
      if (applied.has(file)) continue
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file])
        await client.query('COMMIT')
        console.log(`[migrate] Применена миграция ${file}`)
      } catch (err) {
        await client.query('ROLLBACK')
        throw new Error(`Ошибка в миграции ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
      }
    }

    // 2. Создаём/обновляем ограниченную роль приложения (если задан пароль и не отключено для тестов)
    const appUser = (options.appUser || process.env.POSTGRES_APP_USER || 'dietica_app').trim()
    const appPass = (options.appPassword ?? process.env.POSTGRES_APP_PASSWORD ?? '').trim()
    const dbName = (options.dbName || process.env.POSTGRES_DB || 'dietica').trim()

    if (appPass) {
      const ident = quoteIdent(appUser)
      const passLit = quoteLiteral(appPass)
      const dbIdent = quoteIdent(dbName)
      const roleCheck = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appUser])
      if (roleCheck.rowCount === 0) {
        await client.query(
          `CREATE ROLE ${ident} WITH LOGIN PASSWORD ${passLit} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
        )
        console.log(`[migrate] Создана роль приложения ${appUser} с минимальными правами`)
      } else {
        await client.query(`ALTER ROLE ${ident} WITH LOGIN PASSWORD ${passLit}`)
      }
      await client.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO ${ident}`)
      await client.query(`GRANT USAGE ON SCHEMA public TO ${ident}`)
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ident}`)
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ident}`)
      await client.query(`REVOKE INSERT, UPDATE, DELETE ON TABLE schema_migrations FROM ${ident}`)
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ident}`)
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${ident}`)
    }

    // 3. Базовые пустые настройки (без секретов и данных продавца)
    const initial = createInitialSettingsPayload()
    await client.query(
      `INSERT INTO app_settings (id, ai_config, token_stats, max_config)
       VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(initial.aiConfig), JSON.stringify(initial.tokenStats), JSON.stringify(initial.maxConfig)],
    )

    // 4. Загрузка публичного справочника продуктов (только если изменилась контрольная сумма)
    const { rows, checksum } = buildCatalogSeedRows()
    const metaRes = await client.query("SELECT value FROM app_meta WHERE key = 'catalog_checksum'")
    const prevChecksum = metaRes.rows?.[0]?.value || ''

    if (prevChecksum !== checksum && rows.length > 0) {
      await client.query('BEGIN')
      try {
        const chunkSize = 400
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize)
          const values = []
          const placeholders = chunk.map((r, idx) => {
            const base = idx * 19
            values.push(
              r.id,
              r.name,
              r.name_norm,
              r.search_norm,
              r.category,
              r.icon_key,
              r.kcal_per_100,
              r.protein_per_100,
              r.fat_per_100,
              r.carbs_per_100,
              r.fiber_per_100,
              r.default_grams,
              JSON.stringify(r.portions),
              JSON.stringify(r.synonyms),
              r.image_url,
              r.brand,
              JSON.stringify(r.stores),
              r.barcode,
              r.source,
            )
            // nutrition_reference передаём 20-м параметром
            values.push(r.nutrition_reference ? JSON.stringify(r.nutrition_reference) : null)
            const base20 = idx * 20
            return `($${base20 + 1}, NULL, $${base20 + 2}, $${base20 + 3}, $${base20 + 4}, $${base20 + 5}, $${base20 + 6}, $${base20 + 7}, $${base20 + 8}, $${base20 + 9}, $${base20 + 10}, $${base20 + 11}, $${base20 + 12}, $${base20 + 13}::jsonb, $${base20 + 14}::jsonb, $${base20 + 15}, $${base20 + 16}, $${base20 + 17}::jsonb, $${base20 + 18}, $${base20 + 19}, $${base20 + 20}::jsonb)`
          })
          await client.query(
            `INSERT INTO foods (
              id, owner_user_id, name, name_norm, search_norm, category, icon_key,
              kcal_per_100, protein_per_100, fat_per_100, carbs_per_100, fiber_per_100,
              default_grams, portions, synonyms, image_url, brand, stores, barcode, source, nutrition_reference
            ) VALUES ${placeholders.join(', ')}
            ON CONFLICT (id) DO UPDATE SET
              name = EXCLUDED.name,
              name_norm = EXCLUDED.name_norm,
              search_norm = EXCLUDED.search_norm,
              category = EXCLUDED.category,
              icon_key = EXCLUDED.icon_key,
              kcal_per_100 = EXCLUDED.kcal_per_100,
              protein_per_100 = EXCLUDED.protein_per_100,
              fat_per_100 = EXCLUDED.fat_per_100,
              carbs_per_100 = EXCLUDED.carbs_per_100,
              fiber_per_100 = EXCLUDED.fiber_per_100,
              default_grams = EXCLUDED.default_grams,
              portions = EXCLUDED.portions,
              synonyms = EXCLUDED.synonyms,
              image_url = EXCLUDED.image_url,
              brand = EXCLUDED.brand,
              stores = EXCLUDED.stores,
              barcode = EXCLUDED.barcode,
              nutrition_reference = EXCLUDED.nutrition_reference
            WHERE foods.source IN ('builtin', 'catalog', 'reference')`,
            values,
          )
        }
        await client.query(
          `INSERT INTO app_meta (key, value, updated_at) VALUES ('catalog_checksum', $1, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [checksum],
        )
        await client.query('COMMIT')
        console.log(`[migrate] Синхронизирован справочник продуктов: ${rows.length} позиций`)
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY])
    } catch {
      // ignore
    }
    client.release()
  }
}

async function main() {
  const conn = buildDatabaseUrlFromEnv({ migrator: true }) || buildDatabaseUrlFromEnv({ migrator: false })
  if (!conn) {
    console.error('[migrate] Не задана строка подключения к PostgreSQL (DATABASE_MIGRATE_URL или POSTGRES_HOST + POSTGRES_MIGRATOR_PASSWORD)')
    process.exit(1)
  }
  const pool = await createPgPool(conn, { max: 3 })
  try {
    await runMigrations(pool)
    console.log('[migrate] Миграции и подготовка базы завершены успешно.')
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[migrate] Критическая ошибка:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
