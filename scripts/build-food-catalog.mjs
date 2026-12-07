import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const OUT_PATH = path.join(ROOT_DIR, 'data', 'catalog.json')

const FIELDS = [
  'code',
  'product_name',
  'product_name_ru',
  'generic_name_ru',
  'brands',
  'stores',
  'categories_tags',
  'nutriments',
  'image_front_small_url',
  'serving_quantity',
  'lang',
].join(',')

const STORE_PATTERNS = [
  [/пят[её]роч|pyaterochka|5ka|х5|x5 retail/i, 'Пятёрочка'],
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
  [/красное\s*&?\s*белое|к&б|krasnoe/i, 'Красное & Белое'],
  [/бристол|bristol/i, 'Бристоль'],
  [/билла|billa/i, 'BILLA'],
  [/глобус|globus/i, 'Глобус'],
  [/spar|спар|eurospar/i, 'SPAR'],
  [/фикс\s*прайс|fix\s*price/i, 'Fix Price'],
  [/впрок|vprok/i, 'Перекрёсток Впрок'],
  [/ozon|озон/i, 'Ozon'],
  [/яндекс\s*лавк|lavka/i, 'Яндекс Лавка'],
  [/сбермаркет|купер/i, 'Купер'],
  [/мария-ра|maria-ra/i, 'Мария-Ра'],
  [/командор|аллея/i, 'Командор'],
  [/монетк|monetka/i, 'Монетка'],
  [/доброцен/i, 'Доброцен'],
  [/маяк/i, 'Маяк'],
  [/красный яр/i, 'Красный Яр'],
  [/быстроном/i, 'Быстроном'],
  [/табрис/i, 'Табрис'],
  [/виктория|victoria/i, 'Виктория'],
]

function normalizeStores(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const out = []
  const seen = new Set()
  for (const part of arr) {
    const clean = String(part || '')
      .replace(/^[a-z]{2}:/i, '')
      .replace(/[-_]+/g, ' ')
      .trim()
    if (!clean || clean.length < 2) continue
    let canonical = null
    for (const [re, label] of STORE_PATTERNS) {
      if (re.test(clean)) {
        canonical = label
        break
      }
    }
    if (!canonical) {
      // Оставляем только читаемые русские или известные сетевые названия без мусора
      if (/^[а-яёa-z0-9\s.&'-]{2,32}$/i.test(clean) && !/^(russia|rossiya|store|shop|unknown|none|null)$/i.test(clean)) {
        canonical = clean.charAt(0).toUpperCase() + clean.slice(1)
      }
    }
    if (canonical && !seen.has(canonical.toLowerCase())) {
      seen.add(canonical.toLowerCase())
      out.push(canonical)
    }
  }
  return out.slice(0, 5)
}

function normalizeBrand(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const parts = []
  const seen = new Set()
  for (const item of arr) {
    const clean = String(item || '')
      .replace(/^[a-z]{2}:/i, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!clean || clean.length < 2 || /^(unknown|none|без бренда|no brand)$/i.test(clean)) continue
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      parts.push(clean)
    }
    if (parts.length >= 2) break
  }
  return parts.join(', ').slice(0, 80)
}

