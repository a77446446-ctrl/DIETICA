import crypto from 'node:crypto'
import { BUILTIN_FOODS, FOOD_CATEGORIES } from '../src/data/foods.ts'
import {
  analyzeTextLocally,
  extractStoreMention,
  getFoodTextSegments,
  getMentionedFoodPortion,
  getSugarSpoonPortion,
  guessMealBySchedule,
  matchesPhotoFoodName,
  parseMilkPhrase,
  preservesFoodTraits,
  scoreFoodSearchRelevance,
} from '../src/lib/nutrition.ts'
import { mapFoodRow } from './db.mjs'
import { FOOD_REFERENCES } from './food-references.mjs'
import { getPool, withTransaction } from './pg.mjs'

const STORE_CANONICAL = [
  [/пят[её]роч|pyaterochka|5ka/i, 'Пятёрочка'],
  [/магнит|magnit/i, 'Магнит'],
  [/вкусвилл|vkusvill|изб[её]нк/i, 'ВкусВилл'],
  [/перекр[её]ст|perekrestok/i, 'Перекрёсток'],
  [/лент[аы]|lenta/i, 'Лента'],
  [/ашан|auchan/i, 'Ашан'],
  [/дикси|dixy/i, 'Дикси'],
  [/самокат|samokat/i, 'Самокат'],
  [/о[’'`]?кей|okmarket|o'key|okey/i, 'О’КЕЙ'],
  [/ярче/i, 'Ярче!'],
  [/светофор|svetofor/i, 'Светофор'],
  [/верный|verny/i, 'Верный'],
  [/metro|метро/i, 'METRO'],
  [/азбука вкуса|azbuka/i, 'Азбука Вкуса'],
  [/чижик|chizhik/i, 'Чижик'],
  [/красное\s*&?\s*белое|к&б/i, 'Красное & Белое'],
  [/бристол|bristol/i, 'Бристоль'],
  [/глобус|globus/i, 'Глобус'],
  [/spar|спар/i, 'SPAR'],
  [/ozon|озон/i, 'Ozon'],
  [/яндекс\s*лавк|lavka/i, 'Яндекс Лавка'],
  [/купер|сбермаркет/i, 'Купер'],
  [/монетк|monetka/i, 'Монетка'],
  [/мария-ра/i, 'Мария-Ра'],
]

function decodeHtmlEntities(str) {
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

function normalizeRuText(s) {
  return decodeHtmlEntities(s)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9.%+\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeStoreList(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const out = []
  const seen = new Set()
  for (const part of arr) {
    const clean = String(part || '').replace(/^[a-z]{2}:/i, '').replace(/[-_]+/g, ' ').trim()
    if (!clean || clean.length < 2) continue
    let label = null
    for (const [re, canon] of STORE_CANONICAL) {
      if (re.test(clean)) {
        label = canon
        break
      }
    }
    if (!label && /^[а-яa-z0-9\s.&'-]{2,32}$/i.test(clean)) {
      label = clean.charAt(0).toUpperCase() + clean.slice(1)
    }
    if (label && !seen.has(label.toLowerCase())) {
      seen.add(label.toLowerCase())
      out.push(label)
    }
  }
  return out.slice(0, 6)
}

let cachedIndex = null
let catalogLoadPromise = null

export function invalidateCatalogCache() {
  cachedIndex = null
}

function buildEntryRecord(item, sourceRank = 4) {
  const nameNorm = normalizeRuText(item.name)
  const brandNorm = normalizeRuText(item.brand || '')
  const storeNames = Array.isArray(item.stores) ? item.stores : []
  const storeNorm = storeNames.map((s) => s.toLowerCase())
  const storeSearchNorm = storeNames.map((s) => normalizeRuText(s)).join(' ')
  const synonymsNorm = Array.isArray(item.synonyms) ? item.synonyms.map(normalizeRuText).join(' ') : ''
  const searchNorm = `${nameNorm} ${brandNorm} ${storeSearchNorm} ${synonymsNorm} ${item.barcode || ''}`.trim()
  return {
    item,
    sourceRank,
    hasStores: storeNames.length > 0 ? 1 : 0,
    nameNorm,
    brandNorm,
    storeNames,
    storeSet: new Set(storeNorm),
    searchNorm,
    words: searchNorm.split(' ').filter(Boolean),
  }
}

export async function getSharedCatalogIndex() {
  if (cachedIndex) return cachedIndex
  if (catalogLoadPromise) return catalogLoadPromise

  catalogLoadPromise = (async () => {
    const pool = await getPool()
    const res = await pool.query('SELECT * FROM foods WHERE owner_user_id IS NULL')
    const byId = new Map()
    const byBarcode = new Map()
    const byNameBrand = new Map()
    const entries = []
    let communityCount = 0

    const register = (rawItem) => {
      if (!rawItem?.id || !rawItem?.name || byId.has(rawItem.id)) return
      const src = rawItem.source || 'catalog'
      if (src === 'community' || src === 'barcode' || src === 'ai') communityCount += 1
      byId.set(rawItem.id, rawItem)
      if (rawItem.barcode) {
        byBarcode.set(String(rawItem.barcode).replace(/\D/g, ''), rawItem)
      }
      const key = `${normalizeRuText(rawItem.name)}|${normalizeRuText(rawItem.brand || '')}`
      if (!byNameBrand.has(key)) byNameBrand.set(key, rawItem)

      const rank = src === 'builtin' ? 3 : src === 'community' || src === 'barcode' ? 2 : src === 'reference' ? 0 : 1
      entries.push(buildEntryRecord(rawItem, rank))
    }

    const mapped = res.rows.map(mapFoodRow)
    // Сортируем порядок регистрации: builtin -> community/barcode -> catalog -> reference
    const order = { builtin: 0, community: 1, barcode: 1, ai: 2, catalog: 3, reference: 4 }
    mapped.sort((a, b) => (order[a.source] ?? 3) - (order[b.source] ?? 3))
    for (const item of mapped) {
      if (item.source === 'builtin' || item.source === 'reference' || !catalogQualityIssue(item)) register(item)
    }

    // На случай если таблица справочников ещё пуста в локальном тесте — подстраховка встроенным списком
    for (const item of BUILTIN_FOODS) register({ ...item, source: 'builtin' })
    for (const item of FOOD_REFERENCES) register({ ...item, source: 'reference' })

    cachedIndex = { entries, byId, byBarcode, byNameBrand, communityCount }
    return cachedIndex
  })()

  try {
    return await catalogLoadPromise
  } finally {
    catalogLoadPromise = null
  }
}

function scoreEntryForQuery(entry, qNorm, qTokens, qDigits) {
  if (qDigits && qDigits.length >= 5 && entry.item.barcode === qDigits) return 2000
  if (!qNorm) return 1

  for (const token of qTokens) {
    if (!entry.searchNorm.includes(token)) return 0
  }

  let score = 120 + entry.sourceRank * 25 + entry.hasStores * 15
  if (entry.nameNorm === qNorm) score += 600
  else if (entry.nameNorm.startsWith(qNorm)) score += 260
  else if (entry.nameNorm.includes(qNorm)) score += 140

  let nameHits = 0
  for (const token of qTokens) {
    if (entry.nameNorm.includes(token)) nameHits += 1
  }
  score += nameHits * 55

  if (entry.brandNorm && qTokens.some((t) => entry.brandNorm.includes(t))) score += 45
  if (entry.storeNames.length > 0 && qTokens.some((t) => entry.searchNorm.includes(t))) score += 20
  score -= Math.min(40, Math.round(entry.nameNorm.length / 4))
  return score
}

export async function searchCatalog(userState, params = {}) {
  const base = await getSharedCatalogIndex()
  const customFoods = Array.isArray(userState?.customFoods) ? userState.customFoods : []
  const customEntries = customFoods.map((f) => buildEntryRecord({ ...f, isCustom: true, source: f.source || 'custom' }, 4))

  const tab = String(params.tab || 'all')
  const category = String(params.category || 'Все')
  const storeFilter = String(params.store || 'Все')
  const sortBy = String(params.sort || 'default')
  const qRaw = String(params.q || '').trim()
  const qNorm = normalizeRuText(qRaw)
  const qTokens = qNorm.split(' ').filter((w) => w.length >= 2 || /^\d$/.test(w))
  const qDigits = qRaw.replace(/\D/g, '')
  const limit = Math.max(1, Math.min(200, Number(params.limit) || 60))
  const offset = Math.max(0, Number(params.offset) || 0)

  const favSet = new Set(userState?.favoriteFoodIds || [])
  const recentOrder = new Map((userState?.recentFoodIds || []).map((id, idx) => [id, idx]))
  const savedRefIds = new Set(userState?.profile?.savedReferenceIds || [])

  // Справочники показываем в общем каталоге, если они сохранены пользователем или найдены поиском/фильтром по источнику
  const baseEntries = base.entries.filter(
    (e) => e.item.source !== 'reference' || savedRefIds.has(e.item.id) || params.source === 'reference',
  )

  let pool = [...customEntries, ...baseEntries]
  if (tab === 'favorites') {
    pool = pool.filter((e) => favSet.has(e.item.id))
  } else if (tab === 'recent') {
    pool = pool
      .filter((e) => recentOrder.has(e.item.id))
      .sort((a, b) => (recentOrder.get(a.item.id) ?? 999) - (recentOrder.get(b.item.id) ?? 999))
  } else if (tab === 'custom') {
    pool = customEntries
  } else if (tab === 'stores') {
    pool = pool.filter((e) => e.hasStores > 0)
  } else if (tab === 'community') {
    pool = pool.filter((e) => e.item.source === 'community' || e.item.source === 'barcode' || e.item.source === 'ai')
  }
  if (params.source) pool = pool.filter(({ item }) => item.source === params.source)

  const queryMatched = []
  if (qNorm) {
    for (const entry of pool) {
      const s = scoreEntryForQuery(entry, qNorm, qTokens, qDigits)
      if (s > 0) queryMatched.push({ entry, score: s })
    }
    if (sortBy === 'default') {
      queryMatched.sort((a, b) => b.score - a.score || a.entry.item.name.localeCompare(b.entry.item.name, 'ru'))
    }
  } else {
    for (const entry of pool) {
      queryMatched.push({ entry, score: entry.sourceRank * 10 + entry.hasStores })
    }
  }

  const storeCountsMap = new Map()
  for (const { entry } of queryMatched) {
    for (const st of entry.storeNames) {
      storeCountsMap.set(st, (storeCountsMap.get(st) || 0) + 1)
    }
  }
  const topStores = Array.from(storeCountsMap.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'))
    .slice(0, 18)
    .map(([name, count]) => ({ name, count }))

  const storeLower = storeFilter.toLowerCase()
  const storeMatched =
    storeFilter === 'Все' ? queryMatched : queryMatched.filter(({ entry }) => entry.storeSet.has(storeLower))

  const categoryCounts = {}
  for (const cat of FOOD_CATEGORIES) {
    if (cat !== 'Все') categoryCounts[cat] = 0
  }
  for (const { entry } of storeMatched) {
    const c = entry.item.category || 'Готовые блюда'
    categoryCounts[c] = (categoryCounts[c] || 0) + 1
  }

  const finalEntries =
    category === 'Все' ? storeMatched : storeMatched.filter(({ entry }) => entry.item.category === category)

  if (sortBy === 'name') {
    finalEntries.sort((a, b) => a.entry.item.name.localeCompare(b.entry.item.name, 'ru'))
  } else if (sortBy === 'kcal_asc') {
    finalEntries.sort((a, b) => a.entry.item.kcalPer100 - b.entry.item.kcalPer100 || a.entry.item.name.localeCompare(b.entry.item.name, 'ru'))
  } else if (sortBy === 'kcal_desc') {
    finalEntries.sort((a, b) => b.entry.item.kcalPer100 - a.entry.item.kcalPer100 || a.entry.item.name.localeCompare(b.entry.item.name, 'ru'))
  } else if (sortBy === 'protein_desc') {
    finalEntries.sort((a, b) => b.entry.item.proteinPer100 - a.entry.item.proteinPer100 || a.entry.item.name.localeCompare(b.entry.item.name, 'ru'))
  } else if (!qNorm && tab !== 'recent') {
    finalEntries.sort((a, b) => {
      if (a.entry.sourceRank !== b.entry.sourceRank) return b.entry.sourceRank - a.entry.sourceRank
      if (a.entry.hasStores !== b.entry.hasStores) return b.entry.hasStores - a.entry.hasStores
      return 0
    })
  }

  const sliced = finalEntries.slice(offset, offset + limit).map((x) => x.entry.item)

  return {
    items: sliced,
    total: finalEntries.length,
    catalogTotal: baseEntries.length + customEntries.length,
    communityCount: base.communityCount,
    categoryCounts,
    topStores,
  }
}

export async function getCatalogCounts(userState) {
  const base = await getSharedCatalogIndex()
  const customCount = Array.isArray(userState?.customFoods) ? userState.customFoods.length : 0
  const savedRefIds = new Set(userState?.profile?.savedReferenceIds || [])
  const visibleBase = base.entries.filter((e) => e.item.source !== 'reference' || savedRefIds.has(e.item.id)).length
  return {
    catalogTotal: visibleBase + customCount,
    communityCount: base.communityCount,
  }
}

export async function getFoodsByIds(userState, ids = []) {
  const base = await getSharedCatalogIndex()
  const customMap = new Map((userState?.customFoods || []).map((f) => [f.id, f]))
  const result = []
  const seen = new Set()
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    const found = customMap.get(id) || base.byId.get(id)
    if (found) result.push(found)
  }
  return result
}

function equivalentBarcodes(code) {
  if (!/^(?:\d{8}|\d{12,14})$/.test(code)) return [code]
  const gtin = code.padStart(14, '0')
  return [...new Set([code, ...[14, 13, 12, 8]
    .map((length) => gtin.slice(-length))
    .filter((variant) => variant.padStart(14, '0') === gtin)])]
}

export async function findBarcodeLocally(userState, rawCode) {
  const code = String(rawCode || '').replace(/\D/g, '')
  if (!code) return null
  const codes = equivalentBarcodes(code)
  for (const candidate of codes) {
    const customMatch = userState?.customFoods?.find((food) => String(food.barcode || '').replace(/\D/g, '') === candidate)
    if (customMatch) return customMatch
  }
  const base = await getSharedCatalogIndex()
  return codes.map((candidate) => base.byBarcode.get(candidate)).find(Boolean) || null
}

function round1(val) {
  const n = Number(val)
  return Number.isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : 0
}

function catalogQualityIssue(food, strict = false) {
  const { kcalPer100: kcal, proteinPer100: protein, fatPer100: fat, carbsPer100: carbs } = food
  const values = [kcal, protein, fat, carbs]
  if (values.some((value, i) => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > (i === 0 ? 950 : 100))) {
    return 'Укажите все четыре значения КБЖУ на 100 г числами'
  }
  if (protein + fat + carbs > 100.5) return 'Сумма БЖУ на 100 г превышает 100 г'
  const energy = 4 * (protein + carbs) + 9 * fat
  const minEnergy = 4 * protein + 9 * fat
  const name = normalizeRuText(food.name)
  const breadMissingCarbs = carbs === 0 && kcal > 120 && /(?:^| )хлеб белый(?: |$)/.test(name) &&
    !/(?:безуглевод|кето|низкоуглевод)/.test(name)
  if (breadMissingCarbs || kcal + 25 < minEnergy * 0.75
    || (kcal < 10 && energy >= 50)
    || (strict && Math.abs(kcal - energy) > Math.max(50, Math.max(kcal, energy) * 0.35))) {
    return 'Калорийность и БЖУ не согласуются. Проверьте значения на 100 г'
  }
  return ''
}

export function validateFoodForPublication(food) {
  const issue = catalogQualityIssue(food, true)
  if (issue) throw new Error(issue)
}

export async function listPendingFoods(query, offset = 0, limit = 24) {
  const pool = await getPool()
  const { rows } = await pool.query("SELECT * FROM foods WHERE source = 'pending' AND owner_user_id IS NOT NULL ORDER BY created_at DESC")
  const term = normalizeRuText(query)
  const items = rows.map(mapFoodRow).filter((food) =>
    !term || normalizeRuText(`${food.name} ${food.brand || ''} ${food.barcode || ''}`).includes(term),
  )
  const from = Math.max(0, Number(offset) || 0)
  return { items: items.slice(from, from + limit), total: items.length }
}

export async function moderateFood(foodId, approve) {
  const result = await withTransaction(async (client) => {
    if (approve) await client.query('SELECT pg_advisory_xact_lock(917021)')
    const { rows: [row] } = await client.query("SELECT * FROM foods WHERE id = $1 AND source = 'pending' AND owner_user_id IS NOT NULL FOR UPDATE", [foodId])
    if (!row) return false
    if (approve) {
      const food = mapFoodRow(row)
      validateFoodForPublication(food)
      const { rows: sharedRows } = await client.query('SELECT * FROM foods WHERE owner_user_id IS NULL')
      const existing = food.barcode
        ? sharedRows.some((item) => item.barcode && equivalentBarcodes(food.barcode).includes(item.barcode))
        : sharedRows.some((item) => normalizeRuText(food.name) === normalizeRuText(item.name)
          && normalizeRuText(food.brand) === normalizeRuText(item.brand))
      if (existing) throw new Error('В общем каталоге уже есть такой товар. Оставьте карточку личной.')
      await client.query("UPDATE foods SET source = 'community', owner_user_id = NULL WHERE id = $1", [foodId])
    } else {
      await client.query("UPDATE foods SET source = 'custom' WHERE id = $1", [foodId])
    }
    return true
  })
  if (result && approve) invalidateCatalogCache()
  return result
}

export async function contributeFoodToCatalog(input) {
  const rawName = decodeHtmlEntities(input?.name).slice(0, 140)
  if (!rawName || rawName.length < 2) {
    throw new Error('Укажите название продукта')
  }

  const kcalPer100 = Math.round(Math.max(0, Math.min(950, Number(input.kcalPer100) || 0)))
  const proteinPer100 = round1(Math.min(100, Number(input.proteinPer100) || 0))
  const fatPer100 = round1(Math.min(100, Number(input.fatPer100) || 0))
  const carbsPer100 = round1(Math.min(100, Number(input.carbsPer100) || 0))
  const fiberPer100 = round1(Math.min(100, Number(input.fiberPer100) || 0))

  if (proteinPer100 + fatPer100 + carbsPer100 > 108) {
    throw new Error('Сумма БЖУ на 100 г не может превышать 100 г')
  }

  const barcode = String(input.barcode || '').replace(/\D/g, '')
  const brand = decodeHtmlEntities(input.brand).slice(0, 80)
  const stores = normalizeStoreList(input.stores)
  const category = FOOD_CATEGORIES.includes(input.category) ? input.category : 'Готовые блюда'
  const iconKey = String(input.iconKey || 'dish').slice(0, 32)
  const defaultGrams = Math.max(1, Math.min(3000, Math.round(Number(input.defaultGrams) || 100)))
  const source = ['barcode', 'community', 'ai'].includes(input.source) ? input.source : 'community'
  if (source === 'ai') throw new Error('Для добавления результата ассистента нужен справочный источник')
  if (source === 'barcode') {
    const values = [input.kcalPer100, input.proteinPer100, input.fatPer100, input.carbsPer100]
    if (!/^(?:\d{8}|\d{12,14})$/.test(barcode)
      || values.some((value, i) => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > (i === 0 ? 950 : 100))
      || values.slice(1).reduce((sum, value) => sum + value, 0) > 100.5) {
      throw new Error('Проверьте штрихкод и КБЖУ на 100 г по этикетке')
    }
  }

  const base = await getSharedCatalogIndex()
  const pool = await getPool()

  if (barcode) {
    const existing = equivalentBarcodes(barcode).map((candidate) => base.byBarcode.get(candidate)).find(Boolean)
    if (existing) {
      if (existing.source === 'community' || existing.source === 'barcode') {
        const mergedStores = normalizeStoreList([...(existing.stores || []), ...stores])
        const nextBrand = existing.brand || brand || undefined
        const nextImg = existing.imageUrl || (typeof input.imageUrl === 'string' ? input.imageUrl : undefined)
        const updated = {
          ...existing,
          brand: nextBrand,
          stores: mergedStores.length > 0 ? mergedStores : undefined,
          imageUrl: nextImg,
        }
        await pool.query(
          'UPDATE foods SET brand = $1, stores = $2::jsonb, image_url = $3 WHERE id = $4 AND owner_user_id IS NULL',
          [nextBrand || null, JSON.stringify(mergedStores), nextImg || null, existing.id],
        )
        invalidateCatalogCache()
        return { item: updated, added: false }
      }
      return { item: existing, added: false }
    }
  }

  const nameKey = `${normalizeRuText(rawName)}|${normalizeRuText(brand)}`
  const existingByName = barcode ? null : base.byNameBrand.get(nameKey)
  if (existingByName) {
    return { item: existingByName, added: false }
  }

  let displayName = rawName.slice(0, 140)
  if (brand && !displayName.toLowerCase().includes(brand.toLowerCase())) {
    displayName = `${displayName} (${brand})`.slice(0, 140)
  }

  const synonyms = [...(Array.isArray(input.synonyms) ? input.synonyms : []), ...(brand ? [brand] : []), ...stores].filter(Boolean)
  const portions =
    defaultGrams !== 100
      ? [
          { label: `1 порция (${defaultGrams} г)`, grams: defaultGrams },
          { label: '100 г', grams: 100 },
        ]
      : [{ label: '100 г', grams: 100 }]
  const imageUrl = typeof input.imageUrl === 'string' && input.imageUrl.startsWith('http') ? input.imageUrl : undefined

  const item = {
    id: barcode ? `com-${barcode}` : `com-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: displayName,
    brand: brand || undefined,
    stores: stores.length > 0 ? stores : undefined,
    barcode: barcode || undefined,
    category,
    iconKey,
    kcalPer100,
    proteinPer100,
    fatPer100,
    carbsPer100,
    fiberPer100,
    defaultGrams,
    portions,
    synonyms,
    imageUrl,
    source,
  }

  const nameNorm = normalizeRuText(item.name)
  const searchNorm = `${nameNorm} ${normalizeRuText(brand)} ${stores.map(normalizeRuText).join(' ')} ${synonyms.map(normalizeRuText).join(' ')} ${barcode}`.trim()

  await pool.query(
    `INSERT INTO foods (
      id, owner_user_id, name, name_norm, search_norm, category, icon_key,
      kcal_per_100, protein_per_100, fat_per_100, carbs_per_100, fiber_per_100,
      default_grams, portions, synonyms, image_url, brand, stores, barcode, source
    ) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16, $17::jsonb, $18, $19)
    ON CONFLICT (id) DO NOTHING`,
    [
      item.id,
      item.name,
      nameNorm,
      searchNorm,
      item.category,
      item.iconKey,
      item.kcalPer100,
      item.proteinPer100,
      item.fatPer100,
      item.carbsPer100,
      item.fiberPer100,
      item.defaultGrams,
      JSON.stringify(portions),
      JSON.stringify(synonyms),
      imageUrl || null,
      brand || null,
      JSON.stringify(stores),
      barcode || null,
      source,
    ],
  )
  invalidateCatalogCache()
  return { item, added: true }
}

/**
 * Посегментный подбор кандидатов из всей серверной базы 16 000+:
 * каждый фрагмент фразы получает собственную квоту кандидатов, чтобы длинная фраза
 * с популярными словами не вытесняла редкие блюда из других сегментов.
 */
function selectCandidatesForSegments(baseEntries, text, seenIds, perSegmentLimit = 75) {
  const rawSegments = getFoodTextSegments(String(text || ''))
    .flatMap((segment) => {
      const { cleanedText } = extractStoreMention(segment)
      const milkPhrase = parseMilkPhrase(cleanedText)
      return milkPhrase
        ? [segment, milkPhrase.whole, milkPhrase.dish, milkPhrase.milk]
        : segment.split(/\s+(?:с|со)\s+/i)
    })
    .map((s) => s.trim())
    .filter(Boolean)

  const segments = rawSegments.length > 0 ? rawSegments : [String(text || '').trim()]
  const selected = []

  for (const seg of new Set(segments)) {
    const extracted = extractStoreMention(seg)
    const queryNorm = normalizeRuText(extracted.cleanedText || seg)
    const words = queryNorm.split(' ').filter((w) => w.length >= 3)
    if (words.length === 0) continue

    const isLongUnseparated = words.length >= 4
    const wordStems = words.map((w) => ({
      w,
      stem: w.length > 4 && !/^сыр/i.test(w) ? w.slice(0, -1) : w,
      bucket: isLongUnseparated && !/^(?:без|при|для|под|над|про)$/i.test(w) ? [] : null,
    }))

    const scored = []
    for (const entry of baseEntries) {
      if (entry.item.source === 'ai' || entry.item.source === 'reference') continue
      let hits = 0
      const storeMatchBoost = extracted.store && entry.storeNames.includes(extracted.store) ? 350 : 0
      const imgBoost = entry.item.imageUrl ? 12 : 0
      for (const ws of wordStems) {
        if (entry.searchNorm.includes(ws.stem)) {
          hits += 1
          if (ws.bucket) {
            ws.bucket.push({
              item: entry.item,
              score: storeMatchBoost + imgBoost + scoreFoodSearchRelevance(entry.item, ws.w) + entry.sourceRank * 10,
            })
          }
        }
      }
      if (hits > 0) {
        scored.push({
          item: entry.item,
          score: hits * 100 + storeMatchBoost + imgBoost + scoreFoodSearchRelevance(entry.item, queryNorm) + entry.sourceRank * 10,
        })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    for (const s of scored.slice(0, perSegmentLimit)) {
      if (!seenIds.has(s.item.id)) {
        seenIds.add(s.item.id)
        selected.push(s.item)
      }
    }
    if (isLongUnseparated) {
      for (const ws of wordStems) {
        if (!ws.bucket || ws.bucket.length === 0) continue
        ws.bucket.sort((a, b) => b.score - a.score)
        for (const s of ws.bucket.slice(0, 15)) {
          if (!seenIds.has(s.item.id)) {
            seenIds.add(s.item.id)
            selected.push(s.item)
          }
        }
      }
    }
  }
  return selected
}

export async function findCatalogHintsForPrompt(userState, text, limit = 25) {
  const query = String(text || '').trim()
  if (!query) return []
  const base = await getSharedCatalogIndex()
  const seenIds = new Set()
  const candidates = selectCandidatesForSegments(base.entries, query, seenIds, 20)
  const personal = (userState?.customFoods || []).slice(0, 10)
  const combined = [...personal, ...candidates]
  const uniqueNames = []
  const seenNames = new Set()
  for (const item of combined) {
    if (!item?.name || seenNames.has(item.name)) continue
    seenNames.add(item.name)
    uniqueNames.push(item.name)
    if (uniqueNames.length >= limit) break
  }
  return uniqueNames
}

export async function matchTextWithFullCatalog(userState, text, explicitMeal, includeReferences = false) {
  const base = await getSharedCatalogIndex()
  const candidates = []
  const seenIds = new Set()
  const personalFoods = userState?.customFoods || []

  for (const f of [...personalFoods, ...(includeReferences ? FOOD_REFERENCES : [])]) {
    if (f.source === 'ai') continue
    if (!seenIds.has(f.id)) {
      seenIds.add(f.id)
      candidates.push(f)
    }
  }
  for (const f of BUILTIN_FOODS) {
    if (!seenIds.has(f.id)) {
      seenIds.add(f.id)
      candidates.push(f)
    }
  }

  const perSeg = selectCandidatesForSegments(base.entries, text, seenIds, 75)
  candidates.push(...perSeg)

  const result = analyzeTextLocally(text, candidates, explicitMeal, userState?.profile?.mealSchedule)
  if (includeReferences) {
    for (const item of result.items) {
      item.isNewReference = Boolean(item.nutritionReference && !personalFoods.some((food) => food.id === item.foodId))
    }
  }
  return result
}

export function matchTextWithFoodReferences(userState, text, mealHint) {
  const result = analyzeTextLocally(text, FOOD_REFERENCES, mealHint, userState?.profile?.mealSchedule)
  if (!result.allSegmentsMatched || !preservesFoodTraits(text, result.items.map((item) => item.name))) return null
  for (const item of result.items) {
    item.isNewReference = !(userState?.customFoods || []).some((food) => food.id === item.foodId)
  }
  return { ...result, isLocalFallback: false, summary: 'КБЖУ взяты из справочника для указанного варианта приготовления.' }
}

export function makePhotoFingerprint(imageBase64, captionText = '') {
  const normalizedCaption = normalizeRuText(captionText)
  return crypto
    .createHash('sha256')
    .update(`photo-analysis-v3\n${String(imageBase64 || '')}\n${normalizedCaption}`)
    .digest('hex')
}

export async function getPhotoAnalysisCache(imageBase64, captionText = '') {
  if (!imageBase64 || typeof imageBase64 !== 'string') return null
  const key = makePhotoFingerprint(imageBase64, captionText)
  const pool = await getPool()
  const res = await pool.query('SELECT result FROM photo_analysis_cache WHERE fingerprint = $1', [key])
  if (res.rowCount === 0) return null
  const entry = res.rows[0].result
  if (!entry || !Array.isArray(entry.items)) return null
  return {
    ...entry,
    items: entry.items.map((it) => ({ ...it })),
    fromPhotoCache: true,
  }
}

export async function savePhotoAnalysisCache(imageBase64, captionText = '', result) {
  if (!imageBase64 || !result || !Array.isArray(result.items) || result.items.length === 0) return
  const key = makePhotoFingerprint(imageBase64, captionText)
  const payload = {
    cachedAt: new Date().toISOString(),
    needsClarification: Boolean(result.needsClarification),
    clarificationQuestion: result.clarificationQuestion || '',
    confidence: result.confidence ?? 0.9,
    summary: result.summary || '',
    items: result.items.map((it) => ({ ...it })),
  }
  const pool = await getPool()
  await pool.query(
    `INSERT INTO photo_analysis_cache (fingerprint, result, created_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET result = EXCLUDED.result, created_at = NOW()`,
    [key, JSON.stringify(payload)],
  )
}

function analyzedPortion(item, grams) {
  const factor = grams / 100
  return {
    ...item,
    grams,
    kcal: Math.round(item.kcalPer100 * factor),
    protein: round1(item.proteinPer100 * factor),
    fat: round1(item.fatPer100 * factor),
    carbs: round1(item.carbsPer100 * factor),
    fiber: round1(item.fiberPer100 * factor),
  }
}

const sugarFood = BUILTIN_FOODS.find(({ id }) => id === 'des-sugar')

const EGG_COUNT_WORDS = {
  одно: 1, одного: 1,
  два: 2, две: 2, двух: 2,
  три: 3, трех: 3, трёх: 3,
  четыре: 4, четырех: 4, четырёх: 4,
  пять: 5, пяти: 5,
  шесть: 6, шести: 6,
}

function extractEggsCountFromText(sourceText) {
  if (!sourceText) return 0
  const m = normalizeRuText(sourceText).match(
    /(?:^|\s)(?:из\s+)?(\d+|одного|одно|два|две|двух|три|трех|четыре|четырех|пять|пяти|шесть|шести)\s+(?:курин\S*\s+)?(?:яйц[оа]?|яиц)(?=\s|$)/i,
  )
  if (!m) return 0
  const raw = m[1]
  const qty = EGG_COUNT_WORDS[raw] ?? Number(raw)
  return Number.isInteger(qty) && qty >= 1 && qty <= 12 ? qty : 0
}

function buildDetailedPortionNote(ref, aiItem, targetGrams, sourceText) {
  if (ref.foodId === 'des-sugar' && sugarFood) {
    const portion = getSugarSpoonPortion(sourceText, sugarFood)
    if (portion?.grams === targetGrams) return portion.note
    if (hasExplicitWeightInText(sourceText, targetGrams)) return `${targetGrams} г из текста`
  }

  if (ref.foodId === 'dish-fried-eggs' || ref.foodId === 'dish-omlet') {
    const eggs = extractEggsCountFromText(sourceText)
    if (eggs > 0) {
      const eggsLabel = eggs === 1 ? '1 яйца' : `${eggs} яиц`
      return `Порция из ${eggsLabel} (≈ ${Math.round(targetGrams / eggs)} г / яйцо)`
    }
  }

  if (aiItem.portionNote && !/^проверьте вес(?: порции)?[.!]?$/i.test(aiItem.portionNote)) return aiItem.portionNote

  const normSource = normalizeRuText(sourceText || '')
  if (aiItem.grams && normSource && new RegExp(`(?:^|\\s)${targetGrams}\\s*(?:г|гр|грамм\\S*|мл)(?=\\s|$)`, 'i').test(normSource)) {
    return `${targetGrams} г из текста`
  }

  if (!aiItem.grams && ref.portionNote) return ref.portionNote
  return `Оценка порции (≈ ${targetGrams} г)`
}

async function groundAnalyzedItemWithCatalog(userState, aiItem, hasImage, sourceText = '') {
  if (!aiItem?.name) return null
  let matched = await matchTextWithFullCatalog(userState, aiItem.name, undefined, true)
  const first = matched.items[0]
  if (hasImage && first?.brand && !normalizeRuText(`${aiItem.name} ${sourceText}`).includes(normalizeRuText(first.brand))) {
    matched = analyzeTextLocally(aiItem.name, [...BUILTIN_FOODS, ...FOOD_REFERENCES])
  }
  const catalogNameMatches = (name) =>
    hasImage ? matchesPhotoFoodName(aiItem.name, name) : preservesFoodTraits(aiItem.name, [name])
  if (
    matched.allSegmentsMatched &&
    matched.items.length === 1 &&
    matched.items[0].confidence >= 0.85 &&
    catalogNameMatches(matched.items[0].name)
  ) {
    const ref = matched.items[0]
    const [food] = !hasImage && sourceText ? await getFoodsByIds(userState, [ref.foodId]) : []
    const sourcePortion = food && getMentionedFoodPortion(sourceText, food, aiItem.grams)
    if (!hasImage && !aiItem.grams && !sourcePortion) return null
    const targetGrams = sourcePortion?.grams || aiItem.grams || ref.grams
    return [
      analyzedPortion(
        {
          ...ref,
          alternatives: hasImage ? ref.alternatives?.filter((option) => catalogNameMatches(option.name)) : ref.alternatives,
          confidence: Math.min(aiItem.confidence ?? ref.confidence, ref.confidence),
          photoLocation: aiItem.location || aiItem.photoLocation,
          portionNeedsReview: !aiItem.grams || !hasExplicitWeightInText(sourceText, targetGrams),
          portionNote: sourcePortion?.note || buildDetailedPortionNote(ref, aiItem, targetGrams, sourceText),
          groundedFromCatalog: true,
        },
        targetGrams,
      ),
    ]
  }
  if (
    !hasImage &&
    matched.allSegmentsMatched &&
    matched.items.length >= 2 &&
    matched.items.every((it) => it.confidence >= 0.85) &&
    preservesFoodTraits(aiItem.name, matched.items.map((it) => it.name))
  ) {
    const hasDrinkAndSweetener =
      matched.items.length === 2 &&
      matched.items[0].category === 'Напитки' &&
      matched.items[1].foodId === 'des-sugar'
    return matched.items.map((ref, idx) => {
      const targetGrams = hasDrinkAndSweetener && idx === 0 ? aiItem.grams || ref.grams : ref.grams
      return analyzedPortion(
        {
          ...ref,
          confidence: Math.min(aiItem.confidence ?? ref.confidence, ref.confidence),
          photoLocation: aiItem.location || aiItem.photoLocation,
          portionNeedsReview: idx === 0 && !aiItem.grams ? true : ref.portionNeedsReview,
          portionNote: hasDrinkAndSweetener && idx === 0 && aiItem.grams
            ? `Вес напитка (${targetGrams} г) · проверьте вес`
            : ref.portionNote,
          groundedFromCatalog: true,
        },
        targetGrams,
      )
    })
  }
  return null
}

function hasExplicitWeightInText(sourceText, grams) {
  if (!sourceText || !grams) return false
  return new RegExp(`(?:^|\\s)${grams}\\s*(?:г|гр|грамм\\S*|мл)(?=\\s|$)`, 'i').test(normalizeRuText(sourceText))
}

// Для общих названий берём средние по сопоставимым позициям каталога.
const PHOTO_CATALOG_PROFILES = [
  [/^(?:мелк\S*\s+|копчен\S*\s+)*рыб\S*.*копч|^копчен\S*\s+(?:мелк\S*\s+)?рыб/i,
    ['fish-mackerel-smoked', 'off-4607010737788', 'off-0099990001624']],
  [/^рыб\S*.*(?:вялен|сушен)|^(?:вялен|сушен)\S*\s+(?:мелк\S*\s+)?рыб/i,
    ['off-0099990000169', 'off-4607132001743']],
  [/^шашлык(?!.*(?:свин|кур|говя|баран|теля|индей|рыб))[\s\S]*$/i,
    ['meat-shashlik-pork', 'meat-shashlik-chicken', 'meat-shashlik-lamb']],
  [/^(?:свеж\S*\s+|рублен\S*\s+|нарезан\S*\s+|зелен\S*\s+)*зелень(?:$|\s+(?:свеж|рублен|нарезан))/i,
    ['veg-spinach-arugula', 'off-0099990004553']],
  [/^(?:свеж\S*\s+)?лук репчат\S*(?:\s+свеж\S*)?$/i, ['off-0099990001639']],
  [/^салат(?: овощн\S*| из (?:помидор\S* и огурц\S*|огурц\S* и помидор\S*))$/i, ['veg-salad-mix']],
]

function photoNutritionValues(value) {
  if (!value) return null
  const { kcalPer100, proteinPer100, fatPer100, carbsPer100, fiberPer100 } = value
  const isAmount = (n, max) => Number.isFinite(n) && n >= 0 && n <= max
  const macros = [proteinPer100, fatPer100, carbsPer100]
  if (
    !isAmount(kcalPer100, 900) ||
    !macros.every((n) => isAmount(n, 100)) ||
    macros.reduce((sum, n) => sum + n, 0) > 100 ||
    (kcalPer100 === 0 && macros.some((n) => n > 0))
  ) {
    return null
  }
  return { kcalPer100, proteinPer100, fatPer100, carbsPer100, fiberPer100: isAmount(fiberPer100, 100) ? fiberPer100 : 0 }
}

async function estimateAnalyzedItem(userState, item, catalogMatch, { hasImage, sourceText }) {
  const profile = hasImage
    ? PHOTO_CATALOG_PROFILES.find(([pattern]) => pattern.test(normalizeRuText(item.name)))
    : null
  const foods = profile ? (await getFoodsByIds(userState, profile[1])).filter((food) => photoNutritionValues(food)) : []
  const average = (key) => round1(foods.reduce((sum, food) => sum + (food[key] || 0), 0) / foods.length)
  const catalogValues = foods.length
    ? {
        kcalPer100: Math.round(average('kcalPer100')),
        proteinPer100: average('proteinPer100'),
        fatPer100: average('fatPer100'),
        carbsPer100: average('carbsPer100'),
        fiberPer100: average('fiberPer100'),
      }
    : hasImage
      ? photoNutritionValues(catalogMatch)
      : null
  const rawAssistantEstimate = photoNutritionValues(item.assistantEstimate || item.photoEstimate)
  const nutrition = catalogValues || rawAssistantEstimate
  if (!nutrition) return null
  const reference = foods[0] || catalogMatch
  const estimateSource = catalogValues ? 'catalog' : 'assistant'
  const sourcePortion = !hasImage && sourceText && getMentionedFoodPortion(sourceText, {
    name: item.name, defaultGrams: item.grams || 100, portions: [],
  }, item.grams)
  const grams = sourcePortion?.grams || item.grams
  const describedPortion = sourcePortion?.note || item.portionNote
  const portionNote = grams
    ? describedPortion || (hasImage ? undefined : `Оценка порции (≈ ${grams} г)`)
    : 'Вес порции предварительный. Укажите фактический вес, если он известен.'
  return analyzedPortion(
    {
      name: item.name,
      category: reference?.category || 'Готовые блюда',
      iconKey: reference?.iconKey || 'dish',
      confidence: hasImage ? item.confidence : Math.min(item.confidence ?? 0.85, 0.85),
      estimateSource,
      photoLocation: item.location,
      portionNeedsReview: !item.grams,
      portionNote,
      ...nutrition,
    },
    grams || reference?.defaultGrams || reference?.grams || 100,
  )
}

export async function groundAnalyzeResultWithCatalog(userState, result, opts = {}) {
  if (!result || !Array.isArray(result.items)) return result
  const validMeals = ['breakfast', 'lunch', 'dinner', 'snack']
  const schedule = userState?.profile?.mealSchedule
  let mealType = result.mealType
  if (opts.mealHint && validMeals.includes(opts.mealHint)) {
    mealType = opts.mealHint
  } else if (!validMeals.includes(mealType) || result.fromPhotoCache) {
    const now = new Date()
    const mins =
      typeof opts.localMinutes === 'number'
        ? opts.localMinutes
        : (typeof opts.localHour === 'number' ? opts.localHour : now.getHours()) * 60 + now.getMinutes()
    const baseHour = Math.floor((((mins % 1440) + 1440) % 1440) / 60)
    const fakeDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), baseHour, mins % 60, 0, 0)
    mealType = guessMealBySchedule(schedule, fakeDate)
  }

  const grounded = []
  const unresolvedItems = []
  const text = String(opts.text || '').trim()
  for (const item of result.items) {
    const reason = item.needsIdentification ? 'identification' : !item.grams ? 'portion' : null
    const matches = !item.needsIdentification || opts.hasImage
      ? await groundAnalyzedItemWithCatalog(userState, item, opts.hasImage, text)
      : null
    if (matches?.length && (!reason || !opts.hasImage && reason === 'portion')) {
      grounded.push(...matches)
    } else {
      const singleMatch = matches?.[0] || null
      const calculated = await estimateAnalyzedItem(userState, item, singleMatch, { hasImage: Boolean(opts.hasImage), sourceText: text })
      if (calculated) {
        grounded.push(calculated)
      } else {
        unresolvedItems.push({ name: item.name, location: item.location, reason: reason || 'catalog' })
      }
    }
  }
  const captionMismatch = Boolean(text && !preservesFoodTraits(text, grounded.map((item) => item.name)))
  const items = captionMismatch && !opts.hasImage ? [] : grounded
  const missing = items.length === 0 || unresolvedItems.length > 0
  const hasEstimates = items.some((item) => item.estimateSource)
  return {
    mealType,
    confidence: result.confidence,
    fromPhotoCache: result.fromPhotoCache,
    needsClarification: Boolean(missing || (!hasEstimates && (result.needsClarification || captionMismatch))),
    clarificationQuestion: unresolvedItems.length
      ? 'Уточните позиции ниже. В расчёт входят продукты, для которых удалось подобрать КБЖУ и вес.'
      : missing || captionMismatch
        ? 'Уточните название, способ приготовления или вес порции.'
        : 'Проверьте правильность указанных продуктов и вес порций.',
    summary: hasEstimates
      ? opts.hasImage
        ? 'КБЖУ и вес по фото приблизительны. Если нужно, поправьте вес или уточните продукт в его карточке.'
        : 'КБЖУ оценены ассистентом приблизительно — в базе нет точного совпадения. Проверьте вес или выберите продукт.'
      : 'КБЖУ на 100 г взяты из каталога или указанного справочника.',
    items,
    unresolvedItems,
  }
}

const verifiedNonFood = new Map([
  // Точное совпадение проверено по справочнику barcode-list.ru.
  ['4024528085017', { name: 'Скобы для степлера 24/6', brand: 'Sponsor', source: 'Справочник штрихкодов' }],
])

export function getVerifiedNonFood(rawCode) {
  return equivalentBarcodes(String(rawCode || '')).map((code) => verifiedNonFood.get(code)).find(Boolean)
}

async function lookupNonFood(codes, equivalentCodes) {
  for (const code of codes) {
    try {
      const url = `https://world.openproductsfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=code,product_name,product_name_ru,brands,product_type&product_type=product` // Только товары общего ассортимента.
      const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error', headers: { 'User-Agent': 'DIETICA/1.0' } })
      if (!response.ok) continue
      const { product } = await response.json()
      if (!product || !equivalentCodes.includes(String(product.code || '')) || product.product_type === 'food') continue
      const name = decodeHtmlEntities(product.product_name_ru || product.product_name).trim().slice(0, 140)
      if (name) return { name, brand: String(product.brands || '').split(',')[0].trim().slice(0, 80), source: 'Open Products Facts' }
    } catch {
      // Общий справочник может быть недоступен. Результат пищевого поиска сохраняется.
    }
  }
  return null
}

export async function lookupBarcodeWithCache(userState, rawCode) {
  const code = String(rawCode || '').replace(/\D/g, '')
  if (!code) throw new Error('Укажите цифры штрихкода')

  const local = await findBarcodeLocally(userState, code)
  const knownNonFood = getVerifiedNonFood(code)
  if (knownNonFood) return { nonFood: { code, ...knownNonFood } }
  if (local) {
    return {
      product: {
        code,
        foodId: local.id,
        name: local.name,
        brand: local.brand || '',
        stores: local.stores || [],
        category: local.category || 'Готовые блюда',
        iconKey: local.iconKey || 'dish',
        imageUrl: local.imageUrl || null,
        kcalPer100: local.kcalPer100,
        proteinPer100: local.proteinPer100,
        fatPer100: local.fatPer100,
        carbsPer100: local.carbsPer100,
        fiberPer100: local.fiberPer100,
        defaultGrams: local.defaultGrams || 100,
        fromCatalog: true,
      },
    }
  }

  const externalCode = code.length === 14 && code.startsWith('0') ? code.slice(1) : code
  const fields = 'code,product_name,product_name_ru,brands,stores,nutriments,image_front_small_url,serving_quantity'
  const candidates = [
    ...new Set([externalCode, ...equivalentBarcodes(externalCode).sort((a, b) => a.length - b.length)]),
  ].slice(0, 2)
  const equivalentCodes = equivalentBarcodes(code)
  const nonFoodLookup = lookupNonFood(candidates, equivalentCodes)
  const endpoints = candidates.flatMap((candidate) => [
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(candidate)}.json?fields=${fields}`,
    `https://ru.openfoodfacts.org/api/v2/product/${encodeURIComponent(candidate)}.json?fields=${fields}`,
  ])
  let fetchedProduct = null
  let checkedCatalog = false
  for (const url of endpoints) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4500), headers: { 'User-Agent': 'DIETICA/1.0' } })
      if (r.status === 404) {
        checkedCatalog = true
        continue
      }
      if (!r.ok) continue
      const data = await r.json()
      if (data?.status === 0) checkedCatalog = true
      if (!data?.product) continue
      const reportedCode = String(data.product.code || data.code || '')
      if (reportedCode && !equivalentCodes.includes(reportedCode)) continue
      fetchedProduct = data.product
      break
    } catch {
      // Пробуем следующий адрес справочника.
    }
  }

  if (!fetchedProduct) {
    const nonFood = await nonFoodLookup
    if (nonFood) return { nonFood: { code, ...nonFood } }
    if (!checkedCatalog) throw new Error('Внешний каталог штрихкодов недоступен')
    return null
  }

  const n = fetchedProduct.nutriments || {}
  const numeric = (value, limit) => {
    if (value === undefined || value === null || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) && number >= 0 && number <= limit ? number : null
  }
  const kcal100 = numeric(n['energy-kcal_100g'] ?? (numeric(n.energy_100g, 4000) === null ? null : Number(n.energy_100g) / 4.184), 950)
  const name = decodeHtmlEntities(fetchedProduct.product_name_ru || fetchedProduct.product_name).trim().slice(0, 140)
  const brand = String(fetchedProduct.brands || '').split(',')[0].trim()
  const stores = normalizeStoreList(fetchedProduct.stores)
  const protein = numeric(n.proteins_100g, 100)
  const fat = numeric(n.fat_100g, 100)
  const carbs = numeric(n.carbohydrates_100g, 100)
  if (!name || catalogQualityIssue({
    name, kcalPer100: kcal100, proteinPer100: protein, fatPer100: fat, carbsPer100: carbs,
  })) {
    const nonFood = await nonFoodLookup
    if (nonFood) return { nonFood: { code, ...nonFood } }
    return { draft: { name, brand, kcalPer100: kcal100, proteinPer100: protein, fatPer100: fat, carbsPer100: carbs } }
  }
  const proteinPer100 = round1(protein)
  const fatPer100 = round1(fat)
  const carbsPer100 = round1(carbs)
  const fiberPer100 = round1(n.fiber_100g)
  const defaultGrams = Math.round(Number(fetchedProduct.serving_quantity || 100)) || 100

  let savedItem = null
  try {
    const contributed = await contributeFoodToCatalog({
      name,
      brand,
      stores,
      barcode: code,
      category: 'Готовые блюда',
      iconKey: 'dish',
      kcalPer100: Math.round(kcal100),
      proteinPer100,
      fatPer100,
      carbsPer100,
      fiberPer100,
      defaultGrams,
      imageUrl: fetchedProduct.image_front_small_url || undefined,
      source: 'barcode',
    })
    savedItem = contributed.item
  } catch {
    // Если КБЖУ неполные, возвращаем данные сканеру без сохранения в каталог
  }

  return {
    product: {
      code,
      foodId: savedItem?.id,
      name: savedItem?.name || name,
      brand,
      stores,
      category: savedItem?.category || 'Готовые блюда',
      iconKey: savedItem?.iconKey || 'dish',
      imageUrl: fetchedProduct.image_front_small_url || null,
      kcalPer100: Math.round(kcal100),
      proteinPer100,
      fatPer100,
      carbsPer100,
      fiberPer100,
      defaultGrams,
      fromCatalog: false,
      savedToCatalog: Boolean(savedItem),
    },
  }
}
