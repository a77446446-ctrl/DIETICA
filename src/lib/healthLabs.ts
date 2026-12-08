import type { HealthLabResults, LabHistoryEntry, LabSeverityLevel, MealIdea, UserProfile } from '@/types'

export const LAB_FIELDS = [
  { key: 'glucoseMmol', label: 'Глюкоза натощак', unit: 'ммоль/л', max: 100, aliases: ['глюкоза', 'глюкоза натощак'] },
  { key: 'cholesterolTotal', label: 'Общий холестерин', unit: 'ммоль/л', max: 100, aliases: ['холестерин', 'общий холестерин'] },
  { key: 'ldlMmol', label: 'ЛПНП', unit: 'ммоль/л', max: 100, aliases: ['лпнп', 'холестерин лпнп'] },
  { key: 'triglyceridesMmol', label: 'Триглицериды', unit: 'ммоль/л', max: 100, aliases: ['триглицериды', 'тг'] },
  { key: 'altUl', label: 'АЛТ', unit: 'ед/л', max: 100000, aliases: ['алт', 'алат'] },
  { key: 'astUl', label: 'АСТ', unit: 'ед/л', max: 100000, aliases: ['аст', 'асат'] },
  { key: 'bilirubinUmol', label: 'Билирубин общий', unit: 'мкмоль/л', max: 2000, aliases: ['билирубин', 'билирубин общий', 'общий билирубин'] },
  { key: 'amylaseUl', label: 'Амилаза', unit: 'ед/л', max: 100000, aliases: ['амилаза', 'амилаза крови'] },
  { key: 'hemoglobinGl', label: 'Гемоглобин', unit: 'г/л', max: 350, aliases: ['гемоглобин', 'hgb'] },
  { key: 'uricAcidUmol', label: 'Мочевая кислота', unit: 'мкмоль/л', max: 3000, aliases: ['мочевая кислота'] },
] as const

export interface HealthBadge {
  key: string
  label: string
  tone: 'good' | 'warn' | 'orange' | 'danger'
  level: LabSeverityLevel
  detail: string
}

type LabProfile = Pick<UserProfile, 'gender' | 'labResults' | 'useLabResults'>
type LabKey = typeof LAB_FIELDS[number]['key']

const URINE_STATUSES = ['normal', 'salts_protein', 'glucose_ketones'] as const
const LEGACY_STATUS_FIELDS = ['sugarStatus', 'cholesterolStatus', 'liverStatus', 'pancreasStatus', 'bloodUrineStatus'] as const

export function isLabDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
}

export function sanitizeLabResults(value: unknown): HealthLabResults {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Проверьте данные медкарты')
  const source = value as Record<string, unknown>
  const results: HealthLabResults = {}
  for (const { key, label, max } of LAB_FIELDS) {
    const number = source[key]
    if (number == null) continue
    if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0 || number > max) {
      throw new Error(`Проверьте значение «${label}» и единицу измерения`)
    }
    results[key] = number
  }
  if (source.sampleDate) {
    if (!isLabDate(source.sampleDate)) throw new Error('Проверьте дату анализа')
    results.sampleDate = source.sampleDate
  }
  const urine = URINE_STATUSES.find((status) => status === source.urineStatus)
  if (urine) results.urineStatus = urine
  if (typeof source.notes === 'string' && source.notes.trim()) results.notes = source.notes.trim().slice(0, 2000)
  for (const key of LEGACY_STATUS_FIELDS) {
    const status = source[key]
    if (status === 'borderline' || status === 'high' || status === 'critical') results[key] = status
    if (status === 'mild' && (key === 'liverStatus' || key === 'pancreasStatus')) results[key] = status
  }
  return results
}

export function hasLabInput(results: HealthLabResults): boolean {
  return LAB_FIELDS.some(({ key }) => measurement(results[key]) !== null)
    || Boolean(results.notes?.trim() || results.urineStatus)
    || LEGACY_STATUS_FIELDS.some((key) => severity(results[key]) > 0)
}

export function updateLabHistory(
  existing: LabHistoryEntry[],
  results: HealthLabResults,
): { labResults: HealthLabResults; labHistory: LabHistoryEntry[] } {
  if (!results.sampleDate) return { labResults: hasLabInput(results) ? results : existing[0] ?? results, labHistory: existing }
  const sampleDate = results.sampleDate
  const entries = existing.filter((sample) => sample.sampleDate !== sampleDate)
  if (hasLabInput(results)) entries.push({ ...results, sampleDate })
  entries.sort((a, b) => b.sampleDate.localeCompare(a.sampleDate))
  return { labResults: entries[0] ?? results, labHistory: entries }
}

