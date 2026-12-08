import React, { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { AdminSettingsResponse } from '@/types'
import { api, SESSION_TIMEOUT_MS } from '@/lib/api'
import { KaloriumIcon, type KaloriumIconName } from './KaloriumIcons'
import { AdminFoodCatalog } from './AdminFoodCatalog'
import { AdminMaxSettings, AdminMaxStatistics } from './AdminMax'

interface AdminPanelViewProps {
  onConfigChanged: () => Promise<void>
  onNotify?: (msg: string) => void
  onBackToApp?: () => void
}

const adminSections = [
  { id: 'ai', label: 'Настройки ИИ', icon: 'position-api' },
  { id: 'catalog', label: 'База продуктов', icon: 'baza-produktov' },
  { id: 'max', label: 'Настройки MAX', icon: 'admin-api' },
  { id: 'stats', label: 'Статистика', icon: 'progress-i-sovety' },
  { id: 'logs', label: 'Журнал запросов', icon: 'dnevnik' },
  { id: 'security', label: 'Безопасность', icon: 'admin-api' },
] as const satisfies readonly { id: string; label: string; icon: KaloriumIconName }[]

function formatNum(num: number | null | undefined): string {
  if (num === null || num === undefined || Number.isNaN(num)) return '—'
  return Math.round(num).toLocaleString('ru-RU')
}

function formatCompactMillions(num: number | null | undefined): string {
  if (num === null || num === undefined || Number.isNaN(num)) return '—'
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace('.', ',')} млн`
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace('.', ',')} тыс`
  return String(Math.round(num))
}