function mapCategoryAndIcon(tags = [], name = '') {
  const joined = `${tags.join(' ')} ${name}`.toLowerCase().replace(/ё/g, 'е')

  if (/beverages|drinks|sodas|waters|juices|teas|coffees|напитк|сок|вода|чай|кофе|лимонад|квас|морс|энергетик|пиво|вино/.test(joined)) {
    const icon = /кофе|капучино|латте|эспрессо|coffee/.test(joined)
      ? 'coffee'
      : 'drink'
    return { category: 'Напитки', iconKey: icon }
  }
  if (/soups|бульон|борщ|щи|солянк|рамен|(?<![а-я])суп/.test(joined)) {
    return { category: 'Супы', iconKey: 'soup' }
  }
  if (/cheeses|сыр|моцарелл|пармезан|сулугуни|брынз|творожн.*сыр|cheddar/.test(joined)) {
    return { category: 'Молочное и яйца', iconKey: 'dairy' }
  }
  if (/dairies|dairy|milk|yogurt|kefir|eggs|молоч|кефир|йогурт|ряженк|творог|сметан|сливк|яйц|молок|снежок|простокваш/.test(joined)) {
    return { category: 'Молочное и яйца', iconKey: /яйц|egg/.test(joined) ? 'eggs' : 'dairy' }
  }
  if (/seafood|fishes|fish|salmon|tuna|shrimp|рыб|лосос|семг|форел|тунец|треск|минта|сельдь|икра|кревет|кальмар|мидии|краб/.test(joined)) {
    return { category: 'Рыба и морепродукты', iconKey: 'fish' }
  }
  if (/poultry|chicken|turkey|куриц|курин|индейк|индюш|утк|цыплен|наггетс/.test(joined)) {
    return { category: 'Мясо и птица', iconKey: 'poultry' }
  }
  if (/sausage|колбас|сосиск|сардель|ветчин|бекон|карбонад|сервелат|салями/.test(joined)) {
    return { category: 'Колбасы и деликатесы', iconKey: 'meat' }
  }
  if (/meats|meat|pork|beef|говяд|свин|баран|фарш|стейк|котлет|шашлык|сало|паштет/.test(joined)) {
    return { category: 'Мясо и птица', iconKey: 'meat' }
  }
  if (/sweets|chocolates|desserts|cakes|biscuits|candies|ice-cream|шоколад|конфет|печень|вафл|торт|пирожн|морожен|зефир|мармелад|пастил|халв|пряник|рулет|батончик|десерт|сгущен|варень|джем|м[её]д|сахар/.test(joined)) {
    return { category: 'Сладости и десерты', iconKey: 'dessert' }
  }
  if (/breads|bakeries|pastries|хлеб|батон|багет|лаваш|булоч|сушки|сухар|хлебц|круассан|выпечк|пирог|пирожк/.test(joined)) {
    return { category: 'Хлеб и выпечка', iconKey: 'bread' }
  }
  if (/pasta|noodles|макарон|спагетти|вермишел|лапша|паста/.test(joined)) {
    return { category: 'Крупы и гарниры', iconKey: 'pasta' }
  }
  if (/cereals|grains|rice|круп|греч|овсян|геркулес|рис|пшен|манн|перлов|булгур|кускус|каша|хлопья|мюсли|гранол|горох|чечевиц|фасол/.test(joined)) {
    return { category: 'Крупы и гарниры', iconKey: 'grain' }
  }
  if (/sauces|oils|condiments|mayonnaise|соус|майонез|кетчуп|масло подсолн|масло олив|масло сливоч|горчиц|хрен|аджик|уксус|маргарин/.test(joined)) {
    return { category: 'Соусы и масла', iconKey: 'sauce' }
  }
  if (/nuts|seeds|орех|миндал|фундук|кешью|арахис|фисташ|семечк|семена/.test(joined)) {
    return { category: 'Орехи и семена', iconKey: 'nuts' }
  }
  if (/berries|ягод|клубник|малин|черник|голубик|смородин|вишн|черешн|клюкв|брусник/.test(joined)) {
    return { category: 'Фрукты и ягоды', iconKey: 'berry' }
  }
  if (/fruits|фрукт|яблок|банан|апельсин|мандарин|груш|персик|абрикос|виноград|лимон|ананас|киви|манго|кураг|чернослив|изюм|финик/.test(joined)) {
    return { category: 'Фрукты и ягоды', iconKey: 'fruit' }
  }
  if (/vegetables|mushrooms|salads|овощ|помидор|томат|огур|капуст|картоф|морков|свекл|кабач|баклажан|перец|гриб|шампиньон|салат|зелен|кукуруз|горошек|оливк|маслин/.test(joined)) {
    return { category: /салат/.test(joined) ? 'salad' : 'vegetable', category: 'Овощи и грибы', iconKey: /салат/.test(joined) ? 'salad' : 'vegetable' }
  }
  if (/pizza|burgers|sandwiches|snacks|chips|пицц|бургер|сэндвич|шаурм|хот-дог|чипсы|снеки|сухарики|попкорн|пельмен|вареник|блины|чебурек/.test(joined)) {
    return { category: 'Фастфуд и стритфуд', iconKey: 'fastfood' }
  }
  return { category: 'Готовые блюда', iconKey: 'dish' }
}

