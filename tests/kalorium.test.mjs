import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { evaluateFoodAgainstHealth, filterMealIdeas, parseLabTable, resolveHealthProfile } from '../src/lib/healthLabs.ts'
import { BUILTIN_FOODS } from '../src/data/foods.ts'
import { getProductCode } from '../src/lib/productCode.ts'
import { createSpeechPauseDetector } from '../src/lib/voiceActivity.ts'
import {
  analyzeTextLocally,
  buildDayReview,
  buildLocalRecommendations,
  calculateDailyTargets,
  canAutoLogFood,
  summarizeEntries,
  updateTeaSugarFromText,
} from '../src/lib/nutrition.ts'
import { createMockPgPool } from './helpers/mock-pg.mjs'

test('диктовка завершается после паузы и не продлевается от короткого шума', () => {
  const detectPause = createSpeechPauseDetector()
  let stoppedAt
  for (let ms = 0; ms <= 4000; ms += 20) {
    const speaking = (ms >= 400 && ms < 900) || (ms >= 1340 && ms < 2000)
    const click = ms === 2540 || ms === 3140
    const level = speaking ? 0.045 + 0.025 * Math.sin(ms / 37) : click ? 0.09 : ms >= 2000 ? 0.014 : 0.004
    if (detectPause(level, ms)) {
      stoppedAt = ms
      break
    }
  }
  assert.ok(stoppedAt >= 3380 && stoppedAt <= 3700, `Автостоп: ${stoppedAt} мс`)

  const detectSilence = createSpeechPauseDetector()
  for (let ms = 0; ms < 6000; ms += 20) assert.equal(detectSilence(0.002, ms), false)
  assert.equal(detectSilence(0.002, 6000), true)
})

process.env.HOST = '127.0.0.1'
process.env.SESSION_SECRET = 'test-session-secret-more-than-thirty-two-chars'
process.env.SETUP_TOKEN = 'test-setup-token-at-least-24-chars'
delete process.env.KALORIUM_APP_PASSWORD
delete process.env.DIETICA_MAX_MODE

const pool = createMockPgPool()
const { setTestPool } = await import('../server/pg.mjs')
setTestPool(pool)
const { runMigrations } = await import('../server/migrate.mjs')
await runMigrations(pool, { appPassword: '' })
// Повторная миграция не должна падать или дублировать записи
await runMigrations(pool, { appPassword: '' })

const { handleRequest, validateStartupEnv } = await import('../server/index.mjs')
const { loadAppSettings, saveAppSettingsMutate, loadUserState } = await import('../server/db.mjs')
const { invalidateCatalogCache } = await import('../server/catalog.mjs')
const { setAiQueueConcurrencyForTest } = await import('../server/positionapi.mjs')
const originalFetch = globalThis.fetch

after(() => {
  globalThis.fetch = originalFetch
})

async function request(method, url, body, headers = {}, handler = handleRequest) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { host: '127.0.0.1', ...headers }, socket: { remoteAddress: '127.0.0.1' } })
  let status
  let responseHeaders
  let result
  await handler(req, {
    writeHead(code, outgoing) { status = code; responseHeaders = outgoing },
    end(data) { result = JSON.parse(data) },
  })
  return { status, result, headers: responseHeaders }
}

const dessert = { name: 'Пломбир', category: 'Сладости и десерты', grams: 120, kcalPer100: 220, proteinPer100: 3, fatPer100: 14, carbsPer100: 21, fiberPer100: 0 }
const elevatedProfile = { gender: 'male', labResults: { glucoseMmol: 8.2 } }
const dietRequest = { todayDate: '2026-12-05', targets: { kcal: 2000, protein: 130, fat: 70, carbs: 200 } }
const dessertIdea = { title: 'Пломбир', description: 'Сливочный десерт', grams: 80, kcal: 180, protein: 3, fat: 11, carbs: 18 }
const fishIdea = { title: 'Треска с овощами', description: 'Запечённая рыба и брокколи', grams: 250, kcal: 200, protein: 30, fat: 5, carbs: 9 }

