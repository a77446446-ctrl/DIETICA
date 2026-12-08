import React, { useEffect, useMemo, useRef, useState } from 'react'
import { KaloriumIcon } from './KaloriumIcons'
import type { MealSchedule, UserProfile } from '@/types'
import { ACTIVITY_MULTIPLIERS, DEFAULT_MEAL_SCHEDULE, calculateDailyTargets } from '@/lib/nutrition'
import { LabNutritionFocus } from './LabAdvice'
import { LabResultsEditor } from './LabResultsEditor'

interface SettingsViewProps {
  profile: UserProfile
  theme: 'dark' | 'light'
  username?: string
  onLogout?: () => Promise<void>
  onToggleTheme: () => void
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<UserProfile>
  onNotify?: (msg: string) => void
  onDirtyChange?: (dirty: boolean) => void
  saveRef?: React.MutableRefObject<(() => Promise<boolean>) | null>
}

function hhmmToMins(hhmm: string): number {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return 0
  const mins = Math.min(1440, Math.max(0, Number(m[1]) * 60 + Number(m[2])))
  return mins >= 1439 ? 1440 : mins
}

function minsToHhmm(mins: number): string {
  const clamped = Math.max(0, Math.min(1440, mins))
  if (clamped >= 1440) return '24:00'
  const h = Math.floor(clamped / 60)
  const mm = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

const ScheduleTimeField: React.FC<{
  caption: string
  value: string
  savedValue: string
  onChange: (nextVal: string) => void
}> = ({ caption, value, savedValue, onChange }) => {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const isDirty = value !== savedValue

  const openPicker = () => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker()
      } catch {
        // ignore if unsupported
      }
    }
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[10px] font-semibold text-[var(--text-muted)] px-0.5 min-w-0">
        <span className="truncate">{caption}</span>
        {isDirty && (
          <span className="inline-flex items-center gap-1 text-[var(--accent-ink)] font-bold shrink-0">
            <span className="dot" style={{ width: 5, height: 5, background: 'var(--accent-1)' }} />
            изм.
          </span>
        )}
      </div>
      <div className={`time-field ${isDirty ? 'is-dirty' : 'is-saved'}`} onClick={openPicker}>
        <input
          ref={inputRef}
          type="time"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="time-field-input mono"
          aria-label={caption}
        />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            openPicker()
          }}
          className="time-picker-btn"
          title="Выбрать время"
          aria-label="Выбрать время"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
          </svg>
        </button>
      </div>
    </div>
  )
}

interface BioNumberFieldProps {
  value: number
  min?: number
  max?: number
  step?: string
  integer?: boolean
  onChangeValue: (nextVal: number) => void
}

