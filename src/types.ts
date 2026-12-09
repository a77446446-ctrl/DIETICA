export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack'

export type IconKey =
  | 'soup'
  | 'salad'
  | 'poultry'
  | 'meat'
  | 'fish'
  | 'eggs'
  | 'dairy'
  | 'grain'
  | 'pasta'
  | 'bread'
  | 'fruit'
  | 'berry'
  | 'vegetable'
  | 'fastfood'
  | 'drink'
  | 'coffee'
  | 'dessert'
  | 'nuts'
  | 'sauce'
  | 'dish'

export interface FoodPortion {
  label: string
  grams: number
}

export interface FoodItem {
  id: string
  name: string
  category: string
  iconKey: IconKey
  kcalPer100: number
  proteinPer100: number
  fatPer100: number
  carbsPer100: number
  fiberPer100: number
  defaultGrams: number
  portions: FoodPortion[]
  synonyms?: string[]
  isCustom?: boolean
  imageUrl?: string | null
  brand?: string
  stores?: string[]
  barcode?: string
  source?: 'builtin' | 'catalog' | 'barcode' | 'community' | 'ai' | 'custom' | 'reference' | 'pending'
  nutritionReference?: NutritionReference
}

export interface NutritionReference {
  label: string
  url: string
}

export interface FoodCatalogSearchResponse {
  items: FoodItem[]
  total: number
  catalogTotal: number
  communityCount: number
  categoryCounts: Record<string, number>
  topStores: Array<{ name: string; count: number }>
}

export interface DiaryEntry {
  id: string
  date: string
  mealType: MealType
  time: string
  name: string
  category: string
  iconKey: IconKey
  imageDataUrl?: string | null
  grams: number
  kcalPer100: number
  proteinPer100: number
  fatPer100: number
  carbsPer100: number
  fiberPer100: number
  kcal: number
  protein: number
  fat: number
  carbs: number
  fiber: number
  source: 'camera' | 'voice' | 'text' | 'database' | 'barcode' | 'recipe'
  confidence: number
  note?: string
  foodId?: string | null
  createdAt: string
}

export interface MealTimeWindow {
  start: string
  end: string
}

export interface MealSchedule {
  breakfast: MealTimeWindow
  lunch: MealTimeWindow
  dinner: MealTimeWindow
}

export type LabSeverityLevel = 0 | 1 | 2 | 3

export type LabScaleStatus = 'normal' | 'borderline' | 'high' | 'critical'

export interface HealthLabResults {
  sampleDate?: string
  glucoseMmol?: number | null
  sugarStatus?: 'normal' | 'borderline' | 'high' | 'critical'
  cholesterolTotal?: number | null
  ldlMmol?: number | null
  triglyceridesMmol?: number | null
  cholesterolStatus?: 'normal' | 'borderline' | 'high' | 'critical'
  altUl?: number | null
  astUl?: number | null
  bilirubinUmol?: number | null
  liverStatus?: 'normal' | 'mild' | 'borderline' | 'high' | 'critical'
  amylaseUl?: number | null
  pancreasStatus?: 'normal' | 'mild' | 'borderline' | 'high' | 'critical'
  hemoglobinGl?: number | null
  uricAcidUmol?: number | null
  urineStatus?: 'normal' | 'salts_protein' | 'glucose_ketones'
  bloodUrineStatus?: 'normal' | 'borderline' | 'high' | 'critical'
  notes?: string
}

export type LabHistoryEntry = HealthLabResults & { sampleDate: string }

export interface UserProfile {
  name: string
  gender: '' | 'male' | 'female'
  age: number
  heightCm: number
  weightKg: number
  targetWeightKg: number
  activity: 'sedentary' | 'light' | 'moderate' | 'active' | 'athlete'
  goal: 'lose' | 'maintain' | 'gain'
  pace: 'gentle' | 'normal' | 'intense'
  waterGoalMl: number
  mealSchedule?: MealSchedule
  useLabResults?: boolean
  labResults?: HealthLabResults
  labHistory?: LabHistoryEntry[]
  manualTargets: {
    kcal: number
    protein: number
    fat: number
    carbs: number
  } | null
}

export interface DailyTargets {
  kcal: number
  protein: number
  fat: number
  carbs: number
  fiber: number
  waterMl: number
  bmr: number
  tdee: number
  activeHealthFlags?: string[]
  nutritionFocus?: {
    fiberMin?: number
    saturatedFatMax?: number
    freeSugarMax?: number
  }
}

export interface AiPublicStatus {
  voiceConfigured?: boolean
  voiceAcceptsRecordedFormat?: boolean
  photoConfigured?: boolean
  configured: boolean
  aiEnabled?: boolean
  hasStoredKey?: boolean
  autoLog: boolean
  autoLogConfidence: number
  visionModel: string
  textModel: string
  lastCheckStatus: string
  remainingTokens: number | null
  packageTotal: number
}

export interface AuthSessionState {
  adminInitialized: boolean
  maxMode: boolean
  localDevAvailable?: boolean
  launchUrl: string | null
  authenticated: boolean
  user: { id: string; username: string | null; displayName: string } | null
}

