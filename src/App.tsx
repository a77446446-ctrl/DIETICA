import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, Plus } from 'lucide-react'
import type { AiFoodJob, AppState, AuthSessionState, DiaryEntry, FoodAnalysisMode, FoodItem, MealType, UserProfile } from '@/types'
import { BUILTIN_FOODS } from '@/data/foods'
import { api, SESSION_TIMEOUT_MS } from '@/lib/api'
import { getMaxLaunchData } from '@/lib/max'
import { calculateDailyTargets, getTodayIso, shiftIsoDate, summarizeEntries } from '@/lib/nutrition'
import { DiaryView } from '@/components/DiaryView'
import { FoodDatabaseView } from '@/components/FoodDatabaseView'
import { ProgressAndTipsView } from '@/components/ProgressAndTipsView'
import { AdminPanelView } from '@/components/AdminPanelView'
import { SettingsView } from '@/components/SettingsView'
import { AiAssistantModal } from '@/components/AiAssistantModal'
import { KaloriumIcon, KaloriumLogo } from '@/components/KaloriumIcons'

type ActiveTab = 'diary' | 'database' | 'progress' | 'settings' | 'admin'
type ToastItem = { id: number; text: string }

function isAdminEntryUrl(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const rawPath = decodeURIComponent(window.location.pathname || '').replace(/\/+$/, '').toLowerCase()
    const rawHash = decodeURIComponent(window.location.hash || '').replace(/\/+$/, '').toLowerCase()
    const rawSearch = (window.location.search || '').toLowerCase()
    const host = (window.location.hostname || '').toLowerCase()
    if (host.startsWith('admin.') && rawPath !== '/diary') return true
    if (
      rawPath === '/admin' ||
      rawPath === '/админ' ||
      rawPath.endsWith('/admin') ||
      rawPath.endsWith('.admin')
    ) {
      return true
    }
    if (rawHash === '#admin' || rawHash === '#/admin' || rawHash === '#админ') {
      return true
    }
    if (/(?:^\?|&)admin(?:=1|=true|&|$)/.test(rawSearch)) {
      return true
    }
  } catch {
    // Некорректный адрес открывает дневник.
  }
  return false
}

