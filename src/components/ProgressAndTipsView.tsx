import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { KaloriumIcon } from './KaloriumIcons'
import { WeightSparkChart } from './WeightSparkChart'
import { LabNutritionFocus } from './LabAdvice'
import type {
  AiPublicStatus,
  DailyTargets,
  DiaryEntry,
  MealType,
  RecommendationsResult,
  UserProfile,
} from '@/types'
import {
  MEAL_LABELS,
  buildDayReview,
  buildLocalRecommendations,
  exportDiaryCsv,
  guessMealBySchedule,
  shiftIsoDate,
  summarizeEntries,
} from '@/lib/nutrition'
import { resolveHealthProfile } from '@/lib/healthLabs'
import { api } from '@/lib/api'

interface ProgressAndTipsViewProps {
  selectedDate: string
  autoReviewAt?: Date | null
  diary: DiaryEntry[]
  profile: UserProfile
  targets: DailyTargets
  stepsBurnedKcal?: number
  waterByDate: Record<string, number>
  weightHistory: { date: string; weightKg: number; time?: string }[]
  aiStatus: AiPublicStatus
  onOpenSettings?: () => void
  onAddDiaryItems: (
    items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>,
  ) => Promise<DiaryEntry[]>
  onNotify?: (msg: string) => void
}