const BioNumberField: React.FC<BioNumberFieldProps> = ({
  value,
  min = 1,
  max,
  step,
  integer = false,
  onChangeValue,
}) => {
  const [draft, setDraft] = useState<string>(() => (Number.isFinite(value) ? String(value) : ''))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) {
      setDraft(Number.isFinite(value) ? String(value) : '')
    }
  }, [value, focused])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value
    setDraft(raw)
    const normalized = raw.replace(',', '.').trim()
    if (!normalized) return
    const parsed = Number(normalized)
    if (!Number.isFinite(parsed) || parsed <= 0) return
    const val = integer ? Math.round(parsed) : parsed
    if (min !== undefined && val < min) return
    if (max !== undefined && val > max) return
    onChangeValue(val)
  }

  const handleBlur = () => {
    setFocused(false)
    const normalized = draft.replace(',', '.').trim()
    const parsed = Number(normalized)
    if (!normalized || !Number.isFinite(parsed) || parsed <= 0) {
      setDraft(Number.isFinite(value) ? String(value) : '')
      return
    }
    let val = integer ? Math.round(parsed) : Math.round(parsed * 10) / 10
    if (min !== undefined && val < min) val = min
    if (max !== undefined && val > max) val = max
    onChangeValue(val)
    setDraft(String(val))
  }

  return (
    <input
      type="number"
      step={step}
      min={min}
      max={max}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={handleChange}
      onBlur={handleBlur}
      className="bio-input mono mt-1.5"
    />
  )
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  profile,
  theme,
  username,
  onLogout,
  onToggleTheme,
  onUpdateProfile,
  onNotify,
  onDirtyChange,
  saveRef,
}) => {
  const [form, setForm] = useState<UserProfile>({
    ...profile,
    mealSchedule: profile.mealSchedule || DEFAULT_MEAL_SCHEDULE,
  })
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)

  const [saveError, setSaveError] = useState('')

  const previewTargets = useMemo(() => calculateDailyTargets(form), [form])

  const sched = form.mealSchedule || DEFAULT_MEAL_SCHEDULE
  const savedSched = profile.mealSchedule || DEFAULT_MEAL_SCHEDULE
  const isScheduleDirty =
    sched.breakfast.start !== savedSched.breakfast.start ||
    sched.breakfast.end !== savedSched.breakfast.end ||
    sched.lunch.start !== savedSched.lunch.start ||
    sched.lunch.end !== savedSched.lunch.end ||
    sched.dinner.start !== savedSched.dinner.start ||
    sched.dinner.end !== savedSched.dinner.end

  const scheduleTimeline = useMemo(() => {
    const mealDefs: Array<{ key: keyof MealSchedule; label: string; bg: string; dotColor: string }> = [
      { key: 'breakfast', label: 'Завтрак', bg: 'var(--accent-gradient)', dotColor: 'var(--accent-1)' },
      { key: 'lunch', label: 'Обед', bg: 'linear-gradient(90deg,#38BDF8,#6366F1)', dotColor: '#38BDF8' },
      { key: 'dinner', label: 'Ужин', bg: 'linear-gradient(90deg,#8B5CF6,#EC4899)', dotColor: '#A855F7' },
    ]

    const mealBars = mealDefs
      .map((def) => {
        const sMin = hhmmToMins(sched[def.key].start)
        const rawEndMin = hhmmToMins(sched[def.key].end)
        const eMin = rawEndMin > sMin ? rawEndMin : Math.min(1440, sMin + 60)
        const left = (sMin / 1440) * 100
        const width = Math.max(3, ((eMin - sMin) / 1440) * 100)
        const right = Math.min(100, left + width)
        return {
          ...def,
          isSnack: false,
          sMin,
          eMin,
          startText: sched[def.key].start,
          endText: sched[def.key].end,
          left,
          width,
          right,
        }
      })
      .sort((a, b) => a.sMin - b.sMin)

    const snackBars: Array<{
      key: string
      label: string
      isSnack: true
      sMin: number
      eMin: number
      startText: string
      endText: string
      left: number
      width: number
      right: number
    }> = []

    let cursor = 0
    for (const bar of mealBars) {
      if (bar.sMin - cursor >= 10) {
        const left = (cursor / 1440) * 100
        const width = ((bar.sMin - cursor) / 1440) * 100
        snackBars.push({
          key: `snack-${cursor}-${bar.sMin}`,
          label: 'Перекус',
          isSnack: true,
          sMin: cursor,
          eMin: bar.sMin,
          startText: minsToHhmm(cursor),
          endText: bar.startText,
          left,
          width,
          right: left + width,
        })
      }
      cursor = Math.max(cursor, bar.eMin)
    }
    if (1440 - cursor >= 10) {
      const left = (cursor / 1440) * 100
      const width = ((1440 - cursor) / 1440) * 100
      snackBars.push({
        key: `snack-${cursor}-1440`,
        label: 'Перекус',
        isSnack: true,
        sMin: cursor,
        eMin: 1440,
        startText: minsToHhmm(cursor),
        endText: '24:00',
        left,
        width,
        right: 100,
      })
    }

    const ticks: Array<{
      key: string
      pos: number
      text: string
      kind: 'start' | 'end' | 'edge'
      align: string
      tierLow: boolean
    }> = []
    const firstStart = mealBars[0]?.sMin ?? 1440
    const lastEnd = mealBars[mealBars.length - 1]?.eMin ?? 0

    if (firstStart > 25) {
      ticks.push({ key: 'edge-0', pos: 0, text: '00:00', kind: 'edge', align: 'translateX(0)', tierLow: false })
    }

    mealBars.forEach((bar, idx) => {
      const nextBar = mealBars[idx + 1]
      const prevBar = mealBars[idx - 1]
      const gapBefore = prevBar ? bar.left - prevBar.right : bar.left
      const gapAfter = nextBar ? nextBar.left - bar.right : 100 - bar.right

      ticks.push({
        key: `${bar.key}-start`,
        pos: bar.left,
        text: bar.startText,
        kind: 'start',
        tierLow: false,
        align:
          bar.left <= 3
            ? 'translateX(0)'
            : gapBefore < 4.5
              ? 'translateX(-15%)'
              : 'translateX(-50%)',
      })

      ticks.push({
        key: `${bar.key}-end`,
        pos: bar.right,
        text: bar.endText,
        kind: 'end',
        tierLow: gapAfter < 13.5 || bar.width < 16,
        align:
          bar.right >= 97
            ? 'translateX(-100%)'
            : gapAfter < 5.5
              ? 'translateX(-80%)'
              : 'translateX(-50%)',
      })
    })

    if (lastEnd < 1420) {
      ticks.push({ key: 'edge-24', pos: 100, text: '24:00', kind: 'edge', align: 'translateX(-100%)', tierLow: false })
    }

    return { mealDefs, mealBars, snackBars, ticks }
  }, [sched])

  const changedPatch = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(form).filter(
          ([key, value]) =>
            key !== 'labHistory' && JSON.stringify(value) !== JSON.stringify(profile[key as keyof UserProfile]),
        ),
      ),
    [form, profile],
  )
  const hasUnsavedChanges = Object.keys(changedPatch).length > 0

  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges)
  }, [hasUnsavedChanges, onDirtyChange])

  useEffect(() => {
    return () => {
      onDirtyChange?.(false)
    }
  }, [onDirtyChange])

  const saveSettings = async (): Promise<boolean> => {
    if (!hasUnsavedChanges) return true
    setSaving(true)
    setSaveError('')
    try {
      const updated = await onUpdateProfile(changedPatch)
      setForm({ ...updated, mealSchedule: updated.mealSchedule || DEFAULT_MEAL_SCHEDULE })
      setSavedNotice(true)
      onDirtyChange?.(false)
      onNotify?.('Настройки профиля, расписания и анализов сохранены')
      window.setTimeout(() => setSavedNotice(false), 2600)
      return true
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось сохранить настройки')
      return false
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    if (!saveRef) return
    saveRef.current = saveSettings
    return () => {
      saveRef.current = null
    }
  })

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    await saveSettings()
  }

  const handleToggleLabsEnabled = async (nextEnabled: boolean) => {
    setForm((draft) => ({ ...draft, useLabResults: nextEnabled }))
    try {
      await onUpdateProfile({ useLabResults: nextEnabled })
      onNotify?.(nextEnabled ? 'Учёт медкарты и анализов включён' : 'Учёт медкарты и анализов отключён')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось переключить учёт анализов')
    }
  }

  return (
    <form onSubmit={handleSave} className="space-y-5">
      {/* Заголовок страницы Настройки */}
      <section className="bio-card glass flex flex-wrap items-center justify-between gap-3">
        <div className="section-leading gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center shrink-0">
            <KaloriumIcon name="parametry" className="settings-section-icon" />
          </div>
          <div>
            <h2 className="text-lg font-extrabold tracking-tight text-[var(--text-primary)]">
              Настройки профиля и здоровья
            </h2>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              Биометрия, лабораторные анализы и расписание дня для точной настройки рациона
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <button type="button" onClick={onToggleTheme} className="chip">
            <span>{theme === 'dark' ? 'Тема: Тёмная' : 'Тема: Светлый Титан'}</span>
          </button>
          {onLogout && (
            <button type="button" onClick={() => void onLogout()} className="chip">
              <span>Выйти{username ? ` (${username})` : ''}</span>
            </button>
          )}
          {savedNotice && (
            <span className="accent-fill text-xs font-bold px-3 py-1.5 rounded-full">
              Сохранено
            </span>
          )}
        </div>
      </section>

      {/* БЛОК 1: БИОМЕТРИЧЕСКИЕ ПАРАМЕТРЫ И ДНЕВНАЯ ЦЕЛЬ */}
      <section className="bio-card glass space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="section-leading gap-2.5">
            <KaloriumIcon name="parametry" className="settings-section-icon" />
            <div>
              <div className="section-title text-[17px]">Биометрические параметры и дневная цель</div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">
                Формула Миффлина — Сан-Жеора · пересчёт в реальном времени
              </div>
            </div>
          </div>
          <div
            className="mono text-xs px-3.5 py-2 rounded-xl bg-[var(--accent-soft)] font-bold"
            style={{ color: 'var(--accent-ink)' }}
          >
            Обмен {previewTargets.bmr} · Расход {previewTargets.tdee} ккал
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Пол
            <select
              value={form.gender}
              onChange={(e) =>
                setForm((draft) => ({
                  ...draft,
                  gender: e.target.value as UserProfile['gender'],
                  manualTargets: null,
                }))
              }
              className="bio-select mt-1.5"
            >
              <option value="male">Мужской</option>
              <option value="female">Женский</option>
            </select>
          </label>
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Возраст (лет)
            <BioNumberField
              value={form.age}
              min={14}
              max={120}
              integer
              onChangeValue={(age) => setForm((f) => ({ ...f, age, manualTargets: null }))}
            />
          </label>
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Рост (см)
            <BioNumberField
              value={form.heightCm}
              min={100}
              max={250}
              integer
              onChangeValue={(heightCm) => setForm((f) => ({ ...f, heightCm, manualTargets: null }))}
            />
          </label>
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Текущий вес (кг)
            <BioNumberField
              value={form.weightKg}
              step="0.1"
              min={30}
              max={350}
              onChangeValue={(weightKg) => setForm((f) => ({ ...f, weightKg, manualTargets: null }))}
            />
          </label>
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Целевой вес (кг)
            <BioNumberField
              value={form.targetWeightKg}
              step="0.1"
              min={30}
              max={350}
              onChangeValue={(targetWeightKg) => setForm((f) => ({ ...f, targetWeightKg }))}
            />
          </label>
          <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Норма воды (мл)
            <BioNumberField
              value={form.waterGoalMl}
              step="100"
              min={1000}
              max={8000}
              integer
              onChangeValue={(waterGoalMl) => setForm((f) => ({ ...f, waterGoalMl }))}
            />
          </label>
          <label className="col-span-2 sm:col-span-1 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Цель
            <select
              value={form.goal}
              onChange={(e) =>
                setForm((f) => ({ ...f, goal: e.target.value as UserProfile['goal'], manualTargets: null }))
              }
              className="bio-select mt-1.5"
            >
              <option value="lose">Снижение веса</option>
              <option value="maintain">Поддержание веса</option>
              <option value="gain">Набор массы</option>
            </select>
          </label>
          <label className="col-span-2 sm:col-span-1 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Темп
            <select
              value={form.pace}
              onChange={(e) =>
                setForm((f) => ({ ...f, pace: e.target.value as UserProfile['pace'], manualTargets: null }))
              }
              className="bio-select mt-1.5"
            >
              <option value="gentle">Мягкий (−250 ккал)</option>
              <option value="normal">Комфортный (−400 ккал)</option>
              <option value="intense">Интенсивный (−550 ккал)</option>
            </select>
          </label>
        </div>

        <label className="block text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
          Уровень активности
          <select
            value={form.activity}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                activity: e.target.value as UserProfile['activity'],
                manualTargets: null,
              }))
            }
            className="bio-select mt-1.5"
          >
            {Object.entries(ACTIVITY_MULTIPLIERS).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </select>
        </label>

        {/* Спокойный мини-итог по биометрическим параметрам */}
        <div className="rounded-xl px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--glass-border)] text-xs text-[var(--text-muted)] flex flex-wrap items-center justify-between gap-2">
          <span>Дневная норма по вашим параметрам:</span>
          <span className="mono text-[var(--text-secondary)] font-semibold">
            {previewTargets.kcal} ккал · Белки {previewTargets.protein} г · Жиры {previewTargets.fat} г · Углеводы{' '}
            {previewTargets.carbs} г · Вода {previewTargets.waterMl} мл
          </span>
        </div>
      </section>

      <LabResultsEditor
        results={form.labResults ?? {}}
        history={profile.labHistory ?? []}
        gender={form.gender}
        enabled={form.useLabResults !== false}
        onToggleEnabled={(nextEnabled) => void handleToggleLabsEnabled(nextEnabled)}
        onChange={(labResults) => setForm((draft) => ({ ...draft, labResults }))}
      />

      {saveError && <p role="alert" className="text-sm text-[var(--c-danger)]">{saveError}</p>}

      {/* БЛОК 3: ВИЗУАЛЬНОЕ РАСПИСАНИЕ ПРИЁМОВ ПИЩИ (24Ч) */}
      <section className="bio-card glass space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="section-leading gap-2.5">
            <KaloriumIcon name="raspisanie" className="settings-section-icon" />
            <div>
              <div className="section-title text-[16px]">Визуальное расписание приёмов пищи (24ч)</div>
              <div className="text-xs text-[var(--text-muted)] mt-0.5">
                Автоматическое определение окна при записи · жёлтые зоны — это «Перекус»
              </div>
            </div>
          </div>

          <div className="schedule-legend">
            {scheduleTimeline.mealDefs.map((d) => (
              <span key={d.key} className="schedule-legend-item">
                <span className="dot" style={{ background: d.dotColor }} />
                {d.label}
              </span>
            ))}
            <span className="schedule-legend-item">
              <span className="dot" style={{ background: '#FBBF24' }} />
              Перекус
            </span>
          </div>
        </div>

        <div>
          <div className="schedule-bar-24">
            {scheduleTimeline.snackBars.map((bar) => (
              <div
                key={bar.key}
                className={`sched-seg snack ${bar.width < 15 ? 'is-narrow' : ''}`}
                style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                title={`Перекус: ${bar.startText} – ${bar.endText}`}
              >
                {bar.width >= 7.5 && <span className="sched-seg-title">Перекус</span>}
                {bar.width >= 18 && (
                  <span className="sched-seg-sub">
                    {bar.startText}–{bar.endText}
                  </span>
                )}
              </div>
            ))}
            {scheduleTimeline.mealBars.map((bar) => (
              <div
                key={bar.key}
                className={`sched-seg ${bar.width < 12 ? 'is-narrow' : ''}`}
                style={{ left: `${bar.left}%`, width: `${bar.width}%`, background: bar.bg }}
                title={`${bar.label}: ${bar.startText} – ${bar.endText}`}
              >
                {bar.width >= 5 && <span className="sched-seg-title">{bar.label}</span>}
                {bar.width >= 14 && (
                  <span className="sched-seg-sub">
                    {bar.startText}–{bar.endText}
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="schedule-axis mono">
            {scheduleTimeline.ticks.map((t) => (
              <div
                key={t.key}
                className={`sched-tick ${t.kind} ${t.tierLow ? 'tier-low' : ''}`}
                style={{ left: `${t.pos}%`, transform: t.align }}
              >
                <span>{t.text}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-1">
          {scheduleTimeline.mealDefs.map((def) => {
            const win = sched[def.key]
            const savedWin = savedSched[def.key]
            return (
              <div key={def.key} className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  <span className="dot" style={{ background: def.dotColor }} />
                  <span>{def.label}</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <ScheduleTimeField
                    caption="Начало"
                    value={win.start}
                    savedValue={savedWin.start}
                    onChange={(nextStart) =>
                      setForm((f) => {
                        const cur = f.mealSchedule || DEFAULT_MEAL_SCHEDULE
                        return { ...f, mealSchedule: { ...cur, [def.key]: { ...cur[def.key], start: nextStart } } }
                      })
                    }
                  />
                  <ScheduleTimeField
                    caption="Окончание"
                    value={win.end}
                    savedValue={savedWin.end}
                    onChange={(nextEnd) =>
                      setForm((f) => {
                        const cur = f.mealSchedule || DEFAULT_MEAL_SCHEDULE
                        return { ...f, mealSchedule: { ...cur, [def.key]: { ...cur[def.key], end: nextEnd } } }
                      })
                    }
                  />
                </div>
              </div>
            )
          })}
        </div>

        <div className="rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 bg-[var(--accent-soft)] border border-[var(--glass-border)]">
          <div className="space-y-1">
            <span className="text-xs text-[var(--text-secondary)] block">
              Итоговая цель дня:{' '}
              <strong className="mono text-[var(--text-primary)]">{previewTargets.kcal} ккал</strong> · Белки{' '}
              <strong className="mono text-[var(--c-protein)]">{previewTargets.protein} г</strong> · Жиры{' '}
              <strong className="mono text-[var(--c-fat)]">{previewTargets.fat} г</strong> · Углеводы{' '}
              <strong className="mono text-[var(--c-carb)]">{previewTargets.carbs} г</strong>
            </span>
            <LabNutritionFocus focus={previewTargets.nutritionFocus} />
            {previewTargets.activeHealthFlags && previewTargets.activeHealthFlags.length > 0 && (
              <div className="text-[11px] text-[var(--text-secondary)]">
                <strong className="text-[var(--text-primary)]">Рекомендации по анализам: </strong>
                {previewTargets.activeHealthFlags.join(' · ')}
              </div>
            )}
            {hasUnsavedChanges && (
              <span className="text-[11px] font-semibold block" style={{ color: 'var(--accent-ink)' }}>
                Есть несохранённые изменения — нажмите «Сохранить настройки»
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isScheduleDirty && (
              <button
                type="button"
                onClick={() => setForm((f) => ({ ...f, mealSchedule: savedSched }))}
                className="pill-btn flex-none px-3.5 py-2.5"
              >
                Сбросить
              </button>
            )}
            <button
              type="submit"
              disabled={saving || !hasUnsavedChanges}
              className="pill-btn accent flex-none px-5 py-2.5 disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <KaloriumIcon name="sohranit" className="w-4 h-4" variant="on-accent" />
              {saving ? 'Сохраняем…' : 'Сохранить настройки'}
            </button>
          </div>
        </div>
      </section>

      <details className="glass bio-card text-sm text-[var(--text-secondary)]">
        <summary className="font-semibold text-[var(--text-primary)] cursor-pointer">Инструкция по умному добавлению</summary>
        <ul className="mt-3 list-disc space-y-2 pl-5">
          <li><strong>Быстрый ввод.</strong> Нижняя кнопка с клавиатурой открывает текст и поиск по базе. Проверьте найденные позиции и подтвердите запись. В MAX после остановки микрофона расшифровка появится в поле, где её можно отредактировать перед разбором.</li>
          <li><strong>Текст и голос.</strong> Сначала идёт поиск в каталоге. Учитываются указанная порция, состав и способ приготовления. Можно сказать «гречневая каша на молоке» или «на молоке гречневая каша». Для отдельных продуктов используйте «плюс» или «+». Если часть продуктов не удалось подобрать, повторите разбор кнопкой под сообщением. В карточке показано, сколько штук или ложек учтено, сколько весит одна единица и каков общий вес, если эти данные доступны. Указанный вами вес можно проверить и изменить в карточке.</li>
          <li><strong>Ложки, кусочки и яйца.</strong> Говорите обычными фразами, например «я съел два жареных яйца и выпил сладкий чай с тремя ложечками сахара». Приложение подберёт яичницу из двух яиц и чёрный чай с отдельной порцией сахара. Если указать зелёный чай, приложение сохранит этот вариант. Ложка сахара по умолчанию — чайная, 5 г. Столовая ложка — 15 г. Точный вес можно ввести в карточке.</li>
          <li><strong>Фото.</strong> Различимые продукты показываются отдельными карточками. Для подходящей записи используются КБЖУ из каталога или справочника. Для общего названия возможна оценка по сопоставимым продуктам или оценка ассистента, о чём сообщается в карточке. Вес по фото приблизительный.</li>
          <li><strong>Штрихкод и QR.</strong> Наведите камеру на код с упаковки или выберите снимок. Приложение ищет GTIN в каталоге «Диетики» и внешнем пищевом справочнике. Если полной карточки нет, сфотографируйте этикетку или перенесите данные вручную. Сверьте название и КБЖУ на 100 г перед сохранением. Для обычной ссылки в QR используйте штрихкод с той же упаковки.</li>
          <li><strong>Текст и фото в одном окне.</strong> Если после диктовки вы добавили фото, вернуться к тексту можно кнопкой «К текстовому черновику» или вкладкой «Голос и текст». У фото своя подпись. Каждый разбор записывается отдельно, в выбранный приём пищи.</li>
          <li><strong>Как исправить.</strong> Поменяйте вес в карточке или нажмите «Уточнить название или приготовление». Крестик убирает лишнюю позицию. Для товара с этикеткой можно ввести точные КБЖУ через «Продукты».</li>
          <li><strong>Как записать.</strong> При включённой автозаписи уверенно распознанные позиции из базы могут попасть в дневник сразу. Оценки по фото и приблизительные оценки ассистента не попадают в общий каталог и подтверждаются кнопкой «Записать в …». Подтверждённое справочное блюдо может пополнить личную базу при записи.</li>
        </ul>
      </details>

      <div className="flex items-center justify-center gap-2 text-[11px] text-[var(--text-muted)] px-2">
        <KaloriumIcon name="analizy" className="w-5 h-5" />
        <span>Рекомендации по анализам помогают следить за БЖУ. При диагнозах руководствуйтесь назначениями лечащего врача.</span>
      </div>
    </form>
  )
}