export function parseLabTable(text: string): { values: Partial<Record<LabKey, number>>; errors: string[] } {
  const values: Partial<Record<LabKey, number>> = {}
  const errors: string[] = []
  const normalize = (value: string) => value.trim().replace(/^"|"$/g, '').trim().toLowerCase()
  for (const [index, raw] of text.trim().split(/\r?\n/).entries()) {
    if (!raw.trim()) continue
    const columns = raw.split(raw.includes(';') ? ';' : '\t').map(normalize)
    const [label, rawValue, unit] = columns
    if (label === 'показатель' && rawValue === 'значение') continue
    const field = LAB_FIELDS.find((entry) => entry.key.toLowerCase() === label || entry.aliases.some((alias) => alias === label))
    const number = /^[\d]+(?:[.,]\d+)?$/.test(rawValue ?? '') ? Number(rawValue.replace(',', '.')) : NaN
    if (!field || columns.length !== 3 || unit !== field.unit || !Number.isFinite(number) || number <= 0 || number > field.max) {
      errors.push(`Строка ${index + 1}: проверьте название, значение и единицу измерения`)
      continue
    }
    if (values[field.key] !== undefined) {
      errors.push(`Строка ${index + 1}: «${field.label}» встречается дважды`)
      continue
    }
    values[field.key] = number
  }
  if (!Object.keys(values).length && !errors.length) errors.push('Добавьте хотя бы один показатель')
  return { values, errors }
}