function completion(model, body) {
  return Response.json({ model, choices: [{ message: { content: JSON.stringify(body) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })
}

let userCookie = ''
let userId = ''
let adminCookie = ''

test('Готовность базы, безопасное создание первого администратора и личные веб-аккаунты', async () => {
  const health = await request('GET', '/api/health')
  assert.equal(health.status, 200)
  const ready = await request('GET', '/api/health/ready')
  assert.equal(ready.status, 200)
  assert.equal(ready.result.database, 'ready')

  assert.equal((await request('GET', '/api/admin/session')).result.initialized, false)
  // Токен в URL запрещён
  assert.equal((await request('POST', '/api/admin/setup?setupToken=bad', { setupToken: process.env.SETUP_TOKEN, password: 'StrongAdminPassword123' })).status, 400)
  // Неверный токен отклоняется
  assert.equal((await request('POST', '/api/admin/setup', { setupToken: 'wrong-token', password: 'StrongAdminPassword123' })).status, 403)
  // Короткий пароль отклоняется
  assert.equal((await request('POST', '/api/admin/setup', { setupToken: process.env.SETUP_TOKEN, password: 'short' })).status, 400)

  // Одновременные запросы: создать первого админа может только один
  const [r1, r2] = await Promise.all([
    request('POST', '/api/admin/setup', { setupToken: process.env.SETUP_TOKEN, password: 'StrongAdminPassword123' }),
    request('POST', '/api/admin/setup', { setupToken: process.env.SETUP_TOKEN, password: 'StrongAdminPassword123' }),
  ])
  const statuses = [r1.status, r2.status].sort()
  assert.deepEqual(statuses, [201, 409])
  const okSetup = r1.status === 201 ? r1 : r2
  adminCookie = okSetup.headers['Set-Cookie'].split(';')[0]
  assert.equal((await request('GET', '/api/admin/session', undefined, { cookie: adminCookie })).result.initialized, true)

  // Повторный setup запрещён
  assert.equal((await request('POST', '/api/admin/setup', { setupToken: process.env.SETUP_TOKEN, password: 'StrongAdminPassword123' })).status, 409)

  // Анонимный доступ к дневнику закрыт
  assert.equal((await request('GET', '/api/state')).status, 401)

  // Регистрация основного тестового пользователя и второго независимого пользователя
  const reg1 = await request('POST', '/api/auth/register', { username: 'alice', password: 'AlicePassword123', displayName: 'Алиса' })
  assert.equal(reg1.status, 201)
  userCookie = reg1.headers['Set-Cookie'].split(';')[0]
  userId = reg1.result.user.id

  const reg2 = await request('POST', '/api/auth/register', { username: 'bob', password: 'BobPassword123', displayName: 'Боб' })
  assert.equal(reg2.status, 201)
  const bobCookie = reg2.headers['Set-Cookie'].split(';')[0]
  const fresh = (await request('GET', '/api/state', undefined, { cookie: bobCookie })).result
  assert.equal(fresh.profile.name, 'Боб')
  assert.deepEqual([fresh.profile.gender, fresh.profile.age, fresh.profile.heightCm, fresh.profile.weightKg], ['', 0, 0, 0])
  assert.equal(fresh.profile.goal, 'maintain')
  assert.equal(calculateDailyTargets(fresh.profile).kcal, 0)
  assert.equal(resolveHealthProfile({ ...fresh.profile, labResults: { hemoglobinGl: 125 } }).readings.hemoglobinGl.direction, 'unrated')
  assert.deepEqual(fresh.weightHistory, [])
  const profile = await request('PUT', '/api/profile', { gender: 'male', age: 30, heightCm: 180, weightKg: 80 }, { cookie: bobCookie })
  assert.equal(profile.status, 200)
  assert.equal(profile.result.weightHistory[0].weightKg, 80)
  const measured = (await request('GET', '/api/state', undefined, { cookie: bobCookie })).result
  assert.ok(calculateDailyTargets(measured.profile).kcal > 0)
  assert.equal(measured.weightHistory[0].weightKg, 80)
  assert.equal((await request('GET', '/api/state', undefined, { cookie: userCookie })).result.profile.name, 'Алиса')
})

test('Омлет и яичница по количеству яиц, чай с сахаром и без сахара считаются точно в полной базе', async () => {
  for (const [text, grams, kcal] of [
    ['омлет из четырёх яиц', 320, 493],
    ['омлет из 4 яиц', 320, 493],
    ['омлет из трёх яиц', 240, 370],
    ['омлет из 4 яиц 210 г', 210, 323],
  ]) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.deepEqual(result.items.map((item) => [item.foodId, item.grams, item.kcal]), [['dish-omlet', grams, kcal]], text)
  }

  for (const text of ['яичница из четырёх яиц', 'яичница 4 яйца']) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.equal(result.items[0].foodId, 'dish-fried-eggs')
    assert.equal(result.items[0].grams, 250)
    assert.equal(result.items[0].kcal, 490)
    assert.match(result.items[0].portionNote, /Порция из 4 яиц/)
    assert.equal(Boolean(result.items[0].portionNeedsReview), false)
  }

  const teaWithSugar = await request('POST', '/api/foods/match-text', { text: 'чай с сахаром' }, { cookie: userCookie })
  assert.equal(teaWithSugar.status, 200)
  assert.equal(teaWithSugar.result.allSegmentsMatched, true)
  assert.equal(teaWithSugar.result.items.length, 2)
  assert.equal(teaWithSugar.result.items[0].foodId, 'drink-tea')
  assert.equal(teaWithSugar.result.items[1].foodId, 'des-sugar')
  assert.equal(teaWithSugar.result.items[1].grams, 10)
  assert.match(teaWithSugar.result.items[1].portionNote, /2 ч\. ложки/)

  const tea300WithOneSpoon = await request('POST', '/api/foods/match-text', { text: 'чай 300 мл с 1 ч. ложкой сахара' }, { cookie: userCookie })
  assert.equal(tea300WithOneSpoon.status, 200)
  assert.equal(tea300WithOneSpoon.result.items[0].grams, 300)
  assert.equal(tea300WithOneSpoon.result.items[1].foodId, 'des-sugar')
  assert.equal(tea300WithOneSpoon.result.items[1].grams, 5)

  const teaWithoutSugar = await request('POST', '/api/foods/match-text', { text: 'чай без сахара' }, { cookie: userCookie })
  assert.equal(teaWithoutSugar.status, 200)
  assert.equal(teaWithoutSugar.result.items.length, 1)
  assert.match(teaWithoutSugar.result.items[0].name, /чай.*без сахара/i)
})

test('Подтверждённое справочное блюдо попадает в базу при сохранении дневника и находится повторно', async () => {
  const phrase = 'сердечки куриные жареные'
  const find = (text = phrase) => request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
  assert.equal((await find()).result.allSegmentsMatched, false)

  const analysis = await request('POST', '/api/ai/analyze-food', { text: phrase + ' 150 г' }, { cookie: userCookie })
  assert.equal(analysis.status, 200)
  assert.equal(analysis.result.needsClarification, false)
  const [dish] = analysis.result.items
  assert.equal(dish.name, 'Сердечки куриные жареные без масла')
  assert.equal(dish.isNewReference, true)
  assert.match(dish.nutritionReference.url, /^https:\/\/blsdb\.de\//)
  assert.deepEqual([dish.kcalPer100, dish.proteinPer100, dish.fatPer100, dish.carbsPer100, dish.grams], [270, 27.89, 17.66, 0, 150])
  assert.equal(canAutoLogFood(analysis.result, undefined, 0.7), false)
  assert.equal((await find()).result.allSegmentsMatched, false)

  const saved = await request('POST', '/api/diary', { ...dish, kcalPer100: 999, date: '2026-12-05' }, { cookie: userCookie })
  assert.equal(saved.status, 201)
  assert.deepEqual(saved.result.addedFoods.map((item) => item.id), [dish.foodId])
  assert.equal(saved.result.created[0].kcal, 405)
  assert.equal(saved.result.created[0].proteinPer100, 27.89)
  assert.equal((await find('жареные куриные сердечки 230 г')).result.items[0].grams, 230)
  assert.equal((await find('сердечки куриные жареные 100 г, без добавления масла')).result.items[0].foodId, dish.foodId)
  assert.equal((await find()).result.items[0].foodId, dish.foodId)
  for (const preparation of ['на растительном масле', 'с маслом', 'с добавлением масла', 'в сливочном масле']) {
    const text = `${phrase} ${preparation}`
    assert.equal((await find(text)).result.allSegmentsMatched, false, text)
  }
  const catalog = await request('GET', '/api/foods/search?q=' + encodeURIComponent(phrase), undefined, { cookie: userCookie })
  assert.equal(catalog.result.items.find((item) => item.id === dish.foodId)?.source, 'reference')

  const updated = await request('PATCH', `/api/diary/${saved.result.created[0].id}`, { grams: 200, proteinPer100: 0 }, { cookie: userCookie })
  assert.deepEqual([updated.result.entry.kcal, updated.result.entry.proteinPer100], [540, 27.89])

  const replacement = await request('POST', '/api/diary', {
    items: [{ ...dish, grams: 120 }],
    replaceIds: [saved.result.created[0].id],
  }, { cookie: userCookie })
  assert.equal(replacement.status, 201)
  assert.equal(replacement.result.addedFoods.length, 0)
  const state = await loadUserState(userId)
  assert.equal(state.customFoods.filter((food) => food.id === dish.foodId).length, 1)

  // Очищаем дневник пользователя для последующих тестов
  await request('DELETE', `/api/diary/${replacement.result.created[0].id}`, undefined, { cookie: userCookie })
})

test('Пустые поля, валидация, импорт с единицами и низкая глюкоза', () => {
  assert.equal(resolveHealthProfile({ gender: 'male' }).hasAnyInput, false)
  const health = resolveHealthProfile({ gender: 'male', labResults: { glucoseMmol: 3, sugarStatus: 'high' } })
  assert.equal(health.lowGlucose, true)
  assert.equal(health.hasHighSugar, false)
  assert.equal(health.requiresReviewBeforeMenu, true)
  assert.deepEqual(parseLabTable('Глюкоза натощак;8,2;ммоль/л\nЛПНП\t3.3\tммоль/л'), {
    values: { glucoseMmol: 8.2, ldlMmol: 3.3 }, errors: [],
  })
  assert.equal(parseLabTable('Глюкоза;120;мг/дл').errors.length, 1)
  assert.equal(parseLabTable('Глюкоза;8.2;ммоль/л\nГлюкоза;9;ммоль/л').errors.length, 1)
  assert.equal(resolveHealthProfile({ gender: 'male', labResults: { glucoseMmol: 4.8, urineStatus: 'glucose_ketones' } }).requiresReviewBeforeMenu, true)
})

test('Десерт, исключения, частичный разбор и посегментный поиск длинных фраз', async () => {
  assert.equal(evaluateFoodAgainstHealth(dessert, elevatedProfile).tone, 'danger')
  assert.equal(evaluateFoodAgainstHealth({ ...dessert, name: 'Кола без сахара', carbsPer100: 0 }, elevatedProfile), null)
  assert.equal(evaluateFoodAgainstHealth({ ...dessert, name: 'Тортилья с курицей', category: 'Готовые блюда' }, elevatedProfile), null)
  assert.deepEqual(filterMealIdeas([dessertIdea, fishIdea], elevatedProfile), [fishIdea])
  const completelyUnknown = 'Домашнее мороженое с кэробом 85 г на перекус'
  const emptyPartial = analyzeTextLocally(completelyUnknown, BUILTIN_FOODS)
  assert.equal(emptyPartial.needsClarification, true)
  assert.deepEqual(emptyPartial.items, [])
  assert.equal(emptyPartial.unresolvedItems.length, 1)

  const unknownDessert = 'Домашнее мороженое с кэробом и кешью 85 г на перекус'
  const partial = analyzeTextLocally(unknownDessert, BUILTIN_FOODS)
  assert.equal(partial.needsClarification, true)
  assert.equal(partial.items.length, 1)
  assert.equal(partial.items[0].foodId, 'nuts-cashew')
  assert.equal(partial.unresolvedItems.length, 1)

  // Частичный разбор длинной фразы сохраняет найденные блюда и просит уточнить только ненайденное
  const mixed = await request('POST', '/api/foods/match-text', {
    text: 'гречка отварная 200 г, куриная грудка гриль 150 г и авторский тёплый боул с киноа',
  }, { cookie: userCookie })
  assert.equal(mixed.status, 200)
  assert.equal(mixed.result.allSegmentsMatched, false)
  assert.equal(mixed.result.needsClarification, true)
  assert.equal(mixed.result.items.length, 2)
  assert.equal(mixed.result.unresolvedItems.length, 1)
  assert.equal(canAutoLogFood(mixed.result, undefined, 0.7), false)

  // Посегментный подбор в длинной фразе с популярными словами не теряет редкие позиции
  const longPhrase = await request('POST', '/api/foods/match-text', {
    text: 'молоко Пятёрочка 250 мл, сыр российский 40 г, хлеб ржаной 50 г, айран из Магнита 200 мл и банан 120 г',
  }, { cookie: userCookie })
  assert.equal(longPhrase.status, 200)
  assert.equal(longPhrase.result.allSegmentsMatched, true)
  assert.equal(longPhrase.result.items.length, 5)

  const descriptionAdvice = evaluateFoodAgainstHealth({ name: unknownDessert }, elevatedProfile)
  assert.equal(descriptionAdvice.tone, 'danger')
  assert.doesNotMatch(descriptionAdvice.reasons[0], /В порции/)
  assert.equal(canAutoLogFood(partial, elevatedProfile, 0.72), false)
  const exact = analyzeTextLocally('Пломбир 80 г', BUILTIN_FOODS)
  assert.equal(exact.allSegmentsMatched, true)
  assert.equal(exact.items[0].grams, 80)
  assert.equal(canAutoLogFood(exact, elevatedProfile, 0.72), false)
  assert.equal(canAutoLogFood(exact, undefined, 0.72), true)
})

test('Строки медкарты различают пустые значения, границы и степень отклонений', () => {
  const { readings } = resolveHealthProfile({ gender: 'male', labResults: {
    glucoseMmol: 10, altUl: 2, astUl: 20, ldlMmol: 3, amylaseUl: 100, hemoglobinGl: 200, uricAcidUmol: 420.01,
  } })
  assert.deepEqual(Object.values(readings).map(({ direction, level }) => [direction, level]), [
    ['high', 3], ['missing', 0], ['high', 1], ['missing', 0], ['low', 1],
    ['within', 0], ['missing', 0], ['within', 0], ['high', 3], ['high', 1],
  ])
})

test('Биометрия задаёт энергию, а анализы добавляют ориентиры рациона и предупреждения по порции', () => {
  const profile = {
    gender: 'male', age: 46, heightCm: 192, weightKg: 115, targetWeightKg: 105,
    goal: 'lose', pace: 'comfort', activity: 'light', waterGoalMl: 2400,
  }
  const labs = { glucoseMmol: 9, bilirubinUmol: 53, ldlMmol: 4, urineStatus: 'glucose_ketones' }
  const withLabs = { ...profile, labResults: labs }
  const base = calculateDailyTargets(profile)
  const targets = calculateDailyTargets(withLabs)
  assert.equal(base.kcal, 2522)
  assert.equal(targets.kcal, base.kcal)
  assert.equal(targets.protein, base.protein)
  assert.notEqual(calculateDailyTargets({ ...withLabs, weightKg: 105 }).kcal, targets.kcal)
  assert.deepEqual(targets.nutritionFocus, { fiberMin: 35, saturatedFatMax: 16, freeSugarMax: 63 })
  assert.deepEqual(calculateDailyTargets({ ...withLabs, age: 17 }).nutritionFocus, {})

  const duck = analyzeTextLocally('Жареная утка 150 г', BUILTIN_FOODS)
  const advice = evaluateFoodAgainstHealth(duck.items[0], withLabs)
  assert.match(advice.title, /печёночных/)
  assert.match(advice.reasons.join(' '), /52\.4 г жира/)
  assert.equal(canAutoLogFood(duck, withLabs, 0.72), false)
  assert.equal(evaluateFoodAgainstHealth({ name: 'Орехи', grams: 30, fatPer100: 55 }, withLabs), null)
  const recorded = [{ ...duck.items[0], date: dietRequest.todayDate }]
  const tips = buildLocalRecommendations(withLabs, targets, summarizeEntries(recorded), 0, undefined, recorded)
  assert.match(tips.tips[0].detail, /52\.4 г жира/)
  assert.ok(tips.tips.some(({ detail }) => detail.includes('сладкие напитки')))
  assert.match(tips.reviewNotice, /срочная медицинская помощь/)
  assert.deepEqual(tips.mealIdeas, [])
})

test('Голосовые и текстовые записи используют точные блюда и сохраняют указанный вес', () => {
  const examples = [
    ['На ужин я съел жареного кролика 175 граммов', 'meat-rabbit-fried', 175, 422],
    ['жареная утка', 'meat-duck-fried', 150, 611],
    ['торт мороженое 0,12 кг', 'des-icecream-cake', 120, 340],
    ['Запиши мороженый торт 85г на перекус', 'des-icecream-cake', 85, 241],
  ]
  for (const [phrase, id, grams, kcal] of examples) {
    const { items, allSegmentsMatched } = analyzeTextLocally(phrase, BUILTIN_FOODS)
    assert.equal(allSegmentsMatched, true, phrase)
    assert.equal(items.length, 1)
    assert.deepEqual([items[0].foodId, items[0].grams, items[0].kcal], [id, grams, kcal], phrase)
  }
  const cake = analyzeTextLocally('торт мороженое 120 г', BUILTIN_FOODS)
  assert.equal(evaluateFoodAgainstHealth(cake.items[0], elevatedProfile).tone, 'danger')
  assert.equal(canAutoLogFood(cake, elevatedProfile, 0.72), false)
  const breakfast = analyzeTextLocally('На завтрак 2 варёных яйца, овсянка на молоке 250 г и капучино', BUILTIN_FOODS)
  assert.equal(breakfast.mealType, 'breakfast')
  assert.deepEqual(breakfast.items.map(({ foodId, grams }) => [foodId, grams]), [
    ['dairy-egg-boiled', 110], ['grain-oatmeal-milk', 250], ['drink-cappuccino', 250],
  ])
})

test('Полный каталог одинаково разбирает гречневую кашу с молоком при разном порядке слов', async () => {
  let expected
  for (const text of [
    'каша гречневая с молоком',
    'каша гречневая на молоке',
    'на молоке каша гречневая',
    'с молоком каша гречневая',
    'каша гречневая плюс молоко',
    'каша гречневая+молоко',
  ]) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.equal(result.needsClarification, false, text)
    assert.equal(result.items.length, 2, text)
    assert.match(result.items[0].name, /греч/i)
    assert.match(result.items[1].name, /^молоко/i)
    const portions = result.items.map(({ foodId, grams, kcal }) => [foodId, grams, kcal])
    expected ??= portions
    assert.deepEqual(portions, expected, text)
  }

  const reversed = await request('POST', '/api/foods/match-text', { text: 'с молоком гречневая каша' }, { cookie: userCookie })
  assert.equal(reversed.status, 200)
  assert.equal(reversed.result.allSegmentsMatched, true)
  assert.equal(reversed.result.items.length, 2)
  assert.match(reversed.result.items[0].name, /греч/i)
  assert.match(reversed.result.items[1].name, /^молоко/i)

  const { status, result } = await request('POST', '/api/foods/match-text', {
    text: 'На завтрак на молоке 2,5% 80 мл каша гречневая 150 г',
  }, { cookie: userCookie })
  assert.equal(status, 200)
  assert.equal(result.allSegmentsMatched, true)
  assert.equal(result.mealType, 'breakfast')
  assert.deepEqual(result.items.map(({ grams }) => grams), [150, 80])
  assert.match(result.items[1].name, /2[,.]5\s*%/)
})

test('Разбор каши на молоке использует готовое блюдо и сохраняет вес порции', () => {
  for (const phrase of ['овсянка на молоке 250 г', 'на молоке овсянка 250 г']) {
    const result = analyzeTextLocally(phrase, BUILTIN_FOODS)
    assert.equal(result.allSegmentsMatched, true, phrase)
    assert.deepEqual(result.items.map(({ foodId, grams }) => [foodId, grams]), [['grain-oatmeal-milk', 250]], phrase)
  }

  const rice = analyzeTextLocally('на молоке рисовая каша 200 г', BUILTIN_FOODS)
  assert.deepEqual(rice.items.map(({ foodId, grams }) => [foodId, grams]), [['grain-rice-milk', 200]])
  const omelet = analyzeTextLocally('омлет из 4 яиц на молоке 210 г', BUILTIN_FOODS)
  assert.deepEqual(omelet.items.map(({ foodId, grams }) => [foodId, grams]), [['dish-omlet', 210]])

  const extraMilk = analyzeTextLocally('овсянка на молоке плюс молоко 80 мл', BUILTIN_FOODS)
  assert.deepEqual(extraMilk.items.map(({ foodId, grams }) => [foodId, grams]), [['grain-oatmeal-milk', 250], ['dairy-milk-25', 80]])

  const missingRecipe = analyzeTextLocally('гречневая каша на молоке 250 г', BUILTIN_FOODS)
  assert.equal(missingRecipe.allSegmentsMatched, false)
  assert.equal(missingRecipe.items.length, 0)
  assert.match(missingRecipe.unresolvedItems[0].name, /на молоке 250 г/)
  assert.equal(canAutoLogFood(missingRecipe, undefined, 0.72), false)
})

test('Обычные составные фразы сохраняют границы, условия и порции из аудита', async () => {
  const check = async (text) => {
    const response = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(response.status, 200)
    assert.equal(canAutoLogFood(response.result, undefined, 0.72), false, text)
    return response.result
  }
  const lunch = await check('Рис варёный 120 г, куриная грудка запечённая 130 г, компот 200 мл')
  assert.ok(lunch.items.some(({ name, grams }) => /рис/i.test(name) && grams === 120))
  assert.ok(lunch.items.some(({ name, grams }) => /грудк/i.test(name) && grams === 130))
  assert.ok(lunch.items.some(({ name, grams }) => /компот/i.test(name) && grams === 200) ||
    lunch.unresolvedItems.some(({ name }) => /компот.*200/i.test(name)))
  assert.ok(lunch.items.every(({ name }) => !/морс/i.test(name)))
  const porridge = await check('Гречневая каша с молоком 180 г плюс яблоко 100 г')
  assert.ok(porridge.items.some(({ name, grams }) => /яблок/i.test(name) && grams === 100))
  const matchedPorridge = porridge.items.filter(({ name }) => /греч/i.test(name))
  assert.ok(matchedPorridge.length === 0 || (matchedPorridge.length === 1 && matchedPorridge[0].grams === 180))
  assert.ok(porridge.items.every(({ name }) => !/^молоко/i.test(name)))
  const omelet = await check('Омлет без молока из трёх яиц плюс два ржаных тоста')
  assert.ok(omelet.items.every(({ name }) => !/омлет.*(?:на молоке|с молоком)|хлопья|пшенич/i.test(name)))
  const toast = omelet.items.find(({ name }) => /тост/i.test(name))
  if (toast) assert.match(toast.name, /ржан/i)
  const coffee = await check('Кофе чёрный без сахара и йогурт без сахара 150 г')
  assert.ok(coffee.items.some(({ name }) => /кофе/i.test(name)))
  assert.ok(coffee.items.every(({ name }) => !/чай/i.test(name)))
  assert.ok(coffee.items.some(({ name, grams }) => /йогурт/i.test(name) && grams === 150) ||
    coffee.unresolvedItems.some(({ name }) => /йогурт.*150/i.test(name)))
})

test('Медкарта сохраняет пустые поля и выбирает последний анализ по дате', async () => {
  const invalid = await request('PUT', '/api/profile', { labResults: { glucoseMmol: -2 } }, { cookie: userCookie })
  assert.equal(invalid.status, 400)
  await request('PUT', '/api/profile', { labResults: { sampleDate: '2026-12-05', glucoseMmol: 8.2, ldlMmol: null } }, { cookie: userCookie })
  await request('PUT', '/api/profile', { labResults: { sampleDate: '2026-12-01', glucoseMmol: 4.7 } }, { cookie: userCookie })
  const { profile } = (await request('GET', '/api/state', undefined, { cookie: userCookie })).result
  assert.equal(profile.labResults.glucoseMmol, 8.2)
  assert.equal(profile.labResults.ldlMmol, undefined)
  assert.deepEqual(profile.labHistory.map((sample) => sample.sampleDate), ['2026-12-05', '2026-12-01'])
  const targets = calculateDailyTargets(profile)
  const entries = [{ ...dessert, date: dietRequest.todayDate, kcal: 264, protein: 3, fat: 14, carbs: 21, fiber: 0 }]
  const result = buildLocalRecommendations(profile, targets, summarizeEntries(entries), 0, undefined, entries)
  assert.match(result.tips[0].title, /Пломбир.*повышенной глюкозе/)
})

test('Ожидание ИИ сохраняет параллельные изменения, подсказки каталога и оба журнала запросов', async () => {
  await saveAppSettingsMutate(async (current) => ({
    ...current,
    aiConfig: { ...current.aiConfig, apiKey: 'test-key', baseUrl: 'https://test-provider.invalid/v1' },
  }))
  const pending = []
  const requestsSent = Promise.withResolvers()
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, 'https://test-provider.invalid/v1/chat/completions')
    const requestBody = JSON.parse(opts.body)
    assert.match(requestBody.messages[0].content, /позиций каталога DIETICA.*Пломбир/)
    const response = Promise.withResolvers()
    pending.push({ ...response, model: requestBody.model })
    if (pending.length === 2) requestsSent.resolve()
    return response.promise
  }
  const first = request('POST', '/api/ai/analyze-food', { text: 'Пломбир 120 г' }, { cookie: userCookie })
  const second = request('POST', '/api/ai/analyze-food', { text: 'Пломбир 120 г' }, { cookie: userCookie })
  await requestsSent.promise
  await request('PUT', '/api/profile', { labResults: { sampleDate: '2026-12-05', glucoseMmol: 8.5 } }, { cookie: userCookie })
  const saved = await request('POST', '/api/diary', { ...dessert, date: dietRequest.todayDate }, { cookie: userCookie })
  assert.equal(saved.status, 201)
  for (const upstream of pending) upstream.resolve(completion(upstream.model, { mealType: 'snack', needsClarification: false, confidence: 0.9, items: [{ ...dessert, confidence: 0.9 }] }))
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map(({ status }) => status), [200, 200])
  assert.equal(results[0].result.items[0].kcalPer100, 232)
  assert.equal(results[0].result.items[0].kcal, 278)
  const state = await loadUserState(userId)
  assert.equal(state.profile.labResults.glucoseMmol, 8.5)
  assert.equal(state.diary[0].id, saved.result.created[0].id)
  const settings = await loadAppSettings()
  assert.equal(settings.tokenStats.appRequests, 2)
  assert.equal(settings.tokenStats.appTokensUsed, 40)
})