function formatDateRu(iso: string | null | undefined): string {
  if (!iso) return '—'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return iso
  return dt.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function describeModelOption(modelId: string, kind: 'vision' | 'text'): string {
  const m = modelId.toLowerCase()
  if (/^gemini.*flash/i.test(m)) {
    return kind === 'vision'
      ? `${modelId} (фото · быстрая модель)`
      : `${modelId} (быстрый разбор текста)`
  }
  if (/^gemini/i.test(m)) {
    return `${modelId} (фото и текст)`
  }
  if (/^gpt-(?:5\.4-mini|4o-mini)/i.test(m)) {
    return kind === 'vision'
      ? `${modelId} (фото и текст)`
      : `${modelId} (рекомендуется · стабильный разбор и советы)`
  }
  if (/^gpt-/i.test(m)) {
    return `${modelId} (фото и сложный текст · выше расход)`
  }
  if (/^claude.*haiku/i.test(m)) {
    return `${modelId} (быстрая · фото и текст, без аудио)`
  }
  if (/^claude/i.test(m)) {
    return `${modelId} (фото и текст · без аудио, выше расход)`
  }
  if (/^deepseek|^glm/i.test(m)) {
    return kind === 'vision'
      ? `${modelId} (только текст · не подходит для фото)`
      : `${modelId} (только текст · без фото и аудио)`
  }
  return `${modelId} (универсальная)`
}

export const AdminPanelView: React.FC<AdminPanelViewProps> = ({
  onConfigChanged,
  onNotify,
  onBackToApp,
}) => {
  const [checkingSession, setCheckingSession] = useState(true)
  const [sessionError, setSessionError] = useState('')
  const [sessionAttempt, setSessionAttempt] = useState(0)
  const [adminInitialized, setAdminInitialized] = useState(true)
  const [authenticated, setAuthenticated] = useState(false)
  const [secureCookies, setSecureCookies] = useState(false)
  const [isDefaultPassword, setIsDefaultPassword] = useState(false)
  const [setupTokenInput, setSetupTokenInput] = useState('')
  const [setupPassword, setSetupPassword] = useState('')
  const [setupPasswordConfirm, setSetupPasswordConfirm] = useState('')
  const [loginPassword, setLoginPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const [section, setSection] = useState<typeof adminSections[number]['id']>('ai')
  const [endingSession, setEndingSession] = useState(false)

  const [data, setData] = useState<AdminSettingsResponse | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [baseUrl, setBaseUrl] = useState('https://positionapi.top/v1')
  const [checkUrl, setCheckUrl] = useState('https://positionapi.top/check')
  const [balanceApiUrl, setBalanceApiUrl] = useState('')
  const [visionModel, setVisionModel] = useState('gpt-4o-mini')
  const [textModel, setTextModel] = useState('gpt-4o-mini')
  const [autoLog, setAutoLog] = useState(true)
  const [aiEnabled, setAiEnabled] = useState(true)
  const [multiplier, setMultiplier] = useState('1')

  const [busy, setBusy] = useState(false)
  const [checkingKey, setCheckingKey] = useState(false)
  const [notice, setNotice] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  // Ручная калибровка шкалы
  const [showSyncForm, setShowSyncForm] = useState(false)
  const [syncRemaining, setSyncRemaining] = useState('66787954')
  const [syncTotal, setSyncTotal] = useState('100000000')
  const [syncDailyAvg, setSyncDailyAvg] = useState('')
  const [syncTier, setSyncTier] = useState('Стартовый ключ (+10%)')

  // Смена пароля
  const [newPassword, setNewPassword] = useState('')

  const applyAdminData = (res: AdminSettingsResponse) => {
    setData(res)
    setIsDefaultPassword(res.isDefaultPassword)
    setBaseUrl(res.aiConfig.baseUrl)
    setCheckUrl(res.aiConfig.checkUrl)
    setBalanceApiUrl(res.aiConfig.balanceApiUrl || '')
    setVisionModel(res.aiConfig.visionModel)
    setTextModel(res.aiConfig.textModel)
    setAutoLog(res.aiConfig.autoLog)
    setAiEnabled(res.aiConfig.aiEnabled !== false)
    setMultiplier(String(res.aiConfig.internalTokenMultiplier ?? 1))
    if (res.tokenStats.remainingTokens !== null) {
      setSyncRemaining(String(res.tokenStats.remainingTokens))
    }
    if (res.tokenStats.packageTotal) {
      setSyncTotal(String(res.tokenStats.packageTotal))
    }
    if (res.tokenStats.dailyAvgTokens) {
      setSyncDailyAvg(String(res.tokenStats.dailyAvgTokens))
    }
    if (res.tokenStats.tierLabel) {
      setSyncTier(res.tokenStats.tierLabel)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(new DOMException('Таймаут сессии', 'TimeoutError')), SESSION_TIMEOUT_MS)
    let active = true
    const load = async () => {
      try {
        const s = await api.getAdminSession(controller.signal)
        const settings = s.authenticated ? await api.getAdminSettings(controller.signal) : null
        if (!active) return
        setAdminInitialized(s.initialized)
        setIsDefaultPassword(s.isDefaultPassword)
        setSecureCookies(s.secureCookies)
        if (settings) {
          applyAdminData(settings)
          setAuthenticated(true)
        }
      } catch (error) {
        if (active) setSessionError(controller.signal.reason?.name === 'TimeoutError' && error instanceof Error
          ? error.message
          : 'Не удалось проверить сессию администратора. Повторите проверку.')
      } finally {
        window.clearTimeout(timer)
        if (active) setCheckingSession(false)
      }
    }
    void load()
    return () => {
      active = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [sessionAttempt])

  const confirmAdminSession = async (settings: AdminSettingsResponse) => {
    const session = await api.getAdminSession()
    if (!session.authenticated) {
      throw new Error('Браузер не сохранил сессию администратора. Откройте админку по HTTPS и проверьте, разрешены ли файлы cookie для этого адреса.')
    }
    applyAdminData(settings)
    setAuthenticated(true)
  }

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoginError('')
    if (setupPassword.trim().length < 12) {
      setLoginError('Пароль администратора должен содержать не менее 12 символов')
      return
    }
    if (setupPassword !== setupPasswordConfirm) {
      setLoginError('Пароли не совпадают')
      return
    }
    try {
      const res = await api.adminSetup(setupTokenInput.trim(), setupPassword)
      setAdminInitialized(true)
      setSetupTokenInput('')
      setSetupPassword('')
      setSetupPasswordConfirm('')
      await confirmAdminSession(res)
      await onConfigChanged()
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Ошибка первоначальной настройки')
    }
  }

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoginError('')
    try {
      const res = await api.adminLogin(loginPassword)
      setLoginPassword('')
      await confirmAdminSession(res)
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Ошибка входа')
    }
  }

  const handleLogout = async () => {
    setEndingSession(true)
    setErrorMsg('')
    try {
      await api.adminLogout()
      setAuthenticated(false)
      setData(null)
      onBackToApp?.()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'Не удалось завершить сессию')
    } finally {
      setEndingSession(false)
    }
  }

  const handleSaveAndCheck = async (runRemoteCheck: boolean) => {
    setErrorMsg('')
    setNotice('')
    if (runRemoteCheck) setCheckingKey(true)
    else setBusy(true)

    try {
      const payload: Record<string, unknown> = {
        baseUrl,
        checkUrl,
        balanceApiUrl,
        visionModel,
        textModel,
        autoLog,
        internalTokenMultiplier: Math.max(0.01, Number(multiplier || 1)),
      }
      if (apiKeyInput.trim()) {
        payload.apiKey = apiKeyInput.trim()
      }

      if (runRemoteCheck) {
        const res = await api.checkPositionKey(payload)
        applyAdminData(res)
        setApiKeyInput('')
        setNotice(res.tokenStats.lastCheckMessage)
        onNotify?.(res.tokenStats.lastCheckMessage)
      } else {
        const res = await api.saveAdminSettings(payload)
        applyAdminData(res)
        setApiKeyInput('')
        setNotice('Настройки сохранены')
        onNotify?.('Настройки сохранены')
      }
      await onConfigChanged()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Ошибка сохранения')
    } finally {
      setCheckingKey(false)
      setBusy(false)
    }
  }

  const handleSyncBalance = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErrorMsg('')
    try {
      const res = await api.syncPositionBalance({
        remainingTokens: Number(syncRemaining.replace(/\s+/g, '') || 0),
        packageTotal: Number(syncTotal.replace(/\s+/g, '') || 100000000),
        dailyAvgTokens: syncDailyAvg ? Number(syncDailyAvg.replace(/\s+/g, '')) : undefined,
        tierLabel: syncTier,
      })
      applyAdminData(res)
      setShowSyncForm(false)
      setNotice('Шкала остатка токенов обновлена')
      onNotify?.('Шкала остатка токенов обновлена')
      await onConfigChanged()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Ошибка обновления шкалы')
    } finally {
      setBusy(false)
    }
  }

  if (checkingSession) {
    return (
      <div className="py-12 flex justify-center text-[var(--text-secondary)] text-sm">
        <Loader2 className="w-5 h-5 animate-spin mr-2 text-[var(--accent-ink)]" />
        Проверка сессии администратора...
      </div>
    )
  }

  if (sessionError) {
    return (
      <main className="admin-login bio-card glass space-y-3">
        <h2 className="text-xl font-extrabold text-[var(--text-primary)]">Проверка сессии администратора</h2>
        <p role="alert" className="text-sm text-[var(--text-secondary)]">{sessionError}</p>
        <button type="button" className="pill-btn accent px-5 py-2.5" onClick={() => {
          setSessionError('')
          setCheckingSession(true)
          setSessionAttempt((attempt) => attempt + 1)
        }}>Повторить</button>
      </main>
    )
  }

  const { protocol, hostname } = window.location
  if (secureCookies && protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    return (
      <main className="admin-login bio-card glass space-y-3">
        <h2 className="text-xl font-extrabold text-[var(--text-primary)]">Для входа в админку нужен HTTPS</h2>
        <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
          Откройте /admin на HTTPS-домене приложения из Coolify. На временном HTTP-адресе браузер не сможет сохранить защищённую сессию.
        </p>
      </main>
    )
  }

  if (!adminInitialized) {
    return (
      <main className="admin-login bio-card glass space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="w-12 h-12 rounded-2xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center">
            <KaloriumIcon name="kalorium" className="w-8 h-8" />
          </div>
          {onBackToApp && (
            <button type="button" onClick={onBackToApp} className="pill-btn flex-none px-3.5 py-1.5 text-xs">
              ← На главную
            </button>
          )}
        </div>
        <div>
          <h2 className="text-xl font-extrabold text-[var(--text-primary)]">Первоначальная настройка</h2>
          <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
            Создайте первого администратора DIETICA. Укажите ключ установки из переменных Coolify и задайте надёжный пароль (от 12 символов).
          </p>
        </div>

        <form onSubmit={handleSetup} className="space-y-3">
          <input
            type="password"
            value={setupTokenInput}
            onChange={(e) => setSetupTokenInput(e.target.value)}
            placeholder="Ключ установки (SETUP_TOKEN из Coolify)"
            autoComplete="off"
            required
            className="bio-input"
            autoFocus
          />
          <input
            type="password"
            value={setupPassword}
            onChange={(e) => setSetupPassword(e.target.value)}
            placeholder="Пароль администратора (от 12 символов)"
            autoComplete="new-password"
            required
            minLength={12}
            className="bio-input"
          />
          <input
            type="password"
            value={setupPasswordConfirm}
            onChange={(e) => setSetupPasswordConfirm(e.target.value)}
            placeholder="Повторите пароль администратора"
            autoComplete="new-password"
            required
            minLength={12}
            className="bio-input"
          />
          {loginError && <div className="text-xs text-[var(--c-danger)]">{loginError}</div>}
          <button type="submit" className="pill-btn accent w-full py-2.5">
            Создать администратора
          </button>
        </form>
      </main>
    )
  }

  if (!authenticated) {
    return (
      <main className="admin-login bio-card glass space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="w-12 h-12 rounded-2xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center">
            <KaloriumIcon name="kalorium" className="w-8 h-8" />
          </div>
          {onBackToApp && (
            <button type="button" onClick={onBackToApp} className="pill-btn flex-none px-3.5 py-1.5 text-xs">
              ← Вернуться в дневник
            </button>
          )}
        </div>
        <div>
          <h2 className="text-xl font-extrabold text-[var(--text-primary)]">Админ-аккаунт</h2>
          <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
            Введите пароль администратора, чтобы открыть настройки сервиса и журнал запросов.
          </p>
        </div>

        <form onSubmit={handleLogin} className="space-y-3">
          <input
            type="password"
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            placeholder="Пароль администратора"
            autoComplete="current-password"
            className="bio-input"
            autoFocus
          />
          {loginError && <div className="text-xs text-[var(--c-danger)]">{loginError}</div>}
          <button type="submit" className="pill-btn accent w-full py-2.5">
            Войти в админ-панель
          </button>
        </form>
      </main>
    )
  }

  const stats = data?.tokenStats
  const packageTotal = Math.max(1, stats?.packageTotal || 100_000_000)
  const remaining = stats?.remainingTokens
  const used =
    remaining !== null && remaining !== undefined
      ? Math.max(0, packageTotal - remaining)
      : stats?.usedTokens || 0
  const remainingPercent =
    remaining !== null && remaining !== undefined
      ? Math.max(0, Math.min(100, (remaining / packageTotal) * 100))
      : 0
  const usedPercent =
    remaining !== null && remaining !== undefined
      ? Math.max(0, Math.min(100, (used / packageTotal) * 100))
      : 0

  const rawAvailable = (stats?.availableModels || []).filter(
    (m) => m !== 'gpt-image-2' && m !== 'gpt-image-2.5' && m !== 'codex-auto-review',
  )
  const modelChoices = Array.from(
    new Set(
      rawAvailable.length > 0
        ? rawAvailable
        : [visionModel, textModel, 'gemini-3.8-flash', 'gpt-5.4-mini', 'gpt-5.4', 'claude-sonnet-5'],
    ),
  ).filter(Boolean)
  const photoModels = [...new Set([visionModel, ...modelChoices.filter((model) =>
    /^(?:gpt-(?:4o|5|6)|claude|gemini|grok)/i.test(model) && !/codex|embed|whisper|tts|image/i.test(model),
  )])].filter(Boolean)

  return (
    <div className="admin-shell">
      <aside className="admin-rail glass">
        <div className="admin-brand">
          <KaloriumIcon name="kalorium" className="w-8 h-8" />
          <div className="min-w-0">
            <div className="brand-title">DIETICA</div>
            <div className="brand-sub">Администрирование</div>
          </div>
        </div>
        <nav className="admin-nav" aria-label="Разделы администрирования">
          {adminSections.map((item) => (
            <button key={item.id} type="button" className={`nav-btn ${section === item.id ? 'active' : ''}`}
              aria-current={section === item.id ? 'page' : undefined}
              onClick={() => { setSection(item.id); setErrorMsg(''); setNotice(''); window.scrollTo(0, 0) }}>
              <KaloriumIcon name={item.icon} className="w-5 h-5" />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      </aside>
      <main className="admin-workspace space-y-5">
      {/* Заголовок админ-панели */}
      <div className="bio-card glass flex flex-wrap items-center justify-between gap-3">
        <div className="section-leading gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center">
            <KaloriumIcon name={adminSections.find((item) => item.id === section)?.icon || 'position-api'} className="w-6 h-6" />
          </div>
          <div>
            <h2 className="font-extrabold text-[var(--text-primary)] text-base">
              {adminSections.find((item) => item.id === section)?.label}
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              Административный кабинет
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onBackToApp && (
            <button type="button" onClick={onBackToApp} className="pill-btn flex-none px-3.5 text-xs">
              <KaloriumIcon name="vlevo" className="w-4 h-4" /> В дневник
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleLogout()}
            disabled={endingSession}
            className="pill-btn flex-none px-4"
          >
            <KaloriumIcon name="vyiti" className="w-4 h-4" />
            Выйти
          </button>
        </div>
      </div>

      {errorMsg && <p role="alert" className="bio-card glass text-sm text-[var(--c-danger)]">{errorMsg}</p>}
      {notice && <p role="status" className="bio-card glass text-sm text-[var(--accent-ink)]">{notice}</p>}
      {section === 'catalog' && <AdminFoodCatalog />}
      {section === 'max' && <AdminMaxSettings />}
      {section === 'stats' && <AdminMaxStatistics />}
      <div hidden={section !== 'ai'} className="space-y-5">
      {/* Быстрый рубильник ИИ */}
      <section
        className="bio-card glass flex flex-wrap items-center justify-between gap-3"
        style={{
          borderColor: aiEnabled ? 'var(--accent-border)' : 'rgba(251, 191, 36, 0.35)',
          background: aiEnabled ? 'var(--accent-soft)' : 'rgba(251, 191, 36, 0.08)',
        }}
      >
        <div className="space-y-1 max-w-2xl">
          <div className="font-bold text-sm text-[var(--text-primary)] flex items-center gap-2">
            <span
              className="dot"
              style={{
                width: 9,
                height: 9,
                background: aiEnabled ? 'var(--accent-1)' : 'var(--c-fat)',
                boxShadow: aiEnabled ? '0 0 10px var(--accent-1)' : 'none',
              }}
            />
            <span>{aiEnabled ? 'ИИ включён (работает через PositionAPI)' : 'ИИ отключён (режим без API-ключа)'}</span>
          </div>
          <p className="text-xs text-[var(--text-secondary)]">
            {aiEnabled
              ? 'Фото, сложные фразы и подробные советы по питанию обращаются по ключу. Можно временно отключить для проверки базового режима.'
              : 'Доступны голосовой и текстовый ввод по каталогу и базовый расчёт.'}
          </p>
        </div>

        <label className="flex items-center gap-3 cursor-pointer text-xs font-bold">
          <span style={{ color: aiEnabled ? 'var(--accent-ink)' : 'var(--c-fat)' }}>
            {aiEnabled ? 'Активен' : 'Автономный'}
          </span>
          <span className="switch">
            <input
              type="checkbox"
              checked={aiEnabled}
              disabled={busy}
              onChange={async (e) => {
                const nextVal = e.target.checked
                setBusy(true)
                setErrorMsg('')
                try {
                  const res = await api.saveAdminSettings({ aiEnabled: nextVal })
                  applyAdminData(res)
                  const msg = nextVal
                    ? 'ИИ включён — распознавание фото и советы снова используют PositionAPI'
                    : 'ИИ отключён — приложение переведено в автономный режим'
                  setNotice(msg)
                  onNotify?.(msg)
                  await onConfigChanged()
                } catch (err) {
                  setErrorMsg(err instanceof Error ? err.message : 'Не удалось переключить режим ИИ')
                } finally {
                  setBusy(false)
                }
              }}
            />
            <span className="switch-track">
              <span className="switch-thumb" />
            </span>
          </span>
        </label>
      </section>

      {/* Карточка баланса токенов PositionAPI */}
      <section className="rounded-3xl bg-[#0b101d] text-slate-100 border border-white/10 p-5 sm:p-6 shadow-2xl space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
              Баланс сервиса PositionAPI
            </div>
            <div className="flex items-center gap-2 mt-1">
              {stats?.lastCheckStatus === 'ok' ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--accent-ink)]">
                  <KaloriumIcon name="podtverzhdeno" className="w-4 h-4" />
                  Ключ проверен и активен
                </span>
              ) : stats?.lastCheckStatus === 'invalid' || stats?.lastCheckStatus === 'no_balance' ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-400">
                  <KaloriumIcon name="preduprezhdenie" className="interface-icon-warning w-4 h-4" />
                  {stats.lastCheckMessage}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-300">
                  <KaloriumIcon name="preduprezhdenie" className="interface-icon-warning w-4 h-4" />
                  {stats?.lastCheckMessage || 'Укажите ключ и нажмите проверку'}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={checkUrl || 'https://positionapi.top/check'}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-xl bg-slate-800/90 hover:bg-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5 border border-slate-700"
            >
              <span>Открыть positionapi.top/check</span>
              <KaloriumIcon name="vneshnyaya-ssylka" className="w-3.5 h-3.5" />
            </a>
            <button
              type="button"
              onClick={() => setShowSyncForm((v) => !v)}
              className="px-3 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-xs font-semibold border border-sky-500/30"
            >
              Калибровать остаток
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <div className="rounded-2xl bg-[#111829] border border-slate-800/90 p-3">
            <div className="text-[11px] text-slate-400">Запросы</div>
            <div className="text-lg font-bold text-white mt-1 mono">{formatNum(stats?.requestsTotal)}</div>
          </div>
          <div className="rounded-2xl bg-[#111829] border border-slate-800/90 p-3">
            <div className="text-[11px] text-slate-400">Израсходовано</div>
            <div className="text-lg font-bold text-white mt-1 mono">{formatCompactMillions(used)}</div>
          </div>
          <div className="rounded-2xl bg-[#111829] border border-slate-800/90 p-3">
            <div className="text-[11px] text-slate-400">Токенов в пакете</div>
            <div className="text-lg font-bold text-white mt-1 mono">{formatCompactMillions(packageTotal)}</div>
          </div>
          <div className="rounded-2xl bg-[#111829] border border-slate-800/90 p-3">
            <div className="text-[11px] text-slate-400">Первый запрос</div>
            <div className="text-xs font-semibold text-slate-200 mt-2 mono">{formatDateRu(stats?.firstRequestAt)}</div>
          </div>
          <div className="rounded-2xl bg-[#111829] border border-slate-800/90 p-3 col-span-2 sm:col-span-1">
            <div className="text-[11px] text-slate-400">Последний запрос</div>
            <div className="text-xs font-semibold text-slate-200 mt-2 mono">{formatDateRu(stats?.lastRequestAt)}</div>
          </div>
        </div>

        <div className="rounded-2xl bg-[#111829] border border-slate-800 p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] tracking-widest uppercase text-slate-400 font-semibold">
              ОСТАТОК ТОКЕНОВ
            </span>
            <span className="text-[11px] px-2.5 py-1 rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)] border border-[var(--accent-border)] font-semibold">
              {stats?.tierLabel || 'Стартовый ключ (+10%)'}
            </span>
          </div>

          <div className="flex flex-wrap items-baseline gap-2.5 mono">
            <span className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              {remaining !== null && remaining !== undefined ? formatNum(remaining) : 'Не синхронизирован'}
            </span>
            {remaining !== null && remaining !== undefined && (
              <span className="text-xs sm:text-sm text-slate-400">
                из {formatNum(packageTotal)} · израсходовано {formatNum(used)} (
                {usedPercent.toFixed(1).replace('.', ',')}%)
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="h-4 rounded-full bg-slate-800 overflow-hidden p-0.5 border border-slate-700/70">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  remainingPercent < 15
                    ? 'bg-gradient-to-r from-rose-500 to-amber-500'
                    : 'bg-gradient-to-r from-sky-400 to-cyan-300'
                }`}
                style={{ width: `${remaining !== null && remaining !== undefined ? remainingPercent : 0}%` }}
              />
            </div>
            {remaining !== null && remaining !== undefined && (
              <div className="flex justify-between text-[11px] text-slate-400 mono">
                <span className="text-sky-300 font-semibold">
                  Осталось: {remainingPercent.toFixed(1).replace('.', ',')}% ({formatNum(remaining)})
                </span>
                <span>
                  Израсходовано: {usedPercent.toFixed(1).replace('.', ',')}% ({formatNum(used)})
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 mono">
            <span>
              Средний расход:{' '}
              {stats?.dailyAvgTokens
                ? `~${formatCompactMillions(stats.dailyAvgTokens)} токенов/день`
                : 'считается по мере работы'}
              {stats?.estimatedDaysLeft ? ` · хватит примерно на ${stats.estimatedDaysLeft} дн.` : ''}
            </span>
            <span>
              Списано приложением: {formatNum(stats?.appTokensUsed)} ({stats?.appRequests || 0} запр.)
            </span>
          </div>
        </div>

        {showSyncForm && (
          <form onSubmit={handleSyncBalance} className="rounded-2xl bg-slate-900/90 border border-sky-500/30 p-4 space-y-3">
            <div className="text-xs text-slate-300">
              Перенесите цифры со шкалы positionapi.top/check — дальше приложение будет автоматически вычитать токены
              после каждого запроса:
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
              <label className="text-[11px] text-slate-400">
                Остаток токенов
                <input
                  type="text"
                  value={syncRemaining}
                  onChange={(e) => setSyncRemaining(e.target.value)}
                  className="mt-1 w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm mono"
                />
              </label>
              <label className="text-[11px] text-slate-400">
                Токенов в пакете
                <input
                  type="text"
                  value={syncTotal}
                  onChange={(e) => setSyncTotal(e.target.value)}
                  className="mt-1 w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm mono"
                />
              </label>
              <label className="text-[11px] text-slate-400">
                Средний расход в день
                <input
                  type="text"
                  value={syncDailyAvg}
                  onChange={(e) => setSyncDailyAvg(e.target.value)}
                  placeholder="например 745800"
                  className="mt-1 w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm mono"
                />
              </label>
              <label className="text-[11px] text-slate-400">
                Уровень ключа
                <input
                  type="text"
                  value={syncTier}
                  onChange={(e) => setSyncTier(e.target.value)}
                  className="mt-1 w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSyncForm(false)}
                className="px-3 py-1.5 rounded-xl bg-slate-800 text-xs text-slate-300"
              >
                Отмена
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-1.5 rounded-xl bg-sky-500 hover:bg-sky-600 text-slate-950 font-bold text-xs"
              >
                Применить к шкале
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Настройки ключа и моделей */}
      <section className="bio-card glass space-y-4">
        <div className="section-title text-base">Подключение API-ключа и выбор моделей</div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
              API-ключ PositionAPI
              {data?.aiConfig.hasKey && (
                <span className="ml-2 font-normal normal-case" style={{ color: 'var(--accent-ink)' }}>
                  (сейчас: {data.aiConfig.maskedKey})
                </span>
              )}
            </label>
            <div className="flex gap-2">
              <input
                type={showKey ? 'text' : 'password'}
                name="kalorium-admin-api-key"
                autoComplete="new-password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={data?.aiConfig.hasKey ? 'Вставьте новый ключ, чтобы заменить' : 'Вставьте ваш ключ API'}
                className="bio-input flex-1"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="icon-btn"
                title="Показать / скрыть"
              >
                <KaloriumIcon name={showKey ? 'skryt-parol' : 'pokazat-parol'} className="w-4 h-4" />
              </button>
              {data?.aiConfig.hasKey && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      const res = await api.saveAdminSettings({ clearApiKey: true })
                      applyAdminData(res)
                      setApiKeyInput('')
                      setNotice('Ключ удалён')
                      await onConfigChanged()
                    } finally {
                      setBusy(false)
                    }
                  }}
                  className="pill-btn flex-none px-3 text-[var(--c-danger)]"
                >
                  Сбросить
                </button>
              )}
            </div>
          </div>

          <label className="space-y-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
            Базовая ссылка API
            <input
              type="url"
              name="kalorium-admin-base-url"
              autoComplete="off"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="bio-input font-normal"
            />
          </label>

          <label className="space-y-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
            Ссылка проверки остатка
            <input
              type="url"
              name="kalorium-admin-check-url"
              autoComplete="off"
              value={checkUrl}
              onChange={(e) => setCheckUrl(e.target.value)}
              className="bio-input font-normal"
            />
          </label>

          <label className="space-y-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
            Точный JSON-адрес остатка (необязательно)
            <input
              type="url"
              name="kalorium-admin-balance-url"
              autoComplete="off"
              value={balanceApiUrl}
              onChange={(e) => setBalanceApiUrl(e.target.value)}
              placeholder="Например https://positionapi.top/api/check?key={key}"
              className="bio-input font-normal"
            />
          </label>

          <label className="space-y-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
            Модель для камеры / фото еды
            <select value={visionModel} onChange={(e) => setVisionModel(e.target.value)} className="bio-select font-normal">
              {photoModels.map((m) => (
                <option key={m} value={m}>
                  {describeModelOption(m, 'vision')}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)] block">
            Модель для разбора текста и советов
            <select value={textModel} onChange={(e) => setTextModel(e.target.value)} className="bio-select font-normal">
              {modelChoices.map((m) => (
                <option key={m} value={m}>
                  {describeModelOption(m, 'text')}
                </option>
              ))}
            </select>
          </label>
        </div>

        <p className="text-xs text-[var(--text-muted)]">
          Рекомендация для DIETICA: для фото и голоса лучше всего подходят <strong className="text-[var(--text-secondary)]">gemini-3.8-flash</strong> или <strong className="text-[var(--text-secondary)]">gpt-5.4-mini</strong>. Модели DeepSeek и GLM работают только с текстом.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-[var(--glass-border)]">
          <label className="flex items-center gap-2.5 text-xs text-[var(--text-secondary)] cursor-pointer">
            <span className="switch">
              <input type="checkbox" checked={autoLog} onChange={(e) => setAutoLog(e.target.checked)} />
              <span className="switch-track">
                <span className="switch-thumb" />
              </span>
            </span>
            <span>Автоматически записывать уверенно распознанные блюда</span>
          </label>

          <label className="flex items-center gap-2.5 text-xs text-[var(--text-secondary)]">
            <span>Коэффициент внутренних токенов:</span>
            <input
              type="number"
              step="0.1"
              min="0.01"
              value={multiplier}
              onChange={(e) => setMultiplier(e.target.value)}
              className="bio-input mono w-24 py-1.5 text-center"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            disabled={checkingKey || busy}
            onClick={() => void handleSaveAndCheck(true)}
            className="pill-btn accent flex-none px-5 py-2.5"
          >
            {checkingKey ? <Loader2 className="w-4 h-4 animate-spin" /> : <KaloriumIcon name="obnovit" className="w-4 h-4" />}
            <span>Проверить ключ и обновить остаток</span>
          </button>

          <button
            type="button"
            disabled={checkingKey || busy}
            onClick={() => void handleSaveAndCheck(false)}
            className="pill-btn flex-none px-5 py-2.5"
          >
            Сохранить без проверки
          </button>
        </div>
      </section>
      </div>

      {/* Журнал запросов и безопасность */}
      {section === 'logs' && (
        <section className="bio-card glass space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="section-title text-sm">Журнал запросов ключа</h3>
            {(data?.usageLogs.length || 0) > 0 && (
              <button
                type="button"
                onClick={async () => {
                  const res = await api.clearAdminLogs()
                  applyAdminData(res)
                }}
                className="text-xs text-[var(--text-muted)] hover:text-[var(--c-danger)] font-semibold"
              >
                Очистить
              </button>
            )}
          </div>

          {!data?.usageLogs.length ? (
            <p className="text-xs text-[var(--text-muted)] py-6 text-center">Пока не было обращений к PositionAPI.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-[var(--text-muted)] border-b border-[var(--glass-border)]">
                  <tr>
                    <th className="py-2 pr-3">Время</th>
                    <th className="py-2 pr-3">Действие</th>
                    <th className="py-2 pr-3">Модель</th>
                    <th className="py-2 pr-3 text-right">Токены</th>
                    <th className="py-2 text-right">Статус</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-border)] mono">
                  {data.usageLogs.slice(0, 20).map((log) => (
                    <tr key={log.id}>
                      <td className="py-2.5 pr-3 text-[var(--text-muted)] whitespace-nowrap">{formatDateRu(log.at)}</td>
                      <td className="py-2.5 pr-3 text-[var(--text-primary)] font-sans max-w-[180px] truncate">
                        {log.summary || log.action}
                      </td>
                      <td className="py-2.5 pr-3 text-[var(--text-secondary)]">{log.model}</td>
                      <td className="py-2.5 pr-3 text-right font-bold">{formatNum(log.internalSpent)}</td>
                      <td className="py-2.5 text-right">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            log.status === 'ok'
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                              : 'bg-[var(--c-danger)]/15 text-[var(--c-danger)]'
                          }`}
                        >
                          {log.status === 'ok' ? `${log.latencyMs} мс` : 'ошибка'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {section === 'security' && (
        <section className="bio-card glass space-y-3">
          <h3 className="section-title text-sm">Пароль администратора</h3>
          <p className="text-xs text-[var(--text-muted)] leading-relaxed">
            Вы можете в любой момент обновить пароль от админ-аккаунта. При утере доступа используйте команду восстановления на сервере.
          </p>
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Новый пароль (от 12 символов)"
            autoComplete="new-password"
            className="bio-input"
          />
          <button
            type="button"
            disabled={newPassword.trim().length < 12}
            onClick={async () => {
              await api.changeAdminPassword(newPassword.trim())
              setNewPassword('')
              setIsDefaultPassword(false)
              setNotice('Пароль администратора обновлён')
              onNotify?.('Пароль администратора обновлён')
            }}
            className="pill-btn accent w-full py-2.5"
          >
            Сменить пароль
          </button>
        </section>
      )}
      </main>
    </div>
  )
}
