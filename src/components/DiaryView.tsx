import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { ActivityDayLog, DailyTargets, DiaryEntry, MealType, UserProfile } from '@/types'
import {
  DEFAULT_MEAL_SCHEDULE,
  MEAL_LABELS,
  buildLocalRecommendations,
  guessMealBySchedule,
  shiftIsoDate,
  summarizeEntries,
} from '@/lib/nutrition'
import { FoodArt } from './FoodArt'
import { evaluateFoodAgainstHealth } from '@/lib/healthLabs'
import { LabAdvice, LabNutritionFocus } from './LabAdvice'
import { KaloriumDropIcon, KaloriumIcon, KaloriumScaleIcon } from './KaloriumIcons'
import { WeightSparkChart } from './WeightSparkChart'

interface DiaryViewProps {
  selectedDate: string
  diary: DiaryEntry[]
  profile: UserProfile
  targets: DailyTargets
  waterMl: number
  stepsData: ActivityDayLog
  stepsByDate?: Record<string, ActivityDayLog>
  weightHistory?: { date: string; weightKg: number; time?: string }[]
  onOpenAiModal: (mode: 'camera' | 'voice' | 'barcode', mealHint?: MealType) => void
  onOpenTextInput?: () => void
  onOpenDatabaseForMeal: (meal: MealType) => void
  onAddDiaryItems?: (
    items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>,
  ) => Promise<DiaryEntry[]>
  onUpdateEntry: (id: string, patch: Partial<DiaryEntry>) => Promise<void>
  onDeleteEntry: (id: string) => Promise<void>
  onCopyMealFromYesterday: (meal: MealType) => Promise<void>
  onSetWater: (ml: number) => Promise<void>
  onSetSteps: (steps: number, extra?: { runKm?: number; workoutMin?: number }) => Promise<void>
  onAddWeight: (weightKg: number) => Promise<void>
  onGoToProgress: () => void
  onGoToSettings?: () => void
  onNotify?: (msg: string) => void
}

const MEAL_ORDER: { key: MealType; dotColor: string }[] = [
  { key: 'breakfast', dotColor: 'var(--accent-1)' },
  { key: 'lunch', dotColor: '#38BDF8' },
  { key: 'dinner', dotColor: '#A78BFA' },
  { key: 'snack', dotColor: '#FB923C' },
]

const SOURCE_LABELS: Record<DiaryEntry['source'], string> = {
  camera: 'Фото',
  voice: 'Голос',
  text: 'Текст',
  database: 'База',
  barcode: 'Штрихкод',
  recipe: 'Рецепт',
}

const CHRONO_TICKS = Array.from({ length: 48 }, (_, i) => {
  const rad = ((i * 360) / 48 * Math.PI) / 180
  const r1 = i % 4 === 0 ? 94 : 97
  const r2 = 101
  return {
    i,
    x1: 105 + r1 * Math.cos(rad),
    y1: 105 + r1 * Math.sin(rad),
    x2: 105 + r2 * Math.cos(rad),
    y2: 105 + r2 * Math.sin(rad),
  }
})