test('Меню ИИ сверяется с анализами; провайдер получает только необходимые данные', async () => {
  await request('PUT', '/api/profile', { name: 'Закрытое имя', labResults: { sampleDate: '2026-12-05', glucoseMmol: 8.5, notes: 'Закрытая заметка' } }, { cookie: userCookie })
  let calls = 0
  globalThis.fetch = async (_url, opts) => {
    calls++
    const { model, messages } = JSON.parse(opts.body)
    const context = JSON.parse(messages.at(-1).content)
    assert.equal(context.todayItems[0].name, 'Пломбир')
    assert.equal(context.foodPreferences.length, 1)
    assert.equal(context.localTime, '21:25')
    assert.equal(context.mealType, 'dinner')
    assert.ok(context.remainingMacros.fat < dietRequest.targets.fat)
    assert.doesNotMatch(JSON.stringify(messages), /Закрытое имя|Закрытая заметка|8\.5/)
    return completion(model, { mealIdeas: [dessertIdea, fishIdea, { ...fishIdea, title: 'Рыба с жирным соусом', fat: 85, kcal: 800 }] })
  }
  const menu = await request('POST', '/api/ai/recommendations', { ...dietRequest, localMinutes: 21 * 60 + 25 }, { cookie: userCookie })
  assert.equal(menu.status, 200)
  assert.deepEqual(menu.result.mealIdeas, [fishIdea])
  await request('PUT', '/api/profile', { labResults: { sampleDate: '2026-12-05', glucoseMmol: 3 } }, { cookie: userCookie })
  assert.equal((await request('POST', '/api/ai/recommendations', dietRequest, { cookie: userCookie })).status, 422)
  assert.equal(calls, 1)
})

test('Сводка учитывает местное время, превышение ориентира и выбранную дату', async () => {
  const profile = (await loadUserState(userId)).profile
  const options = {
    selectedDate: '2026-12-06', now: new Date(2026, 11, 6, 21, 25), profile,
    targets: { ...calculateDailyTargets(profile), kcal: 2302, fat: 72, waterMl: 2400 },
    eaten: { kcal: 3519, fat: 261, protein: 248, carbs: 47.2, fiber: 11 }, waterMl: 2250,
  }
  const evening = buildDayReview({ ...options, profile: { ...profile, labResults: undefined } })
  assert.equal(evening.remaining, -1217)
  assert.equal(evening.fatOver, 189)
  assert.equal(evening.timeLabel, '21:25 · Ужин')
  assert.match(evening.guidance, /остаток вечера.*овощи/)
  assert.equal(evening.waterLabel, '2250 из 2400 мл')
  assert.match(evening.waterNote, /хочется пить/)
  const historical = buildDayReview({ ...options, selectedDate: '2026-12-05' })
  assert.equal(historical.remaining, -1217)
  assert.equal(historical.guidance, '')
  assert.equal(historical.localMinutes, undefined)
  assert.equal(historical.waterNote, '')
  const careful = buildDayReview({ ...options, profile: { ...profile, useLabResults: true, labResults: { glucoseMmol: 3 } } })
  assert.match(careful.guidance, /Обсудите отмеченные показатели/)
  assert.doesNotMatch(careful.guidance, /овощи/)
})

test('Тайм-аут, отсутствие самопроизвольной записи и атомарная замена блюда', async () => {
  globalThis.fetch = async () => { throw new DOMException('Тестовый тайм-аут', 'TimeoutError') }
  const timedOut = await request('POST', '/api/ai/analyze-food', { text: 'Неизвестное мороженое' }, { cookie: userCookie })
  assert.equal(timedOut.status, 504)
  const [original] = (await loadUserState(userId)).diary
  const refused = await request('POST', '/api/diary', { items: [{}], replaceIds: [original.id] }, { cookie: userCookie })
  assert.equal(refused.status, 409)
  assert.equal((await loadUserState(userId)).diary[0].id, original.id)
  const replaced = await request('POST', '/api/diary', { items: [{ ...dessert, grams: 80, date: dietRequest.todayDate }], replaceIds: [original.id] }, { cookie: userCookie })
  assert.equal(replaced.status, 201)
  assert.equal((await loadUserState(userId)).diary.length, 1)
  assert.equal((await loadUserState(userId)).diary[0].kcal, 176)
})

test('Сетевой режим валидирует переменные и закрывает cross-origin запросы', async () => {
  process.env.HOST = '0.0.0.0'
  process.env.KALORIUM_APP_PASSWORD = 'password-for-test-only'
  process.env.POSTGRES_HOST = 'postgres'
  process.env.POSTGRES_APP_PASSWORD = 'app-password-for-test'
  const { handleRequest: protectedRequest, validateStartupEnv: checkEnv } = await import('../server/index.mjs?protected-test')
  checkEnv()
  assert.equal((await request('GET', '/api/health', undefined, {}, protectedRequest)).status, 200)
  assert.equal((await request('GET', '/api/health/ready', undefined, {}, protectedRequest)).status, 200)
  assert.equal((await request('GET', '/api/state', undefined, {}, protectedRequest)).status, 401)
  const authorization = `Basic ${Buffer.from('kalorium:password-for-test-only').toString('base64')}`
  assert.equal((await request('GET', '/api/state', undefined, { authorization, cookie: userCookie }, protectedRequest)).status, 200)
  assert.equal((await request('PUT', '/api/profile', {}, { authorization, cookie: userCookie, 'sec-fetch-site': 'cross-site' }, protectedRequest)).status, 403)
  assert.equal((await request('PUT', '/api/profile', {}, { authorization, cookie: userCookie, origin: 'https://evil.example' }, protectedRequest)).status, 403)
  process.env.HOST = '127.0.0.1'
  delete process.env.KALORIUM_APP_PASSWORD
})