export const ProgressAndTipsView: React.FC<ProgressAndTipsViewProps> = ({
  selectedDate,
  autoReviewAt,
  diary,
  profile,
  targets,
  stepsBurnedKcal = 0,
  waterByDate,
  weightHistory,
  aiStatus,
  onOpenSettings,
  onAddDiaryItems,
  onNotify,
}) => {
  const [aiTips, setAiTips] = useState<{ key: string; result: RecommendationsResult }>()
  const [loadingKey, setLoadingKey] = useState('')
  const [tipsError, setTipsError] = useState<{ key: string; message: string }>()
  const [openedAt] = useState(() => new Date())
  const lastAutomaticReview = useRef<Date | null>(null)
  const indexCard = useRef<HTMLElement>(null)

  const todayEntries = useMemo(() => diary.filter((entry) => entry.date === selectedDate), [diary, selectedDate])
  const todaySummary = useMemo(() => summarizeEntries(todayEntries), [todayEntries])
  const waterMl = waterByDate[selectedDate] || 0
  const hasGoal = targets.kcal > 0
  const effectiveGoal = hasGoal ? targets.kcal + Math.round((stepsBurnedKcal || 0) * 0.5) : 0
  const healthProfile = useMemo(() => resolveHealthProfile(profile), [profile])
  const review = buildDayReview({ selectedDate, now: autoReviewAt || openedAt, profile, targets: { ...targets, kcal: effectiveGoal }, eaten: todaySummary, waterMl })
  const canRequestMenu = aiStatus.configured && !healthProfile.requiresReviewBeforeMenu && review.remaining > 0
  const requestKey = JSON.stringify([selectedDate, review.meal, profile.gender, profile.goal, profile.labResults, effectiveGoal, targets.protein, targets.fat, targets.carbs, waterMl, todayEntries.map((entry) => [entry.id, entry.name, entry.grams, entry.kcal, entry.protein, entry.fat, entry.carbs])])
  const loadingTips = loadingKey === requestKey
  const matchingResult = aiTips?.key === requestKey ? aiTips.result : undefined

  const localTips = useMemo(
    () => buildLocalRecommendations(profile, targets, todaySummary, waterMl, effectiveGoal, todayEntries, review.meal),
    [profile, targets, todaySummary, waterMl, effectiveGoal, todayEntries, review.meal],
  )
  const activeTips = matchingResult ? {
    ...localTips,
    isLocalFallback: matchingResult.mealIdeas.length === 0,
    mealIdeas: matchingResult.mealIdeas.length ? matchingResult.mealIdeas : localTips.mealIdeas,
  } : localTips

  const last7Days = useMemo(() => {
    const days = []
    for (let i = 6; i >= 0; i--) {
      const iso = shiftIsoDate(selectedDate, -i)
      const items = diary.filter((e) => e.date === iso)
      const sum = summarizeEntries(items)
      const dt = new Date(`${iso}T12:00:00`)
      days.push({
        iso,
        label: dt.toLocaleDateString('ru-RU', { weekday: 'short' }).replace('.', ''),
        fullLabel: dt.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric' }),
        ...sum,
      })
    }
    return days
  }, [diary, selectedDate])

  const maxDayKcal = Math.max(targets.kcal * 1.25, ...last7Days.map((d) => d.kcal), 1000)
  const goalLineBottomPct = Math.min(96, Math.max(4, Math.round((targets.kcal / maxDayKcal) * 100)))

  const handleAskAiDietitian = useCallback(async () => {
    setLoadingKey(requestKey)
    setTipsError(undefined)
    setAiTips(undefined)
    try {
      const res = await api.getAiRecommendations({
        todayDate: selectedDate,
        localMinutes: review.localMinutes,
        targets: { kcal: effectiveGoal, protein: targets.protein, fat: targets.fat, carbs: targets.carbs },
      })
      setAiTips({ key: requestKey, result: res })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось получить советы ассистента «Диетика»'
      setTipsError({ key: requestKey, message: `${message} Показан локальный расчёт.` })
    } finally {
      setLoadingKey((key) => key === requestKey ? '' : key)
    }
  }, [selectedDate, requestKey, effectiveGoal, targets.protein, targets.fat, targets.carbs, review.localMinutes])

  useEffect(() => {
    if (!autoReviewAt || autoReviewAt === lastAutomaticReview.current) return
    lastAutomaticReview.current = autoReviewAt
    indexCard.current?.focus({ preventScroll: true })
    indexCard.current?.scrollIntoView({ block: 'start' })
    if (canRequestMenu) void handleAskAiDietitian()
  }, [autoReviewAt, canRequestMenu, handleAskAiDietitian])

  const balanceCirc = 2 * Math.PI * 56
  const balanceOffset = balanceCirc * (1 - Math.min(100, Math.max(0, activeTips.balanceScore)) / 100)

  return (
    <div className="space-y-5">
      {/* Верхний блок: Индекс баланса + Сводка */}
      <div className="analytics-top">
        {hasGoal && <section ref={indexCard} tabIndex={-1} aria-labelledby="day-balance-title"
          className="bio-card glass day-balance-card flex flex-col items-center justify-center text-center">
          <div className="relative w-[136px] h-[136px] grid place-items-center">
            <svg width="136" height="136" viewBox="0 0 136 136">
              <circle cx="68" cy="68" r="56" fill="none" stroke="var(--track-bg)" strokeWidth="9" />
              <circle
                className="chrono-ring"
                cx="68"
                cy="68"
                r="56"
                fill="none"
                stroke={review.remaining < 0 ? 'var(--c-danger)' : 'var(--accent-1)'}
                strokeWidth="9"
                strokeLinecap="round"
                strokeDasharray={balanceCirc}
                strokeDashoffset={balanceOffset}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="mono text-[32px] font-extrabold leading-none">{activeTips.balanceScore}</span>
              <span className="text-[11px] text-[var(--text-muted)] font-bold mt-1">из 100</span>
            </div>
          </div>
          <div id="day-balance-title" className="text-[15px] font-bold mt-3 text-[var(--text-primary)]">Индекс баланса дня</div>
          <div className="text-xs text-[var(--text-muted)] mt-1">{activeTips.headline}</div>
          {review.timeLabel && <div className="text-xs text-[var(--text-secondary)] mt-1.5">{review.timeLabel}</div>}

          <div className="balance-norms-grid">
            {[
              {
                label: 'Калории',
                val: `${todaySummary.kcal}`,
                goal: `${effectiveGoal}`,
                pct: Math.min(100, Math.round((todaySummary.kcal / Math.max(1, effectiveGoal)) * 100)),
                color: review.remaining < 0 ? 'var(--c-danger)' : 'var(--accent-1)',
              },
              {
                label: 'Белки',
                val: `${Math.round(todaySummary.protein)}г`,
                goal: `${targets.protein}г`,
                pct: Math.min(100, Math.round((todaySummary.protein / Math.max(1, targets.protein)) * 100)),
                color: 'var(--c-protein)',
              },
              {
                label: 'Жиры',
                val: `${Math.round(todaySummary.fat)}г`,
                goal: `${targets.fat}г`,
                pct: Math.min(100, Math.round((todaySummary.fat / Math.max(1, targets.fat)) * 100)),
                color: 'var(--c-fat)',
              },
              {
                label: 'Углеводы',
                val: `${Math.round(todaySummary.carbs)}г`,
                goal: `${targets.carbs}г`,
                pct: Math.min(100, Math.round((todaySummary.carbs / Math.max(1, targets.carbs)) * 100)),
                color: 'var(--c-carb)',
              },
            ].map((item) => (
              <div key={item.label} className="balance-norm-item">
                <div className="balance-norm-head">
                  <span className="balance-norm-label">{item.label}</span>
                  <span className="mono balance-norm-pct" style={{ color: item.color }}>{item.pct}%</span>
                </div>
                <div className="mono balance-norm-val">
                  <strong style={{ color: item.color }}>{item.val}</strong>
                  <span>/ {item.goal}</span>
                </div>
                <div className="balance-norm-track">
                  <div className="balance-norm-fill" style={{ width: `${item.pct}%`, background: item.color }} />
                </div>
              </div>
            ))}
          </div>
        </section>}

        <div className="bio-card glass flex flex-col justify-between gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <KaloriumIcon name="rekomendatsii-bzhu" className="w-6 h-6" />
              <div>
                <div className="section-title text-[17px]">Сводка и рекомендации</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 no-print">
              {canRequestMenu && !loadingTips && (!autoReviewAt || tipsError?.key === requestKey) && (
                <button
                  type="button"
                  disabled={Boolean(loadingKey)}
                  onClick={() => void handleAskAiDietitian()}
                  className="pill-btn accent flex-none px-4 py-2"
                >
                  <span>{autoReviewAt ? 'Повторить подбор' : 'Подобрать блюда'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  exportDiaryCsv(diary)
                  onNotify?.('Экспорт дневника в CSV выполнен')
                }}
                className="chip"
              >
                <KaloriumIcon name="skachat" className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>
              <button type="button" onClick={() => window.print()} className="chip">
                <KaloriumIcon name="pechat" className="w-3.5 h-3.5" />
                <span>PDF / Печать</span>
              </button>
            </div>
          </div>

          {loadingTips && (
            <p role="status" className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
              <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> Подождите, подбираем блюда по дневнику и времени дня…
            </p>
          )}

          {hasGoal ? <div className="day-review-summary space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className={review.remaining < 0 ? 'text-[var(--c-danger)]' : 'text-[var(--accent-ink)]'}>
                {review.remaining < 0 ? `Выше ориентира на ${-review.remaining} ккал`
                  : review.remaining === 0 ? 'Ориентир по калориям достигнут' : `До ориентира ${review.remaining} ккал`}
              </strong>
              {review.fatOver > 0 && <span className="text-xs text-[var(--text-secondary)]">Жиры выше ориентира на {review.fatOver} г</span>}
            </div>
            <p className="text-xs text-[var(--text-secondary)]">Записано {todaySummary.kcal} ккал из {effectiveGoal} ккал.</p>
            {review.guidance && <p className="text-sm leading-relaxed text-[var(--text-secondary)]">{review.guidance}</p>}
            {review.meal && review.fatOver > 0 && !healthProfile.requiresReviewBeforeMenu && (
              <p className="text-xs text-[var(--text-secondary)]">При следующем приёме пищи отдайте предпочтение блюдам без жарки и жирных соусов.</p>
            )}
            <p className="text-xs text-[var(--text-secondary)]"><strong className="text-[var(--text-primary)]">Вода</strong> · {review.waterLabel}. {review.waterNote}</p>
          </div> : <p className="text-sm text-[var(--text-secondary)]">
            За день записано {todaySummary.kcal} ккал. Заполните профиль в настройках, чтобы увидеть сравнение с дневной целью.
          </p>}

          {tipsError?.key === requestKey && (
            <div className="rounded-xl p-3 text-xs border border-[var(--c-danger)]/40 bg-[var(--c-danger)]/10 text-[var(--c-danger)]">
              {tipsError.message}
            </div>
          )}

          <LabNutritionFocus focus={targets.nutritionFocus} />
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {activeTips.tips.filter((tip) => tip.source !== 'summary').map((tip, idx) => {
              const toneColor =
                tip.tone === 'danger'
                  ? 'var(--c-danger)'
                  : tip.tone === 'warn'
                    ? 'var(--c-fat)'
                    : tip.tone === 'good'
                      ? 'var(--accent-1)'
                      : 'var(--c-protein)'
              return (
                <div
                  key={idx}
                  className="p-3.5 rounded-2xl bg-[var(--input-bg)] border border-[var(--glass-border)] space-y-1.5"
                >
                  <div className="text-xs font-bold flex items-center gap-1.5" style={{ color: toneColor }}>
                    {tip.source === 'labs' ? <KaloriumIcon name="analizy" className="w-5 h-5" /> : <span className="dot" style={{ background: toneColor }} />}
                    <span>{tip.title}</span>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed">{tip.detail}</p>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* Идеи блюд под остаток */}
      {activeTips.mealIdeas.length > 0 && (
        <div>
          <div className="section-leading gap-2 mb-3.5">
            <KaloriumIcon name="tsel" className="w-5 h-5" />
            <div className="section-title">Идеи блюд под ваш остаток калорий и БЖУ</div>
          </div>
          <div className="rec-grid">
            {activeTips.mealIdeas.map((idea, i) => (
              <div key={i} className="bio-card glass glass-interactive flex flex-col justify-between gap-4">
                <div>
                  <div className="text-[15px] font-bold text-[var(--text-primary)]">{idea.title}</div>
                  <p className="text-xs text-[var(--text-muted)] mt-1.5 leading-relaxed">{idea.description}</p>
                </div>
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--glass-border)]">
                  <span className="mono text-xs font-bold" style={{ color: 'var(--accent-ink)' }}>
                    {idea.kcal} ккал · Б {idea.protein} г
                  </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const g = Math.max(50, Number(idea.grams || 250))
                        const factor = 100 / g
                        const targetM = review.meal || guessMealBySchedule(profile.mealSchedule)
                        await onAddDiaryItems([
                          {
                            date: selectedDate,
                            mealType: targetM,
                            name: idea.title,
                            category: 'Готовые блюда',
                            iconKey: 'dish',
                            grams: g,
                            kcalPer100: Math.round(idea.kcal * factor),
                            proteinPer100: Math.round(idea.protein * factor * 10) / 10,
                            fatPer100: Math.round(idea.fat * factor * 10) / 10,
                            carbsPer100: Math.round(idea.carbs * factor * 10) / 10,
                            fiberPer100: 1,
                            source: 'database',
                          },
                        ])
                        onNotify?.(`«${idea.title}» добавлено в ${MEAL_LABELS[targetM].toLowerCase()}`)
                      }}
                      className="pill-btn accent flex-none px-3.5 py-1.5 no-print"
                    >
                      <KaloriumIcon name="svoy-produkt" className="w-3.5 h-3.5" variant="on-accent" />
                      В дневник
                    </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Графики 7 дней и Веса */}
      <div className="charts-grid">
        <section className="bio-card glass">
          <div className="widget-head">
            <div className="flex items-center gap-2">
              <KaloriumIcon name="kalorii-7-dney" className="w-5 h-5" />
              <div className="section-title">Калории за 7 дней</div>
            </div>
            {hasGoal && <span className="mono text-xs text-[var(--text-muted)]">Цель {targets.kcal} ккал</span>}
          </div>
          <div className="bar-chart">
            {hasGoal && <div className="goal-line" style={{ bottom: `${goalLineBottomPct}%` }} />}
            {last7Days.map((day) => {
              const h = day.kcal > 0 ? Math.max(8, Math.min(100, Math.round((day.kcal / maxDayKcal) * 100))) : 5
              const over = hasGoal && day.kcal > targets.kcal * 1.05
              return (
                <div key={day.iso} className="chart-col">
                  <div className="chart-tip mono">{day.kcal} ккал</div>
                  <div className="chart-bar-wrap">
                    <div
                      className={`chart-bar ${over ? 'over' : ''}`}
                      style={{ height: `${h}%`, opacity: day.kcal > 0 ? 1 : 0.25 }}
                    />
                  </div>
                  <span className="mono text-[11px] text-[var(--text-muted)] mt-2 capitalize">{day.label}</span>
                </div>
              )
            })}
          </div>
        </section>

        <section className="bio-card glass flex flex-col justify-between gap-3">
          <div className="widget-head" style={{ marginBottom: 4 }}>
            <div className="flex items-center gap-2">
              <KaloriumIcon name="dinamika-vesa" className="w-5 h-5" />
              <div className="section-title">Динамика веса</div>
            </div>
          </div>

          {weightHistory.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-muted)]">
              Записи веса появятся после первого замера на вкладке «Дневник».
            </div>
          ) : (
            <>
              <WeightSparkChart
                weightHistory={weightHistory}
                currentWeightKg={profile.weightKg}
                targetWeightKg={profile.targetWeightKg}
                goal={profile.goal}
                variant="full"
              />
              <div className="flex flex-wrap gap-2 max-h-20 overflow-y-auto pt-1">
                {[...weightHistory].reverse().slice(0, 6).map((w, idx) => (
                  <span key={`${w.date}-${idx}`} className="meal-time mono text-[11px]">
                    {w.date}{w.time ? ` ${w.time}` : ''}:{' '}
                    <strong className="text-[var(--text-primary)]">{w.weightKg} кг</strong>
                  </span>
                ))}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Активные поправки по анализам и быстрый переход в Настройки */}
      <section className="bio-card glass space-y-3 no-print">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="section-leading gap-2.5">
            <KaloriumIcon name="analizy" className="w-8 h-8" />
            <div>
              <div className="section-title text-[16px]">Учёт здоровья и параметров рациона</div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">
                {!healthProfile.enabled
                  ? 'Учёт медкарты и анализов временно отключён в разделе «Настройки» — действуют базовые нормы'
                  : healthProfile.activeAdjustments.length > 0
                    ? 'Анализы учитываются при проверке блюд и подборе вариантов меню'
                    : healthProfile.hasAnyInput
                      ? healthProfile.badges.length ? 'Проверьте предупреждения по внесённым показателям' : 'По внесённым значениям предупреждений нет'
                      : 'Биометрия, расписание приёмов пищи и анализы настраиваются в разделе «Настройки»'}
              </div>
            </div>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="pill-btn flex-none px-4 py-2 text-xs font-bold"
            >
              Открыть «Настройки» →
            </button>
          )}
        </div>

        {healthProfile.badges.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {healthProfile.badges.map((b) => (
              <span
                key={b.key}
                title={b.detail}
                className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full border"
                style={{
                  borderColor:
                    b.tone === 'danger'
                      ? 'rgba(239, 68, 68, 0.45)'
                      : b.tone === 'orange'
                        ? 'rgba(249, 115, 22, 0.45)'
                        : b.tone === 'warn'
                          ? 'rgba(234, 179, 8, 0.45)'
                          : 'var(--accent-border)',
                  background:
                    b.tone === 'danger'
                      ? 'rgba(239, 68, 68, 0.14)'
                      : b.tone === 'orange'
                        ? 'rgba(249, 115, 22, 0.14)'
                        : b.tone === 'warn'
                          ? 'rgba(234, 179, 8, 0.12)'
                          : 'var(--accent-soft)',
                  color:
                    b.tone === 'danger'
                      ? '#FCA5A5'
                      : b.tone === 'orange'
                        ? '#FDBA74'
                        : b.tone === 'warn'
                          ? '#FDE047'
                          : 'var(--accent-1)',
                }}
              >
                <KaloriumIcon name="analizy" className="w-4 h-4" /> {b.label}
              </span>
            ))}
          </div>
        )}

        {healthProfile.activeAdjustments.length > 0 && (
          <div className="rounded-xl p-3 bg-[var(--accent-soft)] border border-[var(--glass-border)] text-xs text-[var(--text-secondary)] space-y-1">
            {healthProfile.activeAdjustments.map((adj, idx) => (
              <div key={idx}>• {adj}</div>
            ))}
            {hasGoal && <div className="pt-1 text-[11px] text-[var(--text-muted)]">
              Текущая цель: <strong className="mono text-[var(--text-primary)]">{targets.kcal} ккал</strong> · Белки{' '}
              <strong className="mono text-[var(--c-protein)]">{targets.protein} г</strong> · Жиры{' '}
              <strong className="mono text-[var(--c-fat)]">{targets.fat} г</strong> · Углеводы{' '}
              <strong className="mono text-[var(--c-carb)]">{targets.carbs} г</strong>
            </div>}
          </div>
        )}
      </section>

    </div>
  )
}
