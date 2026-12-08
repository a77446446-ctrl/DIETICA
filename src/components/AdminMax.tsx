import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import type { MaxSettings, MaxStatistics } from '@/types'

const maxGuide = 'https://dev.max.ru/docs/webapps/introduction'
const coolifyGuide = 'https://coolify.io/docs/applications/configuration/persistent-storage'

export function AdminMaxSettings() {
  const [settings, setSettings] = useState<MaxSettings | null>(null)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  useEffect(() => {
    const request = new AbortController()
    api.getAdminMax(request.signal).then(setSettings).catch((reason) => {
      if (!request.signal.aborted) setError(reason.message)
    })
    return () => request.abort()
  }, [])

  async function checkConnection() {
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      const updated = await api.updateAdminMax(token)
      setSettings(updated)
      setToken('')
      setSuccess(`Подключение подтверждено. Бот ${updated.botName} (${updated.username}).`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось проверить подключение')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <section className="bio-card glass space-y-4" aria-labelledby="max-config-title">
        <h3 id="max-config-title" className="section-title">Бот MAX</h3>
        {settings && (
          <div className="space-y-1 text-sm text-[var(--text-secondary)]">
            <p>{settings.enabled ? 'Вход через MAX включён на сервере.' : 'Сервер пока работает в прежнем режиме. Вход через MAX выключен.'}</p>
            <p>{settings.configured ? `Токен сохранён (••••••••). Бот ${settings.botName} (${settings.username}).` : 'Токен бота ещё не подключён.'}</p>
            {settings.launchUrl && <a className="underline" href={settings.launchUrl} target="_blank" rel="noreferrer">Открыть мини-приложение в MAX</a>}
          </div>
        )}
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void checkConnection() }}>
          <label className="block text-sm font-semibold">
            Токен бота
            <input type="password" autoComplete="off" spellCheck={false} value={token} maxLength={512}
              onChange={(event) => setToken(event.target.value)} className="bio-input mt-2"
              placeholder={settings?.configured ? 'Оставьте пустым для повторной проверки' : 'Вставьте токен из кабинета MAX'} />
          </label>
          <button type="submit" className="pill-btn accent px-5" disabled={busy || (!settings?.configured && !token.trim())}>
            {busy ? 'Проверяем…' : token.trim() ? 'Проверить и сохранить' : 'Проверить подключение'}
          </button>
        </form>
        {error && <p role="alert" className="text-sm text-[var(--c-danger)]">{error}</p>}
        {success && <p role="status" className="text-sm text-[var(--accent-ink)]">{success}</p>}
      </section>
      <section className="bio-card glass space-y-3" aria-labelledby="max-setup-title">
        <h3 id="max-setup-title" className="section-title">Как подключить MAX</h3>
        <ol className="list-decimal space-y-2 pl-5 text-sm text-[var(--text-secondary)]">
          <li>В Coolify разверните DIETICA по HTTPS (в комплекте уже есть PostgreSQL с постоянным томом).</li>
          <li>Задайте <code>SESSION_SECRET</code> от 32 символов и <code>SETUP_TOKEN</code> от 24 символов. Для входа через MAX используйте <code>DIETICA_MAX_MODE=1</code>.</li>
          <li>Откройте <code>/admin</code> и при первой установке создайте администратора с помощью <code>SETUP_TOKEN</code>.</li>
          <li>В кабинете MAX для партнёров создайте бота и дождитесь выдачи токена. В настройках бота укажите HTTPS-адрес DIETICA и выберите кнопку «Открыть».</li>
          <li>Войдите в <code>/admin</code>, откройте «Настройки MAX», вставьте токен и нажмите «Проверить и сохранить».</li>
          <li>Откройте DIETICA через MAX под двумя аккаунтами и проверьте раздельное сохранение записей и статистику.</li>
        </ol>
        <div className="flex flex-wrap gap-4 text-sm">
          <a className="underline" href={maxGuide} target="_blank" rel="noreferrer">Документация MAX</a>
          <a className="underline" href={coolifyGuide} target="_blank" rel="noreferrer">Постоянное хранилище Coolify</a>
        </div>
      </section>
    </div>
  )
}

export function AdminMaxStatistics() {
  const [days, setDays] = useState(30)
  const [refresh, setRefresh] = useState(0)
  const [stats, setStats] = useState<MaxStatistics | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const request = new AbortController()
    setStats(null)
    setError('')
    api.getAdminMaxStatistics(days, request.signal).then(setStats).catch((reason) => {
      if (!request.signal.aborted) setError(reason.message)
    })
    return () => request.abort()
  }, [days, refresh])

  const avgOpensPerUser = stats && stats.uniqueUsers > 0
    ? (stats.opens / stats.uniqueUsers).toFixed(1)
    : '0'

  return (
    <section className="bio-card glass admin-stats-card" aria-labelledby="max-stats-title">
      <div className="admin-stats-header">
        <div className="min-w-0">
          <h3 id="max-stats-title" className="section-title">Открытия через MAX</h3>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">
            Подтверждённые запуски мини-приложения за {days} дн.
          </p>
        </div>
        <div className="admin-stats-controls">
          <select
            className="bio-select admin-stats-select"
            value={days}
            aria-label="Период статистики"
            onChange={(event) => setDays(Number(event.target.value))}
          >
            <option value={7}>7 дней</option>
            <option value={30}>30 дней</option>
            <option value={90}>90 дней</option>
          </select>
          <button
            type="button"
            className="pill-btn admin-stats-refresh"
            onClick={() => setRefresh(refresh + 1)}
          >
            Обновить
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-[var(--c-danger)]">{error}</p>
      ) : !stats ? (
        <p role="status" className="text-sm text-[var(--text-secondary)]">Загружаем статистику…</p>
      ) : (
        <>
          <dl className="admin-stats-kpis">
            <div className="admin-kpi-tile">
              <dt className="admin-kpi-label">Уникальные пользователи</dt>
              <dd className="admin-kpi-value mono">{stats.uniqueUsers.toLocaleString('ru-RU')}</dd>
            </div>
            <div className="admin-kpi-tile">
              <dt className="admin-kpi-label">Всего открытий</dt>
              <dd className="admin-kpi-value mono">{stats.opens.toLocaleString('ru-RU')}</dd>
            </div>
            <div className="admin-kpi-tile">
              <dt className="admin-kpi-label">В среднем на человека</dt>
              <dd className="admin-kpi-value mono">{avgOpensPerUser}</dd>
            </div>
          </dl>

          {stats.sources.length ? (
            <div className="admin-stats-table-wrap">
              <div className="admin-stats-table-title">
                <span>Источники переходов</span>
                <span className="mono text-[var(--text-muted)]">{stats.sources.length}</span>
              </div>
              <table className="admin-stats-table">
                <thead>
                  <tr>
                    <th>Источник</th>
                    <th className="num">Люди</th>
                    <th className="num">Открытия</th>
                    <th className="num">Доля</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.sources.map((row) => {
                    const share = stats.opens > 0 ? Math.round((row.opens / stats.opens) * 100) : 0
                    return (
                      <tr key={row.source}>
                        <td className="source-cell">{row.source === 'direct' ? 'Без метки' : row.source}</td>
                        <td className="num mono">{row.uniqueUsers.toLocaleString('ru-RU')}</td>
                        <td className="num mono">{row.opens.toLocaleString('ru-RU')}</td>
                        <td className="num mono share-cell">{share}%</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="admin-stats-empty">
              За выбранный период подтверждённых открытий пока нет.
            </div>
          )}
        </>
      )}
    </section>
  )
}