test('Админка требует вход и сохраняет сессию в защищённом от скриптов cookie', async () => {
  const anonymous = await request('GET', '/api/admin/settings')
  assert.equal(anonymous.status, 401)
  assert.equal((await request('POST', '/api/admin/login', { password: 'неверный пароль' })).status, 401)
  const login = await request('POST', '/api/admin/login', { password: 'StrongAdminPassword123' })
  assert.equal(login.status, 200)
  assert.equal(login.result.token, undefined)
  assert.match(login.headers['Set-Cookie'], /HttpOnly; SameSite=Lax/)
  const cookie = login.headers['Set-Cookie'].split(';')[0]
  assert.equal((await request('GET', '/api/admin/settings', undefined, { cookie })).status, 200)
  assert.equal((await request('GET', '/api/admin/settings', undefined, { 'x-admin-token': cookie.split('=')[1] })).status, 401)
  assert.match((await request('POST', '/api/admin/logout', undefined, { cookie })).headers['Set-Cookie'], /Max-Age=0/)
  assert.equal((await request('GET', '/api/admin/session')).result.authenticated, false)
})

test('Сканер извлекает номер товара из EAN, UPC, GS1 QR и Data Matrix', () => {
  assert.equal(getProductCode('9526064055028', 'EAN13'), '9526064055028')
  assert.equal(getProductCode('04252614', 'UPCE'), '042100005264')
  assert.equal(getProductCode('https://example.test/01/09526064055028/21/Z123', 'QRCode'), '09526064055028')
  assert.equal(getProductCode('010952606405502821Z123\x1d91ABC', 'DataMatrix'), '09526064055028')
  assert.equal(getProductCode('(01)09526064055028(21)Z123', 'DataMatrix'), '09526064055028')
  assert.equal(getProductCode('https://example.test/product/123/01/09526064055029', 'QRCode'), null)
  assert.equal(getProductCode('https://example.test/product?code=09526064055028', 'QRCode'), null)
})

test('Карточка по штрихкоду видна владельцу и публикуется только после проверки', async () => {
  const search = await request('GET', '/api/foods/search?q=' + encodeURIComponent('яблоко') + '&limit=10', undefined, { cookie: userCookie })
  assert.equal(search.status, 200)
  assert.ok(search.result.catalogTotal >= 15000)
  assert.ok(search.result.items.length > 0)
  assert.ok(search.result.topStores.some((s) => s.name === 'Пятёрочка'))

  const contrib = await request('POST', '/api/foods/contribute', {
    name: 'Творог 5% Тестовый',
    brand: 'ТестМарка',
    stores: ['Пятёрочка', 'Магнит'],
    barcode: '4609998887776',
    category: 'Молочное и яйца',
    kcalPer100: 121,
    proteinPer100: 18,
    fatPer100: 5,
    carbsPer100: 1.8,
  }, { cookie: userCookie })
  assert.equal(contrib.status, 201)
  assert.equal(contrib.result.submitted, true)
  const id = contrib.result.item.id
  const login = await request('POST', '/api/auth/login', { username: 'bob', password: 'BobPassword123' })
  const otherCookie = login.headers['Set-Cookie'].split(';')[0]
  const testVisibility = async (cookie) => (await request('POST', '/api/foods/by-ids', { ids: [id] }, { cookie })).result.items
  assert.equal((await testVisibility(otherCookie)).length, 0)
  assert.equal((await testVisibility(userCookie))[0].source, 'pending')
  assert.equal((await request('GET', '/api/admin/catalog?source=pending', undefined, { cookie: adminCookie })).result.items[0].id, id)
  assert.equal((await request('POST', '/api/admin/catalog/review', { id, approve: true }, { cookie: userCookie })).status, 401)
  assert.equal((await request('POST', '/api/admin/catalog/review', { id, approve: true }, { cookie: adminCookie })).status, 200)
  assert.equal((await testVisibility(otherCookie))[0].source, 'community')
  assert.equal((await request('POST', '/api/admin/catalog/review', { id, approve: true }, { cookie: adminCookie })).status, 409)

  const invalid = await request('POST', '/api/foods/contribute', {
    name: 'Пробный батончик', kcalPer100: 4, proteinPer100: 100, fatPer100: 8, carbsPer100: 0,
  }, { cookie: userCookie })
  assert.equal(invalid.status, 400)
  const invalidImported = await request('GET', '/api/foods/search?q=' + encodeURIComponent('Мармелад baby fox'), undefined, { cookie: userCookie })
  assert.ok(invalidImported.result.items.every(({ name }) => name !== 'Мармелад baby fox'))

  const cachedBarcode = await request('GET', '/api/barcode/4609998887776', undefined, { cookie: userCookie })
  assert.equal(cachedBarcode.status, 200)
  assert.equal(cachedBarcode.result.product.fromCatalog, true)
  assert.deepEqual(cachedBarcode.result.product.stores, ['Пятёрочка', 'Магнит'])
  const fromGs1 = await request('GET', '/api/barcode/04609998887776', undefined, { cookie: userCookie })
  assert.equal(fromGs1.status, 200)
  assert.equal(fromGs1.result.product.foodId, cachedBarcode.result.product.foodId)

  const matched = await request('POST', '/api/foods/match-text', { text: 'Творог 5% Тестовый 180 г' }, { cookie: userCookie })
  assert.equal(matched.status, 200)
  assert.equal(matched.result.allSegmentsMatched, true)
  assert.equal(matched.result.items[0].grams, 180)
})

test('Неизвестный штрихкод, недоступный справочник и неполная этикетка различаются', async (t) => {
  const providerFetch = globalThis.fetch
  const unknownCode = '4024528085079'
  const externalNonFoodCode = '4024528085031'
  const partialCode = '4024528085093'
  let outage = false
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url)
    if (target.hostname === 'world.openproductsfacts.org') {
      if (target.pathname.includes(externalNonFoodCode)) {
        return Response.json({ product: { code: externalNonFoodCode, product_name_ru: 'Тестовый блокнот', product_type: 'product' } })
      }
      return Response.json({}, { status: 404 })
    }
    if (target.hostname.endsWith('.openfoodfacts.org')) {
      if (outage) return new Response(null, { status: 503 })
      if (target.pathname.includes(partialCode)) {
        return Response.json({ product: { code: partialCode, product_name_ru: 'Тестовое печенье', nutriments: { 'energy-kcal_100g': 410 } } })
      }
      return Response.json({ status: 0 }, { status: 404 })
    }
    if (target.pathname.endsWith('/chat/completions')) {
      return completion('gpt-5.4-mini', { isFood: true, name: 'Тестовое печенье', brand: '', kcalPer100: 410, proteinPer100: 7, fatPer100: null, carbsPer100: 63 })
    }
    return providerFetch(url, init)
  })

  const headers = { cookie: userCookie }
  const known = await request('GET', '/api/barcode/04024528085017', undefined, headers)
  assert.equal(known.status, 200)
  assert.equal(known.result.nonFood.brand, 'Sponsor')
  assert.equal(known.result.nonFood.name, 'Скобы для степлера 24/6')
  assert.equal(known.result.product, undefined)
  assert.equal(known.result.draft, undefined)
  const external = await request('GET', `/api/barcode/${externalNonFoodCode}`, undefined, headers)
  assert.equal(external.status, 200)
  assert.equal(external.result.nonFood.name, 'Тестовый блокнот')
  const nonFoodSave = await request('POST', '/api/foods/contribute', { name: 'Скобы', barcode: '4024528085017' }, headers)
  assert.equal(nonFoodSave.status, 400)
  assert.match(nonFoodSave.result.error, /непищевому/)
  const missing = await request('GET', `/api/barcode/${unknownCode}`, undefined, headers)
  assert.equal(missing.status, 404)
  assert.equal(missing.result.code, 'BARCODE_NOT_FOUND')
  const partial = await request('GET', `/api/barcode/${partialCode}`, undefined, headers)
  assert.equal(partial.status, 200)
  assert.equal(partial.result.product, undefined)
  assert.equal(partial.result.draft.kcalPer100, 410)
  assert.equal(partial.result.draft.fatPer100, null)
  outage = true
  const unavailable = await request('GET', `/api/barcode/${unknownCode}`, undefined, headers)
  assert.equal(unavailable.status, 502)
  assert.equal(unavailable.result.code, 'BARCODE_UNAVAILABLE')
  const label = await request('POST', '/api/ai/read-food-label', { imageBase64: 'data:image/jpeg;base64,AAAA' }, headers)
  assert.equal(label.status, 200)
  assert.equal(label.result.draft.fatPer100, null)
  const save = await request('POST', '/api/foods/contribute', { ...label.result.draft, barcode: partialCode, source: 'barcode' }, headers)
  assert.equal(save.status, 400)
})

test('Запись русской речи идёт во внутренний сервис и возвращает редактируемый текст', async (t) => {
  const original = process.env.WHISPER_ASR_URL
  process.env.WHISPER_ASR_URL = 'http://speech:9000'
  t.after(() => {
    if (original === undefined) delete process.env.WHISPER_ASR_URL
    else process.env.WHISPER_ASR_URL = original
  })
  const providerFetch = globalThis.fetch
  let unavailable = false
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const target = new URL(url)
    if (target.hostname !== 'speech') return providerFetch(url, init)
    calls++
    assert.equal(target.pathname, '/asr')
    assert.equal(target.searchParams.get('language'), 'ru')
    assert.equal(target.searchParams.get('vad_filter'), 'true')
    assert.match(target.searchParams.get('initial_prompt'), /дневник питания/i)
    assert.equal(init.body.get('audio_file').type, 'audio/webm')
    assert.equal(init.headers, undefined)
    return unavailable ? new Response(null, { status: 503 }) : Response.json({ text: ' Два яйца и чай. ' })
  })
  const headers = { cookie: userCookie }
  const payload = { audioBase64: Buffer.alloc(100, 1).toString('base64'), format: 'webm' }
  const result = await request('POST', '/api/ai/transcribe', payload, headers)
  assert.equal(result.status, 200)
  assert.equal(result.result.text, 'Два яйца и чай.')
  const invalid = await request('POST', '/api/ai/transcribe', { ...payload, format: 'zip' }, headers)
  assert.equal(invalid.status, 400)
  assert.equal(calls, 1)
  unavailable = true
  const failure = await request('POST', '/api/ai/transcribe', payload, headers)
  assert.equal(failure.status, 503)
  assert.equal(failure.result.code, 'VOICE_TRANSCRIBE_FAILED')
})

test('Анализ фото сверяет КБЖУ с эталонной базой и кэширует повторную картинку', async () => {
  await saveAppSettingsMutate(async (current) => ({
    ...current,
    aiConfig: { ...current.aiConfig, apiKey: 'test-key', baseUrl: 'https://test-provider.invalid/v1' },
  }))

  let apiCalls = 0
  globalThis.fetch = async (_url, opts) => {
    apiCalls += 1
    const body = JSON.parse(opts.body)
    assert.equal(body.temperature, 0)
    return completion(body.model, {
      mealType: 'lunch',
      needsClarification: false,
      confidence: 0.92,
      summary: 'Яблоко свежее и редкое блюдо',
      items: [
        { name: 'Яблоко свежее', category: 'Фрукты и ягоды', iconKey: 'fruit', grams: 150, kcalPer100: 99, proteinPer100: 5, fatPer100: 5, carbsPer100: 20, fiberPer100: 0, confidence: 0.92 },
        { name: 'Авторский теплый боул с киноа', category: 'Готовые блюда', iconKey: 'dish', grams: 250, kcalPer100: 140, proteinPer100: 7, fatPer100: 4.5, carbsPer100: 18, fiberPer100: 3, confidence: 0.9 },
      ].slice(0, apiCalls === 1 ? 2 : 1),
    })
  }

  const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/test-photo-1'
  const first = await request('POST', '/api/ai/analyze-food', { imageBase64: fakeImg }, { cookie: userCookie })
  assert.equal(first.status, 200)
  assert.equal(apiCalls, 1)
  assert.equal(first.result.items[0].kcalPer100, 52)
  assert.equal(first.result.items[0].kcal, 78)
  assert.equal(first.result.items[0].groundedFromCatalog, true)
  assert.equal(first.result.items.length, 1)
  assert.deepEqual(first.result.unresolvedItems, [{ name: 'Авторский теплый боул с киноа', reason: 'catalog' }])
  assert.equal(first.result.needsClarification, true)
  assert.equal((await request('GET', '/api/foods/search?q=' + encodeURIComponent('Авторский теплый боул с киноа'), undefined, { cookie: userCookie })).result.total, 0)

  const second = await request('POST', '/api/ai/analyze-food', { imageBase64: fakeImg }, { cookie: userCookie })
  assert.equal(second.status, 200)
  assert.equal(apiCalls, 2)
  assert.equal(second.result.needsClarification, false)
  assert.equal(second.result.items[0].grams, 150)
  assert.equal(second.result.items[0].kcal, 78)
  const third = await request('POST', '/api/ai/analyze-food', { imageBase64: fakeImg }, { cookie: userCookie })
  assert.equal(third.status, 200)
  assert.equal(apiCalls, 2)
  assert.equal(third.result.fromPhotoCache, true)
  assert.deepEqual(third.result.items, second.result.items)
})

