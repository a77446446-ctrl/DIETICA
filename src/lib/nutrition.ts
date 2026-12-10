import type {
  AnalyzedFoodDraft,
  AnalyzeFoodResponse,
  DailyTargets,
  DiaryEntry,
  FoodAlternativeOption,
  FoodItem,
  MealIdea,
  MealSchedule,
  MealType,
  RecommendationsResult,
  UserProfile,
} from '@/types'
import { evaluateFoodAgainstHealth, filterMealIdeas, resolveHealthProfile } from './healthLabs.ts'

export const MEAL_LABELS: Record<MealType, string> = {
  breakfast: 'Завтрак',
  lunch: 'Обед',
  dinner: 'Ужин',
  snack: 'Перекус',
}

export const DEFAULT_MEAL_SCHEDULE: MealSchedule = {
  breakfast: { start: '06:00', end: '10:00' },
  lunch: { start: '12:00', end: '15:00' },
  dinner: { start: '18:00', end: '23:59' },
}

function parseTimeToMinutes(hhmm: string | undefined): number | null {
  if (!hhmm) return null
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return h * 60 + min
}

function isInsideWindow(minutes: number, win?: { start: string; end: string }): boolean {
  if (!win) return false
  const start = parseTimeToMinutes(win.start)
  const end = parseTimeToMinutes(win.end)
  if (start === null || end === null) return false
  if (start <= end) return minutes >= start && minutes <= end
  return minutes >= start || minutes <= end
}

export function guessMealBySchedule(schedule?: MealSchedule, dateObj = new Date()): MealType {
  const s = schedule || DEFAULT_MEAL_SCHEDULE
  const mins = dateObj.getHours() * 60 + dateObj.getMinutes()
  if (isInsideWindow(mins, s.breakfast)) return 'breakfast'
  if (isInsideWindow(mins, s.lunch)) return 'lunch'
  if (isInsideWindow(mins, s.dinner)) return 'dinner'
  return 'snack'
}

export const ACTIVITY_MULTIPLIERS: Record<UserProfile['activity'], { label: string; factor: number }> = {
  sedentary: { label: 'Сидячий образ жизни', factor: 1.2 },
  light: { label: 'Лёгкая активность (1–2 тренировки)', factor: 1.375 },
  moderate: { label: 'Средняя активность (3–4 тренировки)', factor: 1.55 },
  active: { label: 'Высокая активность (5–6 тренировок)', factor: 1.725 },
  athlete: { label: 'Спорт / физическая работа каждый день', factor: 1.9 },
}

export function getTodayIso(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function shiftIsoDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(y, (m || 1) - 1, d || 1)
  dt.setDate(dt.getDate() + deltaDays)
  const yy = dt.getFullYear()
  const mm = String(dt.getMonth() + 1).padStart(2, '0')
  const dd = String(dt.getDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

export function formatRussianDate(iso: string): string {
  const today = getTodayIso()
  if (iso === today) return 'Сегодня'
  if (iso === shiftIsoDate(today, -1)) return 'Вчера'
  if (iso === shiftIsoDate(today, 1)) return 'Завтра'
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(y, (m || 1) - 1, d || 1)
  return dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'short' })
}

export function guessMealByHour(hour = new Date().getHours(), schedule?: MealSchedule): MealType {
  const dt = new Date()
  if (hour !== dt.getHours()) dt.setHours(hour, 0, 0, 0)
  return guessMealBySchedule(schedule, dt)
}

export function calculateDailyTargets(profile?: UserProfile): DailyTargets {
  const waterMl = Number(profile?.waterGoalMl) || 0
  const hasMeasurements = profile && profile.weightKg >= 30 && profile.heightCm >= 100 &&
    profile.age >= 14 && (profile.gender === 'male' || profile.gender === 'female')
  if (!hasMeasurements) {
    const manual = profile?.manualTargets
    return {
      kcal: manual?.kcal || 0, protein: manual?.protein || 0, fat: manual?.fat || 0,
      carbs: manual?.carbs || 0, fiber: manual?.kcal ? Math.round(manual.kcal * 0.014) : 0,
      waterMl, bmr: 0, tdee: 0,
    }
  }
  const { weightKg: weight, heightCm: height, age } = profile

  const bmr = Math.round(
    10 * weight + 6.25 * height - 5 * age + (profile.gender === 'male' ? 5 : -161),
  )
  const factor = ACTIVITY_MULTIPLIERS[profile.activity]?.factor ?? 1.55
  const tdee = Math.round(bmr * factor)

  const paceOffset =
    profile.pace === 'gentle' ? 250 : profile.pace === 'intense' ? 550 : 400

  let kcal = tdee
  if (profile.goal === 'lose') kcal = Math.max(1200, tdee - paceOffset)
  if (profile.goal === 'gain') kcal = tdee + Math.round(paceOffset * 0.75)

  const proteinRatio = profile.goal === 'lose' ? 0.3 : profile.goal === 'gain' ? 0.28 : 0.26
  const fatRatio = 0.28
  const hp = resolveHealthProfile(profile)
  const carbsRatio = Math.max(0.28, 1 - proteinRatio - fatRatio)

  let protein = Math.round((kcal * proteinRatio) / 4)
  let fat = Math.max(35, Math.round((kcal * fatRatio) / 9))
  let carbs = Math.round((kcal * carbsRatio) / 4)

  if (profile.manualTargets && profile.manualTargets.kcal > 0) {
    kcal = Math.round(profile.manualTargets.kcal)
    protein = Math.round(profile.manualTargets.protein)
    fat = Math.round(profile.manualTargets.fat)
    carbs = Math.round(profile.manualTargets.carbs)
  }

  let fiber = Math.round((kcal / 1000) * 14)
  const nutritionFocus: NonNullable<DailyTargets['nutritionFocus']> = {}
  if (age >= 18) {
    if (hp.hasHighSugar || hp.hasHighCholesterol) {
      fiber = Math.max(25, fiber)
      nutritionFocus.fiberMin = fiber
    }
    // Ориентиры AHA по насыщенным жирам и ВОЗ по свободным сахарам для взрослых.
    if (hp.hasHighCholesterol || hp.liverLevel > 0) nutritionFocus.saturatedFatMax = Math.floor(kcal * 0.06 / 9)
    if (hp.hasHighSugar && !hp.lowGlucose) nutritionFocus.freeSugarMax = Math.floor(kcal * 0.1 / 4)
  }

  return {
    kcal,
    protein,
    fat,
    carbs,
    fiber,
    waterMl,
    bmr,
    tdee,
    activeHealthFlags: hp.activeAdjustments,
    nutritionFocus,
  }
}

export function formatNutritionFocus(focus?: DailyTargets['nutritionFocus']): string[] {
  if (!focus) return []
  const { saturatedFatMax, freeSugarMax, fiberMin } = focus
  return [
    ...(saturatedFatMax === undefined ? [] : [`Насыщенные жиры — до ${saturatedFatMax} г`]),
    ...(freeSugarMax === undefined ? [] : [`Свободные сахара — до ${freeSugarMax} г`]),
    ...(fiberMin === undefined ? [] : [`Клетчатка — от ${fiberMin} г`]),
  ]
}

export function summarizeEntries(entries: DiaryEntry[]) {
  return entries.reduce(
    (acc, item) => ({
      kcal: acc.kcal + Math.round(item.kcal || 0),
      protein: Math.round((acc.protein + (item.protein || 0)) * 10) / 10,
      fat: Math.round((acc.fat + (item.fat || 0)) * 10) / 10,
      carbs: Math.round((acc.carbs + (item.carbs || 0)) * 10) / 10,
      fiber: Math.round((acc.fiber + (item.fiber || 0)) * 10) / 10,
    }),
    { kcal: 0, protein: 0, fat: 0, carbs: 0, fiber: 0 },
  )
}

type MealBudget = Pick<DailyTargets, 'kcal' | 'protein' | 'fat' | 'carbs'>

export function getMealBudget(targets: MealBudget, eaten: MealBudget): MealBudget {
  return {
    kcal: Math.max(0, targets.kcal - eaten.kcal),
    protein: Math.max(0, targets.protein - eaten.protein),
    fat: Math.max(0, targets.fat - eaten.fat),
    carbs: Math.max(0, targets.carbs - eaten.carbs),
  }
}

export function fitsMealBudget(idea: MealBudget, remaining: MealBudget) {
  // Белок учитывается при подборе блюда как ориентир, а жиры и углеводы — как остаток бюджета.
  return idea.kcal <= remaining.kcal && idea.fat <= remaining.fat && idea.carbs <= remaining.carbs
}