function round1(val) {
  const n = Number(val)
  return Number.isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : 0
}

function normalizeProduct(p) {
  const code = String(p.code || '').replace(/\D/g, '')
  if (!code || code.length < 5) return null

  const rawName = String(p.product_name_ru || p.product_name || p.generic_name_ru || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!rawName || rawName.length < 2) return null
  if (/^(unknown|product|test|тест|без названия|\d+)$/i.test(rawName)) return null
  // Должна быть хотя бы одна кириллическая буква ИЛИ известный бренд/магазин в России
  const hasCyrillic = /[а-яё]/i.test(rawName)
  const stores = normalizeStores(p.stores)
  const brand = normalizeBrand(p.brands)
  if (!hasCyrillic && stores.length === 0) return null

  const n = p.nutriments || {}
  let kcal = Number(n['energy-kcal_100g'] ?? n['energy-kcal'])
  if (!Number.isFinite(kcal) || kcal <= 0) {
    const kj = Number(n['energy-kj_100g'] ?? n.energy_100g)
    if (Number.isFinite(kj) && kj > 0) kcal = kj / 4.184
  }
  const protein = round1(n.proteins_100g ?? n.proteins)
  const fat = round1(n.fat_100g ?? n.fat)
  const carbs = round1(n.carbohydrates_100g ?? n.carbohydrates)
  const fiber = round1(n.fiber_100g ?? n.fiber)

  if (!Number.isFinite(kcal) || kcal < 0 || kcal > 950) return null
  if (protein > 100 || fat > 100 || carbs > 100 || protein + fat + carbs > 106) return null

  const kcalRounded = Math.round(kcal)
  const isZeroCalDrink = /вода|water|чай|tea|кофе|coffee|зеро|zero|без сахара/i.test(rawName)
  if (kcalRounded === 0 && protein === 0 && fat === 0 && carbs === 0 && !isZeroCalDrink) return null
  // Отсекаем явные несоответствия КБЖУ (например 900 ккал при 0 жиров/углеводов)
  const macroKcal = protein * 4 + fat * 9 + carbs * 4
  if (kcalRounded > 40 && macroKcal === 0) return null

  let displayName = rawName.slice(0, 140)
  if (brand && !displayName.toLowerCase().includes(brand.split(',')[0].trim().toLowerCase())) {
    const shortBrand = brand.split(',')[0].trim()
    if (shortBrand.length <= 28) {
      displayName = `${displayName} (${shortBrand})`
    }
  }

  const { category, iconKey } = mapCategoryAndIcon(p.categories_tags || [], rawName)
  const serving = Math.round(Number(p.serving_quantity))
  const defaultGrams = serving >= 10 && serving <= 1500 ? serving : 100
  const portions =
    defaultGrams !== 100
      ? [
          { label: `1 порция (${defaultGrams} г)`, grams: defaultGrams },
          { label: '100 г', grams: 100 },
        ]
      : [
          { label: '100 г', grams: 100 },
          { label: '150 г', grams: 150 },
        ]

  const synonyms = []
  if (brand) synonyms.push(brand)
  for (const s of stores) synonyms.push(s)

  return {
    id: `off-${code}`,
    barcode: code,
    name: displayName,
    brand: brand || undefined,
    stores: stores.length > 0 ? stores : undefined,
    category,
    iconKey,
    kcalPer100: kcalRounded,
    proteinPer100: protein,
    fatPer100: fat,
    carbsPer100: carbs,
    fiberPer100: fiber,
    defaultGrams,
    portions,
    synonyms: synonyms.length > 0 ? synonyms : undefined,
    imageUrl: typeof p.image_front_small_url === 'string' && p.image_front_small_url.startsWith('http')
      ? p.image_front_small_url
      : undefined,
    source: 'catalog',
  }
}