test('Тайм-аут анализа фото оставляет время резервным моделям и сохраняет причину ошибки HTTP 504', async (t) => {
  const { callPositionChatCompletion } = await import('../server/positionapi.mjs')
  const models = ['gpt-5.4-mini', 'gemini-3.8-flash', 'gemini-3.7-flash']
  const request = {
    aiConfig: { apiKey: 'test-key', baseUrl: 'https://test-provider.invalid/v1' },
    availableModels: models,
    model: models[0],
    kind: 'vision',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }],
  }
  const budgets = []
  const calls = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    budgets.push(ms)
    return new AbortController().signal
  })
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const sent = JSON.parse(body)
    calls.push(sent.model)
    assert.deepEqual(sent.messages, request.messages)
    if (calls.length < models.length) {
      now += budgets.at(-1)
      throw new DOMException('Тестовый тайм-аут модели', 'TimeoutError')
    }
    return completion(sent.model, { items: [] })
  })

  assert.equal((await callPositionChatCompletion(request)).model, models.at(-1))
  assert.deepEqual(calls, models)
  assert.equal(budgets.reduce((sum, budget) => sum + budget, 0), 65000)
  assert.ok(budgets.every((budget) => budget >= 15000))

  fetchMock.mock.mockImplementation(async () => new Response(null, { status: 504 }))
  await assert.rejects(callPositionChatCompletion(request), { statusCode: 504, isTimeout: true })
})

test('Фото при сбое PositionAPI отправляется независимому провайдеру с отдельным ключом', async (t) => {
  const { callPositionChatCompletion } = await import('../server/positionapi.mjs')
  const original = process.env.OPENAI_VISION_API_KEY
  process.env.OPENAI_VISION_API_KEY = 'test-vision-fallback'
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_VISION_API_KEY
    else process.env.OPENAI_VISION_API_KEY = original
  })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push([String(input), init.headers.Authorization, JSON.parse(init.body).model])
    return calls.length === 1 ? new Response(null, { status: 404 }) : completion('gpt-5.4-mini', { items: [] })
  })
  const result = await callPositionChatCompletion({
    aiConfig: { apiKey: 'test-primary', baseUrl: 'https://positionapi.top/check' },
    model: 'deepseek-v4-pro',
    kind: 'vision',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] }],
    parse: JSON.parse,
  })
  assert.deepEqual(calls, [
    ['https://positionapi.top/v1/chat/completions', 'Bearer test-primary', 'gpt-5.4-mini'],
    ['https://api.openai.com/v1/chat/completions', 'Bearer test-vision-fallback', 'gpt-5.4-mini'],
  ])
  assert.deepEqual(result.parsed, { items: [] })
  assert.deepEqual(result.usage, {})
})

test('Фото пропускает текстовую модель и повторяет запрос после ответа без списка продуктов', async (t) => {
  const { analyzeFoodWithPositionApi } = await import('../server/positionapi.mjs')
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const sent = JSON.parse(body)
    calls.push(sent.model)
    return completion(sent.model, calls.length === 1 ? { message: 'Фото не прочитано' } : { items: [{ name: 'Шашлык', grams: 120 }] })
  })
  const result = await analyzeFoodWithPositionApi({
    aiConfig: { apiKey: 'test-key', visionModel: 'deepseek-v4-flash' },
    tokenStats: { availableModels: ['deepseek-v4-flash', 'gpt-5.4-mini', 'gemini-3.8-flash'] },
  }, { imageBase64: 'data:image/jpeg;base64,AAAA' })
  assert.deepEqual(calls, ['gpt-5.4-mini', 'gemini-3.8-flash'])
  assert.equal(result.items[0].name, 'Шашлык')
})

test('Фото считает все группы рыбы и гарниры, сохраняя исходные названия для оценок', async () => {
  const providerFetch = globalThis.fetch
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    assert.match(body.messages[0].content, /каждой различимой группой рыбы/)
    assert.match(body.messages[0].content, /photoEstimate/)
    return completion(body.model, {
      mealType: 'dinner',
      needsClarification: true,
      confidence: 0.96,
      items: [
        { name: 'Хлеб ржаной', grams: 70, confidence: 0.95 },
        { name: 'Рыба копчёная', location: 'слева', grams: 145, needsIdentification: true },
        { name: 'Рыба вяленая', location: 'справа', grams: 80, needsIdentification: true },
        { name: 'Рыба копчёная мелкая', location: 'сверху', grams: null, needsIdentification: true },
        { name: 'Зелень свежая рубленая', grams: 15 },
        { name: 'Пиво светлое', grams: 300 },
      ],
    })
  }
  try {
    const { status, result } = await request('POST', '/api/ai/analyze-food', {
      imageBase64: 'data:image/jpeg;base64,test-photo-fish',
      text: 'Три группы рыбы, одна копчёная',
    }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.needsClarification, false)
    assert.match(result.summary, /приблизительны/)
    assert.deepEqual(result.items.map((item) => item.name.toLowerCase()), [
      'хлеб ржаной', 'рыба копчёная', 'рыба вяленая', 'рыба копчёная мелкая', 'зелень свежая рубленая', 'пиво светлое',
    ])
    assert.equal(canAutoLogFood(result, {}, 0.7), false)
    assert.deepEqual(result.unresolvedItems, [])
    const fish = result.items.slice(1, 4)
    assert.deepEqual(fish.map((item) => item.photoLocation), ['слева', 'справа', 'сверху'])
    assert.ok(fish.every((item) => item.estimateSource === 'catalog' && !item.foodId && item.kcal > 0))
    assert.equal(fish[0].kcal, Math.round(fish[0].kcalPer100 * 1.45))
    assert.equal(fish[2].portionNeedsReview, true)
    assert.ok(result.items.every((item) => !/сельд/i.test(item.name)))
  } finally {
    globalThis.fetch = providerFetch
  }
})

test('Фото шашлыка даёт ориентиры и принимает только правдоподобные значения модели', async () => {
  const providerFetch = globalThis.fetch
  globalThis.fetch = async (_url, opts) => completion(JSON.parse(opts.body).model, {
    mealType: 'dinner', needsClarification: false, confidence: 0.91,
    items: [
      { name: 'Шашлык из мяса на углях', grams: 210, needsIdentification: true },
      { name: 'Лук репчатый свежий', grams: 30 },
      { name: 'Салат из помидоров и огурцов', grams: 180 },
      { name: 'Свежая зелень', grams: 12 },
      { name: 'Томатный соус по домашнему рецепту', grams: 55, needsIdentification: true,
        photoEstimate: { kcalPer100: 75, proteinPer100: 1.5, fatPer100: 1.5, carbsPer100: 14 } },
      { name: 'Неизвестный гарнир', grams: 80,
        photoEstimate: { kcalPer100: 200, proteinPer100: 65, fatPer100: 75, carbsPer100: 10 } },
    ],
  })
  try {
    const { status, result } = await request('POST', '/api/ai/analyze-food', { imageBase64: 'data:image/jpeg;base64,test-photo-kebab' }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.items.length, 5)
    assert.equal(result.items[0].name, 'Шашлык из мяса на углях')
    assert.equal(result.items[0].estimateSource, 'catalog')
    assert.equal(result.items[4].estimateSource, 'assistant')
    assert.equal(result.items[4].kcal, 41)
    assert.ok(result.items.every((item) => !/сельд/i.test(item.name)))
    assert.deepEqual(result.unresolvedItems, [{ name: 'Неизвестный гарнир', reason: 'catalog' }])
  } finally {
    globalThis.fetch = providerFetch
  }
})

test('Единый текстовый и голосовой поиск находит товары по бренду, магазину и даёт магазинные альтернативы', async () => {
  invalidateCatalogCache()
  const brandHit = await request('POST', '/api/foods/match-text', { text: 'Айран Сметанин' }, { cookie: userCookie })
  assert.equal(brandHit.status, 200)
  assert.equal(brandHit.result.allSegmentsMatched, true)
  assert.equal(brandHit.result.items[0].name, 'Айран (Сметанин)')
  assert.equal(brandHit.result.items[0].category, 'Молочное и яйца')
  assert.equal(brandHit.result.items[0].kcalPer100, 14)

  const storeHit = await request('POST', '/api/foods/match-text', { text: 'Айран Магнит' }, { cookie: userCookie })
  assert.equal(storeHit.status, 200)
  assert.equal(storeHit.result.allSegmentsMatched, true)
  assert.equal(storeHit.result.items[0].name, 'Айран (Сметанин)')

  const plainAyran = await request('POST', '/api/foods/match-text', { text: 'айран' }, { cookie: userCookie })
  assert.equal(plainAyran.status, 200)
  assert.equal(plainAyran.result.allSegmentsMatched, true)
  assert.ok(
    plainAyran.result.items[0].alternatives?.some((alt) => /Сметанин|ekFood|HalalMilk|Турецкий/i.test(alt.label)),
    'Для общего запроса «айран» должны подтягиваться брендовые альтернативы из объединённой базы',
  )

  const syrok = await request('POST', '/api/foods/match-text', { text: 'Сырок Александров' }, { cookie: userCookie })
  assert.equal(syrok.status, 200)
  assert.equal(syrok.result.allSegmentsMatched, true)
  assert.match(syrok.result.items[0].name, /Александров/i)
  assert.ok(!syrok.result.items[0].name.includes('&quot;'))
  assert.ok(!syrok.result.items[0].alternatives?.some((alt) => /Сыр Адыгейский/i.test(alt.name)))

  const milkP5 = await request('POST', '/api/foods/match-text', { text: 'молоко Пятёрочка' }, { cookie: userCookie })
  assert.equal(milkP5.status, 200)
  assert.equal(milkP5.result.allSegmentsMatched, true)
  assert.equal(milkP5.result.items[0].category, 'Молочное и яйца')
  assert.ok(!/Миндальное/i.test(milkP5.result.items[0].name), 'Обычное молоко должно быть выше миндального')
  assert.ok(Boolean(milkP5.result.items[0].imageUrl), 'У товара из каталога должна передаваться картинка')
  assert.ok((milkP5.result.items[0].alternatives?.length || 0) >= 8, 'Для Пятёрочки должен подбираться список молочных вариантов')
  assert.ok(milkP5.result.items[0].alternatives?.some((alt) => /Ясный луг/i.test(alt.name) && Boolean(alt.imageUrl)))

  const milkFromP5 = await request('POST', '/api/foods/match-text', { text: 'молоко из пятёрочки 250 мл' }, { cookie: userCookie })
  assert.equal(milkFromP5.status, 200)
  assert.equal(milkFromP5.result.allSegmentsMatched, true)
  assert.equal(milkFromP5.result.items[0].grams, 250)
  assert.equal(milkFromP5.result.items[0].category, 'Молочное и яйца')

  const ayranMagnit = await request('POST', '/api/foods/match-text', { text: 'айран из Магнита' }, { cookie: userCookie })
  assert.equal(ayranMagnit.status, 200)
  assert.equal(ayranMagnit.result.allSegmentsMatched, true)
  assert.equal(ayranMagnit.result.items[0].name, 'Айран (Сметанин)')
  assert.ok(Boolean(ayranMagnit.result.items[0].imageUrl))
})