function normalizeRu(str: string): string {
  return str
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/(\d+)\s*(?:%|процент(?:а|ов)?)(?![a-zа-я0-9])/g, '$1%')
    .replace(/(\d)[,.](\d)/g, '$1.$2')
    .replace(/[^a-zа-я0-9%.\s]/gi, ' ')
    .replace(/\.(?!\d)|(?<!\d)\./g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const STOP_WORDS_RU = new Set([
  'в',
  'во',
  'на',
  'с',
  'со',
  'и',
  'а',
  'к',
  'ко',
  'по',
  'из',
  'за',
  'от',
  'до',
  'без',
  'под',
  'над',
  'для',
  'или',
  'у',
  'о',
  'об',
])

const RU_ROOT_ALIASES: Array<[RegExp, string]> = [
  [/^серд(еч|ц)/, 'серд'],
  [/^желуд/, 'желуд'],
  [/^пуп(к|оч)/, 'пупк'],
  [/^потро/, 'потрох'],
  [/^печень[еяю]|^печеньк|^печенюш/, 'печенье'],
  [/^печен(ь(?![еяюк])|и|ью|к|оч)/, 'печен'],
  [/^холод(ец|ц)/, 'холодц'],
  [/^пере?ц/, 'перц'],
  [/^цыпл(енок|енк|ят)/, 'цыплен'],
  [/^карто(ш|фел)/, 'картош'],
  [/^кур(ин|иц|оч)/, 'курин'],
  [/^инд(ейк|юш)/, 'индей'],
  [/^говя(д|ж)/, 'говя'],
  [/^свин/, 'свин'],
  [/^баран(ин)?/, 'баран'],
  [/^олен(ь|ин|я)/, 'олен'],
  [/^конин/, 'конин'],
  [/^ут(к|оч|ин)/, 'утк'],
  [/^гус(ь|я|ин)/, 'гус'],
  [/^овсян/, 'овсян'],
  [/^греч(к|нев)/, 'гречк'],
  [/^пельмен/, 'пельмен'],
  [/^вареник/, 'вареник'],
  [/^шаурм|^шаверм/, 'шаурм'],
  [/^бутерброд/, 'бутерброд'],
  [/^хачапур/, 'хачапур'],
  [/^чечеви/, 'чечевич'],
  [/^яичн|^яйц|^яиц/, 'яйц'],
  [/^пирож/, 'пирож'],
  [/^блин(чик|а|ы|ов|ом|ами)?$/, 'блин'],
  [/^котлет/, 'котлет'],
  [/^селед|^сельд/, 'сельд'],
  [/^творо(г|ж)/, 'творог'],
  [/^огур(ец|ц|чик)/, 'огур'],
  [/^шашлы/, 'шашлык'],
  [/^вареник/, 'вареник'],
  [/^варень[еяю]/, 'варенье'],
  [/^отвар|^варен(?!(ик|[ьяею]))|^варк|^свар/, 'варен'],
  [/^паров|^напар/, 'паров'],
  [/^запечен|^запек|^духов/, 'запечен'],
  [/^тушен/, 'тушен'],
  [/^жарен|^поджар|^обжар/, 'жарен'],
  [/^копчен/, 'копчен'],
  [/^гриль|^мангал/, 'гриль'],
  [/^сыр(ой|ая|ое|ые|ого|ую|ых|ым|ыми)$/, 'сырой'],
  [/^свеж/, 'свеж'],
  [/^сушен|^вялен/, 'сушен'],
  [/^консерв/, 'консерв'],
  [/^маринов/, 'маринов'],
  [/^классич|^обычн|^нейтрал|^традицион/, 'классич'],
  [/^домашн/, 'домашн'],
  [/^ножк|^ножек|^лапк/, 'ножк'],
  [/^рульк/, 'рульк'],
  [/^голяш/, 'голяш'],
  [/^голен/, 'голен'],
  [/^бедр|^окороч/, 'бедр'],
  [/^грудк|^грудок|^грудн/, 'грудк'],
  [/^грудин/, 'грудин'],
  [/^крыл/, 'крыл'],
  [/^сердц|^сердеч/, 'сердц'],
  [/^котлет/, 'котлет'],
  [/^биточ/, 'биточ'],
  [/^тефтел/, 'тефтел'],
  [/^фрикад/, 'фрикад'],
  [/^свин/, 'свин'],
  [/^говя(д|ж)/, 'говяд'],
  [/^баран(?!к|оч)/, 'баран'],
  [/^теля(т|ч)/, 'телят'],
  [/^куриц|^курин|^цыпл/, 'курин'],
  [/^индей|^индееч|^индюш/, 'индей'],
  [/^утин|^утк/, 'утин'],
  [/^крол/, 'крол'],
]

const METHOD_STEMS = new Set([
  'варен',
  'паров',
  'запечен',
  'жарен',
  'тушен',
  'копчен',
  'гриль',
  'сырой',
  'свеж',
  'сушен',
  'консерв',
  'маринов',
  'классич',
])

const PROTEIN_SOURCE_STEMS = new Set([
  'свин',
  'говяд',
  'баран',
  'телят',
  'курин',
  'индей',
  'утин',
  'крол',
  'рыб',
])

const MODIFIER_ONLY_STEMS = new Set([
  ...METHOD_STEMS,
  ...PROTEIN_SOURCE_STEMS,
  'домашн',
  'молочн',
  'молод',
  'нежирн',
  'жирн',
  'постн',
  'цельн',
  'обезжир',
  'диетич',
  'сладк',
  'солен',
  'остр',
  'бел',
  'красн',
  'зелен',
  'черн',
  'турецк',
  'итальянск',
  'греческ',
])

const METHOD_LABEL_RULES: Array<[RegExp, string]> = [
  [/классическ/i, 'Классическая'],
  [/паров/i, 'Паровая'],
  [/жарен/i, 'Жареная'],
  [/запеч/i, 'Запечённая'],
  [/отвар|вар[её]н/i, 'Отварная'],
  [/туш[её]н/i, 'Тушёная'],
  [/гриль|мангал/i, 'Гриль'],
  [/копч[её]н/i, 'Копчёная'],
  [/сыр(ой|ая|ое|ые)/i, 'Сырая'],
]

function stemRuWord(word: string): string {
  if (/^сырк([ауеио]|ов|ами|ах)?$/i.test(word) || word === 'сырок') {
    return 'сырок'
  }
  for (const [pattern, root] of RU_ROOT_ALIASES) {
    if (pattern.test(word)) return root
  }
  if (word.length <= 3) return word
  const stripped = word.replace(
    /(иями|ями|ами|ого|его|ому|ему|ыми|ими|ной|ная|ное|ные|ных|ых|их|ый|ий|ой|ая|яя|ое|ее|ые|ие|ов|ев|ей|ах|ях|ам|ям|ом|ем|ую|юю|ка|ки|ку|ок|ек|[аяоеуюыиь])$/,
    '',
  )
  return stripped.length >= 3 ? stripped : word
}

function wordsMatchRu(candWord: string, queryWord: string): boolean {
  if (candWord === queryWord) return true
  if (candWord.replace(/%$/, '') === queryWord.replace(/%$/, '') && /\d/.test(candWord)) return true
  const candStem = stemRuWord(candWord)
  const queryStem = stemRuWord(queryWord)
  if (candStem === queryStem) return true
  if (
    (candStem === 'сыр' && queryStem === 'сырок') ||
    (candStem === 'сырок' && queryStem === 'сыр') ||
    (candStem === 'печен' && queryStem === 'печенье') ||
    (candStem === 'печенье' && queryStem === 'печен')
  ) {
    return false
  }
  if (candWord.length >= 4 && queryWord.length >= 4 && (candWord.includes(queryWord) || queryWord.includes(candWord))) {
    return true
  }
  if (candStem.length >= 4 && queryStem.length >= 4) {
    return candStem.startsWith(queryStem) || queryStem.startsWith(candStem)
  }
  return false
}

export function scoreFoodSearchRelevance(food: FoodItem, rawQuery: string): number {
  const q = normalizeRu(rawQuery)
  if (!q) return 1

  const normName = normalizeRu(food.name)
  const normSyns = (food.synonyms || []).map(normalizeRu)
  const normCat = normalizeRu(food.category)
  const normBrand = food.brand ? normalizeRu(food.brand) : ''
  const normStores = (food.stores || []).map(normalizeRu)

  if (normName === q) return 400
  if (normSyns.some((s) => s === q)) return 360
  if (normName.includes(q)) return 260 + Math.min(40, q.length)
  if (normBrand && normBrand === q) return 240
  if (normSyns.some((s) => s.includes(q))) return 220 + Math.min(40, q.length)

  const qWords = q
    .split(' ')
    .filter((w) => (w.length >= 2 || /^\d$/.test(w)) && !STOP_WORDS_RU.has(w))
  if (qWords.length === 0) {
    return `${normName} ${normCat} ${normBrand} ${normStores.join(' ')} ${normSyns.join(' ')}`.includes(q) ? 100 : 0
  }

  const nameWords = normName.split(' ').filter((w) => (w.length >= 2 || /^\d$/.test(w)) && !STOP_WORDS_RU.has(w))
  const allWords = [
    ...nameWords,
    ...(normBrand ? normBrand.split(' ') : []),
    ...normStores.flatMap((s) => s.split(' ')),
    ...normSyns.flatMap((s) => s.split(' ')),
    ...normCat.split(' '),
  ].filter((w) => (w.length >= 2 || /^\d$/.test(w)) && !STOP_WORDS_RU.has(w))

  let nameMatches = 0
  for (const qw of qWords) {
    if (!allWords.some((aw) => wordsMatchRu(aw, qw))) {
      return 0
    }
    if (nameWords.some((nw) => wordsMatchRu(nw, qw))) {
      nameMatches += 1
    }
  }

  return 120 + nameMatches * 20 - Math.max(0, nameWords.length - nameMatches)
}

export function matchesFoodSearch(food: FoodItem, rawQuery: string): boolean {
  return scoreFoodSearchRelevance(food, rawQuery) > 0
}

const NUMBER_WORDS: Record<string, number> = {
  один: 1,
  одна: 1,
  одну: 1,
  одной: 1,
  пол: 0.5,
  половина: 0.5,
  полтора: 1.5,
  два: 2,
  две: 2,
  двумя: 2,
  пару: 2,
  пара: 2,
  три: 3,
  тремя: 3,
  четыре: 4,
  четырьмя: 4,
  пять: 5,
  пятью: 5,
  шесть: 6,
  семь: 7,
  восемь: 8,
  девять: 9,
  десять: 10,
}

const FOOD_COUNT_WORDS = Object.keys(NUMBER_WORDS).join('|')
const LEADING_FOOD_COUNT = new RegExp(`^(?<count>\\d+(?:\\.\\d+)?|${FOOD_COUNT_WORDS})\\s+(?<food>[а-я].*)$`)

const EGG_COUNTS_IN_DISH: Record<string, number> = {
  один: 1,
  одна: 1,
  одно: 1,
  одного: 1,
  два: 2,
  две: 2,
  двух: 2,
  три: 3,
  трех: 3,
  четыре: 4,
  четырех: 4,
  пять: 5,
  пяти: 5,
  шесть: 6,
  шести: 6,
  семь: 7,
  семи: 7,
  восемь: 8,
  восьми: 8,
  девять: 9,
  девяти: 9,
  десять: 10,
  десяти: 10,
}

function extractMealFromPhrase(text: string): MealType | null {
  const norm = normalizeRu(text)
  if (/(завтрак|на завтрак|в завтрак|утром|с утра|на утро|поутру|позавтракал|(?<![а-яё])на завтра(?=\s|$))/.test(norm)) return 'breakfast'
  if (/(обед|на обед|в обед|днем|пообедал)/.test(norm)) return 'lunch'
  if (/(ужин|на ужин|в ужин|вечером|на ночь|перед сном|поужинал)/.test(norm)) return 'dinner'
  if (/(перекус|полдник|в перекус|на перекус|закинуть в перекус|добавить в перекус|перекусил)/.test(norm)) return 'snack'
  return null
}

const METHOD_SORT_ORDER = [
  'Классическая',
  'Базовая',
  'Паровая',
  'Отварная',
  'Запечённая',
  'Гриль',
  'Тушёная',
  'Жареная',
  'Копчёная',
  'Сырая',
]

function cleanSegmentWords(segment: string): string[] {
  return matchWords(stripGramsForMatch(segment))
}

function matchWords(text: string): string[] {
  return text.split(' ').filter((word) => (word.length >= 2 || /^\d$/.test(word)) && !STOP_WORDS_RU.has(word))
}

function analyzeWordsProfile(words: string[]) {
  const stems = words.map(stemRuWord)
  const methodStems = Array.from(new Set(stems.filter((s) => METHOD_STEMS.has(s))))
  const proteinStems = Array.from(new Set(stems.filter((s) => PROTEIN_SOURCE_STEMS.has(s))))
  const coreWords: string[] = []
  const coreStems: string[] = []
  for (let i = 0; i < words.length; i++) {
    if (!MODIFIER_ONLY_STEMS.has(stems[i])) {
      coreWords.push(words[i])
      coreStems.push(stems[i])
    }
  }
  return { words, stems, methodStems, proteinStems, coreWords, coreStems }
}

function mentionsAddedOil(text: string) {
  return /(?:^|\s)(?:(?:с|со|в|на)\s+(?:[а-я]+\s+){0,2}масл(?:ом|е)|(?:с|со)\s+добавлением\s+(?:[а-я]+\s+)?масла)(?=\s|$)/.test(normalizeRu(text))
}

function mentionsSalo(text: string) {
  return /(?:^|\s)(?:(?:на|с|со)\s+(?:топлен\S*\s+)?сал(?:е|ом)|со\s+шкварк\S*)(?=\s|$)/.test(normalizeRu(text))
}

function mentionsWithoutSugar(text: string) {
  return /(?:^|\s)без\s+(?:добавления\s+)?сахар(?:а|ом|у)?(?=\s|$)/.test(normalizeRu(text))
}

function mentionsWithSugar(text: string) {
  const norm = normalizeRu(text)
  if (mentionsWithoutSugar(norm)) return false
  return /(?:^|\s)(?:(?:с|со)\s+(?:(?:\d+|одной|двумя|тремя|четырьмя|пятью)\s+)?(?:ч\s*\.?\s*|чайн\S*\s+)?(?:ложк\S*\s+)?сахар(?:ом|а|у)?|сладк(?:ий|ая|ое|ого))(?=\s|$)/.test(norm)
}

export function preservesFoodTraits(text: string, names: string[]) {
  const requested = analyzeWordsProfile(cleanSegmentWords(text))
  const matched = analyzeWordsProfile(names.flatMap(cleanSegmentWords))
  const specificParts = /^(?:сердц|печен|желуд|ножк|бедр|голен|грудк|крыл|рульк|голяш)/
  const hasSeparateSugar = names.some((name) => /^сахар(?:\s|$)/i.test(normalizeRu(name)))
  return requested.methodStems.every((method) => matched.methodStems.includes(method))
    && requested.proteinStems.every((protein) => matched.proteinStems.includes(protein))
    && requested.coreStems.filter((part) => specificParts.test(part)).every((part) => matched.coreStems.includes(part))
    && !(mentionsAddedOil(text) && names.some((name) => /без масла/i.test(name)))
    && !(mentionsSalo(text) && !names.some((name) => /(?:сал|шквар|шпик)/i.test(normalizeRu(name))))
    && !(mentionsWithSugar(text) && !hasSeparateSugar && names.some((name) => /без\s+сахар/i.test(name)))
    && getFoodTextSegments(text).every((segment) => {
      const request = normalizeRu(segment)
      const identity = request.match(/(?:^| )(компот|кофе|омлет|яичниц|йогурт)[а-я]*(?= |$)/)?.[1]
      if (identity) {
        const sameFood = names.filter((name) => new RegExp(`(?:^| )${identity}[а-я]*(?= |$)`).test(normalizeRu(name)))
        return sameFood.length > 0 && sameFood.every((name) => respectsRecipeTerms(segment, name))
      }
      if (/ржан[а-я]* тост/.test(request)) return names.some((name) => respectsRecipeTerms(segment, name))
      return names.length !== 1 || respectsRecipeTerms(segment, names[0])
    })
}

function respectsRecipeTerms(request: string, name: string) {
  const phrase = normalizeRu(request)
  const candidate = normalizeRu(name)
  const excludes = /(?:^|\s)без (?:добавления )?(молок|масл|сахар)[а-я]*(?=\s|$)/g
  for (const [, ingredient] of phrase.matchAll(excludes)) {
    const stem = ingredient === 'молок' ? '(?:молок|сливк)' : ingredient
    if (new RegExp(`(?:^| )(?:с|со|в|на) ${stem}[а-я]*(?= |$)`).test(candidate)) return false
    if (ingredient === 'молок' && /(?:^| )(?:молочн|сливочн)[а-я]*(?= |$)/.test(candidate)) return false
    if (ingredient === 'молок' && /(?:^| )омлет/.test(candidate) && !/без молока/.test(candidate)) return false
  }
  if (/(?:^| )компот[а-я]*(?= |$)/.test(phrase) && !/(?:^| )компот[а-я]*(?= |$)/.test(candidate)) return false
  if (/(?:^| )кофе(?= |$)/.test(phrase) && !/(?:^| )кофе(?= |$)/.test(candidate)) return false
  if (/(?:^| )омлет[а-я]*(?= |$)/.test(phrase) && !/(?:^| )омлет[а-я]*(?= |$)/.test(candidate)) return false
  if (/ржан[а-я]* тост[а-я]*/.test(phrase) && !(/ржан/.test(candidate) && /тост/.test(candidate))) return false
  return true
}

export function matchesPhotoFoodName(recognized: string, catalogName: string) {
  const presentation = /^(?:свеж|рублен|нарез|мелк|крупн|цел|порци)/
  const relevantWords = (name: string) => cleanSegmentWords(name).filter((word) => !presentation.test(word))
  const requested = analyzeWordsProfile(relevantWords(recognized))
  const catalog = analyzeWordsProfile(relevantWords(catalogName.replace(/\s*\([^)]*\)/g, ' ')))
  // Совпадение ингредиента в названии другого блюда не подтверждает продукт на фото.
  const sameProduct = requested.coreStems.length > 0 && (
    requested.coreStems[0] === catalog.coreStems[0] || requested.coreStems.length === catalog.coreStems.length
  )
  const prepared = /^(?:жарен|тушен|запечен|копчен|сушен|маринов|консерв)$/
  return sameProduct
    && requested.stems.every((stem) => catalog.stems.includes(stem))
    && (!/свеж/i.test(recognized) || !catalog.methodStems.some((stem) => prepared.test(stem)))
}

function detectMethodLabelFromName(name: string): string | null {
  for (const [re, label] of METHOD_LABEL_RULES) {
    if (re.test(name)) return label
  }
  return null
}

const COUNTED_EGGS = new RegExp(`^(?<quantity>\\d+|одно|${FOOD_COUNT_WORDS})\\s+(?<dish>(?:[а-я]+\\s+){0,3}(?:яйцо|яйца|яиц)(?=\\s|$))`)
const EGGS_IN_DISH = /(?:^|\s)из\s+(?<quantity>\d+|одного|двух|трех|четырех|пяти|шести|семи|восьми|девяти|десяти)\s+(?:курин(?:ого|ых)\s+)?(?:яйца|яиц)(?=\s|$)/
const EGG_PORTION_RE = /(?:^|\s)(?:из\s+)?(?<quantity>\d+|одного|одно|один|одна|двух|два|две|трех|три|четырех|четыре|пяти|пять|шести|шесть|семи|семь|восьми|восемь|девяти|девять|десяти|десять)\s+(?:курин(?:ого|ых)\s+)?(?:яйц[оа]?|яиц)(?=\s|$)/
const PIECE_WITH_MODIFIER = new RegExp(
  `(?<!\\S)(\\d+(?:\\.\\d+)?|${FOOD_COUNT_WORDS})\\s+((?:поджар|обжар|жарен|тонк|толст|больш|небольш|маленьк|крупн|мелк)[а-я]*)\\s+((?:кусоч|куск|кусок|ломт)[а-я]*)(?=\\s|$)`,
  'g',
)

