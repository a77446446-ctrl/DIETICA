import { useState, type FormEvent } from 'react'
import type { HealthLabResults, LabHistoryEntry, UserProfile } from '@/types'
import { LAB_FIELDS, parseLabTable, resolveHealthProfile } from '@/lib/healthLabs'
import { getTodayIso } from '@/lib/nutrition'
import { KaloriumIcon } from './KaloriumIcons'
import { LabReviewNote } from './LabAdvice'

interface LabResultsEditorProps {
  results: HealthLabResults
  history: LabHistoryEntry[]
  gender: UserProfile['gender']
  enabled: boolean
  onToggleEnabled: (enabled: boolean) => void
  onChange: (results: HealthLabResults) => void
}

export function LabResultsEditor({
  results,
  history,
  gender,
  enabled,
  onToggleEnabled,
  onChange,
}: LabResultsEditorProps) {
  const [table, setTable] = useState('')
  const [importErrors, setImportErrors] = useState<string[]>([])
  const [importNotice, setImportNotice] = useState('')
  const summary = resolveHealthProfile({ gender, labResults: results, useLabResults: true })
  const urineLevel = results.urineStatus === 'glucose_ketones' ? 3 : results.urineStatus === 'salts_protein' ? 2 : 0
  const changeSampleDate = (event: FormEvent<HTMLInputElement>) => {
    onChange({ ...results, sampleDate: event.currentTarget.value })
  }

  const applyTable = () => {
    const parsed = parseLabTable(table)
    setImportErrors(parsed.errors)
    setImportNotice('')
    if (parsed.errors.length) return
    onChange({ ...results, ...parsed.values })
    setImportNotice(`Заполнено показателей: ${Object.keys(parsed.values).length}. Проверьте значения и сохраните настройки.`)
  }

  return (
    <section className="bio-card glass space-y-4" aria-labelledby="lab-results-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="section-leading gap-2.5">
          <KaloriumIcon name="analizy" className="settings-section-icon" />
          <div>
            <h2 id="lab-results-title" className="section-title text-[17px]">Медкарта и анализы</h2>
            <p className="text-xs text-[var(--text-muted)]">Внесите результаты из бланка. Укажите дату, чтобы сохранить их в истории.</p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2.5 cursor-pointer select-none rounded-xl px-3 py-2 bg-[var(--input-bg)] border border-[var(--glass-border)]">
          <span className="text-xs font-semibold text-[var(--text-primary)]">
            Учитывать анализы
          </span>
          <span className="switch">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => onToggleEnabled(e.target.checked)}
              aria-label="Учитывать медицинские анализы"
            />
            <span className="switch-track">
              <span className="switch-thumb" />
            </span>
          </span>
        </label>
      </div>

      {!enabled && (
        <div className="rounded-xl px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--glass-border)] text-xs text-[var(--text-secondary)]">
          Учёт медкарты отключён: приложение не использует медицинские параметры в целях, рекомендациях и подсказках по блюдам. Введённые анализы сохранены — включите переключатель, чтобы вернуть учёт.
        </div>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <label className="block text-xs font-semibold text-[var(--text-muted)]">
          Дата анализа
          <input type="date" className="bio-input mt-1.5" max={getTodayIso()} value={results.sampleDate ?? ''}
            onInput={changeSampleDate} onChange={changeSampleDate} />
        </label>
        <button type="button" className="chip" onClick={() => onChange({})}>Новый бланк</button>
      </div>

      <details className="rounded-xl border border-[var(--glass-border)] p-3">
        <summary className="cursor-pointer text-sm font-semibold">Импорт из таблицы</summary>
        <div className="mt-3 space-y-2">
          <p className="text-xs text-[var(--text-muted)]">
            Вставьте три столбца из таблицы или выберите CSV с разделителем «;». Пример строки: Глюкоза натощак;8,2;ммоль/л.
          </p>
          <label className="block text-xs">
            Файл CSV или TSV
            <input type="file" accept=".csv,.tsv,text/csv,text/tab-separated-values" className="block mt-1"
              onChange={async (event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (!file) return
                setImportNotice('')
                if (file.size > 64 * 1024) {
                  setImportErrors(['Выберите таблицу размером до 64 КБ'])
                  return
                }
                try {
                  setTable(await file.text())
                  setImportErrors([])
                } catch {
                  setImportErrors(['Не удалось прочитать файл'])
                }
              }} />
          </label>
          <label className="block text-xs">
            Таблица анализов
            <textarea className="bio-input mt-1 min-h-20" value={table} maxLength={65536}
              onChange={(event) => { setTable(event.target.value); setImportErrors([]); setImportNotice('') }} />
          </label>
          <button type="button" className="chip" disabled={!table.trim()} onClick={applyTable}>Заполнить поля</button>
          {importErrors.length > 0 && <ul role="alert" className="text-xs text-[var(--c-danger)]">
            {importErrors.slice(0, 8).map((error) => <li key={error}>{error}</li>)}
          </ul>}
          {importNotice && <p role="status" className="text-xs">{importNotice}</p>}
        </div>
      </details>

      <div className={`lab-table-frame transition-opacity duration-200 ${enabled ? '' : 'opacity-65'}`}>
        <table className="lab-table" aria-label="Таблица лабораторных показателей">
          <thead>
            <tr>
              <th scope="col">Показатель</th>
              <th scope="col">Результат</th>
              <th scope="col" className="lab-reference">Ориентир</th>
              <th scope="col">Статус</th>
            </tr>
          </thead>
          <tbody>
            {LAB_FIELDS.map(({ key, label, unit, max }) => {
              const { direction, level, reference } = summary.readings[key]
              const status = direction === 'missing' ? 'Не заполнено'
                : direction === 'unrated' ? 'Укажите пол в профиле'
                  : direction === 'within' ? 'В пределах'
                    : direction === 'low' ? 'Ниже ориентира'
                      : level === 1 ? 'Пограничное' : level === 2 ? 'Повышено' : 'Значительно выше'
              return (
                <tr key={key} data-lab-status={direction === 'missing' || direction === 'unrated' ? 'missing' : level}>
                  <th scope="row">
                    <label htmlFor={`lab-${key}`}>{label}</label>
                    <small>{unit}<span className="lab-mobile-reference"> · {reference}</span></small>
                  </th>
                  <td>
                    <input id={`lab-${key}`} type="number" inputMode="decimal" step="any" min="0.0001" max={max}
                      name={key} value={results[key] ?? ''} aria-describedby={`lab-status-${key}`} placeholder="—"
                      className="bio-input mono" onChange={(event) => {
                        const val = event.target.value === '' || !Number.isFinite(event.target.valueAsNumber)
                          ? null
                          : event.target.valueAsNumber
                        onChange({
                          ...results,
                          [key]: val,
                        })
                      }} />
                  </td>
                  <td className="lab-reference mono">{reference}</td>
                  <td id={`lab-status-${key}`}><span className="lab-status-pill">{status}</span></td>
                </tr>
              )
            })}
            <tr data-lab-status={results.urineStatus ? urineLevel : 'missing'}>
              <th scope="row"><label htmlFor="lab-urine">Общий анализ мочи</label></th>
              <td className="lab-urine-result">
                <select id="lab-urine" className="bio-select" value={results.urineStatus ?? ''}
                  onChange={(event) => onChange({ ...results, urineStatus: (event.target.value || undefined) as HealthLabResults['urineStatus'] })}>
                  <option value="">Не указан</option>
                  <option value="normal">В норме</option>
                  <option value="salts_protein">Соли/белок</option>
                  <option value="glucose_ketones">Сахар/кетоны</option>
                </select>
              </td>
              <td className="lab-reference">—</td>
              <td><span className="lab-status-pill">{!results.urineStatus ? 'Не заполнено' : urineLevel ? 'Есть отклонение' : 'Без отклонений'}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-[var(--text-secondary)]">Для сравнения используйте референсы с бланка лаборатории. Целевой ЛПНП зависит от индивидуального риска.</p>
      <label className="block text-xs font-semibold text-[var(--text-muted)]">
        Заметки к анализам
        <textarea className="bio-input mt-1.5 min-h-16" maxLength={2000} value={results.notes ?? ''}
          onChange={(event) => onChange({ ...results, notes: event.target.value })} />
      </label>

      <div className="rounded-xl border border-[var(--glass-border)] p-3.5 space-y-2.5" aria-live="polite">
        <h3 className="text-sm font-bold">Сводка по результатам</h3>
        {!enabled ? (
          <p className="text-xs text-[var(--text-muted)]">
            Учёт анализов сейчас выключен — дневная норма и рекомендации строятся без учёта медкарты.
          </p>
        ) : (
          <>
            {!summary.hasAnyInput && <p className="text-xs text-[var(--text-muted)]">Результаты пока отсутствуют.</p>}
            {summary.hasAnyInput && summary.badges.length === 0 && (
              <div className="flex items-start gap-2 text-xs">
                <KaloriumIcon name="analizy" className="w-5 h-5" />
                <div>
                  <strong className="lab-summary-title" data-level="0">Показатели в пределах ориентиров</strong>
                  <p className="mt-0.5 text-[var(--text-secondary)]">
                    Отмеченные значения в норме — придерживайтесь базового сбалансированного рациона.
                  </p>
                </div>
              </div>
            )}
            {summary.badges.map((badge) => (
              <div key={badge.key} className="flex items-start gap-2 text-xs">
                <KaloriumIcon name="analizy" className="w-5 h-5" />
                <div>
                  <strong className="lab-summary-title" data-level={badge.level}>{badge.label}</strong>
                  <p className="mt-0.5 text-[var(--text-secondary)]">{badge.detail}</p>
                </div>
              </div>
            ))}
          </>
        )}
      </div>
      {enabled && <LabReviewNote notice={summary.reviewNotice} />}

      {history.length > 0 && <details className="rounded-xl border border-[var(--glass-border)] p-3">
        <summary className="cursor-pointer text-sm font-semibold">История анализов ({history.length})</summary>
        <ul className="mt-2 space-y-2">
          {history.map((sample) => (
            <li key={sample.sampleDate} className="flex items-start gap-3 text-xs">
              <button type="button" className="chip shrink-0" onClick={() => onChange(sample)} aria-label={`Открыть анализы за ${sample.sampleDate}`}>
                {sample.sampleDate.split('-').reverse().join('.')}
              </button>
              <span>{LAB_FIELDS.filter(({ key }) => sample[key] != null).map(({ key, label, unit }) => `${label} ${sample[key]} ${unit}`).join(' · ') || 'Отмечен результат анализа мочи или добавлена заметка'}</span>
            </li>
          ))}
        </ul>
      </details>}
    </section>
  )
}