test('Картошка жареная с мясом даёт картофель и жареное мясо, а редкие блюда оцениваются ассистентом', async () => {
  const potatoMeat = await request('POST', '/api/foods/match-text', { text: 'картошка жареная с мясом' }, { cookie: userCookie })
  assert.equal(potatoMeat.status, 200)
  assert.equal(potatoMeat.result.allSegmentsMatched, true)
  assert.deepEqual(
    potatoMeat.result.items.map((item) => item.foodId),
    ['grain-potato-fried', 'meat-generic-fried'],
  )
  assert.ok(potatoMeat.result.items.every((item) => !/блинчик/i.test(item.name)))
  assert.ok(
    potatoMeat.result.items[1].alternatives?.some((alt) => /Говядина жареная/i.test(alt.name)),
    'Для жареного мяса должны предлагаться говядина и свинина в уточнении',
  )

  const friedMeat = await request('POST', '/api/foods/match-text', { text: 'мясо жареное' }, { cookie: userCookie })
  assert.equal(friedMeat.status, 200)
  assert.equal(friedMeat.result.allSegmentsMatched, true)
  assert.equal(friedMeat.result.items[0].foodId, 'meat-generic-fried')
  const meatAlts = friedMeat.result.items[0].alternatives || []
  assert.ok(meatAlts.some((alt) => alt.foodId === 'meat-pork-fried'))
  assert.ok(meatAlts.some((alt) => alt.foodId === 'meat-beef-fried'))
  assert.ok(meatAlts.every((alt) => !/чебурек|блинчик|бургер|печен/i.test(alt.name)))

  const friedFish = await request('POST', '/api/foods/match-text', { text: 'рыба жареная' }, { cookie: userCookie })
  assert.equal(friedFish.status, 200)
  assert.equal(friedFish.result.allSegmentsMatched, true)
  assert.equal(friedFish.result.items[0].foodId, 'fish-generic-fried')
  assert.ok(!/котлет/i.test(friedFish.result.items[0].name))
  assert.ok((friedFish.result.items[0].alternatives || []).every((alt) => !/котлет|бургер|ролл|пельмен/i.test(alt.name)))

  const friedFishReversed = await request('POST', '/api/foods/match-text', { text: 'жареная рыба' }, { cookie: userCookie })
  assert.equal(friedFishReversed.status, 200)
  assert.equal(friedFishReversed.result.allSegmentsMatched, true)
  assert.equal(friedFishReversed.result.items[0].foodId, 'fish-generic-fried')

  const plainFish = await request('POST', '/api/foods/match-text', { text: 'рыба' }, { cookie: userCookie })
  assert.equal(plainFish.status, 200)
  assert.equal(plainFish.result.allSegmentsMatched, true)
  assert.equal(plainFish.result.items[0].foodId, 'fish-generic-cooked')
  assert.ok((plainFish.result.items[0].alternatives || []).some((alt) => alt.foodId === 'fish-generic-fried'))

  const fishCutlet = await request('POST', '/api/foods/match-text', { text: 'жареная рыбная котлета' }, { cookie: userCookie })
  assert.equal(fishCutlet.status, 200)
  assert.equal(fishCutlet.result.allSegmentsMatched, true)
  assert.equal(fishCutlet.result.items[0].foodId, 'dish-cutlet-fish-fried')

  const potatoMushrooms = await request('POST', '/api/foods/match-text', { text: 'картошка жареная с грибами' }, { cookie: userCookie })
  assert.equal(potatoMushrooms.status, 200)
  assert.equal(potatoMushrooms.result.allSegmentsMatched, true)
  assert.deepEqual(
    potatoMushrooms.result.items.map((item) => item.foodId),
    ['grain-potato-fried', 'veg-wild-mushrooms'],
  )
  assert.ok(potatoMushrooms.result.items.every((item) => !/блин/i.test(item.name)))

  // Начинка другого блюда («Блинчики с мясом») не подменяет запрос про мясо
  const saloFriedLocal = await request('POST', '/api/foods/match-text', { text: 'сало жареное' }, { cookie: userCookie })
  assert.equal(saloFriedLocal.status, 200)
  assert.equal(saloFriedLocal.result.allSegmentsMatched, false)

  const potatoSaloLocal = await request('POST', '/api/foods/match-text', { text: 'картофель жареный на сале' }, { cookie: userCookie })
  assert.equal(potatoSaloLocal.status, 200)
  assert.equal(potatoSaloLocal.result.allSegmentsMatched, false)

  const providerFetch = globalThis.fetch
  let mode = 'salo'
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    assert.match(body.messages[0].content, /assistantEstimate/)
    if (mode === 'salo') {
      return completion(body.model, {
        mealType: 'dinner',
        needsClarification: false,
        confidence: 0.9,
        items: [
          {
            name: 'Сало жареное',
            grams: 60,
            confidence: 0.88,
            assistantEstimate: { kcalPer100: 640, proteinPer100: 14, fatPer100: 65, carbsPer100: 0, fiberPer100: 0 },
          },
        ],
      })
    }
    if (mode === 'potato-drop-salo') {
      return completion(body.model, {
        mealType: 'dinner',
        needsClarification: false,
        confidence: 0.9,
        items: [{ name: 'Картофель жареный', grams: 200, confidence: 0.9 }],
      })
    }
    return completion(body.model, {
      mealType: 'dinner',
      needsClarification: false,
      confidence: 0.9,
      items: [
        {
          name: 'Картофель жареный на сале',
          grams: 220,
          confidence: 0.88,
          assistantEstimate: { kcalPer100: 245, proteinPer100: 3.1, fatPer100: 15.2, carbsPer100: 23.4, fiberPer100: 1.8 },
        },
      ],
    })
  }

  try {
    const saloAi = await request('POST', '/api/ai/analyze-food', { text: 'сало жареное' }, { cookie: userCookie })
    assert.equal(saloAi.status, 200)
    assert.equal(saloAi.result.needsClarification, false)
    assert.equal(saloAi.result.items.length, 1)
    assert.equal(saloAi.result.items[0].name, 'Сало жареное')
    assert.equal(saloAi.result.items[0].estimateSource, 'assistant')
    assert.equal(saloAi.result.items[0].kcal, 384)
    assert.equal(canAutoLogFood(saloAi.result, undefined, 0.7), false)
    assert.equal((await request('GET', '/api/foods/search?q=' + encodeURIComponent('Сало жареное'), undefined, { cookie: userCookie })).result.items.some((f) => f.name === 'Сало жареное'), false)

    mode = 'potato-drop-salo'
    const droppedSalo = await request('POST', '/api/ai/analyze-food', { text: 'картофель жареный на сале' }, { cookie: userCookie })
    assert.equal(droppedSalo.status, 200)
    assert.equal(droppedSalo.result.items.length, 0)
    assert.equal(droppedSalo.result.needsClarification, true)

    mode = 'potato-salo-estimate'
    const potatoSaloAi = await request('POST', '/api/ai/analyze-food', { text: 'картофель жареный на сале' }, { cookie: userCookie })
    assert.equal(potatoSaloAi.status, 200)
    assert.equal(potatoSaloAi.result.needsClarification, false)
    assert.equal(potatoSaloAi.result.items.length, 1)
    assert.equal(potatoSaloAi.result.items[0].estimateSource, 'assistant')
    assert.equal(potatoSaloAi.result.items[0].kcal, 539)
    assert.equal(canAutoLogFood(potatoSaloAi.result, undefined, 0.7), false)

    // Уточнение к уже выбранному составу (овсянка + добавка масла) передаёт актуальный список и сохраняет кашу
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body)
      assert.match(body.messages[0].content, /Текущий актуальный состав.*Овсянка.*250 г/i)
      return completion(body.model, {
        mealType: 'breakfast',
        needsClarification: false,
        confidence: 0.92,
        items: [
          { name: 'Овсянка (каша овсяная на воде)', grams: 250, confidence: 0.92 },
          { name: 'Масло сливочное', grams: 10, confidence: 0.92 },
        ],
      })
    }
    const clarifyOatmeal = await request('POST', '/api/ai/analyze-food', {
      text: 'плюс масло сливочное 10 г',
      currentItems: [{ name: 'Овсянка (каша овсяная на воде)', grams: 250 }],
      history: [
        { role: 'user', text: 'каша овсяная без масла' },
        { role: 'assistant', text: 'Овсянка (каша овсяная на воде), 250 г' },
      ],
    }, { cookie: userCookie })
    assert.equal(clarifyOatmeal.status, 200)
    assert.equal(clarifyOatmeal.result.needsClarification, false)
    assert.equal(clarifyOatmeal.result.items.length, 2)
    assert.match(clarifyOatmeal.result.items[0].name, /Овсян/i)
    assert.match(clarifyOatmeal.result.items[1].name, /Масло/)
  } finally {
    globalThis.fetch = providerFetch
  }
})

test('Диктовка сохраняет количества у нужных продуктов и находит разговорные формы в каталоге', async () => {
  const dinnerPhrases = [
    'на ужин был жареная мясо Два кусочка хлеба и сладкий чай с тремя ложками сахара',
    'у меня сегодня был ужин жареное мясо два кусочка хлеба сладкий чай с 3 ложками сахара',
  ]
  for (const text of dinnerPhrases) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.mealType, 'dinner', text)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.equal(result.items.length, 4)
    const [meat, bread, tea, sugar] = result.items
    assert.deepEqual([meat.foodId, meat.grams], ['meat-generic-fried', 150])
    assert.match(bread.name, /^Хлеб/i)
    assert.match(bread.portionNote, /^2 кусочка/)
    assert.deepEqual([tea.foodId, tea.name, tea.grams], ['drink-tea', 'Чай чёрный без сахара', 250])
    assert.deepEqual([sugar.foodId, sugar.grams], ['des-sugar', 15])
  }

  const cases = [
    ['я съел два жареных яйца', 'dish-fried-eggs', 125],
    ['пожарил два яйца', 'dish-fried-eggs', 125],
    ['наелся яйца жареные два', 'dish-fried-eggs', 125],
    ['два яйца всмятку', 'dairy-egg-boiled', 110],
    ['съел два варёных яйца', 'dairy-egg-boiled', 110],
    ['жарено два кусочка мяса', 'meat-generic-fried', 80],
  ]
  for (const [text, foodId, grams] of cases) {
    const result = analyzeTextLocally(text, BUILTIN_FOODS)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.deepEqual(result.items.map((item) => [item.foodId, item.grams]), [[foodId, grams]], text)
  }
  const dumplings = await request('POST', '/api/foods/match-text', { text: 'На обед я ел пельмени жареные.' }, { cookie: userCookie })
  assert.equal(dumplings.status, 200)
  assert.equal(dumplings.result.mealType, 'lunch')
  assert.equal(dumplings.result.allSegmentsMatched, true)
  assert.deepEqual(dumplings.result.items.map(({ foodId, grams }) => [foodId, grams]), [['dish-pelmeni-fried', 220]])
  const chickenWithEggs = await request('POST', '/api/foods/match-text', {
    text: 'Курица жареная с двумя жареными яйцами.',
  }, { cookie: userCookie })
  assert.equal(chickenWithEggs.status, 200)
  assert.equal(chickenWithEggs.result.allSegmentsMatched, true)
  assert.deepEqual(chickenWithEggs.result.items.map(({ foodId }) => foodId), ['meat-chicken-breast-fried', 'dish-fried-eggs'])
  assert.match(chickenWithEggs.result.items[1].portionNote, /из 2 яиц/)
  for (const [text, note, grams] of [
    ['два яйца жареных кусочек хлеба и борщ', /^1 кусочек/, 30],
    ['два яйца жареных, кусок хлеба 40 г и борщ', /^1 кусок/, 40],
    ['два яйца жареных ломтик хлеба и борщ', /^1 ломтик/, 30],
    ['два яйца жареных два кусочка хлеба и борщ', /^2 кусочка/, 60],
  ]) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.deepEqual(result.unresolvedItems, [], text)
    assert.equal(result.items.length, 3, text)
    const [eggs, bread, soup] = result.items
    assert.deepEqual([eggs.foodId, eggs.grams], ['dish-fried-eggs', 125], text)
    assert.match(bread.name, /^Хлеб/i)
    assert.match(bread.portionNote, note)
    assert.equal(bread.grams, grams, text)
    assert.equal(soup.foodId, 'soup-borsch', text)
  }
  assert.deepEqual(analyzeTextLocally('кусочек', BUILTIN_FOODS).items, [])

  const breadWithButter = analyzeTextLocally('два кусочка хлеба с маслом', BUILTIN_FOODS)
  assert.ok(breadWithButter.items.some((item) => item.foodId === 'dairy-butter'))
  const plainBread = analyzeTextLocally('два кусочка хлеба без масла', BUILTIN_FOODS)
  assert.equal(plainBread.allSegmentsMatched, true)
  assert.equal(plainBread.items.length, 1)
  assert.match(plainBread.items[0].portionNote, /^2 кусочка/)
  assert.notEqual(plainBread.items[0].foodId, 'bread-white-toast')

  const greenTea = analyzeTextLocally('сладкий зелёный чай с тремя ложечками сахара', BUILTIN_FOODS)
  assert.deepEqual(greenTea.items.map(({ name, grams }) => [name, grams]), [
    ['Чай зелёный без сахара', 250], ['Сахар-песок', 15],
  ])
  for (const text of ['сладкий чай с двумя ложечками', 'сладкий чай тремя ложечками']) {
    const result = analyzeTextLocally(text, BUILTIN_FOODS)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.deepEqual(result.items.map(({ foodId, grams }) => [foodId, grams]), [
      ['drink-tea', 250], ['des-sugar', text.includes('двумя') ? 10 : 15],
    ])
  }
  const honeyTea = analyzeTextLocally('сладкий чай с двумя ложечками мёда', BUILTIN_FOODS)
  assert.deepEqual(honeyTea.items.map(({ foodId, grams }) => [foodId, grams]), [['drink-tea', 250], ['des-honey', 20]])

  for (const [text, expectedCreamGrams] of [
    ['борщ с 2 ложками сметаны', 50],
    ['борщ с двумя ложками сметаны', 50],
    ['борщ со сметаной 2 ложки', 50],
    ['борщ с ложкой сметаны', 25],
    ['борщ с 2 ч. ложками сметаны', 10],
  ] ) {
    const borschtResult = analyzeTextLocally(text, BUILTIN_FOODS)
    assert.equal(borschtResult.allSegmentsMatched, true, text)
    assert.deepEqual(
      borschtResult.items.map(({ foodId, grams }) => [foodId, grams]),
      [['soup-borsch', 350], ['dairy-sour-cream-15', expectedCreamGrams]],
      text,
    )
    assert.equal(borschtResult.items[0].name, 'Борщ классический', text)
  }
})