const SINGLE_SLICE = /^(?:кусочек|кусок|ломтик|(?:(?:чайн(?:ая|ой|ую)|столов(?:ая|ой|ую))\s+)?(?:ложк(?:а|ой|у)|ложечк(?:а|ой|у)))(?=\s|$)/

function normalizePortionWording(text: string) {
  return normalizeRu(text).replace(PIECE_WITH_MODIFIER, '$1 $3 $2').replace(SINGLE_SLICE, '1 $&')
}

function stripGramsForMatch(segment: string): string {
  return normalizePortionWording(segment)
    .replace(COUNTED_EGGS, '$<dish>')
    .replace(EGGS_IN_DISH, ' ')
    .replace(/(?<=(?:яичниц\S*|омлет\S*|глазунь\S*|шакшук\S*|менемен\S*)\s+)(?:\d+|одно|один|одна|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+(?:яйц[оа]?|яиц)(?=\s|$)/g, ' ')
    .replace(
      /(?:^|\s)\d+(?:\.\d+)?\s*(?:г|гр|грамм(?:а|ов)?|мл|кг|килограмм(?:а|ов)?|шт|штук(?:и)?|кусок|куск(?:а|ов)|кусоч(?:ек|ка|ков)|ломт(?:ик|ика|иков)|тарелк(?:а|и|ок)|порц(?:ия|ии|ий)|стакан(?:а|ов)?|круж(?:ка|ки|ек)|чаш(?:ка|ки|ек)|(?:(?:ч|чайн\S*|ст|столов\S*)\s+)?(?:лож(?:ка|ки|кой|ками|ек|ке|ку)|ложеч(?:ка|ки|кой|ками|ек|ке|ку))|ч\s*л|ст\s*л|пач(?:ка|ки|ек)|банк(?:а|и|ок))(?=\s|$)/g,
      ' ',
    )
    .replace(
      /(?:^|\s)(?:одной|двумя|тремя|четырьмя|пятью|один|одна|одну|одно|два|две|три|четыре|пять|пару|пара|пол|полтора)\s+(?:шт|штук(?:и)?|кусок|куск(?:а|ов)|кусоч(?:ек|ка|ков)|ломт(?:ик|ика|иков)|тарелк(?:а|и|ок)|порц(?:ия|ии|ий)|стакан(?:а|ов)?|круж(?:ка|ки|ек)|чаш(?:ка|ки|ек)|пач(?:ка|ки|ек)|банк(?:а|и|ок)|(?:(?:ч|чайн\S*|ст|столов\S*)\s+)?(?:лож(?:ка|ки|кой|ками|ек|ке|ку)|ложеч(?:ка|ки|кой|ками|ек|ке|ку)))(?=\s|$)/g,
      ' ',
    )
    .replace(/(?<![.,])\b(\d{2,4})\b(?!\.\d)(?!\s*%)/g, (m) => {
      const n = Number(m)
      return n >= 25 && n <= 2000 && n !== 70 && n !== 82 ? ' ' : m
    })
    .replace(LEADING_FOOD_COUNT, '$<food>')
    .replace(/\s+/g, ' ')
    .trim()
}

function prepareSegment(segment: string) {
  const text = stripGramsForMatch(segment)
  return { text, profile: analyzeWordsProfile(matchWords(text)) }
}

const RU_STORE_EXTRACTORS: Array<[RegExp, string]> = [
  [/пят[её]роч[а-яё]*|pyaterochka|\b5ka\b/i, 'Пятёрочка'],
  [/магнит[а-яё]*|\bmagnit\b/i, 'Магнит'],
  [/вкусвилл[а-яё]*|\bvkusvill\b|изб[её]нк[а-яё]*/i, 'ВкусВилл'],
  [/перекр[её]ст[а-яё]*|\bperekrestok\b/i, 'Перекрёсток'],
  [/лент(?:а|ы|е|у|ой)|\blenta\b/i, 'Лента'],
  [/ашан[а-яё]*|\bauchan\b/i, 'Ашан'],
  [/дикси|\bdixy\b/i, 'Дикси'],
  [/самокат[а-яё]*|\bsamokat\b/i, 'Самокат'],
  [/о[’'`]?ке[йяюе]|\bokmarket\b|\bo['’`]?key\b|\bokey\b/i, 'О’КЕЙ'],
  [/светофор[а-яё]*|\bsvetofor\b/i, 'Светофор'],
  [/чижик[а-яё]*|\bchizhik\b/i, 'Чижик'],
  [/азбук[аиеу]\s+вкуса|\bazbuka\b/i, 'Азбука Вкуса'],
  [/яндекс\s+лавк[а-яё]*|\blavka\b/i, 'Яндекс Лавка'],
  [/глобус[а-яё]*|\bglobus\b/i, 'Глобус'],
  [/\bspar\b|спар[а-яё]*/i, 'SPAR'],
  [/\bozon\b|озон[а-яё]*/i, 'Ozon'],
  [/ярче\b/i, 'Ярче!'],
  [/\bmetro\b|(?<=(?:из|в|от)\s+)метро/i, 'METRO'],
  [/красн[а-яё]*\s*&?\s*бел[а-яё]*/i, 'Красное & Белое'],
  [/бристол[ьяюе]*|\bbristol\b/i, 'Бристоль'],
  [/монетк[а-яё]*|\bmonetka\b/i, 'Монетка'],
  [/купер[а-яё]*|сбермаркет[а-яё]*/i, 'Купер'],
  [/мария-ра/i, 'Мария-Ра'],
  [/верн(?:ый|ого|ом|ому|ым)(?=\s|$|[.,])/i, 'Верный'],
]

export function extractStoreMention(segment: string): { store: string | null; cleanedText: string } {
  const raw = String(segment || '').trim()
  if (!raw) return { store: null, cleanedText: '' }
  for (const [pattern, store] of RU_STORE_EXTRACTORS) {
    const wrapped = new RegExp(
      `(?<![а-яёa-z0-9])(?:(?:из|в|во|с|со|от|у|на)\\s+)?(?:${pattern.source})(?![а-яёa-z0-9])`,
      'i',
    )
    if (wrapped.test(raw)) {
      const cleaned = raw
        .replace(wrapped, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return {
        store,
        cleanedText: cleaned.length >= 2 ? cleaned : raw,
      }
    }
  }
  return { store: null, cleanedText: raw }
}

const DAIRY_SUBSTITUTE_MARKERS = /(миндал|кокос|овсян|соев|рисов|фундуч|кешью|немолок|nemoloko|растительн|безлактоз|сгущен)/i

type FoodMatchName = { text: string; profile: ReturnType<typeof analyzeWordsProfile> }
const foodMatchNames = new WeakMap<FoodItem, FoodMatchName[]>()

function getFoodMatchNames(food: FoodItem): FoodMatchName[] {
  const cached = foodMatchNames.get(food)
  if (cached) return cached
  const rawList = [food.name, ...(food.synonyms || [])]
  const combinedParts = [food.name, food.brand, ...(food.stores || [])].filter(Boolean)
  if (combinedParts.length > 1) {
    rawList.push(combinedParts.join(' '))
  }
  const names = rawList.map((name) => {
    const text = normalizeRu(name)
    return { text, profile: analyzeWordsProfile(matchWords(text)) }
  })
  foodMatchNames.set(food, names)
  return names
}

function isBuiltinOrCustomFood(food: FoodItem): boolean {
  return (
    Boolean(food.isCustom) ||
    food.source === 'builtin' ||
    food.source === 'custom' ||
    (!food.source && !food.id.startsWith('off-') && !food.brand && !(food.stores && food.stores.length > 0))
  )
}

const INSTANT_DRY_RE = /(?:моментальн\S*\s+приготовлен|быстр\S*\s+приготовлен|без\s+варки|сухая\s+смесь|концентрат)/i

const exactFoodMatches = new WeakMap<FoodItem[], Map<string, { food: FoodItem; score: number }>>()

function getExactFoodMatches(foods: FoodItem[]) {
  const cached = exactFoodMatches.get(foods)
  if (cached) return cached
  const index = new Map<string, { food: FoodItem; score: number }>()
  for (const food of foods) {
    const builtinBoost = isBuiltinOrCustomFood(food) ? 15 : 0
    getFoodMatchNames(food).forEach(({ text }, position) => {
      if (!text) return
      const score = 440 + (position === 0 ? 25 : 0) + builtinBoost + Math.min(30, text.length)
      const previous = index.get(text)
      if (!previous || score > previous.score) index.set(text, { food, score })
    })
  }
  exactFoodMatches.set(foods, index)
  return index
}

function scoreFoodMatch(
  { text: seg, profile: segProfile }: ReturnType<typeof prepareSegment>,
  food: FoodItem,
  storeHint?: string | null,
): { score: number; coverage: number } {
  const segWords = segProfile.words
  if (segWords.length === 0) return { score: 0, coverage: 0 }
  const candidates = getFoodMatchNames(food)
  const nameProfile = candidates[0].profile
  const baseNameClean = normalizeRu(food.name.replace(/\s*\([^)]*\)/g, ' '))
  const baseNameWords = matchWords(baseNameClean)
  let bestScore = 0
  let bestCoverage = 0

  for (let idx = 0; idx < candidates.length; idx++) {
    const { text: cand, profile: candProfile } = candidates[idx]
    if (!cand) continue
    const isPrimary = idx === 0

    if (seg === cand) {
      const exactScore = 440 + (isPrimary ? 25 : 0) + Math.min(30, cand.length)
      if (exactScore > bestScore) {
        bestScore = exactScore
        bestCoverage = 1
      }
      continue
    }

    const candWords = candProfile.words
    if (food.nutritionReference && (
      segWords.length !== candWords.length ||
      !segProfile.stems.every((stem) => candProfile.stems.includes(stem)) ||
      !candProfile.stems.every((stem) => segProfile.stems.includes(stem))
    )) continue

    let matches = 0
    for (const sw of segWords) {
      if (candWords.some((cw) => wordsMatchRu(cw, sw))) {
        matches += 1
      }
    }

    if (matches === 0) {
      if (seg.includes(cand) && segProfile.coreWords.length === 0) {
        const score = 75 + Math.min(30, cand.length)
        if (score > bestScore) {
          bestScore = score
          bestCoverage = 0.4
        }
      }
      continue
    }

    // Не позволяем сложному блюду («Блинчики с мясом», «Ватрушка с творогом») подменять отдельный продукт из начинки/гарнира
    const candPrepMatch = cand.match(/^(.+?)\s+(?:с|со|под|над|на|в|во|из|к)\s+(.+)$/)
    if (candPrepMatch) {
      const headWords = matchWords(candPrepMatch[1])
      const headProf = analyzeWordsProfile(headWords)
      const headContentWords = headWords.filter((w) => {
        const st = stemRuWord(w)
        return !MODIFIER_ONLY_STEMS.has(st) || PROTEIN_SOURCE_STEMS.has(st)
      })
      if (
        headContentWords.length > 0 &&
        !headContentWords.some((hw) => segWords.some((sw) => wordsMatchRu(sw, hw)))
      ) {
        continue
      }
    }

    // Ключевые слова блюда (напр. «ножка», «котлет», «грудк»): без их совпадения подмена по мясу/варке запрещена
    let coreHits = 0
    if (segProfile.coreWords.length > 0) {
      for (const cw of segProfile.coreWords) {
        if (candWords.some((candW) => wordsMatchRu(candW, cw))) {
          coreHits += 1
        }
      }
      if (coreHits === 0) {
        continue
      }
    } else if (segProfile.proteinStems.length > 0) {
      const proteinHit = segProfile.proteinStems.some((ps) => candProfile.proteinStems.includes(ps))
      if (!proteinHit) continue
      const isDerivedProcessedDish = candProfile.coreStems.some((cs) =>
        /^(?:котлет|биточ|тефтел|фрикад|пельмен|мант|хинкал|вареник|бургер|фишбургер|ролл|суши|онигир|пок|пирож|пирог|блин|чебурек|шаурм|кулебяк|суп|ух|борщ|солянк|салат|заливн|бутерброд|канап|паштет|форшмак|печен|сердц|желуд|ливер|почк)$/.test(cs),
      )
      if (isDerivedProcessedDish) continue
    }

    // Проверка конфликта вида мяса (курица vs свинина vs баранина)
    let proteinBonus = 0
    if (segProfile.proteinStems.length > 0) {
      const matchedProtein = segProfile.proteinStems.some((ps) => candProfile.proteinStems.includes(ps))
      if (candProfile.proteinStems.length > 0 && !matchedProtein) {
        // Явно другой вид мяса
        continue
      }
      if (matchedProtein) {
        proteinBonus = candProfile.proteinStems.length === 1 ? 50 : 35
      } else {
        proteinBonus = -40
      }
    }

    const isUserOrBuiltin = isBuiltinOrCustomFood(food)
    const brandWords = food.brand ? matchWords(normalizeRu(food.brand)) : []
    const brandMentioned = brandWords.length > 0 && brandWords.some((bw) => segWords.some((sw) => wordsMatchRu(sw, bw)))
    const storeMentioned =
      Boolean(storeHint && food.stores?.includes(storeHint)) ||
      Boolean(food.stores?.some((st) => matchWords(normalizeRu(st)).some((stw) => segWords.some((sw) => wordsMatchRu(sw, stw)))))
    const wantsSpecificProduct = brandMentioned || storeMentioned

    // Проверка способа приготовления (паровая / жареная / варёная / запечённая / классическая)
    let methodBonus = 0
    const effectiveCandMethods = candProfile.methodStems.length > 0 ? candProfile.methodStems : nameProfile.methodStems
    const specificCandMethods = effectiveCandMethods.filter((m) => m !== 'классич')
    const hasClassicMarker = effectiveCandMethods.includes('классич')
    const extraNameCoreCount = nameProfile.coreStems.filter((cs) => !segProfile.coreStems.includes(cs)).length

    if (segProfile.methodStems.length > 0) {
      const methodHits = segProfile.methodStems.filter((ms) => effectiveCandMethods.includes(ms)).length
      if (methodHits > 0) {
        methodBonus = 60 * methodHits
      } else if (specificCandMethods.length > 0) {
        // Противоречащий способ приготовления (просили варёную, а кандидат жареный)
        methodBonus = -95
      } else if (hasClassicMarker && (extraNameCoreCount === 0 || isUserOrBuiltin)) {
        methodBonus = 5
      }
    } else {
      // Пользователь НЕ указал способ приготовления -> предпочитаем нейтральный / классический вариант!
      if (hasClassicMarker && (extraNameCoreCount === 0 || isUserOrBuiltin)) {
        methodBonus = 70
      } else if (specificCandMethods.length === 0 && extraNameCoreCount === 0) {
        methodBonus = 50
      } else if (specificCandMethods.length === 1 && specificCandMethods[0] === 'свеж' && extraNameCoreCount === 0) {
        methodBonus = 45
      } else if (specificCandMethods.length > 0) {
        methodBonus = -35
      }
    }

    // Штрафуем лишние существительные/ингредиенты в названии, которых не было в запросе («с маслом», «кефте» и др.)
    const isCatalogOrBranded = wantsSpecificProduct && Boolean(food.brand || (food.stores && food.stores.length > 0))
    const extraCoreCount =
      segProfile.coreWords.length === 0
        ? candProfile.coreStems.length
        : nameProfile.coreStems.filter((cs) => !segProfile.coreStems.includes(cs)).length
    const coverage = matches / segWords.length
    const candCoverage = candWords.length > 0 ? matches / candWords.length : 0
    const rawExtraCorePenalty = extraCoreCount * (segProfile.coreWords.length === 0 ? 32 : 42)
    const extraCorePenalty =
      matches === segWords.length && isCatalogOrBranded
        ? Math.min(75, extraCoreCount * 16)
        : rawExtraCorePenalty
    const missingCorePenalty =
      segProfile.coreWords.length > coreHits ? (segProfile.coreWords.length - coreHits) * 55 : 0

    const allSegMatchedBonus = matches === segWords.length ? 65 : 0
    const firstCandWord = baseNameWords[0] || nameProfile.words[0]
    const firstSegWord = segProfile.coreWords[0] || segProfile.words[0]
    const leadWordBonus =
      firstCandWord && firstSegWord && wordsMatchRu(firstCandWord, firstSegWord) ? 60 : 0
    const inBaseNameMissingPenalty =
      segProfile.coreWords.length === 1 &&
      baseNameWords.length > 0 &&
      !baseNameWords.some((bw) => wordsMatchRu(bw, segProfile.coreWords[0]))
        ? 110
        : 0
    const isAskingDairyCore = segProfile.coreStems.some((s) =>
      ['молок', 'сливк', 'творог', 'сыр', 'сметан', 'йогурт'].includes(s),
    )
    const plantOrCondensedPenalty =
      isAskingDairyCore && DAIRY_SUBSTITUTE_MARKERS.test(cand) && !DAIRY_SUBSTITUTE_MARKERS.test(seg)
        ? 165
        : 0
    const instantDryPenalty = INSTANT_DRY_RE.test(food.name) && !INSTANT_DRY_RE.test(seg) ? 85 : 0
    const builtinBonus = !wantsSpecificProduct && isUserOrBuiltin ? 55 : 0
    const unrequestedBrandPenalty = !wantsSpecificProduct && !isUserOrBuiltin && food.brand ? 25 : 0
    const storeBonus = storeHint && food.stores?.includes(storeHint) ? 110 : 0
    const phraseBonus = seg.includes(cand)
      ? Math.round(50 * coverage) + Math.min(20, cand.length)
      : cand.includes(seg)
        ? Math.round(35 * candCoverage) + 10
        : 0
    const primaryBonus = isPrimary ? 12 : 0
    const coreBonus = coreHits * 42
    const lengthGapPenalty =
      matches === segWords.length && isCatalogOrBranded
        ? Math.min(28, Math.abs(candWords.length - matches) * 4)
        : Math.abs(candWords.length - matches) * 4

    const score =
      Math.round(coverage * 130) +
      matches * 28 +
      coreBonus +
      allSegMatchedBonus +
      leadWordBonus +
      builtinBonus +
      storeBonus +
      phraseBonus +
      proteinBonus +
      methodBonus +
      primaryBonus -
      missingCorePenalty -
      extraCorePenalty -
      inBaseNameMissingPenalty -
      plantOrCondensedPenalty -
      instantDryPenalty -
      unrequestedBrandPenalty -
      lengthGapPenalty

    if (score > bestScore) {
      bestScore = score
      bestCoverage = coverage
    }
  }
  return { score: Math.max(0, bestScore), coverage: bestCoverage }
}

function buildAlternativeLabel(
  food: FoodItem,
  bestFood: FoodItem,
  allGroupFoods: FoodItem[],
  segProfile: ReturnType<typeof analyzeWordsProfile>,
): string {
  const methodLabel = detectMethodLabelFromName(food.name)
  const stripParens = (s: string) => s.replace(/\s*\([^)]*\)/g, ' ').trim() || s
  const foodProf = analyzeWordsProfile(cleanSegmentWords(stripParens(food.name)))
  const bestProf = analyzeWordsProfile(cleanSegmentWords(stripParens(bestFood.name)))

  const groupProteinKeys = new Set(
    allGroupFoods.map((f) =>
      analyzeWordsProfile(cleanSegmentWords(stripParens(f.name))).proteinStems.slice().sort().join(','),
    ),
  )
  const groupCoreCounts = new Set(
    allGroupFoods.map((f) => analyzeWordsProfile(cleanSegmentWords(stripParens(f.name))).coreStems.slice().sort().join(',')),
  )
  // Особый случай: «рулька» (запечённая свиная ножка) в группе свиной ножки имеет разный корень с «ножка», но одинаковую основу для пользователя
  const isLegKnuckleGroup =
    allGroupFoods.every((f) => /(ножк|рульк)/i.test(f.name)) && groupProteinKeys.size <= 1
  const uniformDishStructure =
    groupProteinKeys.size <= 1 &&
    (groupCoreCounts.size <= 1 || isLegKnuckleGroup) &&
    allGroupFoods.every((f) => !f.brand && !(f.stores && f.stores.length))

  if (uniformDishStructure) {
    if (foodProf.coreStems.includes('рульк') && isLegKnuckleGroup) {
      return 'Рулька запечённая'
    }
    if (methodLabel) return methodLabel
    const anyOtherHasMethod = allGroupFoods.some((other) => other.id !== food.id && Boolean(detectMethodLabelFromName(other.name)))
    if (anyOtherHasMethod) return 'Классическая'
  }

  // Если группа содержит бренды или магазинные позиции
  if (food.brand || (food.stores && food.stores.length > 0)) {
    const cleanBase = food.name
      .replace(/с массовой долей жира\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim()
    const brandName = food.brand && !cleanBase.toLowerCase().includes(food.brand.toLowerCase())
      ? `${cleanBase} (${food.brand})`
      : cleanBase
    return brandName.length > 58 ? `${brandName.slice(0, 56)}…` : brandName
  }

  // Если группа объединяет разные виды мяса или дополнительные ингредиенты («котлеты», «гречка с маслом»)
  let short = food.name.replace(/\s*\([^)]*\)/g, '').trim()
  if (segProfile.coreWords.length === 1 && bestProf.proteinStems.length > 0 && !uniformDishStructure) {
    const coreStem = segProfile.coreStems[0]
    const parts = short
      .split(' ')
      .filter((w) => stemRuWord(normalizeRu(w)) !== coreStem)
    if (parts.length > 0 && parts.join(' ').length >= 3) {
      short = parts.join(' ')
    }
  }
  const cleanShort = short.charAt(0).toUpperCase() + short.slice(1)
  return cleanShort.length > 36 ? `${cleanShort.slice(0, 34)}…` : cleanShort
}

function collectFoodAlternatives(
  chunk: string,
  bestFood: FoodItem,
  allFoods: FoodItem[],
  storeHint?: string | null,
): FoodAlternativeOption[] | undefined {
  const segWords = cleanSegmentWords(chunk)
  const segProfile = analyzeWordsProfile(segWords)
  const bestNameWords = cleanSegmentWords(bestFood.name)
  const bestProfile = analyzeWordsProfile(bestNameWords)

  const anchorCore = segProfile.coreStems[0] || bestProfile.coreStems[0]
  const anchorProtein = segProfile.proteinStems[0] || bestProfile.proteinStems[0]
  if (!anchorCore && !anchorProtein) return undefined

  const candidates: Array<{ food: FoodItem; priority: number }> = []
  const query = prepareSegment(segProfile.proteinStems.length > 0 ? chunk : storeHint ? chunk : bestFood.name)
  const askingDairySub = DAIRY_SUBSTITUTE_MARKERS.test(normalizeRu(chunk))

  for (const food of allFoods) {
    if (food.id === bestFood.id) {
      candidates.push({ food, priority: 1000 })
      continue
    }
    if (storeHint && (!food.stores || !food.stores.includes(storeHint))) {
      continue
    }
    if (!storeHint && food.category !== bestFood.category) continue
    if (storeHint && food.category !== bestFood.category && food.category !== 'Напитки') continue

    const baseWithoutParens = food.name.replace(/\s*\([^)]*\)/g, ' ').trim() || food.name
    const baseNameProf = analyzeWordsProfile(cleanSegmentWords(baseWithoutParens))
    const [name, ...synonyms] = getFoodMatchNames(food)
    const nameProf = name.profile
    const synonymCores = synonyms.flatMap(({ profile }) => profile.coreStems)

    // Проверяем совпадение основы блюда (или явного синонима при том же мясе, напр. рулька <-> свиная ножка)
    const allCandStems = new Set([...baseNameProf.coreStems, ...synonymCores])
    const isMeatNonCut = /(?:печен|сердц|желуд|почк|ливер|язык|блин|чебурек|бургер|пирож|пельмен|варен|шаурм|люля|шашлык|соус|терияки)/i.test(food.name)
    const isGenericMeatMatch =
      anchorCore === 'мяс' &&
      bestFood.category === 'Мясо и птица' &&
      food.id.startsWith('meat-') &&
      !food.brand &&
      !(food.stores && food.stores.length) &&
      !isMeatNonCut &&
      (segProfile.methodStems.length === 0 || segProfile.methodStems.some((ms) => nameProf.methodStems.includes(ms)))
    const isFishNonWhole = /(?:котлет|биточ|тефтел|бургер|ролл|суши|онигир|пок|паэл|блин|пирог|пирож|кулебяк|пельмен|уха|суп|салат|заливн|форшмак|паштет|икра|палочк|печен|маринад|консерв)/i.test(food.name)
    const isGenericFishMatch =
      anchorProtein === 'рыб' &&
      segProfile.coreStems.length === 0 &&
      bestFood.category === 'Рыба и морепродукты' &&
      food.id.startsWith('fish-') &&
      !food.brand &&
      !(food.stores && food.stores.length) &&
      !isFishNonWhole &&
      (segProfile.methodStems.length === 0 || segProfile.methodStems.some((ms) => nameProf.methodStems.includes(ms)))
    const namePrepHead = normalizeRu(baseWithoutParens).match(/^(.+?)\s+(?:с|со|под|над|на|в|во|из|к)\s+(.+)$/)
    const prepHeadCores = namePrepHead ? analyzeWordsProfile(matchWords(namePrepHead[1])).coreStems : []
    const matchesByBaseAndSyn = Boolean(
      anchorCore &&
        synonymCores.includes(anchorCore) &&
        segProfile.coreStems.some((cs) => baseNameProf.coreStems.includes(cs)),
    )
    const anchorInPrepHead =
      !namePrepHead ||
      prepHeadCores.includes(anchorCore || '') ||
      (matchesByBaseAndSyn && segProfile.coreStems.some((cs) => prepHeadCores.includes(cs)))
    const matchesAllGrainType =
      anchorCore !== 'каш' ||
      segProfile.coreStems.length <= 1 ||
      segProfile.coreStems.every((cs) => allCandStems.has(cs))
    const primaryMatches =
      isGenericMeatMatch ||
      isGenericFishMatch ||
      (anchorInPrepHead &&
        matchesAllGrainType && (
        (anchorCore && baseNameProf.coreStems[0] === anchorCore) ||
        (segProfile.coreStems.length > 0 &&
          segProfile.coreStems.every((cs) => allCandStems.has(cs)) &&
          (!anchorCore || baseNameProf.coreStems.includes(anchorCore) || matchesByBaseAndSyn))
      ))

    if (!primaryMatches) continue
    if (anchorCore === 'мяс' && isMeatNonCut) continue
    if (anchorProtein === 'рыб' && segProfile.coreStems.length === 0 && isFishNonWhole) continue

    // Если не просили миндальное/сгущённое молоко, не пускаем сгущёнку в основные варианты молока
    if (anchorCore === 'молок' && !askingDairySub && /сгущен/i.test(food.name)) {
      continue
    }

    // Если в запросе указан конкретный вид мяса (куриная / свиная / баранья), не подмешиваем чужое мясо
    if (segProfile.proteinStems.length > 0) {
      const allProt = new Set([...nameProf.proteinStems, ...synonyms.flatMap(({ profile }) => profile.proteinStems)])
      const proteinMatches = segProfile.proteinStems.some((ps) => allProt.has(ps))
      if (!proteinMatches) continue
    }

    // Отсекаем посторонние многокомпонентные блюда (напр. к «куриная грудка» не подмешиваем «суп с куриной грудкой»)
    const extraCores = baseNameProf.coreStems.filter(
      (cs) => cs !== anchorCore && !segProfile.coreStems.includes(cs) && !bestProfile.coreStems.includes(cs),
    )
    const isBrandedCatalogItem = Boolean(food.brand || (food.stores && food.stores.length > 0))
    if (isBrandedCatalogItem) {
      const startsWithAnchor =
        Boolean(anchorCore) &&
        anchorInPrepHead &&
        (baseNameProf.coreStems[0] === anchorCore || (segProfile.coreStems.length > 0 && segProfile.coreStems.every((cs) => allCandStems.has(cs))))
      if (!startsWithAnchor || extraCores.length > 7) continue
    } else if (!isGenericMeatMatch && !isGenericFishMatch) {
      if (extraCores.length > 1) continue
      if (extraCores.length === 1 && !synonymCores.includes(anchorCore || '')) continue
    }

    const { score } = scoreFoodMatch(query, food, storeHint)
    const popularMeatBoost =
      isGenericMeatMatch && /^meat-(?:pork-fried|beef-fried|chicken-breast-fried|lamb-leg-fried|pork-boiled|beef-boiled|chicken-breast-boil|lamb-leg-boiled)$/i.test(food.id)
        ? 180
        : isGenericFishMatch && /^fish-(?:generic-fried|generic-cooked|cod|pollock|flounder|hake|smelt|salmon-baked|trout-baked)$/i.test(food.id)
          ? 160
          : 0
    const builtinAltBoost = !storeHint && isBuiltinOrCustomFood(food) ? 60 : 0
    candidates.push({ food, priority: score + popularMeatBoost + builtinAltBoost + (food.imageUrl ? 15 : 0) })
  }

  if (candidates.length < 2) return undefined

  const maxLimit = storeHint || candidates.some((c) => c.food.brand || c.food.stores?.length) ? 18 : 7
  const uniqueFoods: FoodItem[] = []
  const seenIds = new Set<string>()
  const sortedByPrio = [...candidates].sort((a, b) => b.priority - a.priority)
  for (const c of sortedByPrio) {
    if (seenIds.has(c.food.id)) continue
    seenIds.add(c.food.id)
    uniqueFoods.push(c.food)
    if (uniqueFoods.length >= maxLimit) break
  }
  if (!seenIds.has(bestFood.id)) {
    uniqueFoods.unshift(bestFood)
  }

  const options = uniqueFoods.map((food) => {
    const label = buildAlternativeLabel(food, bestFood, uniqueFoods, segProfile)
    const orderedStores =
      storeHint && food.stores?.includes(storeHint)
        ? [storeHint, ...food.stores.filter((s) => s !== storeHint)]
        : food.stores
    return {
      foodId: food.id,
      name: food.name,
      category: food.category,
      iconKey: food.iconKey,
      imageUrl: food.imageUrl || null,
      brand: food.brand,
      stores: orderedStores,
      nutritionReference: food.nutritionReference,
      kcalPer100: food.kcalPer100,
      proteinPer100: food.proteinPer100,
      fatPer100: food.fatPer100,
      carbsPer100: food.carbsPer100,
      fiberPer100: food.fiberPer100,
      defaultGrams: food.defaultGrams || 100,
      label,
    }
  })

  // Удаляем возможные дубликаты label (подстраховка)
  const labelCounts = new Map<string, number>()
  for (const o of options) {
    labelCounts.set(o.label, (labelCounts.get(o.label) || 0) + 1)
  }
  for (const o of options) {
    if ((labelCounts.get(o.label) || 0) > 1) {
      o.label = o.name.length > 36 ? `${o.name.slice(0, 34)}…` : o.name
    }
  }

  options.sort((a, b) => {
    const ia = METHOD_SORT_ORDER.indexOf(a.label)
    const ib = METHOD_SORT_ORDER.indexOf(b.label)
    if (ia !== -1 && ib !== -1) return ia - ib
    if (ia !== -1) return -1
    if (ib !== -1) return 1
    if (a.foodId === bestFood.id) return -1
    if (b.foodId === bestFood.id) return 1
    return 0
  })

  return options
}

const FOOD_UNIT_RE = new RegExp(`(?<!\\S)(\\d+(?:[.,]\\d+)?|${FOOD_COUNT_WORDS})\\s*(?:(чайн\\S*|ч|столов\\S*|ст)\\s+)?(шт|яйц|яиц|банан|яблок|кусоч|куск|кусок|ломт|тарелк|стакан|круж|ложеч|лож|порц|пач|банк)`)
const SUGAR_WITH_UNIT = `(?:${FOOD_UNIT_RE.source}\\S*\\s+сахар[а-я]*|сахар[а-я]*\\s+${FOOD_UNIT_RE.source}\\S*)`

function expandSpoonAbbreviations(text: string): string {
  return text.replace(/(?<![а-яёa-z])(ч|ст)\.?\s*л\.?(?=\s|$)/gi, (_, abbreviation: string) =>
    abbreviation.toLowerCase() === 'ч' ? 'чайная ложка' : 'столовая ложка',
  )
}

function gramsPerPortionUnit(food: Pick<FoodItem, 'portions'>, unit: RegExp): number | undefined {
  for (const portion of food.portions) {
    const label = normalizeRu(portion.label)
    if (!unit.test(label)) continue
    const count = Number(label.match(/^([\d.]+)\s+/)?.[1] ?? 1)
    if (Number.isFinite(count) && count > 0) return portion.grams / count
  }
  return undefined
}

export function getSugarSpoonPortion(text: string, sugar: FoodItem) {
  const norm = normalizeRu(expandSpoonAbbreviations(text))
  const portions = [...norm.matchAll(new RegExp(`(?<!\\S)${SUGAR_WITH_UNIT}(?=\\s|$)`, 'g'))]
    .filter((match) => (match[3] || match[6]).startsWith('лож'))
  return portions.length === 1 ? parseGramsFromSegment(portions[0][0], sugar) : undefined
}

export function updateTeaSugarFromText(text: string, items: AnalyzedFoodDraft[], sugar: FoodItem): AnalyzedFoodDraft[] | undefined {
  const input = normalizeRu(expandSpoonAbbreviations(text))
  const clarification = input.match(new RegExp(`^в чай (?:(?:добавил[аи]?|добавь|добавить|положил[аи]?|положи) )?(?<extra>еще )?(?<portion>${SUGAR_WITH_UNIT})$`))?.groups
  if (!clarification) return
  const portion = getSugarSpoonPortion(clarification.portion, sugar)
  if (!portion) return
  const tea = items.filter((item) => item.category === 'Напитки' && /^чай(?:\s|$)/.test(normalizeRu(item.name)) && !item.estimateSource)
  const currentSugar = items.filter((item) => item.foodId === sugar.id)
  if (tea.length !== 1 || currentSugar.length > 1) return

  const previous = clarification.extra ? currentSugar[0]?.grams ?? 0 : 0
  const grams = previous + portion.grams
  if (grams > 5000) return
  const [draft] = analyzeTextLocally(`${sugar.name} ${grams} г`, [sugar]).items
  if (!draft) return
  const updated = {
    ...draft,
    portionNote: previous ? `${portion.grams} г дополнительно · всего ${grams} г` : portion.note,
  }
  return currentSugar.length
    ? items.map((item) => item === currentSugar[0] ? updated : item)
    : items.flatMap((item) => item === tea[0] ? [item, updated] : [item])
}

type ParsedPortion = { grams: number; note: string; needsReview?: boolean; specified?: boolean }
type PortionReference = Pick<FoodItem, 'name' | 'defaultGrams' | 'portions'> & Partial<Pick<FoodItem, 'id' | 'category'>>

export function getMentionedFoodPortion(text: string, food: PortionReference & Pick<FoodItem, 'synonyms'>, estimatedGrams?: number): ParsedPortion | undefined {
  const names = [food.name, ...(food.synonyms ?? [])]
  const segments = getFoodTextSegments(text).filter((part) => {
    const name = stripGramsForMatch(part)
    return names.some((candidate) =>
      name === normalizeRu(candidate) || matchesPhotoFoodName(name, candidate),
    )
  })
  if (segments.length !== 1) return
  const portion = parseGramsFromSegment(segments[0], food, estimatedGrams)
  return portion.specified ? portion : undefined
}

function parseGramsFromSegment(segment: string, food: PortionReference, estimatedGrams?: number): ParsedPortion {
  const norm = normalizePortionWording(segment)
  const gramMatch = norm.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*(г|гр|грамм(?:а|ов)?|мл|кг|килограмм(?:а|ов)?)(?=\s|$)/)
  let explicitGrams = 0
  if (gramMatch) {
    const val = Number(gramMatch[1]) * (/^к/.test(gramMatch[2]) ? 1000 : 1)
    const grams = Math.round(val)
    if (Number.isFinite(grams) && grams > 0) {
      explicitGrams = grams
    }
  }

  const recipeEggCount = norm.match(EGG_PORTION_RE)?.groups?.quantity
  if (recipeEggCount && /(?:яичниц|омлет|шакшук|менемен)/i.test(food.name)) {
    const quantity = EGG_COUNTS_IN_DISH[recipeEggCount] ?? Number(recipeEggCount)
    if (Number.isSafeInteger(quantity) && quantity > 0) {
      const portions = food.portions.flatMap((portion) => {
        const size = normalizeRu(portion.label).match(EGG_PORTION_RE)?.groups?.quantity
        const eggs = size ? EGG_COUNTS_IN_DISH[size] ?? Number(size) : 0
        return eggs > 0 && portion.grams > 0 ? [{ eggs, grams: portion.grams }] : []
      })
      const base = portions.find((portion) => portion.eggs === quantity) || portions[0]
      const grams = base ? Math.round((base.grams / base.eggs) * quantity) : 0
      if (grams > 0 && grams <= 5000) {
        const totalGrams = explicitGrams || grams
        const perEgg = Math.round(totalGrams / quantity)
        const eggs = quantity === 1 ? '1 яйца' : `${quantity} яиц`
        return { grams: totalGrams, note: `Порция из ${eggs} (≈ ${perEgg} г / яйцо, итого ${totalGrams} г)`, specified: true }
      }
    }
    if (!estimatedGrams && !explicitGrams && EGGS_IN_DISH.test(norm)) {
      return { grams: food.defaultGrams || 100, note: 'Для указанного количества яиц уточните вес готового блюда.', needsReview: true }
    }
  }

  const eggQuantity = norm.match(COUNTED_EGGS)?.groups?.quantity
  const unitMatch = norm.match(FOOD_UNIT_RE)
  const leadingCount = !explicitGrams ? norm.match(LEADING_FOOD_COUNT)?.groups?.count : undefined
  const bareQuantity = leadingCount && (NUMBER_WORDS[leadingCount] ?? Number(leadingCount)) <= 30 ? leadingCount : undefined
  if (eggQuantity || unitMatch || bareQuantity) {
    const rawQty = eggQuantity || unitMatch?.[1] || bareQuantity || ''
    const qty = rawQty === 'одно' ? 1 : NUMBER_WORDS[rawQty] ?? Number(rawQty.replace(',', '.'))
    if (Number.isFinite(qty) && qty > 0) {
      const catalogUnit = gramsPerPortionUnit(food, /^(?!\d+(?:\.\d+)?\s+г[\s\d]*$)\d+(?:\.\d+)?\s+[а-я]/)
      const modelUnit = estimatedGrams ? estimatedGrams / qty : undefined
      const unitBase = catalogUnit ?? modelUnit ?? (food.defaultGrams || 100)
      const pieceGrams = () => gramsPerPortionUnit(food, /кус|ломт/) ?? modelUnit ?? Math.min(unitBase, 40)
      const spoonType = unitMatch?.[2] ?? ''
      const unit = unitMatch?.[3] ?? ''
      const ruPlural = (n: number, one: string, few: string, many: string) => {
        if (!Number.isInteger(n)) return few
        const mod10 = n % 10
        const mod100 = n % 100
        if (mod10 === 1 && mod100 !== 11) return one
        if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
        return many
      }
      let perUnit = unitBase
      let unitLabel = 'шт.'
      let unitPerOne = 'шт.'
      if (unit.startsWith('лож')) {
        if (/^ч/i.test(spoonType) || (unit.startsWith('ложеч') && !/^ст/i.test(spoonType))) {
          perUnit = gramsPerPortionUnit(food, /(?:^|\s)(?:ч|чайн\S*)\s+лож/) ?? 5
          unitLabel = ruPlural(qty, 'ч. ложка', 'ч. ложки', 'ч. ложек')
        } else if (/^ст/i.test(spoonType)) {
          perUnit = gramsPerPortionUnit(food, /(?:^|\s)(?:ст|столов\S*)\s+лож/) ?? 15
          unitLabel = ruPlural(qty, 'ст. ложка', 'ст. ложки', 'ст. ложек')
        } else {
          perUnit = gramsPerPortionUnit(food, /лож/) ?? 20
          const isTea = perUnit === 5
          unitLabel = isTea
            ? ruPlural(qty, 'ч. ложка', 'ч. ложки', 'ч. ложек')
            : ruPlural(qty, 'ложка', 'ложки', 'ложек')
        }
      } else if (unit.startsWith('стакан')) {
        perUnit = 250
        unitLabel = ruPlural(qty, 'стакан', 'стакана', 'стаканов')
        unitPerOne = 'стакан'
      } else if (unit.startsWith('круж')) {
        perUnit = 250
        unitLabel = ruPlural(qty, 'кружка', 'кружки', 'кружек')
        unitPerOne = 'кружка'
      } else if (unit.startsWith('тарелк')) {
        perUnit = 320
        unitLabel = ruPlural(qty, 'тарелка', 'тарелки', 'тарелок')
        unitPerOne = 'тарелка'
      } else if (unit.startsWith('кусоч')) {
        perUnit = pieceGrams()
        unitLabel = ruPlural(qty, 'кусочек', 'кусочка', 'кусочков')
        unitPerOne = 'кусочек'
      } else if (unit.startsWith('куск') || unit === 'кусок') {
        perUnit = pieceGrams()
        unitLabel = ruPlural(qty, 'кусок', 'куска', 'кусков')
        unitPerOne = 'кусок'
      } else if (unit.startsWith('ломт')) {
        perUnit = pieceGrams()
        unitLabel = ruPlural(qty, 'ломтик', 'ломтика', 'ломтиков')
        unitPerOne = 'ломтик'
      } else if (unit.startsWith('порц')) {
        unitLabel = ruPlural(qty, 'порция', 'порции', 'порций')
        unitPerOne = 'порция'
      } else if (unit.startsWith('пач')) {
        unitLabel = ruPlural(qty, 'пачка', 'пачки', 'пачек')
        unitPerOne = 'пачка'
      } else if (unit.startsWith('банк')) {
        unitLabel = ruPlural(qty, 'банка', 'банки', 'банок')
        unitPerOne = 'банка'
      } else if (unit.startsWith('яйц') || unit === 'яиц' || eggQuantity) {
        unitLabel = ruPlural(qty, 'яйцо', 'яйца', 'яиц')
        unitPerOne = 'яйцо'
      }
      const totalGrams = explicitGrams || Math.round(qty * perUnit)
      perUnit = Math.round((explicitGrams ? totalGrams / qty : perUnit) * 10) / 10
      const note = unit.startsWith('лож')
        ? `${qty} ${unitLabel} по ${perUnit} г (итого ${totalGrams} г)`
        : `${qty} ${unitLabel} (≈ ${perUnit} г / ${unitPerOne}, итого ${totalGrams} г)`
      if (totalGrams > 0 && totalGrams <= 5000) return { grams: totalGrams, note, specified: true }
    }
  }

  if (explicitGrams) return { grams: explicitGrams, note: `${explicitGrams} г из текста`, specified: true }

  const normWithoutPercent = norm.replace(/\b\d+(?:[.,]\d+)?\s*%/g, ' ')
  const standaloneNum = normWithoutPercent.match(/(?:^|\s)(\d{2,4})(?=\s|$)/)
  if (standaloneNum) {
    const grams = Number(standaloneNum[1])
    if (grams >= 15 && grams <= 2000) return { grams, note: `${grams} г из текста`, specified: true }
  }

  const defaultGrams = food.defaultGrams || 100
  if (food.id === 'des-sugar' && defaultGrams === 10) {
    return { grams: defaultGrams, note: '2 ч. ложки по 5 г (итого 10 г) · проверьте вес' }
  }
  const portionLabel = food.portions[0]?.label
  if (portionLabel && /^1\s+(?!г(?:\s|$)|кг(?:\s|$)|мл(?:\s|$))[а-яё]/i.test(portionLabel)) {
    const grams = food.portions[0].grams
    return {
      grams,
      note: `${portionLabel} (≈ ${grams} г)`,
      specified: /^(?:Овощи и грибы|Фрукты и ягоды)$/.test(food.category ?? '') &&
        matchesPhotoFoodName(stripGramsForMatch(norm), portionLabel.replace(/^1\s+/, '')),
    }
  }
  const hasHelpfulPortionLabel = portionLabel && !/^\d+\s*г$/i.test(portionLabel.trim())
  return {
    grams: defaultGrams,
    note: hasHelpfulPortionLabel
      ? `Ориентир: ${portionLabel} (${defaultGrams} г)`
      : `Стандартная порция (≈ ${defaultGrams} г)`,
  }
}

const LEADING_FILLERS_RE =
  /^\s*(?:(?:пожалуйста|а|я|мы|у\s+меня|там|тут|вот|ну|короче|значит|был[аио]?|ещ[её]|потом|затем|также|тоже|немног[оа]|немножк[оа]|чуть|позавтракал[аи]?|пообедал[аи]?|поужинал[аи]?|перекусил[аи]?|закинуть|закинь|добавить|добавь|добавил[аи]?|положил[аи]?|насыпал[аи]?|налил[аи]?|взял[аи]?|записать|запиши|положи|перенеси|(?:съ|по)?ел[аи]?|выпил[аи]?|покушал[аи]?|кушал[аи]?|затоптал[аи]?|наел(?:ся|ась|ись)|наедил(?:ся|ась|ись)|зарядил(?:ся|ась|ись)|(?:на|обо)жрал(?:ся|ась|ись))(?![а-яё])[\s,.:]*)+/i

export function getFoodTextSegments(text: string): string[] {
  return expandSpoonAbbreviations(text)
    .replace(/(?<![а-яё])(?:(?:в|на)\s+)?(?:завтрак|обед|ужин|перекус|полдник)(?![а-яё])/gi, ' ')
    .replace(/(?<![а-яё])(?:на\s+утро|с\s+утра|утром|поутру|на\s+завтра|дн[её]м|вечером|на\s+ночь|перед\s+сном|сегодня|вчера)(?![а-яё])/gi, ' ')
    .replace(LEADING_FILLERS_RE, '')
    .replace(/,\s*(?=(?:без\s+(?:добавления\s+)?масла|с\s+(?:добавлением\s+)?масл(?:а|ом)|на\s+масле)(?![а-яё]))/gi, ' ')
    .replace(/без\s+добавления\s+масла(?![а-яё])/gi, 'без масла')
    .replace(/(?<![а-яёa-z])(ч|ст|г|гр|кг|мл|шт|л)\.(?=\s|$)/gi, '$1')
    .split(/(?<!\d)[,.]|[,.](?!\d)|[;\n]+|\s+(?:и|плюс)\s+|(?<=[а-яё\d%])\s*\+\s*(?=[а-яё\d])/i)
    .map((part) => part.replace(LEADING_FILLERS_RE, '').replace(/^(?:в|во)\s+(?=(?:ча[йяюе]|кофе)(?![а-яё]))/i, '').trim())
    .filter(Boolean)
    .map(normalizeFriedEggPhrase)
    .map(normalizeSweetDrinkSpoons)
}

const MILK_PREPOSITION = '(?:на\\s+молоке|с\\s+молоком)'
const MILK_FAT = '\\d+(?:[.,]\\d+)?\\s*(?:%|процент(?:а|ов)?)'
const FOOD_WEIGHT = '\\d+(?:[.,]\\d+)?\\s*(?:г|гр|грамм(?:а|ов)?|мл|кг|килограмм(?:а|ов)?)'
const MILK_DETAILS = `${MILK_PREPOSITION}(?:\\s+(?<fat>${MILK_FAT}))?(?:\\s+(?<weight>${FOOD_WEIGHT}))?`
const LEADING_MILK = new RegExp(`^${MILK_DETAILS}\\s+(?<dish>.+)$`, 'i')
const TRAILING_MILK = new RegExp(`^(?<dish>.+?)\\s+${MILK_DETAILS}$`, 'i')
const EXPLICIT_FOOD_WEIGHT = new RegExp(`(?:^|\\s)${FOOD_WEIGHT}(?=\\s|$)`, 'i')
const EGG_QUANTITY_WORD = `(?:\\d+|одно|одного|двух|трех|четырех|${FOOD_COUNT_WORDS})`
const FRIED_EGG_PHRASE = new RegExp(
  `^(?<verb>(?:по|под|об)?жарил[аи]? )?(?:(?<firstCount>${EGG_QUANTITY_WORD}) )?(?<eggs>(?:(?:курин|(?:по|под|об)?жарен)[а-я]+ )*(?:яйцо(?:м)?|яйца(?:ми)?|яиц)(?: (?:курин|(?:по|под|об)?жарен)[а-я]+)*)(?: (?<lastCount>${EGG_QUANTITY_WORD}))?(?: (?<weight>${FOOD_WEIGHT}))?$`,
)

function normalizeFriedEggPhrase(text: string): string {
  const phrase = normalizeRu(text).match(FRIED_EGG_PHRASE)?.groups
  if (!phrase || (!phrase.verb && !/жарен/.test(phrase.eggs))) return text
  const count = phrase.firstCount || phrase.lastCount
  const quantity = count
    ? NUMBER_WORDS[count] ?? EGG_COUNTS_IN_DISH[count] ?? Number(count)
    : /(?:^|\s)яйцо(?:м)?(?=\s|$)/.test(phrase.eggs) ? 1 : 0
  return ['яичница', quantity > 0 ? `из ${quantity} яиц` : '', phrase.weight].filter(Boolean).join(' ')
}

export function parseMilkPhrase(text: string) {
  const leading = text.match(LEADING_MILK)
  const parts = (leading || text.match(TRAILING_MILK))?.groups
  if (!parts) return null

  const { dish, fat, weight } = parts
  const milkHasOwnWeight = weight && (leading || /мл$/i.test(weight) || EXPLICIT_FOOD_WEIGHT.test(dish))
  const totalWeight = milkHasOwnWeight ? '' : weight || ''
  return {
    whole: fat || milkHasOwnWeight ? '' : [`${dish} на молоке`, totalWeight].filter(Boolean).join(' '),
    dish,
    milk: ['молоко', fat, milkHasOwnWeight ? weight : ''].filter(Boolean).join(' '),
    totalWeight,
  }
}

const MILK_RECIPE = /(?:^|\s)(?:на\s+молоке|с\s+молоком)(?![а-яё])/i
const MILK_PORRIDGE = /(?:^|\s)молочн(?:ая|ой|ую)(?=\s|$)/i

function getDishWithoutMilk(name: string): string | null {
  if (MILK_RECIPE.test(name)) return name.replace(MILK_RECIPE, ' ')
  if (/(?:^|\s)каш[аиу](?=\s|$)/i.test(name) && MILK_PORRIDGE.test(name)) return name.replace(MILK_PORRIDGE, ' ')
  return null
}

const DRINK_WORD = /(?:^|\s)(?:ча[йяюе]|кофе)(?=\s|$)/
const EXPLICIT_DRINK_SUGAR = new RegExp(`(?:^|\\s)(?:с|со)\\s+(?:${SUGAR_WITH_UNIT}|сахар[а-я]*)(?=\\s|$)`)
const SWEET_DRINK_WORD = /(?:^|\s)сладк(?:ий|ая|ое|ого)(?=\s|$)/
const OTHER_SWEETENER_WORD = /(?:^|\s)(?:мед(?:а|ом|у)?|сироп[а-я]*|сахарозаменител[а-я]*|стеви[а-я]*)(?=\s|$)/
const COUNTED_DRINK_SPOONS = new RegExp(
  `^(?<drink>.+?)\\s+(?:(?:с|со)\\s+)?(?<spoons>(?:\\d+|${FOOD_COUNT_WORDS})\\s+(?:(?:чайн|столов)\\S*\\s+)?лож(?:к|еч)\\S*)$`,
)

function normalizeSweetDrinkSpoons(text: string): string {
  const norm = normalizeRu(text)
  if (!SWEET_DRINK_WORD.test(norm) || !DRINK_WORD.test(norm) || /сахар/.test(norm) || OTHER_SWEETENER_WORD.test(norm)) return text
  const parts = norm.match(COUNTED_DRINK_SPOONS)?.groups
  return parts ? `${parts.drink} с ${parts.spoons} сахара` : text
}

function rewriteSweetDrinkPhrase(text: string): string {
  const norm = normalizeRu(text)
  if (mentionsWithoutSugar(norm)) return text
  if (!DRINK_WORD.test(norm)) return text
  if (!SWEET_DRINK_WORD.test(norm)) return text
  const stripped = text.replace(/(?<![а-яё])сладк(?:ий|ая|ое|ого)(?![а-яё])/gi, ' ').replace(/\s+/g, ' ').trim()
  if (!stripped) return text
  if (EXPLICIT_DRINK_SUGAR.test(norm) || OTHER_SWEETENER_WORD.test(norm)) {
    return stripped
  }
  return `${stripped} с сахаром`
}

export function analyzeTextLocally(
  text: string,
  allFoods: FoodItem[],
  mealHint?: MealType,
  schedule?: MealSchedule,
): AnalyzeFoodResponse {
  const mealType = extractMealFromPhrase(text) || mealHint || guessMealBySchedule(schedule)
  const chunks = getFoodTextSegments(text)
    .flatMap((chunk) => {
      const norm = normalizeRu(chunk)
      return DRINK_WORD.test(norm) && EXPLICIT_DRINK_SUGAR.test(norm) ? [chunk] : chunk.split(/\s+с\s+(?=\d)/i)
    })
    .map((c) => c.trim())
    .filter((c) => c.length >= 2)

  const items: AnalyzedFoodDraft[] = []
  const unresolvedItems: NonNullable<AnalyzeFoodResponse['unresolvedItems']> = []

  const findBestForChunk = (
    chunk: string,
    storeHint?: string | null,
    withOil = mentionsAddedOil(chunk),
    allowWithoutSugar = false,
    acceptsFood?: (food: FoodItem) => boolean,
    customPool?: FoodItem[],
  ) => {
    const withSugar = !allowWithoutSugar && mentionsWithSugar(chunk)
    const withoutSugar = mentionsWithoutSugar(chunk)
    const norm = normalizeRu(chunk)
    const usesPan = /(?:^|\s)сковород[а-я]*(?=\s|$)/.test(norm)
    const plainWithoutButter = /(?:^|\s)без масла(?=\s|$)/.test(norm) &&
      /(?:^|\s)(?:хлеб|батон)[а-я]*(?=\s|$)/.test(norm) && !/(?:тост|жарен)/.test(norm)
    const query = prepareSegment(plainWithoutButter ? norm.replace(/(?:^|\s)без масла(?=\s|$)/, ' ') : chunk)
    const compatible = (food: FoodItem) =>
      (!acceptsFood || acceptsFood(food)) &&
      !((usesPan || plainWithoutButter) && food.id === 'bread-white-toast') &&
      !(withOil && /без масла/i.test(food.name)) &&
      !(withSugar && /без\s+сахар/i.test(food.name)) &&
      !(withoutSugar && /(?:^|\s)с\s+сахар/i.test(food.name)) &&
      respectsRecipeTerms(chunk, food.name)
    const baseSource = customPool || allFoods
    const pool = storeHint ? baseSource.filter((f) => f.stores?.includes(storeHint)) : baseSource
    const effectivePool = pool.length > 0 ? pool : baseSource
    const effectiveStore = pool.length > 0 ? storeHint : null

    if (!effectiveStore) {
      const exact = getExactFoodMatches(effectivePool).get(query.text)
      if (exact && compatible(exact.food)) return { bestFood: exact.food, bestScore: exact.score, bestCoverage: 1, usedStore: null as string | null }
    }
    let bestFood: FoodItem | null = null
    let bestScore = 0
    let bestCoverage = 0
    for (const food of effectivePool) {
      if (!compatible(food)) continue
      const { score, coverage } = scoreFoodMatch(query, food, effectiveStore)
      if (score > bestScore) {
        bestScore = score
        bestFood = food
        bestCoverage = coverage
      }
    }
    if (effectiveStore && (!bestFood || bestScore < 165 || bestCoverage < 0.9)) {
      // Если в конкретном магазине товар не нашёлся, пробуем всю базу без ограничения по магазину
      for (const food of baseSource) {
        if (!compatible(food)) continue
        const { score, coverage } = scoreFoodMatch(query, food, null)
        if (score > bestScore) {
          bestScore = score
          bestFood = food
          bestCoverage = coverage
        }
      }
      return { bestFood, bestScore, bestCoverage, usedStore: null as string | null }
    }
    return { bestFood, bestScore, bestCoverage, usedStore: effectiveStore || null }
  }

  const pushMatchedChunk = (chunk: string, bestFood: FoodItem, bestScore: number, usedStore?: string | null, reviewNote?: string) => {
    const { grams, note, needsReview, specified } = parseGramsFromSegment(chunk, bestFood)
    const factor = grams / 100
    const alternatives = collectFoodAlternatives(chunk, bestFood, allFoods, usedStore)
    const segProfile = analyzeWordsProfile(cleanSegmentWords(chunk))
    const finalNote = usedStore
      ? `${note} · из магазина «${usedStore}»`
      : segProfile.methodStems.length === 0 && alternatives && alternatives.length > 1
        ? `${note} · способ не указан (выбран базовый)`
        : note
    const orderedStores =
      usedStore && bestFood.stores?.includes(usedStore)
        ? [usedStore, ...bestFood.stores.filter((s) => s !== usedStore)]
        : bestFood.stores
    const teaKind = bestFood.id === 'drink-tea'
      ? normalizeRu(chunk).match(/(?:^|\s)(черн|зелен)ый(?=\s|$)/)?.[1]
      : undefined
    items.push({
      foodId: bestFood.id,
      name: teaKind === 'черн' ? 'Чай чёрный без сахара'
        : teaKind === 'зелен' ? 'Чай зелёный без сахара'
        : bestFood.id === 'dairy-egg-boiled' && /(?:^|\s)всмятку(?=\s|$)/i.test(chunk) ? 'Яйцо куриное всмятку'
        : bestFood.name,
      category: bestFood.category,
      iconKey: bestFood.iconKey,
      imageUrl: bestFood.imageUrl || null,
      brand: bestFood.brand,
      stores: orderedStores,
      nutritionReference: bestFood.nutritionReference,
      portionNeedsReview: needsReview || Boolean(reviewNote),
      catalogExact: getFoodMatchNames(bestFood).some(({ text }) => text === prepareSegment(chunk).text),
      grams,
      kcalPer100: bestFood.kcalPer100,
      proteinPer100: bestFood.proteinPer100,
      fatPer100: bestFood.fatPer100,
      carbsPer100: bestFood.carbsPer100,
      fiberPer100: bestFood.fiberPer100,
      kcal: Math.round(bestFood.kcalPer100 * factor),
      protein: Math.round(bestFood.proteinPer100 * factor * 10) / 10,
      fat: Math.round(bestFood.fatPer100 * factor * 10) / 10,
      carbs: Math.round(bestFood.carbsPer100 * factor * 10) / 10,
      fiber: Math.round(bestFood.fiberPer100 * factor * 10) / 10,
      confidence: bestScore >= 180 ? 0.94 : 0.82,
      portionNote: reviewNote && specified ? `${finalNote} · ${reviewNote}` : reviewNote || finalNote,
      alternatives,
    })
  }

  for (const rawChunk of chunks) {
    const { store: chunkStore, cleanedText } = extractStoreMention(rawChunk)
    const chunk = cleanedText || rawChunk
    const milkPhrase = parseMilkPhrase(chunk)
    if (milkPhrase) {
      if (milkPhrase.whole) {
        const wholeQuery = prepareSegment(milkPhrase.whole)
        const dishCores = new Set(prepareSegment(milkPhrase.dish).profile.coreStems)
        const { bestFood, bestScore, bestCoverage, usedStore } = findBestForChunk(
          milkPhrase.dish, chunkStore, mentionsAddedOil(chunk), false,
          (food) => {
            const name = food.name.replace(/\s*\([^)]*\)/g, ' ')
            const recipeBase = getDishWithoutMilk(name)
            return recipeBase !== null && (
              getFoodMatchNames(food).some((candidate) => candidate.text === wholeQuery.text) ||
              prepareSegment(recipeBase.replace(/^омлет\s+из\s+яиц(?=\s|$)/i, 'омлет'))
                .profile.coreStems.every((core) => dishCores.has(core))
            )
          },
        )
        if (bestFood && bestScore >= 165 && bestCoverage >= 0.9) {
          pushMatchedChunk(milkPhrase.whole, bestFood, bestScore, usedStore)
          continue
        }
      }

      if (milkPhrase.totalWeight) {
        unresolvedItems.push({ name: rawChunk, reason: 'catalog' })
        continue
      }
      for (const part of [milkPhrase.dish, milkPhrase.milk]) {
        const { bestFood, bestScore, bestCoverage, usedStore } = findBestForChunk(
          part, chunkStore, mentionsAddedOil(part), false, (food) => getDishWithoutMilk(food.name) === null,
        )
        if (bestFood && bestScore >= 165 && bestCoverage >= 0.9) {
          pushMatchedChunk(part, bestFood, bestScore, usedStore)
        } else {
          unresolvedItems.push({ name: part, reason: 'catalog' })
        }
      }
      continue
    }
    const { bestFood, bestScore, bestCoverage, usedStore } = findBestForChunk(chunk, chunkStore)
    const hasWithPreposition = /\s+(?:с|со)\s+/i.test(chunk)

    const trySplitWithPrepositionFor = (targetChunk: string, customPool?: FoodItem[]) => {
      let subChunks = targetChunk
        .split(/\s+(?:с|со)\s+/i)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2)
        .map(normalizeFriedEggPhrase)
      if (subChunks.length < 2) return null
      // Если объём напитка (например «чай с сахаром 250 мл») оказался в конце после «с сахаром», переносим его к напитку
      if (subChunks.length === 2 && !/\d/.test(subChunks[0]) && /сахар/i.test(subChunks[1])) {
        const volMatch = subChunks[1].match(/(?:^|\s)(\d+(?:[.,]\d+)?\s*мл)(?=\s|$)/i)
        if (volMatch) {
          subChunks = [`${subChunks[0]} ${volMatch[1]}`, subChunks[1].replace(volMatch[0], '').trim()].filter(Boolean)
        }
      }
      const withOil = mentionsAddedOil(targetChunk)
      const hasSeparateSugar = subChunks.some((sub, idx) => idx > 0 && /сахар/i.test(sub))
      if (hasSeparateSugar && stripGramsForMatch(subChunks[0]) === 'чай') {
        subChunks[0] = subChunks[0].replace(/^чай/i, 'чай чёрный')
      }
      const firstMethod = analyzeWordsProfile(cleanSegmentWords(subChunks[0])).words.find((w) =>
        METHOD_STEMS.has(stemRuWord(w)),
      )
      const subHits = subChunks.map((sub, idx) => {
        const baseHit = findBestForChunk(sub, chunkStore, withOil, hasSeparateSugar && idx === 0, undefined, customPool)
        if (idx > 0 && firstMethod) {
          const subProf = analyzeWordsProfile(cleanSegmentWords(sub))
          if (subProf.methodStems.length === 0) {
            const withMethodQuery = `${sub} ${firstMethod}`
            const methodHit = findBestForChunk(withMethodQuery, chunkStore, withOil, false, undefined, customPool)
            if (methodHit.bestFood && methodHit.bestScore >= 135 && methodHit.bestCoverage >= 0.85 && methodHit.bestScore >= baseHit.bestScore) {
              return { sub: withMethodQuery, ...methodHit }
            }
          }
        }
        return { sub, ...baseHit }
      })
      const strongSubs = subHits.filter((h) => h.bestFood && h.bestScore >= 135 && h.bestCoverage >= 0.85)
      if (strongSubs.length === subChunks.length && strongSubs.length >= 2) {
        return strongSubs
      }
      return null
    }
    const trySplitWithPreposition = () => trySplitWithPrepositionFor(chunk)

    const sweetDrinkRewritten = rewriteSweetDrinkPhrase(chunk)
    if (DRINK_WORD.test(normalizeRu(chunk)) && EXPLICIT_DRINK_SUGAR.test(normalizeRu(sweetDrinkRewritten))) {
      const drinkParts = trySplitWithPrepositionFor(sweetDrinkRewritten)
      if (drinkParts) {
        for (const part of drinkParts) {
          if (part.bestFood) pushMatchedChunk(part.sub, part.bestFood, part.bestScore, part.usedStore)
        }
        continue
      }
    }

    const chunkCores = new Set(analyzeWordsProfile(cleanSegmentWords(chunk)).coreStems)
    const bestBaseCores = bestFood
      ? analyzeWordsProfile(cleanSegmentWords(bestFood.name.replace(/\s*\([^)]*\)/g, ' '))).coreStems
      : []
    const hasExtraIngredient = bestBaseCores.some((cs) => !chunkCores.has(cs))

    const trySplitUnseparatedChunk = (chunkText: string, chunkStore: string | null) => {
      const tokens = chunkText.split(/\s+/).filter(Boolean)
      if (tokens.length < 2 || tokens.length > 22) return null

      const chunkStems = new Set(cleanSegmentWords(chunkText).map(stemRuWord))
      if (chunkStems.size === 0) return null
      const hasSweetDrinkWord = /(?:^|\s)сладк(?:ий|ая|ое|ого)(?=\s|$)/i.test(normalizeRu(chunkText))
      const chunkPool = allFoods.filter(
        (food) =>
          (hasSweetDrinkWord && food.id === 'des-sugar') ||
          getFoodMatchNames(food).some(({ profile }) => profile.stems.some((s) => chunkStems.has(s))),
      )
      if (chunkPool.length === 0) return null

      const weightUnitRe = /^(?:г|гр|грамм(?:а|ов)?|мл|кг|килограмм(?:а|ов)?)$/i
      const anyUnitRe =
        /^(?:г|гр|грамм(?:а|ов)?|мл|кг|килограмм(?:а|ов)?|шт|штук(?:и)?|кусок|куск(?:а|ов)|кусоч(?:ек|ка|ков)|ломт(?:ик|ика|иков)|тарелк(?:а|и|ок)|порц(?:ия|ии|ий)|стакан(?:а|ов)?|круж(?:ка|ки|ек)|лож(?:ка|ки|кой|ками|ек|ке|ку)|чл|стл|пач(?:ка|ки|ек)|банк(?:а|и|ок)|%|процент(?:а|ов)?)$/i
      const glueRe = /^(?:ещ[её]|потом|затем|также|тоже|а|добавил[аи]?|положил[аи]?|насыпал[аи]?|налил[аи]?)$/i
      const isDrinkSeparation = (food: FoodItem) =>
        food.category === 'Напитки' && !/(?:молок|сливк|вин|пив|коньяк|водк)/i.test(food.name)

      type DpFoodHit = { sub: string; bestFood: FoodItem; bestScore: number; usedStore: string | null }
      type DpHit = { foods: DpFoodHit[]; score: number }
      type DpState = { parts: DpHit[]; skipped: number; totalScore: number }
      const n = tokens.length
      const dp: Array<DpState | null> = Array(n + 1).fill(null)
      dp[n] = { parts: [], skipped: 0, totalScore: 0 }

      const isBetter = (a: DpState, b: DpState | null) => {
        if (!b) return true
        if (a.skipped !== b.skipped) return a.skipped < b.skipped
        if (a.parts.length !== b.parts.length) return a.parts.length < b.parts.length
        return a.totalScore > b.totalScore
      }

      for (let i = n - 1; i >= 0; i--) {
        const firstNorm = normalizeRu(tokens[i])
        if (!firstNorm || STOP_WORDS_RU.has(firstNorm)) continue
        if (anyUnitRe.test(firstNorm) && (!SINGLE_SLICE.test(firstNorm) || i === n - 1)) continue
        if (i > 0 && i + 1 < n && /^\d+(?:[.,]\d+)?$/.test(firstNorm) && weightUnitRe.test(normalizeRu(tokens[i + 1]))) {
          continue
        }

        const maxLen = Math.min(8, n - i)
        for (let len = maxLen; len >= 1; len--) {
          const end = i + len
          const lastNorm = normalizeRu(tokens[end - 1])
          if (!lastNorm || STOP_WORDS_RU.has(lastNorm)) continue
          const nextNorm = end < n ? normalizeRu(tokens[end]) : ''
          if (nextNorm === 'без' ||
            (/^ржан/.test(lastNorm) && /^тост/.test(nextNorm)) ||
            (lastNorm === 'кофе' && /^(?:черн|молот|растворим)/.test(nextNorm))) continue
          const endsWithCount = /^\d+(?:[.,]\d+)?$/.test(lastNorm) || Object.hasOwn(NUMBER_WORDS, lastNorm) || lastNorm === 'одно'
          if (end < n && endsWithCount) {
            const next = normalizeRu(tokens[end])
            const startsEggPortion = /^(?:(?:курин|жарен|варен|отварен)\S*\s+)*(?:яйцо|яйца|яиц)(?=\s|$)/
              .test(normalizeRu(tokens.slice(end, end + 4).join(' ')))
            if (anyUnitRe.test(next) || startsEggPortion) continue
          }
          if (end < n && /^(?:кусоч|куск|кусок|ломт)/.test(lastNorm) &&
            /^(?:(?:ржан|пшеничн|бел|черн|жарен)\S*\s+)*(?:хлеба|батона|тоста|мяса|колбасы)(?=\s|$)/
              .test(normalizeRu(tokens.slice(end, end + 4).join(' ')))) continue

          const sub = normalizeFriedEggPhrase(tokens.slice(i, end).join(' '))
          if (i > 0 && METHOD_STEMS.has(stemRuWord(firstNorm)) && /(?:^|\s)(?:с|со|на|без)\s+(?:[а-яё]+\s+){0,2}(?:масл|сал)/i.test(normalizeRu(sub))) {
            continue
          }
          const subProf = analyzeWordsProfile(cleanSegmentWords(sub))
          const hasMeatNoun = /(?:^|\s)(?:мяс\S*|куриц\S*|индейк\S*|говядин\S*|свинин\S*|баранин\S*|телятин\S*|утк\S*|гус\S*|кролик\S*|рыб\S*)(?=\s|$)/i.test(normalizeRu(sub))
          if (subProf.coreStems.length === 0 && !hasMeatNoun) continue

          let curPart: DpHit | null = null
          const hit = findBestForChunk(sub, chunkStore, mentionsAddedOil(sub), false, undefined, chunkPool)
          const normSub = normalizeRu(sub)
          const isDrinkWithSugar = DRINK_WORD.test(normSub) && EXPLICIT_DRINK_SUGAR.test(normSub)
          if (!isDrinkWithSugar && hit.bestFood && hit.bestScore >= 165 && hit.bestCoverage >= 0.9 && preservesFoodTraits(sub, [hit.bestFood.name])) {
            curPart = {
              foods: [{ sub, bestFood: hit.bestFood, bestScore: hit.bestScore, usedStore: hit.usedStore }],
              score: hit.bestScore,
            }
          } else {
            const rewritten = rewriteSweetDrinkPhrase(sub)
            const prepHits =
              rewritten !== sub || (/\s+(?:с|со)\s+/i.test(sub) && /(?:чай|кофе)/i.test(sub))
                ? trySplitWithPrepositionFor(rewritten, chunkPool)
                : null
            if (prepHits && prepHits.every((h) => h.bestFood)) {
              const mapped = prepHits.map((h) => ({
                sub: h.sub,
                bestFood: h.bestFood as FoodItem,
                bestScore: h.bestScore,
                usedStore: h.usedStore,
              }))
              curPart = {
                foods: mapped,
                score: Math.round(mapped.reduce((sum, h) => sum + h.bestScore, 0) / mapped.length),
              }
            }
          }
          if (!curPart) continue

          const directNext = dp[end]
          if (directNext) {
            const candidate: DpState = {
              parts: [curPart, ...directNext.parts],
              skipped: directNext.skipped,
              totalScore: directNext.totalScore + curPart.score,
            }
            if (isBetter(candidate, dp[i])) dp[i] = candidate
          }

          if (end + 1 < n) {
            const sepNorm = normalizeRu(tokens[end])
            const skipNext = dp[end + 1]
            if (skipNext && skipNext.parts.length > 0 && skipNext.parts[0].foods.length > 0) {
              const nextFood = skipNext.parts[0].foods[0].bestFood
              const allowedGlue =
                glueRe.test(sepNorm) || (/^(?:в|во)$/.test(sepNorm) && isDrinkSeparation(nextFood))
              if (allowedGlue) {
                const candidate: DpState = {
                  parts: [curPart, ...skipNext.parts],
                  skipped: skipNext.skipped + (/^(?:в|во)$/.test(sepNorm) ? 1 : 0),
                  totalScore: skipNext.totalScore + curPart.score,
                }
                if (isBetter(candidate, dp[i])) dp[i] = candidate
              }
            }
          }
        }
      }

      if (dp[0] && dp[0].parts.length >= 2) {
        return dp[0].parts.flatMap((part) => part.foods)
      }
      return null
    }

    const hasMeasuredWithAddon = hasWithPreposition && new RegExp(
      `\\s+(?:с|со)\\s+(?:[^,.]*\\s)?(?:${FOOD_UNIT_RE.source}|\\d+(?:[.,]\\d+)?\\s*(?:г|гр|грамм\\S*|мл)|(?:чайн\\S*\\s+|столов\\S*\\s+)?ложк(?:а|ой|у)|ложечк(?:а|ой|у))`,
      'i',
    ).test(normalizeRu(expandSpoonAbbreviations(chunk)))

    if (bestFood && bestScore >= 165 && bestCoverage >= 0.9) {
      const splitSubs = hasWithPreposition && (hasExtraIngredient || hasMeasuredWithAddon) ? trySplitWithPreposition() : null
      if (splitSubs) {
        for (const h of splitSubs) {
          if (h.bestFood) pushMatchedChunk(h.sub, h.bestFood, h.bestScore, h.usedStore)
        }
      } else {
        pushMatchedChunk(chunk, bestFood, bestScore, usedStore)
      }
    } else if (hasWithPreposition) {
      const strongSubs =
        trySplitWithPreposition() || (sweetDrinkRewritten !== chunk ? trySplitWithPrepositionFor(sweetDrinkRewritten) : null)
      if (strongSubs) {
        for (const h of strongSubs) {
          if (h.bestFood) pushMatchedChunk(h.sub, h.bestFood, h.bestScore, h.usedStore)
        }
      } else {
        const unsepSubs = trySplitUnseparatedChunk(chunk, chunkStore)
        if (unsepSubs) {
          for (const h of unsepSubs) {
            pushMatchedChunk(h.sub, h.bestFood, h.bestScore, h.usedStore)
          }
        } else {
          unresolvedItems.push({ name: rawChunk, reason: 'catalog' })
        }
      }
    } else if (sweetDrinkRewritten !== chunk && trySplitWithPrepositionFor(sweetDrinkRewritten)) {
      const sweetSubs = trySplitWithPrepositionFor(sweetDrinkRewritten)!
      for (const h of sweetSubs) {
        if (h.bestFood) pushMatchedChunk(h.sub, h.bestFood, h.bestScore, h.usedStore)
      }
    } else {
      const unsepSubs = trySplitUnseparatedChunk(chunk, chunkStore)
      if (unsepSubs) {
        for (const h of unsepSubs) {
          pushMatchedChunk(h.sub, h.bestFood, h.bestScore, h.usedStore)
        }
      } else {
        unresolvedItems.push({ name: rawChunk, reason: 'catalog' })
      }
    }
  }

  const hasSeparateSourCream = items.some((it) => it.foodId?.startsWith('dairy-sour-cream'))
  if (hasSeparateSourCream) {
    for (const item of items) {
      if (item.foodId === 'soup-borsch') {
        item.name = 'Борщ классический'
        item.portionNote = item.portionNote && !/сметан/i.test(item.portionNote)
          ? `${item.portionNote} · сметана отдельно`
          : item.portionNote || 'Сметана учтена отдельно'
      }
    }
  }

  const allSegmentsMatched = items.length > 0 && unresolvedItems.length === 0
  const hasAlternatives = items.some((it) => it.alternatives && it.alternatives.length > 1)

  return {
    mealType,
    needsClarification: !allSegmentsMatched,
    clarificationQuestion: allSegmentsMatched
      ? ''
      : items.length > 0
        ? 'Часть блюд уже найдена в базе. Уточните оставшиеся позиции с ассистентом или удалите лишнее.'
        : 'В локальной базе не нашлось надёжного совпадения для всей записи. Попробуйте указать название, способ приготовления и вес каждого блюда.',
    confidence: allSegmentsMatched ? Math.min(...items.map((item) => item.confidence)) : 0.2,
    summary:
      items.length > 0
        ? !allSegmentsMatched
          ? `Найдено в базе: ${items.length} поз., ещё ${unresolvedItems.length} требуют уточнения`
          : hasAlternatives
            ? `Найдено в базе (${items.length} поз.) — при необходимости уточните вариант приготовления ниже`
            : `Найдено в базе и рассчитано мгновенно (${items.length} поз.)`
        : 'Уточните состав и примерный вес блюд.',
    items,
    unresolvedItems,
    isLocalFallback: true,
    allSegmentsMatched,
  }
}

export function buildLocalRecommendations(
  profile: UserProfile,
  targets: DailyTargets,
  todaySummary: ReturnType<typeof summarizeEntries>,
  waterMl: number,
  effectiveGoalOverride?: number,
  entries: DiaryEntry[] = [],
  mealHint?: MealType,
): RecommendationsResult {
  const goalKcal = effectiveGoalOverride ?? targets.kcal
  const remainingKcal = goalKcal - todaySummary.kcal
  const health = resolveHealthProfile(profile)
  const tips: RecommendationsResult['tips'] = health.badges.map((badge) => ({
    title: badge.label,
    detail: badge.detail,
    tone: badge.tone === 'danger' ? 'danger' : 'info',
    source: 'labs',
  }))
  const balanceScore = todaySummary.kcal === 0 ? 80 : Math.max(20, Math.min(100, 100 - Math.round(Math.abs(remainingKcal) / Math.max(1, goalKcal) * 50)))

  const warned = new Set<string>()
  for (const entry of entries) {
    const advice = evaluateFoodAgainstHealth(entry, profile)
    if (!advice || warned.has(entry.name)) continue
    warned.add(entry.name)
    tips.unshift({ title: `${entry.name} · ${advice.title}`, detail: advice.reasons.join(' '), tone: advice.tone, source: 'labs' })
    if (warned.size === 3) break
  }

  tips.push({
    title: remainingKcal >= 0 ? `Остаток до ориентира: ${remainingKcal} ккал` : `Выше ориентира на ${-remainingKcal} ккал`,
    detail: `За день записано ${todaySummary.kcal} ккал. Дневной ориентир — ${goalKcal} ккал.`,
    tone: 'info',
    source: 'summary',
  })
  if (waterMl && targets.waterMl) {
    tips.push({ title: 'Вода в дневнике', detail: `Записано ${waterMl} мл из выбранного ориентира ${targets.waterMl} мл.`, tone: 'info', source: 'summary' })
  }
  const fiberMin = targets.nutritionFocus?.fiberMin
  if (fiberMin !== undefined && todaySummary.fiber < fiberMin) {
    tips.push({ title: 'Клетчатка в рационе', detail: `Записано ${todaySummary.fiber} из ${fiberMin} г. Для следующих приёмов пищи подойдут овощи, бобовые или цельнозерновые продукты.`, tone: 'info', source: 'nutrition' })
  }

  const breakfast: MealIdea[] = [
    { title: 'Овсянка с ягодами и натуральным йогуртом', description: 'Цельные хлопья, ягоды и йогурт без добавленного сахара', grams: 300, kcal: 290, protein: 15, fat: 8, carbs: 39 },
    { title: 'Омлет со шпинатом и цельнозерновым тостом', description: 'Яйца, зелень и хлеб из цельнозерновой муки', grams: 240, kcal: 290, protein: 19, fat: 14, carbs: 22 },
  ]
  const meals: MealIdea[] = [
    { title: 'Филе индейки с овощами и гречкой', description: 'Нежирная индейка, гречка и брокколи', grams: 430, kcal: 385, protein: 46, fat: 5, carbs: 37 },
    { title: 'Запечённая треска с тушёными кабачками', description: 'Нежирная рыба и овощи', grams: 300, kcal: 205, protein: 32, fat: 4, carbs: 9 },
    { title: 'Натуральный йогурт с ягодами', description: 'Йогурт без добавленного сахара и свежие ягоды', grams: 160, kcal: 125, protein: 12, fat: 3, carbs: 12 },
  ]
  const remaining = getMealBudget({ ...targets, kcal: goalKcal }, todaySummary)
  const ideas = (mealHint ? mealHint === 'breakfast' : !todaySummary.kcal) ? breakfast : meals
  return {
    headline: health.badges.length ? 'Рацион с учётом отмеченных показателей' : 'Баланс питания за выбранный день',
    balanceScore,
    tips,
    mealIdeas: filterMealIdeas(ideas.filter((idea) => fitsMealBudget(idea, remaining)), profile),
    isLocalFallback: true,
    reviewNotice: health.reviewNotice,
  }
}

export function buildDayReview({ selectedDate, now, profile, targets, eaten, waterMl }: {
  selectedDate: string; now: Date; profile: UserProfile; targets: DailyTargets;
  eaten: ReturnType<typeof summarizeEntries>; waterMl: number;
}) {
  const today = selectedDate === getTodayIso(now)
  const minutes = now.getHours() * 60 + now.getMinutes()
  const meal = today ? guessMealBySchedule(profile.mealSchedule, now) : undefined
  const remaining = targets.kcal - eaten.kcal
  const fatOver = Math.max(0, Math.round((eaten.fat - targets.fat) * 10) / 10)
  const health = resolveHealthProfile(profile)
  const guidance = !today ? '' : health.requiresReviewBeforeMenu
    ? health.reviewNotice
    : remaining <= 0
      ? `${minutes >= 21 * 60 ? 'На остаток вечера' : 'До конца дня'} при голоде можно выбрать небольшую порцию привычной еды. Например, овощи без жирной заправки. На следующий день вернитесь к своему обычному режиму.`
      : 'Варианты блюд учитывают ваше расписание и остаток дневного ориентира.'
  return {
    meal, localMinutes: today ? minutes : undefined, remaining, fatOver, guidance,
    timeLabel: meal ? `${new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(now)} · ${MEAL_LABELS[meal]}` : '',
    waterLabel: targets.waterMl > 0 ? `${waterMl} из ${targets.waterMl} мл` : `${waterMl} мл записано`,
    waterNote: today && targets.waterMl > waterMl ? 'Если хочется пить, можно выбрать обычную воду.' : '',
  }
}

export function canAutoLogFood(response: AnalyzeFoodResponse, profile: UserProfile | undefined, threshold: number) {
  return !response.needsClarification
    && response.items.length === 1
    && response.isLocalFallback === true
    && response.allSegmentsMatched === true
    && !response.unresolvedItems?.length
    && response.confidence >= threshold
    && response.items.every((item) =>
      item.catalogExact === true && item.confidence >= threshold && !item.isNewReference &&
      !item.estimateSource && !item.portionNeedsReview && !evaluateFoodAgainstHealth(item, profile),
    )
}

export function exportDiaryCsv(diary: DiaryEntry[], fromIso?: string, toIso?: string) {
  const filtered = diary
    .filter((e) => (!fromIso || e.date >= fromIso) && (!toIso || e.date <= toIso))
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))

  const header = ['Дата', 'Время', 'Приём пищи', 'Блюдо', 'Категория', 'Грамм', 'Ккал', 'Белки (г)', 'Жиры (г)', 'Углеводы (г)', 'Источник']
  const rows = filtered.map((e) => [
    e.date,
    e.time,
    MEAL_LABELS[e.mealType] || e.mealType,
    `"${(e.name || '').replace(/"/g, '""')}"`,
    `"${(e.category || '').replace(/"/g, '""')}"`,
    e.grams,
    e.kcal,
    e.protein,
    e.fat,
    e.carbs,
    e.source,
  ])

  const csvContent = '\uFEFF' + [header.join(';'), ...rows.map((r) => r.join(';'))].join('\n')
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `dietica-otchet-${getTodayIso()}.csv`
  link.click()
  URL.revokeObjectURL(url)
}