export interface ActivityDayLog {
  steps: number
  burnedKcal: number
  runKm?: number
  workoutMin?: number
}

export interface AppState {
  personalMode?: boolean
  user?: { id: string; username: string | null; displayName: string } | null
  profile: UserProfile
  diary: DiaryEntry[]
  waterByDate: Record<string, number>
  stepsByDate: Record<string, ActivityDayLog>
  weightHistory: { date: string; weightKg: number; time?: string }[]
  customFoods: FoodItem[]
  favoriteFoodIds: string[]
  recentFoodIds: string[]
  aiStatus: AiPublicStatus
  catalogTotal?: number
  communityCount?: number
}

export interface MaxSettings {
  enabled: boolean
  configured: boolean
  username: string
  botName: string
  launchUrl: string | null
  checkedAt: string | null
}

export interface MaxStatistics {
  days: number
  opens: number
  uniqueUsers: number
  sources: { source: string; opens: number; uniqueUsers: number }[]
}

export interface FoodAlternativeOption {
  foodId: string
  label: string
  name: string
  category: string
  iconKey: IconKey
  imageUrl?: string | null
  brand?: string
  stores?: string[]
  nutritionReference?: NutritionReference
  kcalPer100: number
  proteinPer100: number
  fatPer100: number
  carbsPer100: number
  fiberPer100: number
  defaultGrams: number
}

export interface AnalyzedFoodDraft {
  catalogExact?: boolean
  foodId?: string
  name: string
  category: string
  iconKey: IconKey
  imageUrl?: string | null
  brand?: string
  stores?: string[]
  nutritionReference?: NutritionReference
  isNewReference?: boolean
  portionNeedsReview?: boolean
  estimateSource?: 'catalog' | 'assistant'
  photoLocation?: string
  grams: number
  kcalPer100: number
  proteinPer100: number
  fatPer100: number
  carbsPer100: number
  fiberPer100: number
  kcal: number
  protein: number
  fat: number
  carbs: number
  fiber: number
  confidence: number
  portionNote?: string
  alternatives?: FoodAlternativeOption[]
}

export interface AnalyzeFoodResponse {
  mealType: MealType
  needsClarification: boolean
  clarificationQuestion: string
  confidence: number
  summary: string
  items: AnalyzedFoodDraft[]
  unresolvedItems?: Array<{
    name: string
    location?: string
    reason: 'identification' | 'portion' | 'catalog'
  }>
  rawAssistantText?: string
  aiStatus?: AiPublicStatus
  usage?: UsageLogEntry
  isLocalFallback?: boolean
  allSegmentsMatched?: boolean
}

export type FoodAnalysisMode = 'camera' | 'voice' | 'text'

export interface FoodLabelDraft {
  name: string
  brand: string
  kcalPer100: number | null
  proteinPer100: number | null
  fatPer100: number | null
  carbsPer100: number | null
}

export interface AiFoodJob {
  id: string
  status: 'queued' | 'processing' | 'completed' | 'failed'
  mode: FoodAnalysisMode
  queryText: string
  imageBase64?: string | null
  mealHint?: MealType
  result?: AnalyzeFoodResponse
  errorMessage?: string
  queuePosition?: number
  queueInfo?: { active: number; queued: number; limit: number }
  createdAt: string
  updatedAt: string
}

export interface RecommendationTip {
  title: string
  detail: string
  tone: 'good' | 'warn' | 'danger' | 'info'
  source?: 'labs' | 'nutrition' | 'summary'
}

export interface MealIdea {
  title: string
  description: string
  grams: number
  kcal: number
  protein: number
  fat: number
  carbs: number
}

export interface RecommendationsResult {
  headline: string
  balanceScore: number
  tips: RecommendationTip[]
  mealIdeas: MealIdea[]
  isLocalFallback?: boolean
  reviewNotice?: string
}

export interface TokenStats {
  packageTotal: number
  remainingTokens: number | null
  usedTokens: number
  requestsTotal: number
  appRequests: number
  appTokensUsed: number
  firstRequestAt: string | null
  lastRequestAt: string | null
  dailyAvgTokens: number
  estimatedDaysLeft: number | null
  tierLabel: string
  lastCheckStatus: 'ok' | 'invalid' | 'no_balance' | 'sync_needed' | 'error' | 'not_configured'
  lastCheckMessage: string
  lastCheckedAt: string | null
  lastLatencyMs: number | null
  lastBalanceSource: string
  availableModels: string[]
}

export interface UsageLogEntry {
  id: string
  at: string
  action: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  internalSpent: number
  latencyMs: number
  status: string
  summary: string
}

export interface AdminSettingsResponse {
  aiConfig: {
    hasKey: boolean
    aiEnabled: boolean
    maskedKey: string
    baseUrl: string
    checkUrl: string
    balanceApiUrl: string
    visionModel: string
    textModel: string
    autoLog: boolean
    autoLogConfidence: number
    internalTokenMultiplier: number
  }
  tokenStats: TokenStats
  usageLogs: UsageLogEntry[]
  isDefaultPassword: boolean
}