test('Разговорные фразы, время приёма пищи и диктовка без запятых сразу находят базовые блюда в полной базе', async () => {
  const queries = [
    'на утро на завтрак каша овсяная, чай без сахара, печенье',
    'на утро там я съел каша овсяная и выпил чай без сахара и печенье',
    'на утро на завтрак каша овсяная чай без сахара печенье',
    'на утро на завтра каша овсяная в Чай без сахара, печенье',
  ]
  for (const text of queries) {
    const { status, result } = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(status, 200)
    assert.equal(result.mealType, 'breakfast', text)
    assert.equal(result.allSegmentsMatched, true, text)
    assert.equal(result.needsClarification, false, text)
    assert.equal(result.items.length, 3, text)
    assert.equal(result.items[0].foodId, 'grain-oatmeal-milk', text)
    assert.equal(result.items[0].grams, 250, text)
    assert.equal(result.items[1].foodId, 'drink-tea', text)
    assert.equal(result.items[1].grams, 250, text)
    assert.match(result.items[2].name, /^Печенье$/i, text)
  }

  const plainOatmeal = await request('POST', '/api/foods/match-text', { text: 'каша овсяная' }, { cookie: userCookie })
  assert.equal(plainOatmeal.status, 200)
  assert.equal(plainOatmeal.result.allSegmentsMatched, true)
  assert.equal(plainOatmeal.result.items[0].foodId, 'grain-oatmeal-milk')
  assert.equal(plainOatmeal.result.items[0].grams, 250)
  assert.ok(plainOatmeal.result.items[0].alternatives?.some((alt) => alt.foodId === 'grain-oatmeal-water'))

  const waterOatmeal = await request('POST', '/api/foods/match-text', { text: 'каша овсяная на воде' }, { cookie: userCookie })
  assert.equal(waterOatmeal.status, 200)
  assert.equal(waterOatmeal.result.items[0].foodId, 'grain-oatmeal-water')
  assert.equal(waterOatmeal.result.items[0].grams, 250)

  const eggs = await request('POST', '/api/foods/match-text', { text: 'на утро я съел три яйца на завтрак' }, { cookie: userCookie })
  assert.equal(eggs.status, 200)
  assert.equal(eggs.result.mealType, 'breakfast')
  assert.equal(eggs.result.allSegmentsMatched, true)
  assert.deepEqual([eggs.result.items[0].foodId, eggs.result.items[0].grams], ['dairy-egg-boiled', 165])

  const unsepWithWeights = await request('POST', '/api/foods/match-text', {
    text: 'утром гречка 200 г куриная грудка гриль 150 г огурец 120 г',
  }, { cookie: userCookie })
  assert.equal(unsepWithWeights.status, 200)
  assert.equal(unsepWithWeights.result.mealType, 'breakfast')
  assert.equal(unsepWithWeights.result.allSegmentsMatched, true)
  assert.deepEqual(
    unsepWithWeights.result.items.map((it) => [it.foodId, it.grams]),
    [['grain-buckwheat', 200], ['meat-chicken-breast-grill', 150], ['veg-cucumber', 120]],
  )

  const sweetTeaBreakfast = await request('POST', '/api/foods/match-text', {
    text: 'на утро перловая каша чай сладкий',
  }, { cookie: userCookie })
  assert.equal(sweetTeaBreakfast.status, 200)
  assert.equal(sweetTeaBreakfast.result.mealType, 'breakfast')
  assert.equal(sweetTeaBreakfast.result.allSegmentsMatched, true)
  assert.deepEqual(
    sweetTeaBreakfast.result.items.map((it) => [it.foodId, it.grams]),
    [['grain-pearl-barley', 200], ['drink-tea', 250], ['des-sugar', 10]],
  )

  const mixedWithToast = await request('POST', '/api/foods/match-text', {
    text: 'на утро перловая каша чай сладкий и два жареных кусочка хлеба',
  }, { cookie: userCookie })
  assert.equal(mixedWithToast.status, 200)
  assert.equal(mixedWithToast.result.mealType, 'breakfast')
  assert.equal(mixedWithToast.result.allSegmentsMatched, true)
  assert.deepEqual(
    mixedWithToast.result.items.map((it) => [it.foodId, it.grams]),
    [['grain-pearl-barley', 200], ['drink-tea', 250], ['des-sugar', 10], ['bread-white-toast', 44]],
  )
  assert.match(mixedWithToast.result.items[3].portionNote, /2 кусочка.*22 г.*44 г/)

  const teaThreeSpoons = await request('POST', '/api/foods/match-text', {
    text: 'чай черный с сахаром 3 ложечки',
  }, { cookie: userCookie })
  assert.equal(teaThreeSpoons.status, 200)
  assert.equal(teaThreeSpoons.result.allSegmentsMatched, true)
  assert.deepEqual(
    teaThreeSpoons.result.items.map((it) => [it.foodId, it.grams]),
    [['drink-tea', 250], ['des-sugar', 15]],
  )
  assert.match(teaThreeSpoons.result.items[1].portionNote, /3 ч\. ложки по 5 г/)

  const teaVerbAdd = await request('POST', '/api/foods/match-text', {
    text: 'в чай добавил 3 ложки сахара',
  }, { cookie: userCookie })
  assert.equal(teaVerbAdd.status, 200)
  assert.equal(teaVerbAdd.result.allSegmentsMatched, true)
  assert.deepEqual(
    teaVerbAdd.result.items.map((it) => [it.foodId, it.grams]),
    [['drink-tea', 250], ['des-sugar', 15]],
  )
  assert.match(teaVerbAdd.result.items[1].portionNote, /3 ч\. ложки по 5 г/)

  for (const text of ['чай с 2 столовыми ложками сахара', 'чай с 2 ст. л. сахара']) {
    const result = await request('POST', '/api/foods/match-text', { text }, { cookie: userCookie })
    assert.equal(result.status, 200)
    assert.equal(result.result.allSegmentsMatched, true)
    assert.deepEqual(result.result.items.map(({ foodId, grams }) => [foodId, grams]), [['drink-tea', 250], ['des-sugar', 30]])
    assert.match(result.result.items[1].portionNote, /2 ст\. ложки по 15 г/)
  }

  const dinnerCombo = await request('POST', '/api/foods/match-text', {
    text: 'а на ужин яичница четыре яйца холодец 100 г чай сладкий с тремя ложками сахара и Печенька печенье',
  }, { cookie: userCookie })
  assert.equal(dinnerCombo.status, 200)
  assert.equal(dinnerCombo.result.mealType, 'dinner')
  assert.equal(dinnerCombo.result.allSegmentsMatched, true)
  assert.deepEqual(
    dinnerCombo.result.items.slice(0, 4).map((it) => [it.foodId, it.grams]),
    [
      ['dish-fried-eggs', 250],
      ['dish-kholodets-pork-beef', 100],
      ['drink-tea', 250],
      ['des-sugar', 15],
    ],
  )
  assert.match(dinnerCombo.result.items[4].name, /Печенье/i)
  assert.match(dinnerCombo.result.items[0].portionNote, /Порция из 4 яиц/)
  assert.match(dinnerCombo.result.items[3].portionNote, /3 ч\. ложки по 5 г/)

  const piecesCheck = await request('POST', '/api/foods/match-text', {
    text: '3 кусочка колбасы и 2 кусочка хлеба',
  }, { cookie: userCookie })
  assert.equal(piecesCheck.status, 200)
  assert.equal(piecesCheck.result.allSegmentsMatched, true)
  assert.match(piecesCheck.result.items[0].portionNote, /3 кусочка/)
  assert.match(piecesCheck.result.items[1].portionNote, /2 кусочка/)
  const doctorSausage = BUILTIN_FOODS.find(({ id }) => id === 'deli-doctor')
  const sausagePortion = analyzeTextLocally('3 кусочка колбасы', [doctorSausage]).items[0]
  assert.equal(sausagePortion.grams, 75)

  const eggsTomatoToast = 'три яйца, помидор и два кусочка жареного хлеба'
  const exactMeal = await request('POST', '/api/foods/match-text', { text: eggsTomatoToast }, { cookie: userCookie })
  assert.equal(exactMeal.status, 200)
  assert.equal(exactMeal.result.allSegmentsMatched, true)
  assert.deepEqual(exactMeal.result.items.map(({ foodId, grams }) => [foodId, grams]), [
    ['dairy-egg-boiled', 165], ['veg-tomato', 140], ['bread-white-toast', 44],
  ])
  assert.match(exactMeal.result.items[0].portionNote, /3 яйца.*55 г.*165 г/)
  assert.match(exactMeal.result.items[1].portionNote, /1 помидор.*140 г/)
  assert.match(exactMeal.result.items[2].portionNote, /2 кусочка.*22 г.*44 г/)
  assert.equal(exactMeal.result.items[2].kcalPer100, 290)
  assert.equal(exactMeal.result.items[2].kcal, 128)

  const measuredToast = analyzeTextLocally('два кусочка хлеба в тостере 60 г', BUILTIN_FOODS).items[0]
  assert.equal(measuredToast.foodId, 'bread-white-toast')
  assert.equal(measuredToast.grams, 60)
  assert.match(measuredToast.portionNote, /2 кусочка.*30 г.*60 г/)
  const toastWithOil = analyzeTextLocally('хлеб жареный на масле', BUILTIN_FOODS)
  assert.ok(toastWithOil.items.every(({ foodId }) => foodId !== 'bread-white-toast'))

  const sugar = BUILTIN_FOODS.find(({ id }) => id === 'des-sugar')
  const initialDrafts = dinnerCombo.result.items.map((item) => item.foodId === sugar.id ? { ...item, grams: 10 } : item)
  const teaClarified = updateTeaSugarFromText('в чай добавил 3 ложки сахара', initialDrafts, sugar)
  assert.equal(teaClarified.length, initialDrafts.length)
  for (const [index, item] of initialDrafts.entries()) {
    if (item.foodId !== sugar.id) assert.equal(teaClarified[index], item)
  }
  assert.equal(teaClarified[3].grams, 15)
  assert.match(teaClarified[3].portionNote, /3 ч\. ложки по 5 г/)
  assert.equal(updateTeaSugarFromText('в чай добавил ещё 3 ложки сахара', initialDrafts, sugar)[3].grams, 25)
  const draftsWithoutSugar = initialDrafts.filter((item) => item.foodId !== sugar.id)
  assert.equal(updateTeaSugarFromText('в чай добавил 3 ложки сахара', draftsWithoutSugar, sugar)[3].grams, 15)
  assert.equal(updateTeaSugarFromText('в чай добавил 3 ложки сахара и 20 г масла', initialDrafts, sugar), undefined)

  const providerFetch = globalThis.fetch
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
    const lastUser = String(body.messages.at(-1)?.content || '')
    if (lastUser.includes(eggsTomatoToast)) {
      return completion(body.model, {
        mealType: 'snack', needsClarification: false, confidence: 0.94,
        items: [
          { name: 'Яйцо куриное варёное', grams: 120, confidence: 0.94 },
          { name: 'Помидор свежий', grams: 100, confidence: 0.94 },
          { name: 'Хлеб жареный', grams: 60, confidence: 0.94 },
        ],
      })
    }
    if (lastUser.includes('кусочка колбасы')) {
      return completion(body.model, {
        mealType: 'snack', needsClarification: false, confidence: 0.94,
        items: [
          { name: 'Колбаса Докторская варёная', grams: 45, confidence: 0.94 },
          { name: 'Хлеб', grams: 50, confidence: 0.94 },
          { name: 'Яичница-глазунья', grams: 200, confidence: 0.94 },
        ],
      })
    }
    if (lastUser.includes('добавил 3 ложки') || lastUser.includes('уточняю, сахара 15 г')) {
      return completion(body.model, {
        mealType: 'dinner',
        needsClarification: false,
        confidence: 0.94,
        items: [
          { name: 'Чай чёрный / зелёный без сахара', grams: 250, confidence: 0.94 },
          { name: 'Сахар-песок', grams: 15, confidence: 0.94 },
        ],
      })
    }
    if (lastUser.includes('сладкий с сахаром')) {
      return completion(body.model, {
        mealType: 'dinner',
        needsClarification: false,
        confidence: 0.92,
        items: [
          { name: 'Чай сладкий с сахаром (3 ложки)', grams: 215, confidence: 0.92, assistantEstimate: { kcalPer100: 28, proteinPer100: 0, fatPer100: 0, carbsPer100: 7 } },
        ],
      })
    }
    return completion(body.model, {
      mealType: 'breakfast',
      needsClarification: false,
      confidence: 0.9,
      items: [
        { name: 'Перловка отварная', grams: 200, confidence: 0.92 },
        { name: 'Чай чёрный с сахаром', grams: 220, confidence: 0.9, assistantEstimate: { kcalPer100: 12, proteinPer100: 0, fatPer100: 0, carbsPer100: 3 } },
      ],
    })
  }
  try {
    const aiGroundedTea = await request('POST', '/api/ai/analyze-food', {
      text: 'на утро перловка и чай черный с сахаром',
    }, { cookie: userCookie })
    assert.equal(aiGroundedTea.status, 200)
    assert.equal(aiGroundedTea.result.needsClarification, false)
    assert.deepEqual(
      aiGroundedTea.result.items.map((it) => [it.foodId, it.grams, Boolean(it.groundedFromCatalog)]),
      [['grain-pearl-barley', 200, true], ['drink-tea', 220, true], ['des-sugar', 10, true]],
    )
    assert.ok(aiGroundedTea.result.items.every((it) => !it.estimateSource))

    const aiSugarClarify = await request('POST', '/api/ai/analyze-food', {
      text: 'в чай добавил 3 ложки сахара',
      currentItems: [
        { name: 'Чай чёрный / зелёный без сахара', grams: 250 },
        { name: 'Сахар-песок', grams: 10 },
      ],
    }, { cookie: userCookie })
    assert.equal(aiSugarClarify.status, 200)
    assert.equal(aiSugarClarify.result.items[1].foodId, 'des-sugar')
    assert.equal(aiSugarClarify.result.items[1].grams, 15)
    assert.match(aiSugarClarify.result.items[1].portionNote, /3 ч\. ложки по 5 г/)

    const aiSugarGrams = await request('POST', '/api/ai/analyze-food', {
      text: 'уточняю, сахара 15 г',
      currentItems: [{ name: 'Чай чёрный / зелёный без сахара', grams: 250 }],
    }, { cookie: userCookie })
    assert.equal(aiSugarGrams.status, 200)
    assert.equal(aiSugarGrams.result.items[1].grams, 15)
    assert.equal(aiSugarGrams.result.items[1].portionNote, '15 г из текста')

    const aiCountedPortions = await request('POST', '/api/ai/analyze-food', {
      text: '3 кусочка колбасы и 2 кусочка хлеба, яичница из 4 яиц',
    }, { cookie: userCookie })
    assert.equal(aiCountedPortions.status, 200)
    assert.match(aiCountedPortions.result.items[0].portionNote, /3 кусочка.*25 г.*75 г/)
    assert.match(aiCountedPortions.result.items[1].portionNote, /2 кусочка.*50 г/)
    assert.match(aiCountedPortions.result.items[2].portionNote, /4 яиц.*63 г \/ яйцо.*250 г/)

    const aiExactMeal = await request('POST', '/api/ai/analyze-food', { text: eggsTomatoToast }, { cookie: userCookie })
    assert.equal(aiExactMeal.status, 200)
    assert.deepEqual(aiExactMeal.result.items.map(({ foodId, grams, portionNote }) => [foodId, grams, portionNote]), [
      ['dairy-egg-boiled', 165, '3 яйца (≈ 55 г / яйцо, итого 165 г)'],
      ['veg-tomato', 140, '1 помидор (≈ 140 г)'],
      ['bread-white-toast', 44, '2 кусочка (≈ 22 г / кусочек, итого 44 г)'],
    ])

    const aiSweetTeaSplit = await request('POST', '/api/ai/analyze-food', {
      text: 'чай сладкий с сахаром 3 ложки',
      currentItems: [{ name: 'Холодец домашний свино-говяжий', grams: 100 }],
    }, { cookie: userCookie })
    assert.equal(aiSweetTeaSplit.status, 200)
    assert.deepEqual(
      aiSweetTeaSplit.result.items.map((it) => [it.foodId, it.grams, Boolean(it.groundedFromCatalog)]),
      [['drink-tea', 215, true], ['des-sugar', 15, true]],
    )
    assert.ok(aiSweetTeaSplit.result.items.every((it) => !it.estimateSource))
    assert.match(aiSweetTeaSplit.result.items[1].portionNote, /3 ч\. ложки по 5 г/)
  } finally {
    globalThis.fetch = providerFetch
  }
})

