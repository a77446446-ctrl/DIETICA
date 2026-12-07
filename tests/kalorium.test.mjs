import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { evaluateFoodAgainstHealth, filterMealIdeas, parseLabTable, resolveHealthProfile } from '../src/lib/healthLabs.ts'
import { BUILTIN_FOODS } from '../src/data/foods.ts'
import {
  analyzeTextLocally,
  buildDayReview,
  buildLocalRecommendations,
  calculateDailyTargets,
  canAutoLogFood,
  summarizeEntries,
} from '../src/lib/nutrition.ts'
import { createMockPgPool } from './helpers/mock-pg.mjs'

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
  assert.equal((await request('GET', '/api/state', undefined, { cookie: bobCookie })).result.profile.name, 'Боб')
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

  const split = analyzeTextLocally('гречневая каша на молоке 250 г', BUILTIN_FOODS)
  assert.equal(split.allSegmentsMatched, true)
  assert.equal(split.items.length, 2)
  assert.ok(split.items.every((item) => item.portionNeedsReview && item.portionNote.includes('250 г')))
  assert.equal(canAutoLogFood(split, undefined, 0.72), false)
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

test('Серверный каталог ищет среди тысяч товаров с сетями и пополняется по штрихкоду', async () => {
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
  assert.equal(contrib.result.added, true)

  const cachedBarcode = await request('GET', '/api/barcode/4609998887776', undefined, { cookie: userCookie })
  assert.equal(cachedBarcode.status, 200)
  assert.equal(cachedBarcode.result.product.fromCatalog, true)
  assert.deepEqual(cachedBarcode.result.product.stores, ['Пятёрочка', 'Магнит'])

  const matched = await request('POST', '/api/foods/match-text', { text: 'Творог 5% Тестовый 180 г' }, { cookie: userCookie })
  assert.equal(matched.status, 200)
  assert.equal(matched.result.allSegmentsMatched, true)
  assert.equal(matched.result.items[0].grams, 180)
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

  const mixedWithUnknownBread = await request('POST', '/api/foods/match-text', {
    text: 'на утро перловая каша чай сладкий и два жареных кусочка хлеба',
  }, { cookie: userCookie })
  assert.equal(mixedWithUnknownBread.status, 200)
  assert.equal(mixedWithUnknownBread.result.mealType, 'breakfast')
  assert.equal(mixedWithUnknownBread.result.allSegmentsMatched, false)
  assert.deepEqual(
    mixedWithUnknownBread.result.items.map((it) => [it.foodId, it.grams]),
    [['grain-pearl-barley', 200], ['drink-tea', 250], ['des-sugar', 10]],
  )
  assert.deepEqual(mixedWithUnknownBread.result.unresolvedItems, [{ name: 'два жареных кусочка хлеба', reason: 'catalog' }])

  const teaThreeSpoons = await request('POST', '/api/foods/match-text', {
    text: 'чай черный с сахаром 3 ложечки',
  }, { cookie: userCookie })
  assert.equal(teaThreeSpoons.status, 200)
  assert.equal(teaThreeSpoons.result.allSegmentsMatched, true)
  assert.deepEqual(
    teaThreeSpoons.result.items.map((it) => [it.foodId, it.grams]),
    [['drink-tea', 250], ['des-sugar', 15]],
  )

  const providerFetch = globalThis.fetch
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body)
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
  } finally {
    globalThis.fetch = providerFetch
  }
})