export const DiaryView: React.FC<DiaryViewProps> = ({
  selectedDate,
  diary,
  profile,
  targets,
  waterMl,
  stepsData,
  stepsByDate = {},
  weightHistory = [],
  onOpenAiModal,
  onOpenTextInput,
  onOpenDatabaseForMeal,
  onAddDiaryItems,
  onUpdateEntry,
  onDeleteEntry,
  onCopyMealFromYesterday,
  onSetWater,
  onSetSteps,
  onAddWeight,
  onGoToProgress,
  onGoToSettings,
  onNotify,
}) => {
  const [editingEntry, setEditingEntry] = useState<DiaryEntry | null>(null)
  const [editGrams, setEditGrams] = useState('')
  const [editMeal, setEditMeal] = useState<MealType>('lunch')
  const [collapsedMeals, setCollapsedMeals] = useState<Partial<Record<MealType, boolean>>>({})
  const [addingToMeal, setAddingToMeal] = useState<MealType | null>(null)

  const [stepsInput, setStepsInput] = useState('')
  const [activityPanel, setActivityPanel] = useState<'steps' | 'run' | 'workout' | null>(null)
  const [runInput, setRunInput] = useState('')
  const [workoutInput, setWorkoutInput] = useState('')
  const [stepsFlash, setStepsFlash] = useState(false)
  const stepsFlashTimerRef = useRef<number | null>(null)

  const [weightInput, setWeightInput] = useState('')
  const [showWeightEdit, setShowWeightEdit] = useState(false)

  const [waterSplashing, setWaterSplashing] = useState(false)
  const splashTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (splashTimerRef.current) window.clearTimeout(splashTimerRef.current)
      if (stepsFlashTimerRef.current) window.clearTimeout(stepsFlashTimerRef.current)
    }
  }, [])

  const triggerWaterSplash = async (nextMl: number) => {
    setWaterSplashing(false)
    window.requestAnimationFrame(() => {
      setWaterSplashing(true)
    })
    if (splashTimerRef.current) window.clearTimeout(splashTimerRef.current)
    splashTimerRef.current = window.setTimeout(() => setWaterSplashing(false), 1200)
    await onSetWater(Math.max(0, nextMl))
  }

  const dayEntries = diary.filter((e) => e.date === selectedDate)
  const yesterday = shiftIsoDate(selectedDate, -1)
  const totals = summarizeEntries(dayEntries)
  const hasGoal = targets.kcal > 0
  const effectiveGoal = hasGoal ? targets.kcal + Math.round((stepsData.burnedKcal || 0) * 0.5) : 0
  const remainingKcal = hasGoal ? effectiveGoal - totals.kcal : 0
  const overKcal = Math.max(0, -remainingKcal)
  const isOver = overKcal > 0
  const isCriticalOver = overKcal > 500

  const quickTips = buildLocalRecommendations(profile, targets, totals, waterMl, effectiveGoal, dayEntries)
  const foodAdviceById = new Map(dayEntries.map((entry) => [entry.id, evaluateFoodAgainstHealth(entry, profile)]))
  const mainTip = quickTips.tips[0]
  const labTip = quickTips.tips.find((tip) => tip.source === 'labs')
  const fiberTip = quickTips.tips.find((tip) => tip.source === 'nutrition')
  const mealLimits = targets.nutritionFocus && { ...targets.nutritionFocus, fiberMin: undefined }
  const topIdea = quickTips.mealIdeas[0]

  // Параметры кольца хронометра (r = 82)
  const ringRadius = 82
  const ringCircumference = 2 * Math.PI * ringRadius
  const ringRatio = hasGoal ? Math.min(1, totals.kcal / effectiveGoal) : 0
  const ringDashOffset = ringCircumference * (1 - ringRatio)

  // Пропорция полосы макронутриентов
  const macroTotal = Math.max(totals.protein + totals.fat + totals.carbs, 1)
  const specP = totals.protein + totals.fat + totals.carbs > 0 ? (totals.protein / macroTotal) * 100 : 33.3
  const specF = totals.protein + totals.fat + totals.carbs > 0 ? (totals.fat / macroTotal) * 100 : 33.3
  const specC = totals.protein + totals.fat + totals.carbs > 0 ? (totals.carbs / macroTotal) * 100 : 33.4

  const waterPct = Math.min(100, Math.round((waterMl / Math.max(1, targets.waterMl)) * 100))

  // Спарклайн шагов за 7 дней
  const weekSteps = useMemo(() => {
    const arr: number[] = []
    for (let i = 6; i >= 0; i--) {
      const iso = shiftIsoDate(selectedDate, -i)
      const val = i === 0 ? stepsData.steps : stepsByDate[iso]?.steps || 0
      arr.push(Math.min(100, Math.round((val / 10000) * 100)))
    }
    return arr
  }, [selectedDate, stepsData.steps, stepsByDate])

  // Дельта веса за период
  const weightDeltaInfo = useMemo(() => {
    const pts = weightHistory.slice(-10)
    if (pts.length < 2) return { text: 'Первый замер', tone: 'neutral' as const }
    const diff = Math.round((pts[pts.length - 1].weightKg - pts[0].weightKg) * 10) / 10
    if (diff < 0) {
      return {
        text: `${diff.toFixed(1)} кг за период`,
        tone: profile.goal === 'gain' ? ('warn' as const) : ('good' as const),
      }
    }
    if (diff > 0) {
      return {
        text: `+${diff.toFixed(1)} кг за период`,
        tone: profile.goal === 'lose' ? ('warn' as const) : ('good' as const),
      }
    }
    return { text: 'Стабильный вес', tone: 'good' as const }
  }, [weightHistory, profile.goal])

  const handleSaveEntryEdit = async () => {
    if (!editingEntry) return
    const g = Math.max(1, Math.round(Number(editGrams || editingEntry.grams)))
    await onUpdateEntry(editingEntry.id, { grams: g, mealType: editMeal })
    setEditingEntry(null)
  }

  const handleQuickAddCoPilotIdea = async () => {
    if (!topIdea || !onAddDiaryItems) return
    const g = Math.max(50, Number(topIdea.grams || 250))
    const factor = 100 / g
    const mealKey = guessMealBySchedule(profile.mealSchedule)
    await onAddDiaryItems([
      {
        date: selectedDate,
        mealType: mealKey,
        name: topIdea.title,
        category: 'Готовые блюда',
        iconKey: 'dish',
        grams: g,
        kcalPer100: Math.round(topIdea.kcal * factor),
        proteinPer100: Math.round(topIdea.protein * factor * 10) / 10,
        fatPer100: Math.round(topIdea.fat * factor * 10) / 10,
        carbsPer100: Math.round(topIdea.carbs * factor * 10) / 10,
        fiberPer100: 1,
        source: 'database',
        confidence: 1,
      },
    ])
    onNotify?.(`«${topIdea.title}» добавлено в ${MEAL_LABELS[mealKey].toLowerCase()}`)
  }

  return (
    <div className="today-grid">
      {/* Левая основная колонка */}
      <div className="today-main">
        {/* Главная биометрическая карточка */}
        <section className="glass hero-card">
          <div className="hero-layout">
            {/* Люксовый хронометр с 48 делениями */}
            <div className="chrono-wrap">
              <svg className="chrono-svg" viewBox="0 0 210 210">
                <defs>
                  <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--lime-1)" />
                    <stop offset="100%" stopColor="var(--lime-2)" />
                  </linearGradient>
                  <linearGradient id="ringGradWarn" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--c-warn)" />
                    <stop offset="100%" stopColor="#FB923C" />
                  </linearGradient>
                  <linearGradient id="ringGradDanger" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--c-danger)" />
                    <stop offset="100%" stopColor="#FB7185" />
                  </linearGradient>
                </defs>
                <g
                  className={`chrono-ticks ${isCriticalOver ? 'is-danger' : isOver ? 'is-warn' : ''}`}
                  stroke="var(--text-muted)"
                  strokeOpacity="0.28"
                  strokeWidth="1.5"
                >
                  {CHRONO_TICKS.map((t) => (
                    <line
                      key={t.i}
                      className="chrono-tick"
                      x1={t.x1}
                      y1={t.y1}
                      x2={t.x2}
                      y2={t.y2}
                      style={isOver ? { animationDelay: `${(t.i % 12) * 0.08}s` } : undefined}
                    />
                  ))}
                </g>
                <circle cx="105" cy="105" r={ringRadius} fill="none" stroke="var(--track-bg)" strokeWidth="11" />
                <circle
                  cx="105"
                  cy="105"
                  r={ringRadius}
                  fill="none"
                  stroke={
                    isCriticalOver
                      ? 'url(#ringGradDanger)'
                      : isOver
                        ? 'url(#ringGradWarn)'
                        : 'url(#ringGrad)'
                  }
                  strokeWidth="11"
                  strokeLinecap="round"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringDashOffset}
                  className={`chrono-ring ${isCriticalOver ? 'alarm-ring' : isOver ? 'warn-ring' : ''}`}
                />
              </svg>
              <div className="chrono-center">
                <span
                  className={`chrono-label ${isOver ? 'is-alarm-label' : ''}`}
                  style={{
                    color: isCriticalOver ? 'var(--c-danger)' : isOver ? 'var(--c-warn)' : undefined,
                  }}
                >
                  {!hasGoal ? 'Съедено' : isCriticalOver ? 'Перерасход' : isOver ? 'Чуть выше' : 'Осталось'}
                </span>
                <span
                  className="chrono-value mono"
                  style={{
                    color: isCriticalOver ? 'var(--c-danger)' : isOver ? 'var(--c-warn)' : undefined,
                  }}
                >
                  {(hasGoal ? Math.abs(remainingKcal) : totals.kcal).toLocaleString('ru-RU')}
                </span>
                <span className="chrono-unit">ккал</span>
              </div>
            </div>

            {/* Метрики и БЖУ спектр */}
            <div className="hero-metrics">
              {hasGoal ? <div className="pillars">
                <div className="pillar">
                  <div className="pillar-label">Съедено</div>
                  <div className="pillar-val mono">{totals.kcal.toLocaleString('ru-RU')}</div>
                </div>
                <div className="pillar">
                  <div className="pillar-label flex items-center gap-1.5 whitespace-nowrap">
                    <KaloriumIcon name="tsel" className="w-3.5 h-3.5" />
                    <span>Цель дня</span>
                  </div>
                  <div className="pillar-val mono">{effectiveGoal.toLocaleString('ru-RU')}</div>
                </div>
                <div className="pillar">
                  <div className="pillar-label">{isOver ? 'Сверх цели' : 'Осталось'}</div>
                  <div
                    className="pillar-val mono"
                    style={{
                      color: isCriticalOver ? 'var(--c-danger)' : isOver ? 'var(--c-warn)' : 'var(--accent-ink)',
                    }}
                  >
                    {Math.abs(remainingKcal).toLocaleString('ru-RU')}
                  </div>
                </div>
              </div> : (
                <div className="diary-hero-actions">
                  <button type="button" className="pill-btn diary-write-dish-btn" onClick={() => (onOpenTextInput ? onOpenTextInput() : onOpenAiModal('voice'))}>
                    <KaloriumIcon name="vvod-teksta" className="w-4 h-4 shrink-0" />
                    <span>Записать блюдо</span>
                  </button>
                  <button type="button" className="chip hero-set-goal" onClick={onGoToSettings}>Указать дневную цель</button>
                </div>
              )}

              {/* Единый спектр Б/Ж/У */}
              {totals.kcal > 0 && <div>
                <div className="spectrum-bar">
                  <div className="spectrum-seg" style={{ background: 'var(--c-protein)', width: `${specP}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-fat)', width: `${specF}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-carb)', width: `${specC}%` }} />
                </div>
              </div>}

              {/* 3 точные дорожки Б / Ж / У */}
              <div className="macro-tracks">
                <MacroTrack label="Белки" color="var(--c-protein)" value={totals.protein} target={targets.protein} />
                <MacroTrack label="Жиры" color="var(--c-fat)" value={totals.fat} target={targets.fat} />
                <MacroTrack label="Углеводы" color="var(--c-carb)" value={totals.carbs} target={targets.carbs} />
              </div>
            </div>
          </div>

          {hasGoal && <div className="diary-review space-y-3">
            <LabNutritionFocus focus={mealLimits} />
            {labTip && <LabAdvice advice={{ title: labTip.title, tone: labTip.tone === 'danger' ? 'danger' : 'warn', reasons: [labTip.detail] }} />}
            {fiberTip && (
              <div className="diary-fiber-note">
                <strong>{fiberTip.title}</strong>
                <p>{fiberTip.detail}</p>
              </div>
            )}
            <div className="diary-hero-actions">
              <button type="button" className="pill-btn diary-write-dish-btn" onClick={() => (onOpenTextInput ? onOpenTextInput() : onOpenAiModal('voice'))}>
                <KaloriumIcon name="vvod-teksta" className="w-4 h-4 shrink-0" />
                <span>Записать блюдо</span>
              </button>
              <button type="button" className="pill-btn diary-review-day-btn" onClick={onGoToProgress}>
                <span>Разобрать день</span>
                <span className="diary-review-arrow" aria-hidden="true">→</span>
              </button>
            </div>
            {labTip && onGoToSettings && (
              <div>
                <button type="button" onClick={onGoToSettings} className="text-xs font-semibold text-[var(--text-secondary)] hover:underline">
                  Настройки анализов
                </button>
              </div>
            )}
          </div>}
        </section>

        {/* Хронология питания */}
        <div className="timeline-header">
          <div className="section-title">Хронология питания</div>
        </div>

        <div className="timeline">
          {MEAL_ORDER.map(({ key, dotColor }) => {
            const items = dayEntries.filter((e) => e.mealType === key)
            const canRepeat = !items.length && diary.some((entry) => entry.mealType === key && entry.date === yesterday)
            const mealStats = summarizeEntries(items)
            const sched = profile.mealSchedule || DEFAULT_MEAL_SCHEDULE
            const timeLabel =
              key === 'breakfast'
                ? `${sched.breakfast.start}–${sched.breakfast.end}`
                : key === 'lunch'
                  ? `${sched.lunch.start}–${sched.lunch.end}`
                  : key === 'dinner'
                    ? `${sched.dinner.start}–${sched.dinner.end}`
                    : 'В течение дня'
            const isCollapsed = Boolean(collapsedMeals[key])

            return (
              <section key={key} className="meal-node glass">
                <div
                  className="meal-head"
                  onClick={() => setCollapsedMeals((prev) => ({ ...prev, [key]: !prev[key] }))}
                >
                  <div className="meal-title-wrap">
                    <span className="dot" style={{ background: dotColor }} />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        ;(onGoToSettings || onGoToProgress)()
                      }}
                      title="Настроить часы приёма пищи"
                      className="meal-time mono hover:border-[var(--accent-1)] transition"
                    >
                      {timeLabel}
                    </button>
                    <button type="button" className="meal-name" aria-expanded={!isCollapsed}>{MEAL_LABELS[key]}</button>
                    <span className="meal-kcal-badge mono">{mealStats.kcal} ккал</span>
                  </div>

                  <div className="meal-actions">
                    {mealStats.kcal > 0 && (
                      <div className="mini-pills mono flex items-center">
                        <span style={{ color: 'var(--c-protein)' }}>Б {mealStats.protein}</span>
                        <span style={{ color: 'var(--c-fat)' }}>Ж {mealStats.fat}</span>
                        <span style={{ color: 'var(--c-carb)' }}>У {mealStats.carbs}</span>
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        setAddingToMeal((current) => current === key ? null : key)
                      }}
                      className="chip meal-add-toggle"
                      aria-expanded={addingToMeal === key}
                    >
                      Добавить <span aria-hidden="true">{addingToMeal === key ? '−' : '+'}</span>
                    </button>
                  </div>
                </div>

                {addingToMeal === key && (
                  <div className="meal-add-options" aria-label={`Добавление в приём пищи «${MEAL_LABELS[key]}»`} role="group">
                    <button type="button" className="chip" onClick={() => { setAddingToMeal(null); onOpenAiModal('voice', key) }}>Текст или голос</button>
                    <button type="button" className="chip" onClick={() => { setAddingToMeal(null); onOpenAiModal('camera', key) }}>Фото еды</button>
                    <button type="button" className="chip" onClick={() => { setAddingToMeal(null); onOpenDatabaseForMeal(key) }}>Из каталога</button>
                    {canRepeat && (
                      <button type="button" className="chip" onClick={() => { setAddingToMeal(null); void onCopyMealFromYesterday(key) }}>Повторить вчерашнее</button>
                    )}
                  </div>
                )}

                {!isCollapsed && (
                  <div className="meal-body">
                    {items.length === 0 ? (
                      <div className="empty-meal">
                        <span>Пока нет записей</span>
                      </div>
                    ) : (
                      items.map((entry) => (
                        <div key={entry.id} className="food-row">
                          <div className="food-row-top">
                            <div className="food-left">
                              <FoodArt
                                iconKey={entry.iconKey}
                                imageUrl={entry.imageDataUrl}
                                size="sm"
                                alt={entry.name}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="food-head-row">
                                  <div className="food-name">{entry.name}</div>
                                  <span className="food-kcal mono shrink-0">
                                    {entry.kcal}{' '}
                                    <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 500 }}>ккал</span>
                                  </span>
                                </div>
                                <div className="food-submeta">
                                  <span className="macro-chip">
                                    <strong>{entry.grams}</strong> г
                                  </span>
                                  <span className="source-tag" style={{ marginLeft: 0 }}>
                                    {SOURCE_LABELS[entry.source] || 'Запись'}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="food-bottom-row">
                              <div className="macro-pills food-bju-row">
                                <span className="macro-chip p">
                                  Б <strong>{entry.protein}</strong>
                                </span>
                                <span className="macro-chip f">
                                  Ж <strong>{entry.fat}</strong>
                                </span>
                                <span className="macro-chip c">
                                  У <strong>{entry.carbs}</strong>
                                </span>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingEntry(entry)
                                    setEditGrams(String(entry.grams))
                                    setEditMeal(entry.mealType)
                                  }}
                                  className="del-btn"
                                  title="Изменить вес или приём"
                                >
                                  <KaloriumIcon name="redaktirovat" className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void onDeleteEntry(entry.id)}
                                  className="del-btn danger"
                                  title="Удалить"
                                >
                                  <KaloriumIcon name="udalit" className="w-4 h-4" />
                                </button>
                              </div>
                            </div>
                          </div>
                          <LabAdvice advice={foodAdviceById.get(entry.id)} />
                        </div>
                      ))
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </div>

      {/* Правая липкая панель телеметрии */}
      <aside className="today-rail">
        {/* Живой сосуд гидратации с плещущейся волной */}
        <div className="bio-card glass water-widget">
          <div className="widget-head">
            <div className="widget-title">
              <KaloriumDropIcon className="w-5 h-5" />
              Гидратация
            </div>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Цель {targets.waterMl} мл
            </span>
          </div>

          <div className="water-vessel">
            <div
              className={`water-fill-wrap ${waterSplashing ? 'splashing' : ''}`}
              style={{ height: `calc(${Math.max(waterPct, waterMl > 0 ? 10 : 5)}% + 28px)` }}
            >
              <svg className="water-wave-back" viewBox="0 0 1200 44" preserveAspectRatio="none">
                <path
                  d="M0,18 C200,36 400,4 600,18 C800,36 1000,4 1200,18 L1200,44 L0,44 Z"
                  fill="rgba(14, 165, 233, 0.34)"
                />
              </svg>
              <svg className="water-wave" viewBox="0 0 1200 44" preserveAspectRatio="none">
                <path
                  d="M0,20 C150,38 350,2 600,20 C850,38 1050,2 1200,20 L1200,44 L0,44 Z"
                  fill="rgba(56, 189, 248, 0.44)"
                />
              </svg>
            </div>
            <div className="water-info">
              <div className="water-val mono">{waterMl.toLocaleString('ru-RU')}</div>
              <div className="water-sub">мл выпито сегодня</div>
            </div>
            <div className="water-pct mono">{waterPct}%</div>
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="pill-btn mono"
              onClick={() => void triggerWaterSplash(waterMl - 250)}
            >
              −250
            </button>
            <button
              type="button"
              className="pill-btn water-btn mono"
              onClick={() => void triggerWaterSplash(waterMl + 250)}
            >
              +250 мл
            </button>
          </div>
        </div>

        {/* Активность: шаги, бег и тренировки */}
        <div className="bio-card glass">
          <div className="widget-head">
            <div className="widget-title">
              <KaloriumIcon name="aktivnost" className="w-5 h-5" />
              Активность
            </div>
            <span className="mono" style={{ fontSize: 12, color: 'var(--accent-ink)', fontWeight: 700 }}>
              Расход {stepsData.burnedKcal} ккал
            </span>
          </div>

          <div className="flex items-baseline justify-between gap-2">
            <div className="mono" style={{ fontSize: 26, fontWeight: 800, letterSpacing: '-0.03em' }}>
              {stepsData.steps.toLocaleString('ru-RU')}
            </div>
            <div className="flex items-center gap-1.5">
              <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                / 10 000 шагов
              </span>
              <button
                type="button"
                className="del-btn"
                title="Указать шаги вручную"
                onClick={() => {
                  setStepsInput(String(stepsData.steps || 0))
                  setActivityPanel((cur) => (cur === 'steps' ? null : 'steps'))
                }}
              >
                <KaloriumIcon name="redaktirovat" className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {(Number(stepsData.runKm || 0) > 0 || Number(stepsData.workoutMin || 0) > 0) && (
            <div className="activity-extra-rows">
              {Number(stepsData.runKm || 0) > 0 && (
                <div className="activity-extra-row">
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    <span className="mono text-[15px] font-bold text-[var(--text-primary)]">{stepsData.runKm} км</span>
                    <span className="text-[12px] text-[var(--text-secondary)]">бег</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="mono text-[11.5px] text-[var(--text-muted)]">
                      / ~{Math.round(Number(stepsData.runKm || 0) * (profile.weightKg > 20 ? profile.weightKg : 75))} ккал
                    </span>
                    <button
                      type="button"
                      className="del-btn"
                      title="Изменить или удалить бег"
                      onClick={() => {
                        setRunInput(String(stepsData.runKm || 0))
                        setActivityPanel((cur) => (cur === 'run' ? null : 'run'))
                      }}
                    >
                      <KaloriumIcon name="redaktirovat" className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
              {Number(stepsData.workoutMin || 0) > 0 && (
                <div className="activity-extra-row">
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    <span className="mono text-[15px] font-bold text-[var(--text-primary)]">
                      {Number(stepsData.workoutMin || 0) >= 60
                        ? `${Math.floor(Number(stepsData.workoutMin || 0) / 60)} ч${Number(stepsData.workoutMin || 0) % 60 ? ` ${Number(stepsData.workoutMin || 0) % 60} м` : ''}`
                        : `${stepsData.workoutMin} мин`}
                    </span>
                    <span className="text-[12px] text-[var(--text-secondary)]">зал</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="mono text-[11.5px] text-[var(--text-muted)]">
                      / ~{Math.round(Number(stepsData.workoutMin || 0) * ((7 * (profile.weightKg > 20 ? profile.weightKg : 75)) / 60))} ккал
                    </span>
                    <button
                      type="button"
                      className="del-btn"
                      title="Изменить или удалить тренировку"
                      onClick={() => {
                        setWorkoutInput(String(stepsData.workoutMin || 0))
                        setActivityPanel((cur) => (cur === 'workout' ? null : 'workout'))
                      }}
                    >
                      <KaloriumIcon name="redaktirovat" className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {stepsData.burnedKcal > 0 && (
            <div className="activity-budget-note">
              <span>К бюджету дня:</span>
              <span className="mono font-semibold text-[var(--text-secondary)]">
                +{Math.round(stepsData.burnedKcal * 0.5)} ккал
              </span>
              <span>(50% расхода)</span>
            </div>
          )}

          <div className="sparkline">
            {weekSteps.map((v, idx) => (
              <div
                key={idx}
                className={`spark-bar ${idx === 6 ? 'active' : ''}`}
                style={{ height: `${Math.max(v, 14)}%` }}
              />
            ))}
          </div>

          {activityPanel === 'steps' && (
            <div className="activity-subpanel">
              <div className="flex gap-2">
                <input
                  type="number"
                  min={0}
                  value={stepsInput}
                  onChange={(e) => setStepsInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void onSetSteps(Math.max(0, Number(stepsInput || 0)))
                      setActivityPanel(null)
                    }
                  }}
                  placeholder="Шаги за день"
                  className="bio-input mono py-2 text-sm"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => {
                    void onSetSteps(Math.max(0, Number(stepsInput || 0)))
                    setActivityPanel(null)
                  }}
                  className="pill-btn accent flex-none px-4"
                >
                  Ок
                </button>
              </div>
            </div>
          )}

          {activityPanel === 'run' && (() => {
            const draftKm = Math.max(0, Math.min(200, Math.round((Number(runInput) || 0) * 10) / 10))
            const effWeight = profile.weightKg > 20 ? profile.weightKg : 75
            const draftKcal = Math.round(draftKm * effWeight)
            return (
              <div className="activity-subpanel">
                <div className="activity-preview-pill">
                  <span>
                    Бег: <strong className="mono">{draftKm} км</strong>
                  </span>
                  <span className="mono text-[var(--accent-ink)] font-bold">
                    ~{draftKcal.toLocaleString('ru-RU')} ккал
                  </span>
                </div>
                <div className="activity-quick-row">
                  {[1, 2, 5].map((km) => (
                    <button
                      key={km}
                      type="button"
                      className="chip mono"
                      onClick={() => {
                        const nextKm = Math.min(200, Math.round((draftKm + km) * 10) / 10)
                        setRunInput(String(nextKm))
                      }}
                    >
                      +{km} км
                    </button>
                  ))}
                  {draftKm > 0 && (
                    <button
                      type="button"
                      className="chip"
                      onClick={() => setRunInput('0')}
                    >
                      Сброс
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="number"
                    step="0.5"
                    min={0}
                    max={200}
                    value={runInput}
                    onChange={(e) => setRunInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void onSetSteps(stepsData.steps, { runKm: draftKm })
                        setActivityPanel(null)
                      }
                    }}
                    placeholder="Дистанция, км"
                    className="bio-input mono py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void onSetSteps(stepsData.steps, { runKm: draftKm })
                      setActivityPanel(null)
                    }}
                    className="pill-btn accent flex-none px-4"
                  >
                    Ок
                  </button>
                </div>
              </div>
            )
          })()}

          {activityPanel === 'workout' && (() => {
            const draftMin = Math.max(0, Math.min(600, Math.round(Number(workoutInput) || 0)))
            const effWeight = profile.weightKg > 20 ? profile.weightKg : 75
            const draftKcal = Math.round(draftMin * ((7 * effWeight) / 60))
            return (
              <div className="activity-subpanel">
                <div className="activity-preview-pill">
                  <span>
                    Зал: <strong className="mono">{draftMin} мин</strong>
                  </span>
                  <span className="mono text-[var(--accent-ink)] font-bold">
                    ~{draftKcal.toLocaleString('ru-RU')} ккал
                  </span>
                </div>
                <div className="activity-quick-row">
                  {[30, 60, 90].map((min) => (
                    <button
                      key={min}
                      type="button"
                      className="chip mono"
                      onClick={() => {
                        const nextMin = Math.min(600, draftMin + min)
                        setWorkoutInput(String(nextMin))
                      }}
                    >
                      +{min} мин
                    </button>
                  ))}
                  {draftMin > 0 && (
                    <button
                      type="button"
                      className="chip"
                      onClick={() => setWorkoutInput('0')}
                    >
                      Сброс
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="number"
                    step="5"
                    min={0}
                    max={600}
                    value={workoutInput}
                    onChange={(e) => setWorkoutInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void onSetSteps(stepsData.steps, { workoutMin: draftMin })
                        setActivityPanel(null)
                      }
                    }}
                    placeholder="Интенсивная тренировка, мин"
                    className="bio-input mono py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void onSetSteps(stepsData.steps, { workoutMin: draftMin })
                      setActivityPanel(null)
                    }}
                    className="pill-btn accent flex-none px-4"
                  >
                    Ок
                  </button>
                </div>
              </div>
            )
          })()}

          <div className="activity-actions">
            <button
              type="button"
              disabled={activityPanel === 'run' || activityPanel === 'workout'}
              className={`pill-btn mono ${stepsFlash ? 'accent' : ''}`}
              onClick={() => {
                setStepsFlash(true)
                if (stepsFlashTimerRef.current) window.clearTimeout(stepsFlashTimerRef.current)
                stepsFlashTimerRef.current = window.setTimeout(() => setStepsFlash(false), 380)
                void onSetSteps(stepsData.steps + 1000)
              }}
            >
              +1 000
            </button>
            <button
              type="button"
              className={`pill-btn ${activityPanel === 'run' ? 'accent' : ''}`}
              onClick={() => {
                if (activityPanel === 'run') {
                  setActivityPanel(null)
                } else {
                  setRunInput(String(stepsData.runKm || 0))
                  setActivityPanel('run')
                }
              }}
            >
              Бег
            </button>
            <button
              type="button"
              className={`pill-btn ${activityPanel === 'workout' ? 'accent' : ''}`}
              onClick={() => {
                if (activityPanel === 'workout') {
                  setActivityPanel(null)
                } else {
                  setWorkoutInput(String(stepsData.workoutMin || 0))
                  setActivityPanel('workout')
                }
              }}
            >
              Зал
            </button>
          </div>
        </div>

        {/* Вес */}
        <div className="bio-card glass">
          <div className="widget-head">
            <div className="widget-title">
              <KaloriumScaleIcon className="w-5 h-5" />
              Вес
            </div>
          </div>

          <div className="flex items-baseline justify-between gap-3 mb-2">
            <div className="mono" style={{ fontSize: 26, fontWeight: 800 }}>
              {profile.weightKg}{' '}
              <span style={{ fontSize: 13, color: 'var(--text-muted)', fontWeight: 600 }}>кг</span>
            </div>
            <div
              style={{
                fontSize: 11,
                fontWeight: 600,
                color:
                  weightDeltaInfo.tone === 'warn'
                    ? '#FB923C'
                    : weightDeltaInfo.tone === 'good'
                      ? 'var(--lime-ink)'
                      : 'var(--text-secondary)',
              }}
            >
              {weightDeltaInfo.text}
            </div>
          </div>

          <WeightSparkChart
            weightHistory={weightHistory}
            currentWeightKg={profile.weightKg}
            targetWeightKg={profile.targetWeightKg}
            goal={profile.goal}
            variant="compact"
          />

          <div className="mt-3">
            {showWeightEdit ? (
              <div className="flex gap-2">
                <input
                  type="number"
                  step="0.1"
                  value={weightInput}
                  onChange={(e) => setWeightInput(e.target.value)}
                  onKeyDown={async (e) => {
                    if (e.key === 'Enter') {
                      const val = Number(weightInput)
                      if (val > 25 && val < 350) {
                        await onAddWeight(val)
                        setShowWeightEdit(false)
                      }
                    }
                  }}
                  placeholder="Кг"
                  className="bio-input mono py-2 text-sm"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={async () => {
                    const val = Number(weightInput)
                    if (val > 25 && val < 350) {
                      await onAddWeight(val)
                      setShowWeightEdit(false)
                    }
                  }}
                  className="pill-btn accent flex-none px-4"
                >
                  Ок
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="pill-btn w-full"
                onClick={() => {
                  setWeightInput(String(profile.weightKg))
                  setShowWeightEdit(true)
                }}
              >
                Обновить вес
              </button>
            )}
          </div>
        </div>

        {/* Умный советник дня */}
        <div className="bio-card glass copilot-card">
          <div className="widget-head" style={{ marginBottom: 8 }}>
            <div className="widget-title" style={{ color: 'var(--accent-ink)' }}>
              <KaloriumIcon name={mainTip?.source === 'labs' ? 'analizy' : 'rekomendatsii-bzhu'} className="w-5 h-5" />
              Умный советник
            </div>
            <button
              type="button"
              onClick={onGoToProgress}
              className="text-[11px] font-bold hover:underline"
              style={{ color: 'var(--accent-ink)' }}
            >
              Подробнее
            </button>
          </div>

          <p style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
            {mainTip ? mainTip.detail : quickTips.headline}
          </p>

          {topIdea && (
            <div className="copilot-suggest">
              <div className="copilot-suggest-title text-[13px] font-bold text-[var(--text-primary)] leading-snug">{topIdea.title}</div>
              <div className="copilot-suggest-energy">
                <strong className="mono">{topIdea.kcal}</strong> ккал
              </div>
              <div className="macro-pills copilot-suggest-macros" aria-label="Белки, жиры и углеводы на порцию">
                <span className="macro-chip p">
                  Б <strong>{topIdea.protein}</strong>
                </span>
                <span className="macro-chip f">
                  Ж <strong>{topIdea.fat}</strong>
                </span>
                <span className="macro-chip c">
                  У <strong>{topIdea.carbs}</strong>
                </span>
              </div>
              {onAddDiaryItems && (
                <button
                  type="button"
                  onClick={() => void handleQuickAddCoPilotIdea()}
                  className="pill-btn accent copilot-suggest-action px-3 py-1.5"
                >
                  + Записать
                </button>
              )}
            </div>
          )}
        </div>
      </aside>

      {/* Модалка редактирования граммовки и приёма */}
      {editingEntry && (() => {
        const previewGrams = Math.max(1, Math.round(Number(editGrams || editingEntry.grams || 1)))
        const previewFactor = previewGrams / 100
        const previewKcal = Math.round(editingEntry.kcalPer100 * previewFactor)
        const previewProtein = Math.round(editingEntry.proteinPer100 * previewFactor * 10) / 10
        const previewFat = Math.round(editingEntry.fatPer100 * previewFactor * 10) / 10
        const previewCarbs = Math.round(editingEntry.carbsPer100 * previewFactor * 10) / 10
        return (
          <div className="modal-backdrop" onClick={() => setEditingEntry(null)}>
            <div className="modal-sheet max-w-md p-4 sm:p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-start gap-3">
                <FoodArt
                  iconKey={editingEntry.iconKey}
                  imageUrl={editingEntry.imageDataUrl}
                  size="sm"
                  alt={editingEntry.name}
                />
                <div className="min-w-0 flex-1">
                  <h4 className="font-bold text-sm text-[var(--text-primary)] leading-snug break-words">
                    {editingEntry.name}
                  </h4>
                  <div className="text-[11px] text-[var(--text-muted)] mt-1">
                    На 100 г: <strong className="mono text-[var(--text-secondary)]">{editingEntry.kcalPer100} ккал</strong>
                  </div>
                  <div className="macro-pills assistant-macro-row" aria-label="Белки, жиры и углеводы на 100 г">
                    <span className="macro-chip p">
                      Б <strong>{editingEntry.proteinPer100}</strong>
                    </span>
                    <span className="macro-chip f">
                      Ж <strong>{editingEntry.fatPer100}</strong>
                    </span>
                    <span className="macro-chip c">
                      У <strong>{editingEntry.carbsPer100}</strong>
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Вес порции (г)
                  <input
                    type="number"
                    min={1}
                    inputMode="numeric"
                    value={editGrams}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setEditGrams(e.target.value)}
                    className="bio-input mono mt-1.5"
                  />
                </label>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Приём пищи
                  <select
                    value={editMeal}
                    onChange={(e) => setEditMeal(e.target.value as MealType)}
                    className="bio-select mt-1.5"
                  >
                    <option value="breakfast">Завтрак</option>
                    <option value="lunch">Обед</option>
                    <option value="dinner">Ужин</option>
                    <option value="snack">Перекус</option>
                  </select>
                </label>
              </div>

              <div className="rounded-xl px-3.5 py-2.5 bg-[var(--accent-soft)] border border-[var(--accent-border)] space-y-1.5">
                <div className="text-[11px] font-semibold text-[var(--text-secondary)]">Итого за порцию</div>
                <div className="assistant-portion-totals">
                  <strong className="mono text-sm text-[var(--accent-ink)] shrink-0">
                    {previewKcal} ккал
                  </strong>
                  <div className="macro-pills assistant-macro-row" style={{ marginTop: 0 }}>
                    <span className="macro-chip p">
                      Б <strong>{previewProtein}</strong> г
                    </span>
                    <span className="macro-chip f">
                      Ж <strong>{previewFat}</strong> г
                    </span>
                    <span className="macro-chip c">
                      У <strong>{previewCarbs}</strong> г
                    </span>
                  </div>
                </div>
              </div>

              <LabAdvice advice={evaluateFoodAgainstHealth({
                ...editingEntry,
                grams: Math.max(0, Number(editGrams) || 0),
              }, profile)} />

              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setEditingEntry(null)} className="pill-btn flex-none px-4">
                  Отмена
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveEntryEdit()}
                  className="pill-btn accent flex-none px-5"
                >
                  <KaloriumIcon name="sohranit" className="w-4 h-4" variant="on-accent" />
                  Сохранить
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}

const MacroTrack: React.FC<{
  label: string
  color: string
  value: number
  target: number
}> = ({ label, color, value, target }) => {
  const safeTarget = Math.max(1, target)
  const rawPct = (value / safeTarget) * 100
  const pct = Math.min(100, Math.round(rawPct))
  const rem = Math.round((target - value) * 10) / 10
  const over = Math.max(0, Math.round((value - target) * 10) / 10)
  const isOver = over > 0
  const isCriticalOver = isOver && (rawPct >= 125 || over >= 25)
  const isWarnOver = isOver && !isCriticalOver
  const activeColor = isCriticalOver ? 'var(--c-danger)' : isWarnOver ? 'var(--c-warn)' : color

  const fmtHead = (n: number) => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
  const fmtDiff = (n: number) => (n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))

  return (
    <div className={`macro-item ${isCriticalOver ? 'is-critical' : isWarnOver ? 'is-warn' : ''}`}>
      <div className="macro-head">
        <span className="macro-name">
          <span className="dot" style={{ background: activeColor }} />
          {label}
        </span>
        <span
          className="mono whitespace-nowrap"
          style={{ fontSize: 12, color: isCriticalOver ? 'var(--c-danger)' : isWarnOver ? 'var(--c-warn)' : undefined }}
        >
          <strong>{fmtHead(value)}</strong>{target > 0 ? `/${fmtHead(target)} г` : ' г'}
        </span>
      </div>
      {target > 0 && <><div className="macro-bar-bg">
        <div
          className={`macro-bar-fill ${isCriticalOver ? 'alarm-macro' : isWarnOver ? 'warn-macro' : ''}`}
          style={{ background: activeColor, width: `${pct}%` }}
        />
      </div>
      <div
        className={`macro-rem mono ${isCriticalOver ? 'font-bold' : isWarnOver ? 'font-semibold' : ''}`}
        style={{ color: isCriticalOver ? 'var(--c-danger)' : isWarnOver ? 'var(--c-warn)' : undefined }}
      >
        {isCriticalOver
          ? `Перебор +${fmtDiff(over)}\u00A0г`
          : isWarnOver
            ? `Сверх +${fmtDiff(over)}\u00A0г`
            : rem > 0
              ? `Ещё ${fmtDiff(rem)}\u00A0г`
              : 'В норме'}
      </div></>}
    </div>
  )
}