test('Очередь к ассистенту ограничивает параллельные запросы, спокойно сообщает о сбое и доводит фоновую задачу до результата', async () => {
  const providerFetch = globalThis.fetch
  let inFlight = 0
  let maxInFlight = 0

  setAiQueueConcurrencyForTest(2)
  globalThis.fetch = async (url, init) => {
    const targetUrl = String(url)
    if (!targetUrl.includes('/chat/completions')) {
      return providerFetch(url, init)
    }
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise((resolve) => setTimeout(resolve, 45))
      const payload = JSON.parse(String(init?.body || '{}'))
      const userContent = JSON.stringify(payload.messages || [])
      const dishMatch = userContent.match(/Блюдо очереди (\d+)/)
      const dishName = dishMatch ? `Авторский салат №${dishMatch[1]}` : 'Домашний омлет по фото'
      return completion(payload.model, {
        mealType: 'lunch',
        needsClarification: false,
        confidence: 0.88,
        items: [
          {
            name: dishName,
            grams: 200,
            confidence: 0.88,
            assistantEstimate: { kcalPer100: 140, proteinPer100: 10, fatPer100: 7, carbsPer100: 9 },
          },
        ],
      })
    } finally {
      inFlight--
    }
  }

  try {
    const queuedResults = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        request('POST', '/api/ai/analyze-food', { text: `Блюдо очереди ${n}` }, { cookie: userCookie })),
    )
    assert.equal(queuedResults.every((r) => r.status === 200), true)
    assert.ok(maxInFlight <= 2, `Ожидалось не больше 2 одновременных запросов к ИИ, получено ${maxInFlight}`)
    assert.equal(maxInFlight, 2)

    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('/chat/completions')) return providerFetch(url, init)
      return Response.json({ error: { message: 'Too many requests' } }, { status: 429 })
    }
    const quietFail = await request('POST', '/api/ai/analyze-food', { text: 'Неизвестный деликатес 429' }, { cookie: userCookie })
    assert.equal(quietFail.status, 429)
    assert.equal(quietFail.result.error, 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.')
    assert.doesNotMatch(quietFail.result.error, /перегружен|ключ|сервер/i)

    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('/chat/completions')) return providerFetch(url, init)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const payload = JSON.parse(String(init?.body || '{}'))
      return completion(payload.model, {
        mealType: 'dinner',
        needsClarification: false,
        confidence: 0.9,
        items: [
          {
            name: 'Фоновая запеканка',
            grams: 220,
            confidence: 0.9,
            assistantEstimate: { kcalPer100: 165, proteinPer100: 12, fatPer100: 8, carbsPer100: 11 },
          },
        ],
      })
    }

    const sampleImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
    const started = await request(
      'POST',
      '/api/ai/analyze-food-jobs',
      { mode: 'camera', imageBase64: sampleImage, text: 'моя запеканка' },
      { cookie: userCookie },
    )
    assert.equal(started.status, 202)
    assert.ok(started.result.job?.id)
    assert.ok(['queued', 'processing'].includes(started.result.job.status))

    let latestJob = started.result.job
    for (let attempt = 0; attempt < 25 && (latestJob.status === 'queued' || latestJob.status === 'processing'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const poll = await request('GET', '/api/ai/analyze-food-jobs/latest', undefined, { cookie: userCookie })
      assert.equal(poll.status, 200)
      latestJob = poll.result.job
    }
    assert.equal(latestJob.status, 'completed')
    assert.equal(latestJob.imageBase64, sampleImage)
    assert.equal(latestJob.queryText, 'моя запеканка')
    assert.equal(latestJob.result.items[0].name, 'Фоновая запеканка')

    const removed = await request('DELETE', `/api/ai/analyze-food-jobs/${latestJob.id}`, undefined, { cookie: userCookie })
    assert.equal(removed.status, 200)
    const afterDelete = await request('GET', '/api/ai/analyze-food-jobs/latest', undefined, { cookie: userCookie })
    assert.equal(afterDelete.status, 200)
    assert.equal(afterDelete.result.job, null)

    globalThis.fetch = async (url, init) => {
      if (!String(url).includes('/chat/completions')) return providerFetch(url, init)
      const payload = JSON.parse(String(init?.body || '{}'))
      const userParts = payload.messages?.find((m) => m.role === 'user')?.content || []
      const audioPart = Array.isArray(userParts) ? userParts.find((p) => p.type === 'input_audio') : null
      assert.equal(audioPart?.input_audio?.format, 'wav')
      assert.ok(audioPart?.input_audio?.data)
      return Response.json({
        model: payload.model,
        choices: [{ message: { content: 'на обед борщ 300 г и два кусочка хлеба' } }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })
    }
    const transcribed = await request(
      'POST',
      '/api/ai/transcribe',
      { audioBase64: Buffer.from('RIFFtestwavdata').toString('base64'), format: 'wav' },
      { cookie: userCookie },
    )
    assert.equal(transcribed.status, 200)
    assert.equal(transcribed.result.text, 'на обед борщ 300 г и два кусочка хлеба')
  } finally {
    setAiQueueConcurrencyForTest(null)
    globalThis.fetch = providerFetch
  }
})