function formatTopbarDate(iso: string, todayIso: string): string {
  const yesterdayIso = shiftIsoDate(todayIso, -1)
  const tomorrowIso = shiftIsoDate(todayIso, 1)
  const dt = new Date(`${iso}T12:00:00`)
  const shortDate = dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '')
  if (iso === todayIso) return `Сегодня, ${shortDate}`
  if (iso === yesterdayIso) return `Вчера, ${shortDate}`
  if (iso === tomorrowIso) return `Завтра, ${shortDate}`
  return dt.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' }).replace('.', '')
}

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [authSession, setAuthSession] = useState<AuthSessionState | null>(null)
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login')
  const [authUsername, setAuthUsername] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authDisplayName, setAuthDisplayName] = useState('')
  const [authError, setAuthError] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [maxGate, setMaxGate] = useState<{ launchUrl: string | null; message: string; retry?: boolean } | null>(null)
  const [tab, setTab] = useState<ActiveTab>(() => (isAdminEntryUrl() ? 'admin' : 'diary'))
  const [selectedDate, setSelectedDate] = useState(getTodayIso())
  const [reviewRequest, setReviewRequest] = useState<{ date: string; at: Date } | null>(null)
  const [dbDefaultMeal, setDbDefaultMeal] = useState<MealType>('lunch')

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('kalorium-theme') === 'light' ? 'light' : 'dark'
    } catch {
      return 'dark'
    }
  })

  const [omniText, setOmniText] = useState('')
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const [aiModalOpen, setAiModalOpen] = useState(false)
  const [aiModalMode, setAiModalMode] = useState<FoodAnalysisMode | 'barcode'>('text')
  const [aiModalMeal, setAiModalMeal] = useState<MealType | undefined>(undefined)
  const [aiInitialQuery, setAiInitialQuery] = useState<string | undefined>(undefined)
  const [aiAutoVoice, setAiAutoVoice] = useState(false)
  const [bgAiJob, setBgAiJob] = useState<AiFoodJob | null>(null)
  const bgJobAutoOpenedRef = useRef<string | null>(null)
  const waterEpochRef = useRef(0)
  const stepsEpochRef = useRef(0)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const [pendingTab, setPendingTab] = useState<ActiveTab | null>(null)
  const [savingBeforeLeave, setSavingBeforeLeave] = useState(false)
  const settingsSaveRef = useRef<(() => Promise<boolean>) | null>(null)

  const notify = useCallback((text: string) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-3), { id, text }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 3000)
  }, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('kalorium-theme', theme)
    } catch {
      // ignore storage failure
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]')
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'light' ? '#EEF1F6' : '#15181E')
    }
  }, [theme])

  const loadState = useCallback(async () => {
    setLoading(true)
    const signal = AbortSignal.timeout(SESSION_TIMEOUT_MS)
    let launchConfig: Awaited<ReturnType<typeof api.getMaxLaunchConfig>> | undefined
    try {
      const session = await api.getAuthSession(signal)
      setAuthSession(session)

      if (!session.adminInitialized) {
        setState(null)
        setMaxGate(null)
        setError('')
        return
      }

      if (session.maxMode) {
        launchConfig = { enabled: true, launchUrl: session.launchUrl }
        const initData = getMaxLaunchData()
        if (!initData) {
          setState(null)
          setMaxGate({
            launchUrl: session.launchUrl,
            message: session.launchUrl
              ? 'Откройте DIETICA через MAX, чтобы войти в личный дневник.'
              : 'Подключение MAX ещё не настроено.',
          })
          return
        }
        await api.openMaxSession(initData, signal)
      } else if (!session.authenticated) {
        setState(null)
        setMaxGate(null)
        setError('')
        return
      }

      const data = await api.getState(signal)
      setState(data)
      setMaxGate(null)
      setError('')

      try {
        const { job } = await api.getLatestAiFoodJob(signal)
        if (job) {
          setBgAiJob(job)
          if ((job.status === 'completed' || job.status === 'failed') && bgJobAutoOpenedRef.current !== job.id) {
            bgJobAutoOpenedRef.current = job.id
            setAiModalMode(job.mode)
            setAiModalMeal(job.mealHint)
            setAiInitialQuery(undefined)
            setAiAutoVoice(false)
            setAiModalOpen(true)
          }
        }
      } catch {
        // Не блокируем вход в дневник при ошибке проверки фоновой задачи
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Не удалось подключиться к серверу приложения'
      if (launchConfig?.enabled) {
        setState(null)
        setMaxGate({ launchUrl: launchConfig.launchUrl, message, retry: signal.aborted })
      } else {
        setError(message)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setAuthError('')
    setAuthBusy(true)
    try {
      if (authMode === 'register') {
        await api.registerUser({
          username: authUsername.trim(),
          password: authPassword,
          displayName: authDisplayName.trim() || undefined,
        })
      } else {
        await api.loginUser({
          username: authUsername.trim(),
          password: authPassword,
        })
      }
      setAuthPassword('')
      await loadState()
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Не удалось выполнить вход')
    } finally {
      setAuthBusy(false)
    }
  }

  const handleUserLogout = async () => {
    await api.logoutUser()
    setState(null)
    await loadState()
  }

  const isAdminTab = tab === 'admin'
  useEffect(() => {
    if (!isAdminTab) void loadState()
  }, [isAdminTab, loadState])

  useEffect(() => {
    if (!bgAiJob || (bgAiJob.status !== 'queued' && bgAiJob.status !== 'processing')) return
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const { job } = await api.getAiFoodJob(bgAiJob.id)
          if (cancelled || !job) return
          setBgAiJob((prev) => (prev ? { ...job, imageBase64: job.imageBase64 ?? prev.imageBase64 } : job))
          if (job.status === 'completed' || job.status === 'failed') {
            if (!aiModalOpen && bgJobAutoOpenedRef.current !== job.id) {
              bgJobAutoOpenedRef.current = job.id
              setAiModalMode(job.mode)
              setAiModalMeal(job.mealHint)
              setAiInitialQuery(undefined)
              setAiAutoVoice(false)
              setAiModalOpen(true)
            }
          }
        } catch (err) {
          const status = (err as { status?: number })?.status
          if (!cancelled && status === 404) setBgAiJob(null)
        }
      })()
    }, 1400)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [bgAiJob?.id, bgAiJob?.status, aiModalOpen])

  const dismissBgAiJob = useCallback(
    async (jobId?: string) => {
      const targetId = jobId || bgAiJob?.id
      setBgAiJob(null)
      if (targetId) {
        try {
          await api.deleteAiFoodJob(targetId)
        } catch {
          // ignore cleanup errors
        }
      }
    },
    [bgAiJob?.id],
  )

  const allFoods = useMemo<FoodItem[]>(() => {
    if (!state) return BUILTIN_FOODS
    return [...state.customFoods, ...BUILTIN_FOODS]
  }, [state])

  const targets = useMemo(() => calculateDailyTargets(state?.profile), [state])

  useEffect(() => {
    if (!authSession?.maxMode || !window.visualViewport) return
    const root = document.documentElement
    const viewport = window.visualViewport
    const updateViewport = () => {
      root.style.setProperty('--max-visible-height', `${Math.floor(viewport.height)}px`)
      root.style.setProperty('--max-visible-top', `${Math.round(viewport.offsetTop)}px`)
      root.toggleAttribute('data-max-keyboard', root.clientHeight - viewport.height > 100)
    }
    updateViewport()
    viewport.addEventListener('resize', updateViewport)
    viewport.addEventListener('scroll', updateViewport)
    return () => {
      viewport.removeEventListener('resize', updateViewport)
      viewport.removeEventListener('scroll', updateViewport)
      root.style.removeProperty('--max-visible-height')
      root.style.removeProperty('--max-visible-top')
      root.removeAttribute('data-max-keyboard')
    }
  }, [authSession?.maxMode])

  // Синхронизируем динамический цветовой сдвиг при переборе калорий (body.is-overage)
  useEffect(() => {
    if (!state) {
      document.body.classList.remove('is-overage')
      return
    }
    const dayEntries = state.diary.filter((e) => e.date === selectedDate)
    const totals = summarizeEntries(dayEntries)
    const burned = state.stepsByDate[selectedDate]?.burnedKcal || 0
    const effectiveGoal = targets.kcal + Math.round(burned * 0.5)
    document.body.classList.toggle('is-overage', tab !== 'admin' && targets.kcal > 0 && totals.kcal > effectiveGoal)
  }, [state, selectedDate, targets.kcal, tab])

  const handleOpenAi = useCallback(
    (
      mode: FoodAnalysisMode | 'barcode',
      mealHint?: MealType,
      initialQuery?: string,
      autoStartVoice = false,
    ) => {
      setAiModalMode(mode)
      setAiModalMeal(mealHint)
      setAiInitialQuery(initialQuery)
      setAiAutoVoice(autoStartVoice)
      setAiModalOpen(true)
    },
    [],
  )

  useEffect(() => {
    if (tab === 'admin' || aiModalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        handleOpenAi('text')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [tab, aiModalOpen, handleOpenAi])

  const handleOmniSubmit = () => {
    const query = omniText.trim()
    if (!query) return
    setOmniText('')
    handleOpenAi('text', undefined, query)
  }

  const handleAddDiaryItems = async (
    items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>,
    replaceIds: string[] = [],
  ) => {
    const res = await api.addDiaryItems(items, replaceIds)
    const replaced = new Set(replaceIds)
    setState((prev) =>
      prev
        ? {
            ...prev,
            diary: [...res.created, ...prev.diary.filter((entry) => !replaced.has(entry.id))],
            recentFoodIds: res.recentFoodIds,
            customFoods: res.addedFoods?.length
              ? [...res.addedFoods, ...prev.customFoods.filter((food) => !res.addedFoods?.some((added) => added.id === food.id))]
              : prev.customFoods,
            catalogTotal: res.catalogTotal ?? prev.catalogTotal,
          }
        : prev,
    )
    return res.created
  }

  const handleDeleteDiaryItems = async (ids: string[]) => {
    for (const id of ids) {
      await api.deleteDiaryItem(id)
    }
    const idSet = new Set(ids)
    setState((prev) =>
      prev
        ? {
            ...prev,
            diary: prev.diary.filter((entry) => !idSet.has(entry.id)),
          }
        : prev,
    )
  }

  const handleUpdateDiaryEntry = async (id: string, patch: Partial<DiaryEntry>) => {
    const { entry } = await api.updateDiaryItem(id, patch)
    setState((prev) =>
      prev
        ? {
            ...prev,
            diary: prev.diary.map((item) => (item.id === id ? entry : item)),
          }
        : prev,
    )
    notify('Запись обновлена')
  }

  const handleDeleteSingleEntry = async (id: string) => {
    await api.deleteDiaryItem(id)
    setState((prev) =>
      prev ? { ...prev, diary: prev.diary.filter((item) => item.id !== id) } : prev,
    )
    notify('Запись удалена')
  }

  const handleCopyYesterdayMeal = async (meal: MealType) => {
    const yesterday = shiftIsoDate(selectedDate, -1)
    const { copied } = await api.copyDiaryMeal(yesterday, selectedDate, meal)
    if (copied.length > 0) {
      setState((prev) => (prev ? { ...prev, diary: [...copied, ...prev.diary] } : prev))
      notify('Скопирован приём пищи со вчера')
    } else {
      notify('Вчера в этом приёме записей не было')
    }
  }

  const handleSetWater = async (ml: number) => {
    const nextMl = Math.max(0, Math.round(ml))
    const date = selectedDate
    const epoch = ++waterEpochRef.current
    setState((prev) => (prev ? { ...prev, waterByDate: { ...prev.waterByDate, [date]: nextMl } } : prev))
    try {
      const { waterByDate } = await api.setWater(date, nextMl)
      if (epoch === waterEpochRef.current) {
        setState((prev) => (prev ? { ...prev, waterByDate } : prev))
      }
    } catch {
      // ignore transient network error while keeping optimistic value
    }
  }

  const handleSetSteps = async (steps: number, extra?: { runKm?: number; workoutMin?: number }) => {
    const nextSteps = Math.max(0, Math.round(steps))
    const date = selectedDate
    const epoch = ++stepsEpochRef.current
    const prevDay = state?.stepsByDate[date] || { steps: 0, burnedKcal: 0 }
    const nextRunKm = extra?.runKm !== undefined
      ? Math.max(0, Math.min(200, Math.round(extra.runKm * 10) / 10))
      : Number(prevDay.runKm || 0)
    const nextWorkoutMin = extra?.workoutMin !== undefined
      ? Math.max(0, Math.min(600, Math.round(extra.workoutMin)))
      : Number(prevDay.workoutMin || 0)
    const weightKg = (state?.profile?.weightKg || 75) > 20 ? (state?.profile?.weightKg || 75) : 75
    const burnedKcal = Math.max(
      0,
      Math.round(nextSteps * (weightKg * 0.00055) + nextRunKm * weightKg + nextWorkoutMin * ((7 * weightKg) / 60)),
    )
    const optimisticDay = {
      steps: nextSteps,
      burnedKcal,
      ...(nextRunKm > 0 ? { runKm: nextRunKm } : {}),
      ...(nextWorkoutMin > 0 ? { workoutMin: nextWorkoutMin } : {}),
    }
    setState((prev) => (prev ? { ...prev, stepsByDate: { ...prev.stepsByDate, [date]: optimisticDay } } : prev))
    try {
      const { stepsByDate } = await api.setSteps(date, nextSteps, burnedKcal, {
        runKm: nextRunKm,
        workoutMin: nextWorkoutMin,
      })
      if (epoch === stepsEpochRef.current) {
        const mergedDay = {
          ...(stepsByDate[date] || optimisticDay),
          ...(nextRunKm > 0 ? { runKm: stepsByDate[date]?.runKm ?? nextRunKm } : {}),
          ...(nextWorkoutMin > 0 ? { workoutMin: stepsByDate[date]?.workoutMin ?? nextWorkoutMin } : {}),
        }
        setState((prev) => (prev ? { ...prev, stepsByDate: { ...stepsByDate, [date]: mergedDay } } : prev))
      }
    } catch {
      // ignore transient network error while keeping optimistic value
    }
  }

  const handleAddWeight = async (weightKg: number) => {
    const res = await api.addWeight(selectedDate, weightKg)
    setState((prev) =>
      prev ? { ...prev, weightHistory: res.weightHistory, profile: res.profile } : prev,
    )
    notify(`Вес обновлён: ${weightKg.toFixed(1)} кг`)
  }

  const handleUpdateProfile = async (patch: Partial<UserProfile>) => {
    const updated = await api.updateProfile(patch)
    setState((prev) => (prev ? { ...prev, ...updated } : prev))
    return updated.profile
  }

  const handleToggleFavorite = async (foodId: string) => {
    const { favoriteFoodIds } = await api.toggleFavorite(foodId)
    setState((prev) => (prev ? { ...prev, favoriteFoodIds } : prev))
  }

  const handleCreateCustomFood = async (food: Partial<FoodItem> & { shareToCatalog?: boolean }) => {
    const res = await api.createCustomFood(food)
    setState((prev) =>
      prev
        ? {
            ...prev,
            customFoods: res.customFoods,
            catalogTotal: res.catalogTotal ?? prev.catalogTotal,
            communityCount: res.communityCount ?? prev.communityCount,
          }
        : prev,
    )
    notify(res.submitted ? 'Продукт сохранён у вас и отправлен на проверку' : 'Продукт сохранён в личной базе')
  }

  const handleDeleteCustomFood = async (id: string) => {
    const { customFoods } = await api.deleteCustomFood(id)
    setState((prev) => (prev ? { ...prev, customFoods } : prev))
    notify('Продукт удалён из своих рецептов')
  }

  const switchTab = (next: ActiveTab) => {
    if (tab === 'settings' && next !== 'settings' && settingsDirty) {
      setPendingTab(next)
      return
    }
    if (next !== 'progress') setReviewRequest(null)
    setTab(next)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const confirmLeaveSettings = async (shouldSave: boolean) => {
    const target = pendingTab
    if (!target) return
    if (shouldSave && settingsSaveRef.current) {
      setSavingBeforeLeave(true)
      const ok = await settingsSaveRef.current()
      setSavingBeforeLeave(false)
      if (!ok) return
    }
    setSettingsDirty(false)
    setPendingTab(null)
    if (target !== 'progress') setReviewRequest(null)
    setTab(target)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const returnToDiary = () => {
    const path = window.location.hostname.startsWith('admin.') ? '/diary' : '/'
    window.history.replaceState(null, '', path)
    switchTab('diary')
  }

  useEffect(() => {
    const syncRoute = () => {
      if (isAdminEntryUrl()) {
        setTab('admin')
      } else {
        setTab((prev) => (prev === 'admin' ? 'diary' : prev))
      }
    }
    function syncMaxLaunch(event: HashChangeEvent) {
      const previous = new URLSearchParams(new URL(event.oldURL).hash.slice(1)).get('WebAppData')
      const next = new URLSearchParams(new URL(event.newURL).hash.slice(1)).get('WebAppData')
      if (next && next !== previous) window.location.reload()
    }
    window.addEventListener('popstate', syncRoute)
    window.addEventListener('hashchange', syncRoute)
    window.addEventListener('hashchange', syncMaxLaunch)
    return () => {
      window.removeEventListener('popstate', syncRoute)
      window.removeEventListener('hashchange', syncRoute)
      window.removeEventListener('hashchange', syncMaxLaunch)
    }
  }, [])

  if (tab === 'admin' || (authSession && !authSession.adminInitialized)) {
    return (
      <>
        <div className="ambient-layer no-print"><div className="orb orb-1" /><div className="orb orb-2" /></div>
        <AdminPanelView onConfigChanged={loadState} onBackToApp={returnToDiary} />
      </>
    )
  }

  if (loading) {
    return (
      <>
        <div className="ambient-layer">
          <div className="orb orb-1" />
          <div className="orb orb-2" />
        </div>
        <div className="relative z-10 min-h-screen flex flex-col items-center justify-center gap-3 text-[var(--text-secondary)] text-sm font-semibold">
          <Loader2 className="w-7 h-7 animate-spin text-[var(--accent-ink)]" />
          <span>Загружаем ваш биометрический дневник...</span>
        </div>
      </>
    )
  }

  if (authSession && !authSession.maxMode && !authSession.authenticated && !error) {
    return (
      <>
        <div className="ambient-layer">
          <div className="orb orb-1" />
          <div className="orb orb-2" />
        </div>
        <div className="relative z-10 min-h-screen flex flex-col items-center justify-center p-6">
          <div className="glass bio-card max-w-md w-full space-y-5">
            <div className="flex items-center gap-3">
              <div className="brand-mark">
                <KaloriumLogo className="w-8 h-8" />
              </div>
              <div>
                <h1 className="text-xl font-extrabold text-[var(--text-primary)]">DIETICA</h1>
                <p className="text-xs text-[var(--text-muted)]">Личный дневник питания, БЖУ и веса</p>
              </div>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => { setAuthMode('login'); setAuthError('') }}
                className={`chip flex-1 justify-center ${authMode === 'login' ? 'active' : ''}`}
              >
                Вход
              </button>
              <button
                type="button"
                onClick={() => { setAuthMode('register'); setAuthError('') }}
                className={`chip flex-1 justify-center ${authMode === 'register' ? 'active' : ''}`}
              >
                Создать аккаунт
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="space-y-3">
              {authMode === 'register' && (
                <input
                  type="text"
                  value={authDisplayName}
                  onChange={(e) => setAuthDisplayName(e.target.value)}
                  placeholder="Ваше имя (необязательно)"
                  maxLength={80}
                  className="bio-input"
                />
              )}
              <input
                type="text"
                value={authUsername}
                onChange={(e) => setAuthUsername(e.target.value)}
                placeholder="Логин (латиница и цифры, от 3 символов)"
                autoComplete="username"
                required
                minLength={3}
                maxLength={32}
                className="bio-input"
              />
              <input
                type="password"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="Пароль (от 8 символов)"
                autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                required
                minLength={8}
                className="bio-input"
              />
              {authError && <div role="alert" className="text-xs text-[var(--c-danger)]">{authError}</div>}
              <button type="submit" disabled={authBusy} className="pill-btn accent w-full py-2.5">
                {authBusy ? 'Подождите…' : authMode === 'register' ? 'Создать личный дневник' : 'Войти в дневник'}
              </button>
              {authSession?.localDevAvailable && (
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={async () => {
                    setAuthBusy(true)
                    setAuthError('')
                    try {
                      await api.enterLocalDev()
                      await loadState()
                    } catch (err) {
                      setAuthError(err instanceof Error ? err.message : 'Не удалось открыть локальный профиль')
                    } finally {
                      setAuthBusy(false)
                    }
                  }}
                  className="pill-btn w-full py-2.5 justify-center"
                >
                  Войти в локальный профиль
                </button>
              )}
            </form>

            <div className="pt-2 border-t border-[var(--glass-border)] flex justify-between items-center text-[11px] text-[var(--text-muted)]">
              <span>Данные изолированы в вашем аккаунте</span>
              <button type="button" onClick={() => setTab('admin')} className="underline hover:text-[var(--text-primary)]">
                Администрирование
              </button>
            </div>
          </div>
        </div>
      </>
    )
  }

  if (maxGate || error || !state) {
    return (
      <>
        <div className="ambient-layer">
          <div className="orb orb-1" />
          <div className="orb orb-2" />
        </div>
        <div className="relative z-10 min-h-screen flex flex-col items-center justify-center p-6 text-center space-y-4">
          <div className="glass bio-card max-w-md w-full space-y-3">
            <div className="text-base font-bold">{maxGate ? 'Личный дневник DIETICA' : 'Сервер приложения недоступен'}</div>
            <p className="text-sm text-[var(--text-secondary)]">{maxGate?.message || error}</p>
            {maxGate?.launchUrl && (
              <a className="pill-btn accent px-5 py-2.5" href={maxGate.launchUrl}>Открыть в MAX</a>
            )}
            {(!maxGate?.launchUrl || maxGate.retry) && (
              <button type="button" onClick={() => void loadState()} className="pill-btn accent px-5 py-2.5">Повторить</button>
            )}
            {maxGate && <a className="block text-xs underline text-[var(--text-muted)]" href="/admin">Администрирование</a>}
          </div>
        </div>
      </>
    )
  }

  const todayIso = getTodayIso()
  const assistantStatus = state.aiStatus.configured ? 'Помощник настроен' : 'Помощник в базовом режиме'
  const navItems: Array<{ id: ActiveTab; label: string; mobileLabel: string; icon: React.ReactNode }> = [
    {
      id: 'diary',
      label: 'Дневник',
      mobileLabel: 'Дневник',
      icon: <KaloriumIcon name="dnevnik" className="w-5 h-5" />,
    },
    {
      id: 'database',
      label: 'База продуктов',
      mobileLabel: 'Продукты',
      icon: <KaloriumIcon name="baza-produktov" className="w-5 h-5" />,
    },
    {
      id: 'progress',
      label: 'Прогресс и советы',
      mobileLabel: 'Прогресс',
      icon: <KaloriumIcon name="progress-i-sovety" className="w-5 h-5" />,
    },
    {
      id: 'settings',
      label: 'Настройки',
      mobileLabel: 'Настройки',
      icon: <KaloriumIcon name="parametry" className="w-5 h-5" />,
    },
  ]

  return (
    <>
      {/* Фоновые светящиеся сферы */}
      <div className="ambient-layer no-print">
        <div className="orb orb-1" />
        <div className="orb orb-2" />
      </div>

      <div className="app-shell notranslate" translate="no">
        {/* Левая стеклянная навигационная панель (Десктоп) */}
        <aside className="rail glass no-print">
          <div>
            <div className="brand" onClick={() => switchTab('diary')}>
              <div className="brand-mark">
                <KaloriumLogo className="w-8 h-8" />
              </div>
              <div>
                <div className="brand-title">DIETICA</div>
                <div className="brand-sub">Дневник БЖУ и веса</div>
              </div>
            </div>

            <nav className="nav-list">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => switchTab(item.id)}
                  className={`nav-btn ${tab === item.id ? 'active' : ''}`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </nav>
          </div>

          <div className="rail-footer space-y-2">
            <label className="rail-toggle-row">
              <span>Светлый Титан</span>
              <span className="switch">
                <input
                  type="checkbox"
                  checked={theme === 'light'}
                  onChange={(e) => setTheme(e.target.checked ? 'light' : 'dark')}
                />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </span>
            </label>
            {!state.personalMode && (
              <button
                type="button"
                onClick={() => void handleUserLogout()}
                className="w-full text-left text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] px-1 py-1 transition"
              >
                Выйти ({state.user?.username || 'аккаунт'})
              </button>
            )}
          </div>
        </aside>

        {/* Основная рабочая область */}
        <main className="workspace">
          <header className={`topbar no-print ${tab !== 'diary' ? 'topbar-compact' : ''}`}>
            <div className="topbar-meta">
              <button type="button" className="mobile-brand" onClick={() => switchTab('diary')}>
                <KaloriumLogo className="w-8 h-8" />
                <span>DIETICA</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  notify(
                    state.aiStatus.configured
                      ? 'Помощник настроен для разбора записей и фото'
                      : 'Помощник подбирает продукты по базе и вашим параметрам',
                  )
                }
                className="status-pill glass"
                title={assistantStatus}
                aria-label={assistantStatus}
              >
                <KaloriumIcon name="position-api" className="w-4 h-4 shrink-0" />
                <span className={`status-dot ${state.aiStatus.configured ? '' : 'offline'}`} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                className="icon-btn mobile-theme"
                aria-label={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
                title={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
              >
                <KaloriumIcon name={theme === 'dark' ? 'svetlaya-tema' : 'temnaya-tema'} className="w-5 h-5" />
              </button>
            </div>

            {tab === 'diary' && (
            <div className="omni-shell glass">
              <div className="omni-actions omni-actions-desktop" role="group" aria-label="Способ добавления еды">
                <button
                  type="button"
                  onClick={() => handleOpenAi('voice', undefined, undefined, true)}
                  className="icon-btn omni-action-btn omni-voice"
                  title="Надиктовать голосом"
                  aria-label="Надиктовать голосом"
                >
                  <KaloriumIcon name="nadiktovat" className="omni-action-icon" />
                  <span className="omni-action-label">Голос</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAi('camera')}
                  className="icon-btn omni-action-btn omni-photo"
                  title="Добавить фото еды"
                  aria-label="Добавить фото еды"
                >
                  <KaloriumIcon name="kamera" className="omni-action-icon" />
                  <span className="omni-action-label">Камера</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAi('barcode')}
                  className="icon-btn omni-action-btn omni-barcode"
                  title="Сканировать штрихкод"
                  aria-label="Сканировать штрихкод"
                >
                  <KaloriumIcon name="shtrihkod" className="omni-action-icon" />
                  <span className="omni-action-label">Штрихкод</span>
                </button>
              </div>

              <div className="omni-actions omni-actions-mobile" role="group" aria-label="Текстовый ввод еды">
                <button
                  type="button"
                  onClick={() => handleOpenAi('text')}
                  className="icon-btn omni-action-btn omni-text-entry"
                  title="Текстовый ввод еды"
                  aria-label="Текстовый ввод"
                >
                  <KaloriumIcon name="vvod-teksta" className="omni-action-icon" />
                  <span className="omni-action-label">Текстовый ввод</span>
                </button>
              </div>

              <form
                className="omni-bar"
                onSubmit={(event) => {
                  event.preventDefault()
                  handleOmniSubmit()
                }}
              >
                <label className="omni-label" htmlFor="dietica-food-quick-entry">Что вы съели?</label>
                <input
                  type="text"
                  name="dietica-food-quick-entry"
                  id="dietica-food-quick-entry"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-form-type="other"
                  enterKeyHint="done"
                  value={omniText}
                  onChange={(e) => setOmniText(e.target.value)}
                  placeholder="Например, омлет 150 г"
                  className="omni-input"
                />
                <button type="submit" disabled={!omniText.trim()} className="icon-btn primary omni-submit">
                  <KaloriumIcon name="svoy-produkt" className="w-4 h-4" variant="on-accent" />
                  Добавить
                </button>
              </form>
            </div>
            )}

            {(tab === 'diary' || tab === 'progress') && (
            <div className="date-pill glass">
              <button
                type="button"
                onClick={() => setSelectedDate(shiftIsoDate(selectedDate, -1))}
                className="date-arrow"
                aria-label="Предыдущий день"
              >
                <KaloriumIcon name="vlevo" className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  if (selectedDate !== todayIso) setSelectedDate(todayIso)
                }}
                className="bg-transparent border-none text-[var(--text-primary)] font-semibold text-[13px] capitalize px-1"
                title={selectedDate !== todayIso ? 'Вернуться на сегодня' : selectedDate}
              >
                {formatTopbarDate(selectedDate, todayIso)}
              </button>
              <button
                type="button"
                onClick={() => setSelectedDate(shiftIsoDate(selectedDate, 1))}
                className="date-arrow"
                aria-label="Следующий день"
              >
                <KaloriumIcon name="vpravo" className="w-3.5 h-3.5" />
              </button>
            </div>
            )}
          </header>

          {/* Содержимое активного раздела */}
          <div className="view-in" key={tab}>
            {tab === 'diary' && (
              <DiaryView
                selectedDate={selectedDate}
                diary={state.diary}
                profile={state.profile}
                targets={targets}
                waterMl={state.waterByDate[selectedDate] || 0}
                stepsData={state.stepsByDate[selectedDate] || { steps: 0, burnedKcal: 0 }}
                stepsByDate={state.stepsByDate}
                weightHistory={state.weightHistory}
                onOpenAiModal={(mode, mealHint) => handleOpenAi(mode, mealHint)}
                onOpenDatabaseForMeal={(meal) => {
                  setDbDefaultMeal(meal)
                  switchTab('database')
                }}
                onAddDiaryItems={handleAddDiaryItems}
                onUpdateEntry={handleUpdateDiaryEntry}
                onDeleteEntry={handleDeleteSingleEntry}
                onCopyMealFromYesterday={handleCopyYesterdayMeal}
                onSetWater={handleSetWater}
                onSetSteps={handleSetSteps}
                onAddWeight={handleAddWeight}
                onGoToProgress={() => {
                  setReviewRequest({ date: selectedDate, at: new Date() })
                  switchTab('progress')
                }}
                onGoToSettings={() => switchTab('settings')}
                onNotify={notify}
              />
            )}

            {tab === 'database' && (
              <FoodDatabaseView
                allFoods={allFoods}
                catalogTotal={state.catalogTotal}
                communityCount={state.communityCount}
                favoriteFoodIds={state.favoriteFoodIds}
                recentFoodIds={state.recentFoodIds}
                selectedDate={selectedDate}
                defaultMeal={dbDefaultMeal}
                targets={targets}
                profile={state.profile}
                onAddDiaryItems={handleAddDiaryItems}
                onToggleFavorite={handleToggleFavorite}
                onCreateCustomFood={handleCreateCustomFood}
                onDeleteCustomFood={handleDeleteCustomFood}
                onNotify={notify}
              />
            )}

            {tab === 'progress' && (
              <ProgressAndTipsView
                selectedDate={selectedDate}
                autoReviewAt={reviewRequest?.date === selectedDate ? reviewRequest.at : null}
                diary={state.diary}
                profile={state.profile}
                targets={targets}
                stepsBurnedKcal={state.stepsByDate[selectedDate]?.burnedKcal || 0}
                waterByDate={state.waterByDate}
                weightHistory={state.weightHistory}
                aiStatus={state.aiStatus}
                onOpenSettings={() => switchTab('settings')}
                onAddDiaryItems={handleAddDiaryItems}
                onNotify={notify}
              />
            )}

            {tab === 'settings' && (
              <SettingsView
                profile={state.profile}
                theme={theme}
                username={!state.personalMode ? state.user?.username || undefined : undefined}
                onLogout={!state.personalMode ? handleUserLogout : undefined}
                onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                onUpdateProfile={handleUpdateProfile}
                onNotify={notify}
                onDirtyChange={setSettingsDirty}
                saveRef={settingsSaveRef}
              />
            )}

          </div>
        </main>
      </div>

      {/* Нижний мобильный док */}
      <nav className="mobile-dock no-print">
        <button
          type="button"
          onClick={() => switchTab('diary')}
          className={`dock-btn ${tab === 'diary' ? 'active' : ''}`}
        >
          {navItems[0].icon}
          <span>Дневник</span>
        </button>
        <button
          type="button"
          onClick={() => switchTab('database')}
          className={`dock-btn ${tab === 'database' ? 'active' : ''}`}
        >
          {navItems[1].icon}
          <span>Продукты</span>
        </button>
        <button
          type="button"
          className="dock-capture-btn"
          onClick={() => handleOpenAi('voice')}
          aria-label="Добавить еду: голос, фото или штрихкод и QR"
          title="Голос, фото или штрихкод / QR"
        >
          <Plus className="w-7 h-7" strokeWidth={2.5} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => switchTab('progress')}
          className={`dock-btn ${tab === 'progress' ? 'active' : ''}`}
        >
          {navItems[2].icon}
          <span>Прогресс</span>
        </button>
        <button
          type="button"
          onClick={() => switchTab('settings')}
          className={`dock-btn ${tab === 'settings' ? 'active' : ''}`}
        >
          {navItems[3].icon}
          <span>Настройки</span>
        </button>
      </nav>

      {/* Всплывающие уведомления */}
      <div className="toast-stack no-print" role="status">
        {!aiModalOpen && bgAiJob && (bgAiJob.status === 'queued' || bgAiJob.status === 'processing') && (
          <button
            type="button"
            onClick={() => {
              setAiModalMode(bgAiJob.mode)
              setAiModalMeal(bgAiJob.mealHint)
              setAiInitialQuery(undefined)
              setAiAutoVoice(false)
              setAiModalOpen(true)
            }}
            className="toast assistant-bg-toast"
          >
            <Loader2 className="w-4 h-4 animate-spin shrink-0 text-[var(--accent-1)]" />
            <span>
              {bgAiJob.status === 'queued' && (bgAiJob.queuePosition || 0) > 0
                ? `Блюдо в очереди (${bgAiJob.queuePosition}) · нажмите, чтобы открыть`
                : 'Блюдо разбирается в фоне · нажмите, чтобы открыть'}
            </span>
          </button>
        )}
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <span className="dot" style={{ background: 'var(--accent-1)' }} />
            <span>{t.text}</span>
          </div>
        ))}
      </div>

      {/* Модалка подтверждения выхода из настроек */}
      {pendingTab && (
        <div className="modal-backdrop" onClick={() => !savingBeforeLeave && setPendingTab(null)}>
          <div
            className="modal-sheet max-w-sm p-5 space-y-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="unsaved-settings-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3 id="unsaved-settings-title" className="text-base font-bold text-[var(--text-primary)]">
                Сохранить изменения?
              </h3>
              <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                Вы внесли изменения в настройки. Сохранить их перед переходом в другой раздел или выйти без сохранения?
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                disabled={savingBeforeLeave}
                onClick={() => void confirmLeaveSettings(true)}
                className="pill-btn accent w-full justify-center py-2.5"
              >
                {savingBeforeLeave ? 'Сохраняем…' : 'Сохранить и перейти'}
              </button>
              <button
                type="button"
                disabled={savingBeforeLeave}
                onClick={() => void confirmLeaveSettings(false)}
                className="pill-btn w-full justify-center py-2.5"
              >
                Выйти без сохранения
              </button>
              <button
                type="button"
                disabled={savingBeforeLeave}
                onClick={() => setPendingTab(null)}
                className="text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] py-1.5 transition"
              >
                Остаться в настройках
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Модалка Умного добавления */}
      <AiAssistantModal
        open={aiModalOpen}
        initialMode={aiModalMode}
        mealHint={aiModalMeal}
        initialQuery={aiInitialQuery}
        autoStartVoice={aiAutoVoice}
        mealSchedule={state.profile.mealSchedule}
        profile={state.profile}
        selectedDate={selectedDate}
        aiStatus={state.aiStatus}
        allFoods={allFoods}
        activeJob={bgAiJob}
        onJobUpdated={setBgAiJob}
        onDismissJob={dismissBgAiJob}
        onClose={() => {
          setAiModalOpen(false)
          setAiInitialQuery(undefined)
          setAiAutoVoice(false)
        }}
        onSaveItems={handleAddDiaryItems}
        onDeleteItems={handleDeleteDiaryItems}
        onCatalogUpdated={(catalogTotal, communityCount, customFoods) =>
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  catalogTotal: catalogTotal ?? prev.catalogTotal,
                  communityCount: communityCount ?? prev.communityCount,
                  customFoods: customFoods ?? prev.customFoods,
                }
              : prev,
          )
        }
        onNotify={notify}
      />
    </>
  )
}

export default App