async function fetchQuerySlice(q, maxPages = 10, pageSize = 500) {
  const collected = []
  for (let page = 1; page <= maxPages; page++) {
    const url = `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q)}&page_size=${pageSize}&page=${page}&fields=${FIELDS}`
    let res = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          headers: { 'User-Agent': 'DIETICA/1.0 (catalog-builder)' },
          signal: AbortSignal.timeout(15000),
        })
        if (res.ok) break
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)))
      } catch {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)))
      }
    }
    if (!res || !res.ok) break
    const data = await res.json()
    const hits = Array.isArray(data.hits) ? data.hits : []
    if (hits.length === 0) break
    collected.push(...hits)
    if (hits.length < pageSize || page * pageSize >= Math.min(data.count || 0, 9500)) break
  }
  return collected
}

async function main() {
  const startedAt = Date.now()
  const queries = [
    // Приоритетные запросы с магазинами (Пятёрочка, Магнит, ВкусВилл, Перекрёсток, Лента и др.)
    { q: 'countries:"en:russia" AND states:"en:nutrition-facts-completed" AND stores:*', pages: 6 },
    { q: 'stores:* AND lang:"ru" AND states:"en:nutrition-facts-completed"', pages: 6 },
    { q: 'states:"en:nutrition-facts-completed" AND (stores:"Пятёрочка" OR stores:"Магнит" OR stores:"ВкусВилл" OR stores:"Перекрёсток" OR stores:"Лента" OR stores:"Ашан" OR stores:"Дикси" OR stores:"Самокат")', pages: 8 },
    // Разбивка по российским и СНГ префиксам штрихкодов (460-469 — РФ, 481 — РБ, 482 — УА, 487 — КЗ)
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:460*', pages: 12 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:461*', pages: 8 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:462*', pages: 8 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:463*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:464*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:465*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:466*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:467*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:468*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:469*', pages: 8 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:481*', pages: 8 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND code:482*', pages: 6 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed" AND (code:40* OR code:42* OR code:487* OR code:50* OR code:54* OR code:76* OR code:80*)', pages: 10 },
    { q: 'countries:"en:russia" AND states:"en:nutrition-facts-completed" AND (code:46* OR code:48*)', pages: 16 },
    { q: 'countries:"en:russia" AND states:"en:nutrition-facts-completed"', pages: 16 },
    { q: 'lang:"ru" AND states:"en:nutrition-facts-completed"', pages: 16 },
  ]

  const byCode = new Map()
  for (let i = 0; i < queries.length; i++) {
    const { q, pages } = queries[i]
    const hits = await fetchQuerySlice(q, pages, 500)
    let added = 0
    let upgraded = 0
    for (const raw of hits) {
      const item = normalizeProduct(raw)
      if (!item) continue
      const existing = byCode.get(item.barcode)
      if (!existing) {
        byCode.set(item.barcode, item)
        added++
      } else {
        // Обогащаем магазинами / картинкой если пришли из более полного запроса
        if (!existing.stores && item.stores) {
          existing.stores = item.stores
          upgraded++
        }
        if (!existing.imageUrl && item.imageUrl) {
          existing.imageUrl = item.imageUrl
        }
      }
    }
    console.log(`[${i + 1}/${queries.length}] ${q.slice(0, 62)} -> raw:${hits.length}, added:${added}, upgraded:${upgraded}, total:${byCode.size}`)
  }

  const items = Array.from(byCode.values())
  // Сортируем: сначала товары с магазинами и фото, затем остальные по алфавиту
  items.sort((a, b) => {
    const scoreA = (a.stores?.length ? 2 : 0) + (a.imageUrl ? 1 : 0)
    const scoreB = (b.stores?.length ? 2 : 0) + (b.imageUrl ? 1 : 0)
    if (scoreA !== scoreB) return scoreB - scoreA
    return a.name.localeCompare(b.name, 'ru')
  })

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true })
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: 'Open Food Facts (Russian / RU-lang verified slice)',
    count: items.length,
    items,
  }
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload), 'utf8')
  const mb = (fs.statSync(OUT_PATH).size / (1024 * 1024)).toFixed(2)
  console.log(`Готово за ${((Date.now() - startedAt) / 1000).toFixed(1)} с: сохранено ${items.length} товаров (${mb} МБ) -> ${OUT_PATH}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
