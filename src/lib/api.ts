import type {
  ActivityDayLog,
  AdminSettingsResponse,
  AiFoodJob,
  AnalyzeFoodResponse,
  AppState,
  AuthSessionState,
  DiaryEntry,
  FoodCatalogSearchResponse,
  FoodAnalysisMode,
  FoodItem,
  FoodLabelDraft,
  IconKey,
  MealType,
  MaxSettings,
  MaxStatistics,
  RecommendationsResult,
  UserProfile,
} from '@/types'

let maxAccessToken = ''
let lastMaxLaunch = ''
export const SESSION_TIMEOUT_MS = 8000

try {
  localStorage.removeItem('nutri_admin_token_v1')
} catch {
  // Хранилище браузера может быть недоступно.
}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false
  return /failed to fetch|load failed|networkerror|network request failed|fetch/i.test(error.message)
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(maxAccessToken && !url.startsWith('/api/admin/') ? { Authorization: `Bearer ${maxAccessToken}` } : {}),
    ...((options.headers as Record<string, string>) || {}),
  }

  const method = (options.method || 'GET').toUpperCase()
  const canRetryNetwork =
    method === 'GET' || url === '/api/ai/analyze-food-jobs'

  let res: Response
  let text: string
  let attempt = 0
  while (true) {
    try {
      res = await fetch(url, { ...options, headers, credentials: 'include' })
      text = await res.text()
      break
    } catch (error) {
      if (options.signal?.aborted) {
        if (options.signal.reason?.name === 'TimeoutError') {
          throw new Error('Сервер не ответил вовремя. Повторите попытку.')
        }
        throw error
      }
      if (canRetryNetwork && attempt === 0 && isTransientNetworkError(error)) {
        attempt += 1
        await new Promise((resolve) => window.setTimeout(resolve, 700))
        continue
      }
      if (isTransientNetworkError(error)) {
        throw new Error('Нет связи с сервером. Проверьте интернет и повторите попытку.')
      }
      throw error
    }
  }
  let data: any = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { error: text }
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Ошибка сервера (${res.status})`) as Error & {
      status?: number
      code?: string
    }
    err.status = res.status
    err.code = data?.code
    throw err
  }
  return data as T
}

export const api = {
  getAuthSession: (signal?: AbortSignal) => request<AuthSessionState>('/api/auth/session', { signal, cache: 'no-store' }),
  registerUser: (payload: { username: string; password: string; displayName?: string }) =>
    request<{ ok: boolean; user: { id: string; username: string; displayName: string } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  loginUser: (payload: { username: string; password: string }) =>
    request<{ ok: boolean; user: { id: string; username: string; displayName: string } }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logoutUser: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  enterLocalDev: () => request<{ ok: boolean }>('/api/auth/local-enter', { method: 'POST' }),
  getState: (signal?: AbortSignal) => request<AppState>('/api/state', { signal }),
  getMaxLaunchConfig: () => request<{ enabled: boolean; launchUrl: string | null }>('/api/max/config'),
  async openMaxSession(initData: string, signal?: AbortSignal) {
    if (maxAccessToken && initData === lastMaxLaunch) return
    maxAccessToken = ''
    const { token } = await request<{ token: string }>('/api/max/session', {
      method: 'POST', body: JSON.stringify({ initData }), signal,
    })
    maxAccessToken = token
    lastMaxLaunch = initData
  },

  updateProfile: (profile: Partial<UserProfile>) =>
    request<Pick<AppState, 'profile' | 'weightHistory'>>('/api/profile', {
      method: 'PUT',
      body: JSON.stringify(profile),
    }),

  addDiaryItems: (items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>, replaceIds: string[] = []) =>
    request<{ created: DiaryEntry[]; recentFoodIds: string[]; addedFoods?: FoodItem[]; catalogTotal?: number }>('/api/diary', {
      method: 'POST',
      body: JSON.stringify({ items, replaceIds }),
    }),

  updateDiaryItem: (id: string, patch: Partial<DiaryEntry>) =>
    request<{ entry: DiaryEntry }>(`/api/diary/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteDiaryItem: (id: string) =>
    request<{ ok: boolean }>(`/api/diary/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  copyDiaryMeal: (fromDate: string, toDate: string, mealType?: MealType) =>
    request<{ copied: DiaryEntry[] }>('/api/diary/copy', {
      method: 'POST',
      body: JSON.stringify({ fromDate, toDate, mealType }),
    }),

  setWater: (date: string, ml: number) =>
    request<{ waterByDate: Record<string, number> }>('/api/water', {
      method: 'PUT',
      body: JSON.stringify({ date, ml }),
    }),

  setSteps: (
    date: string,
    steps: number,
    burnedKcal?: number,
    extra?: { runKm?: number; workoutMin?: number },
  ) =>
    request<{ stepsByDate: Record<string, ActivityDayLog> }>('/api/steps', {
      method: 'PUT',
      body: JSON.stringify({ date, steps, burnedKcal, ...extra }),
    }),

  addWeight: (date: string, weightKg: number) =>
    request<{ weightHistory: { date: string; weightKg: number }[]; profile: UserProfile }>('/api/weight', {
      method: 'POST',
      body: JSON.stringify({ date, weightKg }),
    }),

  searchFoods: (params: {
    q?: string
    category?: string
    store?: string
    tab?: string
    sort?: string
    limit?: number
    offset?: number
  }) => {
    const qs = new URLSearchParams()
    if (params.q) qs.set('q', params.q)
    if (params.category && params.category !== 'Все') qs.set('category', params.category)
    if (params.store && params.store !== 'Все') qs.set('store', params.store)
    if (params.tab) qs.set('tab', params.tab)
    if (params.sort && params.sort !== 'default') qs.set('sort', params.sort)
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    return request<FoodCatalogSearchResponse>(`/api/foods/search?${qs.toString()}`)
  },

  getFoodsByIds: (ids: string[]) =>
    request<{ items: FoodItem[] }>('/api/foods/by-ids', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  contributeFood: (food: Partial<FoodItem> & { name: string }) =>
    request<{ item: FoodItem; customFoods: FoodItem[]; catalogTotal?: number; communityCount?: number }>(
      '/api/foods/contribute',
      {
        method: 'POST',
        body: JSON.stringify(food),
      },
    ),

  matchTextCatalog: (text: string, mealHint?: MealType) =>
    request<AnalyzeFoodResponse>('/api/foods/match-text', {
      method: 'POST',
      body: JSON.stringify({ text, mealHint }),
    }),

  createCustomFood: (food: Partial<FoodItem> & { shareToCatalog?: boolean }) =>
    request<{ food: FoodItem; customFoods: FoodItem[]; submitted?: boolean; catalogTotal?: number; communityCount?: number }>('/api/custom-foods', {
      method: 'POST',
      body: JSON.stringify(food),
    }),

  deleteCustomFood: (id: string) =>
    request<{ customFoods: FoodItem[] }>(`/api/custom-foods/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  toggleFavorite: (foodId: string) =>
    request<{ favoriteFoodIds: string[] }>('/api/favorites/toggle', {
      method: 'POST',
      body: JSON.stringify({ foodId }),
    }),

  lookupBarcode: (code: string) =>
    request<{
      product?: {
        code: string
        foodId?: string
        name: string
        brand: string
        stores?: string[]
        category?: string
        iconKey?: IconKey
        imageUrl: string | null
        kcalPer100: number
        proteinPer100: number
        fatPer100: number
        carbsPer100: number
        fiberPer100: number
        defaultGrams: number
        fromCatalog?: boolean
        savedToCatalog?: boolean
      }
      draft?: FoodLabelDraft
      nonFood?: { code: string; name: string; brand: string; source: string }
      catalogTotal?: number
      communityCount?: number
    }>(`/api/barcode/${encodeURIComponent(code)}`),

  readFoodLabel: (imageBase64: string) =>
    request<{ draft: FoodLabelDraft }>('/api/ai/read-food-label', {
      method: 'POST',
      body: JSON.stringify({ imageBase64 }),
    }),

  analyzeFood: (payload: {
    imageBase64?: string
    text?: string
    history?: Array<{ role: 'user' | 'assistant'; text?: string; imageBase64?: string }>
    currentItems?: Array<{
      foodId?: string
      name: string
      grams: number
      kcalPer100?: number
      proteinPer100?: number
      fatPer100?: number
      carbsPer100?: number
    }>
    mealHint?: MealType
    localHour?: number
    localMinutes?: number
  }) =>
    request<AnalyzeFoodResponse>('/api/ai/analyze-food', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  startAiFoodJob: (payload: {
    imageBase64?: string
    text?: string
    mode?: FoodAnalysisMode
    history?: Array<{ role: 'user' | 'assistant'; text?: string; imageBase64?: string }>
    currentItems?: Array<{
      foodId?: string
      name: string
      grams: number
      kcalPer100?: number
      proteinPer100?: number
      fatPer100?: number
      carbsPer100?: number
    }>
    mealHint?: MealType
    localHour?: number
    localMinutes?: number
  }) =>
    request<{ job: AiFoodJob }>('/api/ai/analyze-food-jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getLatestAiFoodJob: (signal?: AbortSignal) =>
    request<{ job: AiFoodJob | null }>('/api/ai/analyze-food-jobs/latest', { signal, cache: 'no-store' }),

  getAiFoodJob: (jobId: string, signal?: AbortSignal) =>
    request<{ job: AiFoodJob }>(`/api/ai/analyze-food-jobs/${encodeURIComponent(jobId)}`, { signal, cache: 'no-store' }),

  deleteAiFoodJob: (jobId: string) =>
    request<{ ok: boolean }>(`/api/ai/analyze-food-jobs/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    }),

  transcribeAudio: (payload: { audioBase64: string; format: string }, signal?: AbortSignal) =>
    request<{ text: string }>('/api/ai/transcribe', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  getAiRecommendations: (payload: Record<string, unknown>) =>
    request<RecommendationsResult>('/api/ai/recommendations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Admin
  getAdminCatalog: (q: string, source: string, offset: number, signal?: AbortSignal) =>
    request<FoodCatalogSearchResponse>(`/api/admin/catalog?${new URLSearchParams({ q, source, offset: String(offset) })}`, { signal }),

  reviewCatalogFood: (id: string, approve: boolean) =>
    request<{ ok: boolean }>('/api/admin/catalog/review', {
      method: 'POST',
      body: JSON.stringify({ id, approve }),
    }),
  getAdminMax: (signal?: AbortSignal) => request<MaxSettings>('/api/admin/max', { signal }),
  updateAdminMax: (token: string) => request<MaxSettings>('/api/admin/max', {
    method: 'PUT', body: JSON.stringify({ token }),
  }),
  getAdminMaxStatistics: (days: number, signal?: AbortSignal) =>
    request<MaxStatistics>(`/api/admin/max/stats?days=${days}`, { signal }),
  getAdminSession: (signal = AbortSignal.timeout(SESSION_TIMEOUT_MS)) =>
    request<{ initialized: boolean; authenticated: boolean; isDefaultPassword: boolean; secureCookies: boolean }>(
      '/api/admin/session', { cache: 'no-store', signal },
    ),

  adminSetup: (setupToken: string, password: string) =>
    request<AdminSettingsResponse & { ok: boolean }>('/api/admin/setup', {
      method: 'POST',
      body: JSON.stringify({ setupToken, password }),
    }),

  adminLogin: (password: string) =>
    request<AdminSettingsResponse & { ok: boolean }>('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
    }),

  adminLogout: () => request<{ ok: boolean }>('/api/admin/logout', { method: 'POST' }),

  getAdminSettings: (signal?: AbortSignal) => request<AdminSettingsResponse>('/api/admin/settings', { signal }),

  saveAdminSettings: (payload: Record<string, unknown>) =>
    request<AdminSettingsResponse>('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  checkPositionKey: (payload: Record<string, unknown>) =>
    request<AdminSettingsResponse & { ok: boolean; remoteBalanceFound?: boolean }>('/api/admin/check-key', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  syncPositionBalance: (payload: Record<string, unknown>) =>
    request<AdminSettingsResponse>('/api/admin/sync-balance', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  changeAdminPassword: (newPassword: string) =>
    request<{ ok: boolean; isDefaultPassword: boolean }>('/api/admin/change-password', {
      method: 'POST',
      body: JSON.stringify({ newPassword }),
    }),

  clearAdminLogs: () =>
    request<AdminSettingsResponse>('/api/admin/clear-logs', {
      method: 'POST',
    }),
}