function measurement(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function severity(status: unknown): LabSeverityLevel {
  if (status === 'critical') return 3
  if (status === 'high') return 2
  if (status === 'borderline' || status === 'mild') return 1
  return 0
}

function above(value: number | null, borderline: number, high: number, higher: number): LabSeverityLevel {
  if (value === null) return 0
  if (value >= higher) return 3
  if (value >= high) return 2
  return value >= borderline ? 1 : 0
}

function groupLevel(values: Array<[number | null, LabSeverityLevel]>, legacy: unknown) {
  return values.some(([value]) => value !== null)
    ? Math.max(...values.map(([, level]) => level)) as LabSeverityLevel
    : severity(legacy)
}

type LabReading = {
  level: LabSeverityLevel
  direction: 'missing' | 'unrated' | 'within' | 'low' | 'high'
  reference: string
}

function getLabReadings(labs: HealthLabResults, gender: LabProfile['gender']) {
  const isMale = gender === 'male'
  const enzymeLimit = isMale ? 40 : 35
  const enzymeHigh = isMale ? 55.1 : 49.1
  const enzymeHigher = isMale ? 90 : 80
  const hemoglobinMin = isMale ? 130 : 120
  const hemoglobinMax = isMale ? 172 : 151
  const uricAcidMax = isMale ? 420 : 350
  const reading = (
    key: LabKey, reference: string, upper: [number, number, number],
    options: { lower?: { threshold: number; level: LabSeverityLevel }; includeUpperEndpoint?: boolean } = {},
  ): LabReading => {
    const value = measurement(labs[key])
    if (!gender && (key === 'altUl' || key === 'astUl' || key === 'hemoglobinGl' || key === 'uricAcidUmol')) {
      return { reference: '—', direction: value === null ? 'missing' : 'unrated', level: 0 }
    }
    if (value === null) return { reference, direction: 'missing', level: 0 }
    const { lower, includeUpperEndpoint } = options
    if (lower && value < lower.threshold) return { reference, direction: 'low', level: lower.level }
    const level = includeUpperEndpoint && value === upper[0] ? 0 : above(value, ...upper)
    return { reference, direction: level ? 'high' : 'within', level }
  }
  return {
    glucoseMmol: reading('glucoseMmol', '3,9 – <5,6', [5.6, 6.1, 7], { lower: { threshold: 3.9, level: 3 } }),
    cholesterolTotal: reading('cholesterolTotal', '<5,2', [5.2, 5.8, 6.8]),
    ldlMmol: reading('ldlMmol', '<3,0', [3, 3.6, 4.4]),
    triglyceridesMmol: reading('triglyceridesMmol', '<1,7', [1.7, 2.3, 3.6]),
    altUl: reading('altUl', `4 – ${enzymeLimit}`, [enzymeLimit, enzymeHigh, enzymeHigher], {
      includeUpperEndpoint: true, lower: { threshold: 4, level: 1 },
    }),
    astUl: reading('astUl', `8 – ${enzymeLimit}`, [enzymeLimit, enzymeHigh, enzymeHigher], {
      includeUpperEndpoint: true, lower: { threshold: 8, level: 1 },
    }),
    bilirubinUmol: reading('bilirubinUmol', '2 – 20,5', [20.5, 26.1, 36.1], {
      includeUpperEndpoint: true, lower: { threshold: 2, level: 1 },
    }),
    amylaseUl: reading('amylaseUl', '25 – 100', [100, 130.1, 180.1], {
      includeUpperEndpoint: true, lower: { threshold: 25, level: 1 },
    }),
    hemoglobinGl: reading('hemoglobinGl', `${hemoglobinMin} – ${hemoglobinMax}`, [hemoglobinMax, hemoglobinMax + 10, hemoglobinMax + 25], {
      includeUpperEndpoint: true, lower: { threshold: hemoglobinMin, level: 2 },
    }),
    uricAcidUmol: reading('uricAcidUmol', `≤${uricAcidMax}`, [uricAcidMax, uricAcidMax + 50, uricAcidMax + 100], {
      includeUpperEndpoint: true,
    }),
  } satisfies Record<LabKey, LabReading>
}

export function resolveHealthProfile(profile: LabProfile) {
  const labs = profile.labResults ?? {}
  const enabled = profile.useLabResults !== false
  const readings = getLabReadings(labs, profile.gender)
  const hasAnyInput = hasLabInput(labs)
  if (!enabled) {
    return {
      enabled: false,
      readings,
      hasAnyInput,
      lowGlucose: false,
      sugarLevel: 0 as LabSeverityLevel,
      cholesterolLevel: 0 as LabSeverityLevel,
      liverLevel: 0 as LabSeverityLevel,
      pancreasLevel: 0 as LabSeverityLevel,
      hasHighSugar: false,
      hasHighCholesterol: false,
      highUricAcid: false,
      lowHemoglobin: false,
      requiresReviewBeforeMenu: false,
      reviewNotice: '',
      badges: [] as HealthBadge[],
      activeAdjustments: [] as string[],
    }
  }
  const glucose = measurement(labs.glucoseMmol)
  const lowGlucose = readings.glucoseMmol.direction === 'low'
  const sugarLevel = glucose === null ? severity(labs.sugarStatus) : lowGlucose ? 0 : readings.glucoseMmol.level
  const cholesterol = measurement(labs.cholesterolTotal)
  const ldl = measurement(labs.ldlMmol)
  const triglycerides = measurement(labs.triglyceridesMmol)
  const cholesterolLevel = groupLevel([
    [cholesterol, readings.cholesterolTotal.level],
    [ldl, readings.ldlMmol.level],
    [triglycerides, readings.triglyceridesMmol.level],
  ], labs.cholesterolStatus)
  const alt = readings.altUl.direction === 'unrated' ? null : measurement(labs.altUl)
  const ast = readings.astUl.direction === 'unrated' ? null : measurement(labs.astUl)
  const bilirubin = measurement(labs.bilirubinUmol)
  const liverLevel = groupLevel([
    [alt, readings.altUl.direction === 'high' ? readings.altUl.level : 0],
    [ast, readings.astUl.direction === 'high' ? readings.astUl.level : 0],
    [bilirubin, readings.bilirubinUmol.direction === 'high' ? readings.bilirubinUmol.level : 0],
  ], labs.liverStatus)
  const amylase = measurement(labs.amylaseUl)
  const pancreasLevel = groupLevel([[amylase, readings.amylaseUl.direction === 'high' ? readings.amylaseUl.level : 0]], labs.pancreasStatus)
  const lowHemoglobin = readings.hemoglobinGl.direction === 'low'
  const highUricAcid = readings.uricAcidUmol.direction === 'high'
  const urineHasSugar = labs.urineStatus === 'glucose_ketones'
  const urineConcern = labs.urineStatus === 'salts_protein'
  const requiresReviewBeforeMenu = lowGlucose || urineHasSugar || liverLevel === 3 || pancreasLevel === 3
  const reviewNotice = [
    ...(urineHasSugar ? ['Если есть кетоны и рвота, боль в животе или затруднённое дыхание, нужна срочная медицинская помощь.'] : []),
    ...(lowGlucose ? ['При низкой глюкозе со спутанностью сознания, судорогами или потерей сознания нужна срочная помощь.'] : []),
    ...(requiresReviewBeforeMenu ? ['Обсудите отмеченные показатели перед подбором персонального меню.'] : []),
  ].join(' ')
  const badges: HealthBadge[] = []
  const badge = (key: string, label: string, level: LabSeverityLevel, detail: string) => {
    if (level > 0) badges.push({ key, label, level, detail, tone: level === 3 ? 'danger' : level === 2 ? 'orange' : 'warn' })
  }

  badge('sugar', sugarLevel === 1 ? 'Глюкоза на верхней границе' : 'Повышенная глюкоза натощак', sugarLevel,
    'Реже выбирайте сладкие напитки, соки и десерты. Из источников углеводов чаще выбирайте цельные крупы, бобовые и цельные фрукты.')
  badge('cholesterol', 'Отклонение липидов', cholesterolLevel,
    'Реже выбирайте колбасу, жирное мясо и сливочное масло. Добавляйте овощи, бобовые и овсянку. Часть животных жиров заменяйте растительными маслами.')
  badge('liver', 'Отклонение печёночных показателей', liverLevel,
    'Реже выбирайте жареные и жирные блюда. Подойдут запечённая рыба, птица без кожи, овощи и цельные крупы. Избегайте алкоголя до уточнения причины.')
  badge('low_glucose', 'Низкая глюкоза натощак', lowGlucose ? 3 : 0,
    'Для повседневного рациона сохраняйте регулярные приёмы пищи. Не начинайте голодание или резкое ограничение углеводов.')
  badge('urine_glucose_ketones', 'Глюкоза или кетоны в моче', urineHasSugar ? 3 : 0,
    'Сохраняйте регулярные приёмы пищи. До уточнения результата избегайте голодания и строгой низкоуглеводной диеты.')
  badge('pancreas', 'Повышена амилаза', pancreasLevel,
    'Для обычных приёмов пищи выбирайте порции по переносимости и щадящие способы приготовления. При боли, тошноте или рвоте ориентируйтесь на медицинскую оценку.')
  badge('urine', 'Отклонение анализа мочи', urineConcern ? 2 : 0,
    'Пока причина уточняется, придерживайтесь обычного количества белка и назначенного питьевого режима.')
  badge('uric', 'Повышена мочевая кислота', highUricAcid ? readings.uricAcidUmol.level : 0,
    'Реже выбирайте субпродукты, крепкие мясные бульоны и алкоголь, особенно пиво.')
  badge('hemoglobin', 'Снижен гемоглобин', lowHemoglobin ? 2 : 0,
    'В составе обычного рациона чередуйте источники железа, например бобовые и нежирное мясо. Препараты железа подбирают после уточнения причины.')
  badge('hemoglobin_high', 'Повышен гемоглобин', readings.hemoglobinGl.direction === 'high' ? readings.hemoglobinGl.level : 0,
    'Для изменения рациона по этому показателю нужна причина отклонения. Сохраняйте обычное питание.')

  const activeAdjustments = [
    ...(sugarLevel > 0 ? ['Меньше сладких напитков и десертов с добавленным сахаром'] : []),
    ...(cholesterolLevel > 0 ? ['Больше клетчатки и меньше насыщенных жиров'] : []),
    ...(liverLevel > 0 ? ['Реже жареное и жирное мясо, чаще запечённая рыба или птица без кожи'] : []),
    ...(highUricAcid ? ['Меньше субпродуктов и алкоголя'] : []),
  ]
  return {
    enabled: true,
    readings,
    hasAnyInput,
    lowGlucose,
    sugarLevel,
    cholesterolLevel,
    liverLevel,
    pancreasLevel,
    hasHighSugar: sugarLevel > 0,
    hasHighCholesterol: cholesterolLevel > 0,
    highUricAcid,
    lowHemoglobin,
    requiresReviewBeforeMenu,
    reviewNotice,
    badges,
    activeAdjustments,
  }
}

export interface FoodHealthCheckInput {
  name: string
  category?: string
  grams?: number
  fatPer100?: number
  carbsPer100?: number
  fiberPer100?: number
}

export interface FoodHealthAdvice {
  tone: 'warn' | 'danger'
  title: string
  reasons: string[]
}

export function evaluateFoodAgainstHealth(food: FoodHealthCheckInput, profile?: LabProfile): FoodHealthAdvice | null {
  if (!profile) return null
  const health = resolveHealthProfile(profile)
  const name = food.name.toLowerCase()
  const category = food.category?.toLowerCase() ?? ''
  const reasons: string[] = []
  const withoutSugar = /без (?:добавленного )?сахара|zero|зеро/.test(name)
  const savoryPie = /(?:печ[её]ноч|мясн|рыбн|овощн|капустн)\S*\s+(?:торт|пирог)/.test(name)
  const sweet = !savoryPie && (
    /сладост|десерт/.test(category)
    || /торт(?!иль)|пирожн|эклер|шоколад|конфет|зефир|пастил|морожен|пломбир|кола|лимонад|сироп|варень|печенье|пряник|пончик|сгущен|медовик|сорбет|нутелл|nutella|(?:^|\s)сок(?:$|\s)|(?:^|\s)м[её]д(?:$|\s)/.test(name)
  )
  const carbsPer100 = food.carbsPer100
  const highCarbs = carbsPer100 !== undefined && carbsPer100 >= 25
  const refined = /белый хлеб|батон|сдоб|булоч|круассан|вафл/.test(name) && highCarbs && (food.fiberPer100 ?? 0) < 3
  const sugarWarning = health.hasHighSugar && ((sweet && (!withoutSugar || highCarbs)) || refined)
  if (sugarWarning) {
    const portion = food.grams && carbsPer100 !== undefined ? ` В порции ${Math.round(carbsPer100 * food.grams) / 100} г углеводов.` : ''
    reasons.push(`При повышенной глюкозе это блюдо лучше заменить вариантом с меньшим количеством добавленного сахара и рафинированных углеводов.${portion}`)
  }
  if (health.hasHighCholesterol && /сало|бекон|колбас|сосиск|сливочн|сливк|пломбир|майонез|жирн.*сыр/.test(name) && (food.fatPer100 ?? 0) >= 10) {
    reasons.push('При отклонении липидов реже выбирайте блюда с насыщенными жирами. Замените колбасу или жирное мясо рыбой, нежирной птицей или бобовыми.')
  }
  const fattyMeat = /сало|бекон|грудинк|рульк|кож[ейуи]|ребр|рёбр|колбас|сосиск|майонез/.test(name)
  const fried = /жарен|фритюр|во фритюре/.test(name)
  const portionFat = food.grams && food.fatPer100 !== undefined ? food.fatPer100 * food.grams / 100 : undefined
  const richPortion = (food.fatPer100 ?? 0) >= 15 || (portionFat ?? 0) >= 20
  const liverWarning = health.liverLevel > 0 && (fried || fattyMeat) && (food.fatPer100 === undefined || richPortion)
  if (liverWarning) {
    const fatText = portionFat === undefined ? '' : ` В порции ${Math.round(portionFat * 10) / 10} г жира.`
    reasons.push(`С учётом печёночных показателей лучше выбрать запечённую рыбу или птицу без кожи. Если оставляете это блюдо, уменьшите порцию.${fatText}`)
  }
  if (health.highUricAcid && /субпродукт|печен[ьи]|печ[её]ноч|почки|сердечки|пиво|бульон/.test(name)) {
    reasons.push('При повышенной мочевой кислоте стоит ограничить субпродукты, крепкие мясные бульоны и алкоголь.')
  }
  if (!reasons.length) return null
  return {
    tone: sugarWarning ? 'danger' : 'warn',
    title: sugarWarning ? 'Не рекомендуется при повышенной глюкозе' : liverWarning ? 'Жирное блюдо с учётом печёночных показателей' : 'Стоит ограничить с учётом анализов',
    reasons,
  }
}

export function filterMealIdeas(ideas: MealIdea[], profile: LabProfile): MealIdea[] {
  if (resolveHealthProfile(profile).requiresReviewBeforeMenu) return []
  return ideas.filter((idea) => [idea.title, idea.description].every((name) => !evaluateFoodAgainstHealth({
    name, grams: idea.grams, fatPer100: idea.fat * 100 / idea.grams, carbsPer100: idea.carbs * 100 / idea.grams,
  }, profile)))
}
