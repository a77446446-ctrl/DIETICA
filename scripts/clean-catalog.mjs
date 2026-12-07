import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const CATALOG_PATH = path.join(ROOT_DIR, 'data', 'catalog.json')

export function decodeHtmlText(str) {
  if (!str || typeof str !== 'string') return ''
  return str
    .replace(/&quot;|&#34;|&ldquo;|&rdquo;|&laquo;|&raquo;/gi, '«»')
    .replace(/«»([^«»]+)«»/g, '«$1»')
    .replace(/«»/g, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/^\s*["«]+([^"»]+)["»]+\s*$/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function reclassifyCategoryAndIcon(rawName, currentCategory = '') {
  const name = rawName.toLowerCase().replace(/ё/g, 'е')

  // 1. Яйца (раньше мяса/птицы, чтобы "30 куриных яиц" не уходило в "Мясо и птица")
  if (/(?<![а-я])яйц|яич|перепелин.*яйц|яйцо куриное/.test(name) && !/пирож|рулет|салат|лапш|макарон|майонез/.test(name)) {
    return { category: 'Молочное и яйца', iconKey: 'eggs' }
  }

  // 2. Молочные / кисломолочные напитки и продукты (раньше готовых блюд и круп)
  if (/(?<![а-я])(айран|тан|кумыс|кефир|ряженк|бифидок|простокваш|снежок|мацони|ласси)(?![а-я])/.test(name)) {
    return { category: 'Молочное и яйца', iconKey: 'drink' }
  }
  if (/немолоко|растительн.*напиток|напиток.*на (рисов|овсян|миндал|соев|кокосов)|овсяное молоко|миндальное молоко|соевое молоко/.test(name)) {
    return { category: 'Напитки', iconKey: 'drink' }
  }
  if (/сырок|творог|творожн|йогурт|сметан|сливк(?!и олив)|сгущен|молоко(?! сгущен)/.test(name)) {
    if (/сгущен/.test(name)) return { category: 'Сладости и десерты', iconKey: 'dessert' }
    if (/сырок/.test(name) && /шоколад|глазир/.test(name)) return { category: 'Молочное и яйца', iconKey: 'dairy' }
    return { category: 'Молочное и яйца', iconKey: 'dairy' }
  }
  if (/(?<![а-я])сыр(?![а-я]*ник)/.test(name) && !/сырн.*соус|палочки сырные/.test(name)) {
    return { category: 'Молочное и яйца', iconKey: 'dairy' }
  }

  // 3. Напитки
  if (/(?<![а-я])(вода|сок|нектар|морс|компот|квас|лимонад|кола|кофе|капучино|латте|раф|матча|чай|кисель|смузи|энергетик|пиво|вино|напиток безалкогольн)(?![а-я])/.test(name)) {
    const icon = /кофе|капучино|латте|эспрессо/.test(name) ? 'coffee' : 'drink'
    return { category: 'Напитки', iconKey: icon }
  }

  // 4. Овощи и специи (напр. "чеснок" не должен висеть в "Готовые блюда")
  if (/^(чеснок|лук|морковь|свекла|картофел|капуст|помидор|томаты|огурец|огурцы|перец|кабач|баклажан|тыква|шампиньон|грибы)/.test(name)) {
    return { category: 'Овощи и грибы', iconKey: 'vegetable' }
  }

  // 5. Орехи и семечки
  if (/семечк|арахис|миндал|фундук|кешью|фисташ|грецкий орех|кедров/.test(name) && !/шоколад|конфет|морожен|вафл|печень|торт|паст|масл|напиток/.test(name)) {
    return { category: 'Орехи и семена', iconKey: 'nuts' }
  }

  // 6. Колбасы и деликатесы
  if (/колбас|сосиск|сардель|ветчин|бекон|сервелат|салями|купат|карбонад|паштет мясн/.test(name)) {
    return { category: 'Колбасы и деликатесы', iconKey: 'meat' }
  }

  const normalizedCategory =
    currentCategory === 'Сыры'
      ? 'Молочное и яйца'
      : currentCategory === 'Фастфуд'
        ? 'Фастфуд и стритфуд'
        : currentCategory

  return { category: normalizedCategory || 'Готовые блюда', iconKey: null }
}

const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'))
let fixedHtml = 0
let fixedCat = 0

raw.items = raw.items.map((item) => {
  const cleanName = decodeHtmlText(item.name)
  const cleanBrand = item.brand ? decodeHtmlText(item.brand) : undefined
  if (cleanName !== item.name || cleanBrand !== item.brand) fixedHtml++

  const { category, iconKey } = reclassifyCategoryAndIcon(cleanName, item.category)
  if (category !== item.category) fixedCat++

  const cleanSyns = Array.isArray(item.synonyms)
    ? item.synonyms.map(decodeHtmlText).filter(Boolean)
    : undefined

  return {
    ...item,
    name: cleanName.slice(0, 140),
    ...(cleanBrand ? { brand: cleanBrand.slice(0, 80) } : {}),
    category,
    iconKey: iconKey || item.iconKey,
    ...(cleanSyns && cleanSyns.length > 0 ? { synonyms: cleanSyns } : {}),
  }
})

raw.cleanedAt = new Date().toISOString()
fs.writeFileSync(CATALOG_PATH, JSON.stringify(raw), 'utf8')
console.log(`Очищено записей: ${raw.items.length}, исправлено HTML/кавычек: ${fixedHtml}, уточнено категорий: ${fixedCat}`)
