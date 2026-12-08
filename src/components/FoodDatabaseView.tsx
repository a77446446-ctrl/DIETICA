import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { DailyTargets, DiaryEntry, FoodCatalogSearchResponse, FoodItem, IconKey, MealType, UserProfile } from '@/types'
import { FOOD_CATEGORIES } from '@/data/foods'
import { api } from '@/lib/api'
import { MEAL_LABELS, scoreFoodSearchRelevance } from '@/lib/nutrition'
import { evaluateFoodAgainstHealth } from '@/lib/healthLabs'
import { FoodArt } from './FoodArt'
import { KaloriumIcon } from './KaloriumIcons'
import { LabAdvice } from './LabAdvice'

interface FoodDatabaseViewProps {
  allFoods: FoodItem[]
  catalogTotal?: number
  communityCount?: number
  favoriteFoodIds: string[]
  recentFoodIds: string[]
  selectedDate: string
  defaultMeal: MealType
  targets?: DailyTargets
  profile?: UserProfile
  onAddDiaryItems: (
    items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>,
  ) => Promise<DiaryEntry[]>
  onToggleFavorite: (foodId: string) => Promise<void>
  onCreateCustomFood: (food: Partial<FoodItem> & { shareToCatalog?: boolean }) => Promise<void>
  onDeleteCustomFood: (id: string) => Promise<void>
  onNotify?: (msg: string) => void
}

type DbTab = 'all' | 'stores' | 'community' | 'favorites' | 'recent' | 'custom'
type SortMode = 'default' | 'name' | 'kcal_asc' | 'kcal_desc' | 'protein_desc'
type ViewMode = 'list' | 'grid'

const FALLBACK_TARGETS: DailyTargets = {
  kcal: 2000,
  protein: 120,
  fat: 65,
  carbs: 220,
  fiber: 30,
  waterMl: 2000,
  bmr: 1650,
  tdee: 2200,
}

const DEFAULT_PAGE_SIZE = 60

const STORE_SUGGESTIONS = [
  'Пятёрочка',
  'Магнит',
  'ВкусВилл',
  'Перекрёсток',
  'Лента',
  'Ашан',
  'Дикси',
  'Самокат',
  'О’КЕЙ',
  'METRO',
  'SPAR',
  'Ярче!',
  'Чижик',
]

function getMacroSpectrum(protein: number, fat: number, carbs: number) {
  const sum = protein + fat + carbs
  if (sum <= 0) {
    return { pPct: 0, fPct: 0, cPct: 0, hasData: false }
  }
  return {
    pPct: (protein / sum) * 100,
    fPct: (fat / sum) * 100,
    cPct: (carbs / sum) * 100,
    hasData: true,
  }
}

export const FoodDatabaseView: React.FC<FoodDatabaseViewProps> = ({
  allFoods,
  catalogTotal,
  communityCount,
  favoriteFoodIds,
  recentFoodIds,
  selectedDate,
  defaultMeal,
  targets,
  profile,
  onAddDiaryItems,
  onToggleFavorite,
  onCreateCustomFood,
  onDeleteCustomFood,
  onNotify,
}) => {
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('Все')
  const [storeFilter, setStoreFilter] = useState('Все')
  const [openFilterDrawer, setOpenFilterDrawer] = useState<'stores' | 'categories' | null>(null)
  const [showMobileFilters, setShowMobileFilters] = useState(false)
  const [tab, setTab] = useState<DbTab>('all')
  const [sortBy, setSortBy] = useState<SortMode>('default')
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      if (typeof window !== 'undefined' && window.innerWidth <= 860) return 'list'
      const saved = localStorage.getItem('kalorium_db_view')
      return saved === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })
  const [targetMeal, setTargetMeal] = useState<MealType>(defaultMeal)
  const [selectedFood, setSelectedFood] = useState<FoodItem | null>(null)
  const [grams, setGrams] = useState(100)
  const [showNewForm, setShowNewForm] = useState(false)
  const [visibleLimit, setVisibleLimit] = useState(DEFAULT_PAGE_SIZE)

  // Серверный индекс каталога (десятки тысяч товаров)
  const [serverData, setServerData] = useState<FoodCatalogSearchResponse | null>(null)
  const [extraServerItems, setExtraServerItems] = useState<FoodItem[]>([])
  const [loadingMore, setLoadingMore] = useState(false)
  const [searchingCatalog, setSearchingCatalog] = useState(false)
  const searchReqSeq = useRef(0)

  // Форма своего продукта
  const [newName, setNewName] = useState('')
  const [newCategory, setNewCategory] = useState('Готовые блюда')
  const [newBrand, setNewBrand] = useState('')
  const [newStore, setNewStore] = useState('')
  const [newBarcode, setNewBarcode] = useState('')
  const [shareToCatalog, setShareToCatalog] = useState(false)
  const [savingNewFood, setSavingNewFood] = useState(false)
  const [newFoodError, setNewFoodError] = useState('')
  const [newIcon, setNewIcon] = useState<IconKey>('dish')
  const [newKcal, setNewKcal] = useState('150')
  const [newProt, setNewProt] = useState('10')
  const [newFat, setNewFat] = useState('5')
  const [newCarbs, setNewCarbs] = useState('15')
  const [newDefaultGrams, setNewDefaultGrams] = useState('200')

  const effectiveTargets = targets || FALLBACK_TARGETS
  const favoriteSet = useMemo(() => new Set(favoriteFoodIds), [favoriteFoodIds])

  useEffect(() => {
    const seq = ++searchReqSeq.current
    const delay = search.trim() ? 150 : 0
    const timer = window.setTimeout(async () => {
      setSearchingCatalog(true)
      try {
        const res = await api.searchFoods({
          q: search.trim(),
          category,
          store: storeFilter,
          tab,
          sort: sortBy,
          limit: DEFAULT_PAGE_SIZE,
          offset: 0,
        })
        if (seq !== searchReqSeq.current) return
        setServerData(res)
        setExtraServerItems([])
      } catch {
        // При сетевом сбое остаёмся на локальном снимке allFoods
      } finally {
        if (seq === searchReqSeq.current) setSearchingCatalog(false)
      }
    }, delay)
    return () => window.clearTimeout(timer)
  }, [search, category, storeFilter, tab, sortBy, allFoods.length, favoriteFoodIds.length, recentFoodIds.length])

  const handleLoadMoreServer = async () => {
    if (!serverData || loadingMore) return
    const currentCount = serverData.items.length + extraServerItems.length
    setLoadingMore(true)
    try {
      const next = await api.searchFoods({
        q: search.trim(),
        category,
        store: storeFilter,
        tab,
        sort: sortBy,
        limit: 80,
        offset: currentCount,
      })
      setExtraServerItems((prev) => [...prev, ...next.items])
    } catch {
      onNotify?.('Не удалось подгрузить следующую страницу каталога')
    } finally {
      setLoadingMore(false)
    }
  }

  const handleSwitchView = (mode: ViewMode) => {
    setViewMode(mode)
    try {
      localStorage.setItem('kalorium_db_view', mode)
    } catch {
      // ignore storage errors
    }
  }

  // Базовая выборка по вкладке и поисковому запросу (до фильтра по категории) для расчёта счётчиков
  const tabAndSearchMatched = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/ё/g, 'е')
    let list = allFoods

    if (tab === 'favorites') {
      list = list.filter((f) => favoriteSet.has(f.id))
    } else if (tab === 'recent') {
      const order = new Map(recentFoodIds.map((id, idx) => [id, idx]))
      list = list
        .filter((f) => order.has(f.id))
        .sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999))
    } else if (tab === 'custom') {
      list = list.filter((f) => f.isCustom)
    } else if (tab === 'stores') {
      list = list.filter((f) => Boolean(f.stores && f.stores.length > 0))
    } else if (tab === 'community') {
      list = list.filter((f) => f.source === 'community' || f.source === 'barcode' || f.source === 'ai')
    }

    if (storeFilter !== 'Все') {
      list = list.filter((f) => f.stores?.includes(storeFilter))
    }

    if (q) {
      list = list
        .map((food) => ({ food, score: scoreFoodSearchRelevance(food, q) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.food)
    }

    return list
  }, [allFoods, favoriteSet, recentFoodIds, tab, search, storeFilter])

  // Счётчики по категориям (приоритетно с сервера, с fallback на локальный срез)
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (serverData?.categoryCounts) {
      for (const [k, v] of Object.entries(serverData.categoryCounts)) {
        counts.set(k, Number(v) || 0)
      }
      return counts
    }
    for (const f of tabAndSearchMatched) {
      counts.set(f.category, (counts.get(f.category) || 0) + 1)
    }
    return counts
  }, [serverData, tabAndSearchMatched])

  // Полный отфильтрованный и отсортированный список (fallback если нет serverData)
  const localFiltered = useMemo(() => {
    let list = category === 'Все'
      ? tabAndSearchMatched
      : tabAndSearchMatched.filter((f) => f.category === category)

    if (sortBy === 'name') {
      list = [...list].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
    } else if (sortBy === 'kcal_asc') {
      list = [...list].sort((a, b) => a.kcalPer100 - b.kcalPer100 || a.name.localeCompare(b.name, 'ru'))
    } else if (sortBy === 'kcal_desc') {
      list = [...list].sort((a, b) => b.kcalPer100 - a.kcalPer100 || a.name.localeCompare(b.name, 'ru'))
    } else if (sortBy === 'protein_desc') {
      list = [...list].sort((a, b) => b.proteinPer100 - a.proteinPer100 || a.name.localeCompare(b.name, 'ru'))
    }

    return list
  }, [tabAndSearchMatched, category, sortBy])

  const shownFoods = useMemo(
    () => (serverData ? [...serverData.items, ...extraServerItems] : search.trim() ? localFiltered : localFiltered.slice(0, visibleLimit)),
    [serverData, extraServerItems, search, localFiltered, visibleLimit],
  )
  const totalMatchedCount = serverData ? serverData.total : localFiltered.length
  const totalDatabaseCount = serverData?.catalogTotal || catalogTotal || allFoods.length
  const totalCommunityCount = serverData?.communityCount ?? communityCount ?? 0
  const topStores = serverData?.topStores || []
  const allCategoriesTotal = useMemo(() => {
    if (!serverData) return tabAndSearchMatched.length
    let sum = 0
    for (const v of categoryCounts.values()) sum += v
    return sum
  }, [serverData, categoryCounts, tabAndSearchMatched.length])

  const shouldGroupByCategory =
    viewMode === 'list' &&
    category === 'Все' &&
    storeFilter === 'Все' &&
    tab === 'all' &&
    sortBy === 'default' &&
    !search.trim() &&
    !serverData

  const groupedSections = useMemo(() => {
    if (!shouldGroupByCategory) return []
    const byCat = new Map<string, FoodItem[]>()
    for (const food of shownFoods) {
      const bucket = byCat.get(food.category)
      if (bucket) bucket.push(food)
      else byCat.set(food.category, [food])
    }
    const ordered: Array<{ category: string; items: FoodItem[]; totalInCategory: number }> = []
    for (const cat of FOOD_CATEGORIES) {
      if (cat === 'Все') continue
      const items = byCat.get(cat)
      if (items && items.length > 0) {
        ordered.push({ category: cat, items, totalInCategory: categoryCounts.get(cat) || items.length })
        byCat.delete(cat)
      }
    }
    for (const [cat, items] of byCat.entries()) {
      ordered.push({ category: cat, items, totalInCategory: categoryCounts.get(cat) || items.length })
    }
    return ordered
  }, [shouldGroupByCategory, shownFoods, categoryCounts])

  const hasActiveFilters =
    Boolean(search.trim()) || category !== 'Все' || storeFilter !== 'Все' || tab !== 'all' || sortBy !== 'default'

  const resetFilters = () => {
    setSearch('')
    setCategory('Все')
    setStoreFilter('Все')
    setTab('all')
    setSortBy('default')
    setVisibleLimit(DEFAULT_PAGE_SIZE)
  }

  const handleOpenFood = (food: FoodItem) => {
    setSelectedFood(food)
    setGrams(food.defaultGrams || 100)
  }

  const handleConfirmAdd = async (food: FoodItem, weightGrams: number) => {
    const cleanGrams = Math.max(1, Math.round(weightGrams))
    await onAddDiaryItems([
      {
        date: selectedDate,
        mealType: targetMeal,
        foodId: food.id,
        name: food.name,
        category: food.category,
        iconKey: food.iconKey,
        imageDataUrl: food.imageUrl || null,
        grams: cleanGrams,
        kcalPer100: food.kcalPer100,
        proteinPer100: food.proteinPer100,
        fatPer100: food.fatPer100,
        carbsPer100: food.carbsPer100,
        fiberPer100: food.fiberPer100,
        source: food.isCustom ? 'recipe' : 'database',
        confidence: 1,
      },
    ])
    setSelectedFood(null)
    onNotify?.(`«${food.name}» (${cleanGrams} г) добавлено в ${MEAL_LABELS[targetMeal].toLowerCase()}`)
  }

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newName.trim() || savingNewFood) return
    const storesList = newStore
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (shareToCatalog && [newKcal, newProt, newFat, newCarbs].some((value) => !value.trim())) {
      setNewFoodError('Укажите все значения КБЖУ на 100 г. Для нулевого значения введите 0.')
      return
    }
    setSavingNewFood(true)
    setNewFoodError('')
    try {
      await onCreateCustomFood({
        name: newName.trim(),
        category: newCategory,
        brand: newBrand.trim() || undefined,
        stores: storesList.length ? storesList : undefined,
        barcode: newBarcode.replace(/\D/g, '') || undefined,
        shareToCatalog,
        iconKey: newIcon,
        kcalPer100: Number(newKcal || 0),
        proteinPer100: Number(newProt || 0),
        fatPer100: Number(newFat || 0),
        carbsPer100: Number(newCarbs || 0),
        fiberPer100: 0,
        defaultGrams: Math.max(1, Number(newDefaultGrams || 100)),
      })
    } catch (error) {
      setNewFoodError(error instanceof Error ? error.message : 'Не удалось сохранить продукт')
      return
    } finally {
      setSavingNewFood(false)
    }
    setNewName('')
    setNewBrand('')
    setNewStore('')
    setNewBarcode('')
    setShareToCatalog(false)
    setShowNewForm(false)
    setTab('custom')
    setCategory('Все')
    setStoreFilter('Все')
  }

  const renderQuickActionButtons = (food: FoodItem) => {
    const addOrReview = (weight: number) => {
      if (evaluateFoodAgainstHealth({ ...food, grams: weight }, profile)) {
        setSelectedFood(food)
        setGrams(weight)
        return
      }
      void handleConfirmAdd(food, weight)
    }
    const hasCustomDefault = Boolean(food.defaultGrams && food.defaultGrams !== 100)
    if (hasCustomDefault) {
      return (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              addOrReview(100)
            }}
            className="pill-btn mono"
          >
            + 100 г
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              addOrReview(food.defaultGrams)
            }}
            className="pill-btn accent mono"
          >
            + {food.defaultGrams} г
          </button>
        </>
      )
    }
    return (
      <>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            handleOpenFood(food)
          }}
          className="pill-btn"
        >
          Порция…
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            addOrReview(100)
          }}
          className="pill-btn accent mono"
        >
          + 100 г
        </button>
      </>
    )
  }

  const renderItemActions = (food: FoodItem) => {
    const isFav = favoriteSet.has(food.id)
    return (
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            void onToggleFavorite(food.id)
          }}
          className="del-btn"
          title={isFav ? 'Убрать из избранного' : 'В избранное'}
        >
          <KaloriumIcon
            name="izbrannoe"
            className="w-[17px] h-[17px]"
            variant={isFav ? 'favorite-active' : 'muted'}
          />
        </button>
        {food.isCustom && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              void onDeleteCustomFood(food.id)
            }}
            className="del-btn danger"
            title="Удалить свой продукт"
          >
            <KaloriumIcon name="udalit" className="w-4 h-4" />
          </button>
        )}
      </div>
    )
  }

  const renderListRow = (food: FoodItem, hideCategoryLabel: boolean) => {
    const spec = getMacroSpectrum(food.proteinPer100, food.fatPer100, food.carbsPer100)
    return (
      <div key={food.id} onClick={() => handleOpenFood(food)} className="catalog-row">
        <div className="catalog-row-main">
          <FoodArt iconKey={food.iconKey} imageUrl={food.imageUrl} size="sm" alt={food.name} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              <span className="text-[14px] font-bold text-[var(--text-primary)] leading-snug line-clamp-2">
                {food.name}
              </span>
              {food.isCustom && <span className="source-tag shrink-0">Мой</span>}
              {!food.isCustom && (food.source === 'community' || food.source === 'barcode' || food.source === 'ai') && (
                <span className="source-tag shrink-0">Пополнено</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)] mt-0.5">
              <span className="truncate">
                {!hideCategoryLabel ? `${food.category} · ` : ''}
                {food.defaultGrams && food.defaultGrams !== 100
                  ? `порция ${food.defaultGrams} г`
                  : 'на 100 г'}
              </span>
              {food.stores?.slice(0, 3).map((st) => (
                <span
                  key={st}
                  className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-semibold border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                >
                  {st}
                </span>
              ))}
            </div>
          </div>
          {renderItemActions(food)}
        </div>

        <div className="catalog-row-macros">
          <div className="catalog-row-kcal">
            <div className="mono text-[14px] font-extrabold leading-none" style={{ color: 'var(--accent-ink)' }}>
              {food.kcalPer100} <span className="text-[11px] font-semibold">ккал</span>
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)] mt-1">на 100 г</div>
          </div>

          <div className="catalog-row-pills">
            <div className="macro-pills">
              <span className="macro-chip p">
                Белки <strong>{food.proteinPer100}</strong>
              </span>
              <span className="macro-chip f">
                Жиры <strong>{food.fatPer100}</strong>
              </span>
              <span className="macro-chip c">
                Углеводы <strong>{food.carbsPer100}</strong>
              </span>
            </div>
            <div className="spectrum-bar" style={{ height: 4 }}>
              {spec.hasData && (
                <>
                  <div className="spectrum-seg" style={{ background: 'var(--c-protein)', width: `${spec.pPct}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-fat)', width: `${spec.fPct}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-carb)', width: `${spec.cPct}%` }} />
                </>
              )}
            </div>
          </div>
        </div>

        <div className="catalog-row-actions">{renderQuickActionButtons(food)}</div>
      </div>
    )
  }

  const renderSelectedFoodModal = () => {
    if (!selectedFood) return null

    const safeGrams = Math.max(0, Number(grams) || 0)
    const portKcal = Math.round((selectedFood.kcalPer100 * safeGrams) / 100)
    const portP = Math.round(((selectedFood.proteinPer100 * safeGrams) / 100) * 10) / 10
    const portF = Math.round(((selectedFood.fatPer100 * safeGrams) / 100) * 10) / 10
    const portC = Math.round(((selectedFood.carbsPer100 * safeGrams) / 100) * 10) / 10

    const spec = getMacroSpectrum(portP, portF, portC)
    const kcalPct = Math.round((portKcal / Math.max(1, effectiveTargets.kcal)) * 100)
    const isFav = favoriteSet.has(selectedFood.id)

    const macroTracks = [
      {
        label: 'Белки',
        color: 'var(--c-protein)',
        value: portP,
        per100: selectedFood.proteinPer100,
        target: effectiveTargets.protein,
        sharePct: Math.round(spec.pPct),
      },
      {
        label: 'Жиры',
        color: 'var(--c-fat)',
        value: portF,
        per100: selectedFood.fatPer100,
        target: effectiveTargets.fat,
        sharePct: Math.round(spec.fPct),
      },
      {
        label: 'Углеводы',
        color: 'var(--c-carb)',
        value: portC,
        per100: selectedFood.carbsPer100,
        target: effectiveTargets.carbs,
        sharePct: Math.round(spec.cPct),
      },
    ]

    const has100InPortions = selectedFood.portions.some((p) => p.grams === 100)

    return (
      <div className="modal-backdrop" onClick={() => setSelectedFood(null)}>
        <div className="modal-sheet max-w-lg p-4 sm:p-6 space-y-4 overflow-y-auto" onClick={(e) => e.stopPropagation()}>
          {/* Заголовок карточки продукта */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3.5 min-w-0">
              <FoodArt
                iconKey={selectedFood.iconKey}
                imageUrl={selectedFood.imageUrl}
                size="lg"
                alt={selectedFood.name}
              />
              <div className="min-w-0">
                <h4 className="font-bold text-base text-[var(--text-primary)] leading-snug">
                  {selectedFood.name}
                </h4>
                {selectedFood.nutritionReference && (
                  <a
                    href={selectedFood.nutritionReference.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 inline-block text-xs text-[var(--text-secondary)] underline"
                  >
                    {selectedFood.nutritionReference.label}
                  </a>
                )}
                <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                  <span className="text-xs text-[var(--text-muted)]">{selectedFood.category}</span>
                  {selectedFood.brand && (
                    <span className="text-xs font-semibold text-[var(--text-secondary)]">· {selectedFood.brand}</span>
                  )}
                  {selectedFood.stores?.map((st) => (
                    <span key={st} className="source-tag" style={{ marginLeft: 0 }}>
                      {st}
                    </span>
                  ))}
                  {selectedFood.barcode && (
                    <span className="mono text-[10.5px] text-[var(--text-muted)]">#{selectedFood.barcode}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="text-[11px] font-semibold text-[var(--text-secondary)] mr-0.5">
                    На 100 г: <strong className="mono text-[var(--text-primary)]">{selectedFood.kcalPer100} ккал</strong>
                  </span>
                  <span className="macro-chip p">
                    Белки <strong>{selectedFood.proteinPer100}</strong>
                  </span>
                  <span className="macro-chip f">
                    Жиры <strong>{selectedFood.fatPer100}</strong>
                  </span>
                  <span className="macro-chip c">
                    Углеводы <strong>{selectedFood.carbsPer100}</strong>
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => void onToggleFavorite(selectedFood.id)}
                className="del-btn"
                title={isFav ? 'Убрать из избранного' : 'В избранное'}
              >
                <KaloriumIcon
                  name="izbrannoe"
                  className="w-[18px] h-[18px]"
                  variant={isFav ? 'favorite-active' : 'muted'}
                />
              </button>
              <button
                type="button"
                onClick={() => setSelectedFood(null)}
                className="del-btn"
                aria-label="Закрыть"
              >
                <KaloriumIcon name="zakryt" className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Быстрые порции */}
          <div className="flex flex-wrap gap-1.5">
            {selectedFood.portions.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => setGrams(p.grams)}
                className={`chip ${grams === p.grams ? 'active' : ''}`}
                style={{ fontSize: 11, padding: '5px 11px' }}
              >
                {p.label} ({p.grams} г)
              </button>
            ))}
            {!has100InPortions && (
              <button
                type="button"
                onClick={() => setGrams(100)}
                className={`chip ${grams === 100 ? 'active' : ''}`}
                style={{ fontSize: 11, padding: '5px 11px' }}
              >
                100 г
              </button>
            )}
          </div>

          {/* Вес и приём пищи */}
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Количество (г)
              <input
                type="number"
                min={1}
                value={grams}
                onChange={(e) => setGrams(Math.max(1, Number(e.target.value)))}
                className="bio-input mono mt-1.5"
              />
            </label>
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Куда записать
              <select
                value={targetMeal}
                onChange={(e) => setTargetMeal(e.target.value as MealType)}
                className="bio-select mt-1.5"
              >
                <option value="breakfast">Завтрак</option>
                <option value="lunch">Обед</option>
                <option value="dinner">Ужин</option>
                <option value="snack">Перекус</option>
              </select>
            </label>
          </div>

          <LabAdvice advice={evaluateFoodAgainstHealth({ ...selectedFood, grams: safeGrams }, profile)} />

          {/* Блок БЖУ и калорий в стиле главной страницы */}
          <div className="food-modal-macro-card">
            <div className="food-modal-macro-head">
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  За порцию · <span className="mono text-[var(--text-secondary)]">{safeGrams} г</span>
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)] mt-0.5">
                  {spec.hasData
                    ? `Баланс состава: ${Math.round(spec.pPct)}% Б · ${Math.round(spec.fPct)}% Ж · ${Math.round(spec.cPct)}% У`
                    : 'Нутриентный профиль без макронутриентов'}
                </div>
              </div>
              <div className="text-right">
                <span className="mono text-xl font-extrabold tracking-tight" style={{ color: 'var(--accent-ink)' }}>
                  {portKcal} <span className="text-xs font-bold">ккал</span>
                </span>
                <div className="mono text-[11px] text-[var(--text-muted)]">
                  {kcalPct}% от дневной цели
                </div>
              </div>
            </div>

            {/* Единый спектр Б / Ж / У как на главной */}
            <div className="spectrum-bar">
              {spec.hasData && (
                <>
                  <div className="spectrum-seg" style={{ background: 'var(--c-protein)', width: `${spec.pPct}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-fat)', width: `${spec.fPct}%` }} />
                  <div className="spectrum-seg" style={{ background: 'var(--c-carb)', width: `${spec.cPct}%` }} />
                </>
              )}
            </div>

            {/* 3 точные дорожки Белки / Жиры / Углеводы как на главной */}
            <div className="macro-tracks">
              {macroTracks.map((m) => {
                const rawPct = Math.round((m.value / Math.max(1, m.target)) * 100)
                const barWidth = m.value > 0 ? Math.min(100, Math.max(3, rawPct)) : 0
                return (
                  <div key={m.label} className="macro-item">
                    <div className="macro-head">
                      <span className="macro-name">
                        <span className="dot" style={{ background: m.color }} />
                        {m.label}
                      </span>
                      <span className="mono" style={{ fontSize: 12 }}>
                        <strong>{m.value}</strong>/{m.target}г
                      </span>
                    </div>
                    <div className="macro-bar-bg">
                      <div className="macro-bar-fill" style={{ background: m.color, width: `${barWidth}%` }} />
                    </div>
                    <div className="macro-rem mono">
                      {rawPct}% цели · {m.per100} г/100г
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setSelectedFood(null)} className="pill-btn flex-none px-4">
              Отмена
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmAdd(selectedFood, safeGrams || 100)}
              className="pill-btn accent flex-none px-5"
            >
              Добавить ({safeGrams || 100} г)
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* Панель поиска и фильтров */}
      <section className={`bio-card glass db-search-panel ${showMobileFilters ? 'db-filters-open' : ''}`}>
        <div className="db-search-heading flex flex-wrap items-center justify-between gap-3">
          <div className="section-leading gap-2.5">
            <KaloriumIcon name="baza-produktov" className="w-6 h-6" />
            <div>
              <h2 className="text-lg font-extrabold tracking-tight text-[var(--text-primary)]">
                База продуктов и блюд
              </h2>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">
                {totalDatabaseCount.toLocaleString('ru-RU')} позиций (справочник, сети и штрихкоды) — нажмите на строку, чтобы рассчитать порцию
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="glass flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs">
              <span className="text-[var(--text-muted)]">Добавить в:</span>
              <select
                value={targetMeal}
                onChange={(e) => setTargetMeal(e.target.value as MealType)}
                className="bg-transparent border-none font-bold text-[var(--text-primary)] outline-none cursor-pointer"
              >
                <option value="breakfast" className="bg-[var(--bg-elevated)]">Завтрак</option>
                <option value="lunch" className="bg-[var(--bg-elevated)]">Обед</option>
                <option value="dinner" className="bg-[var(--bg-elevated)]">Ужин</option>
                <option value="snack" className="bg-[var(--bg-elevated)]">Перекус</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => setShowNewForm((v) => !v)}
              className="pill-btn accent flex-none px-4 py-2.5"
            >
              <KaloriumIcon name="svoy-produkt" className="w-4 h-4" variant="on-accent" />
              Свой продукт
            </button>
          </div>
        </div>

        {/* Строка поиска */}
        <div className="db-search-field glass flex items-center gap-2.5 px-4 py-3 rounded-2xl">
          <KaloriumIcon name="poisk" className="w-[18px] h-[18px]" />
          <input
            type="text"
            name="kalorium-food-database-search"
            autoComplete="off"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setVisibleLimit(DEFAULT_PAGE_SIZE)
            }}
            aria-label="Поиск по базе продуктов"
            placeholder="Название, бренд или штрихкод"
            className="omni-input text-sm"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] font-semibold shrink-0"
            >
              Очистить
            </button>
          )}
        </div>

        {/* Вкладки — ровной горизонтальной строкой */}
        <div className="db-quick-tabs">
        <div className="db-tabs-scroll" role="tablist" aria-label="Разделы базы">
          {[
            { id: 'all', label: 'Все' },
            { id: 'stores', label: 'С магазинами' },
            { id: 'community', label: `Пополненные (${totalCommunityCount})` },
            { id: 'favorites', label: `Избранное (${favoriteFoodIds.length})` },
            { id: 'recent', label: `Недавние (${recentFoodIds.length})` },
            { id: 'custom', label: 'Мои рецепты' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => {
                setTab(item.id as DbTab)
                setVisibleLimit(DEFAULT_PAGE_SIZE)
              }}
              className={`chip shrink-0 ${tab === item.id ? 'active' : ''} ${['all', 'favorites', 'recent'].includes(item.id) ? '' : 'db-extra-tab'}`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <button type="button" className="db-mobile-filter-toggle chip" aria-expanded={showMobileFilters}
          onClick={() => {
            if (showMobileFilters) setOpenFilterDrawer(null)
            setShowMobileFilters(!showMobileFilters)
          }}>
          <KaloriumIcon name="parametry" className="w-4 h-4" />
          Фильтры{(category !== 'Все' || storeFilter !== 'Все' || sortBy !== 'default' || ['stores', 'community', 'custom'].includes(tab)) ? ' •' : ''}
        </button>
        </div>

        {/* Компактная строка фильтров: Магазины, Категории, Сортировка, Вид (только ПК) */}
        <div className="db-filter-bar">
          {(topStores.length > 0 || storeFilter !== 'Все') && (
            <button
              type="button"
              onClick={() => setOpenFilterDrawer((cur) => (cur === 'stores' ? null : 'stores'))}
              className={`db-filter-trigger ${storeFilter !== 'Все' || openFilterDrawer === 'stores' ? 'active' : ''}`}
              aria-expanded={openFilterDrawer === 'stores'}
            >
              <span className="truncate">
                {storeFilter === 'Все' ? 'Магазины' : storeFilter}
              </span>
              <KaloriumIcon
                name="raskryt"
                className={`w-3.5 h-3.5 shrink-0 transition-transform ${openFilterDrawer === 'stores' ? 'rotate-180' : ''}`}
              />
            </button>
          )}

          <button
            type="button"
            onClick={() => setOpenFilterDrawer((cur) => (cur === 'categories' ? null : 'categories'))}
            className={`db-filter-trigger ${category !== 'Все' || openFilterDrawer === 'categories' ? 'active' : ''}`}
            aria-expanded={openFilterDrawer === 'categories'}
          >
            <span className="truncate">
              {category === 'Все' ? 'Категории' : category}
            </span>
            <KaloriumIcon
              name="raskryt"
              className={`w-3.5 h-3.5 shrink-0 transition-transform ${openFilterDrawer === 'categories' ? 'rotate-180' : ''}`}
            />
          </button>

          <select
            value={sortBy}
            aria-label="Сортировка продуктов"
            onChange={(e) => setSortBy(e.target.value as SortMode)}
            className="db-sort-select"
          >
            <option value="default" className="bg-[var(--bg-elevated)]">По категориям</option>
            <option value="name" className="bg-[var(--bg-elevated)]">По алфавиту (А–Я)</option>
            <option value="kcal_asc" className="bg-[var(--bg-elevated)]">Меньше калорий</option>
            <option value="kcal_desc" className="bg-[var(--bg-elevated)]">Больше калорий</option>
            <option value="protein_desc" className="bg-[var(--bg-elevated)]">Больше белка</option>
          </select>

          <div className="view-switch db-desktop-view-switch" role="group" aria-label="Вид списка">
            <button
              type="button"
              onClick={() => handleSwitchView('list')}
              className={`view-switch-btn ${viewMode === 'list' ? 'active' : ''}`}
              title="Удобный список"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
              </svg>
              Список
            </button>
            <button
              type="button"
              onClick={() => handleSwitchView('grid')}
              className={`view-switch-btn ${viewMode === 'grid' ? 'active' : ''}`}
              title="Карточки"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                <rect width="7" height="7" x="3" y="3" rx="1.5" />
                <rect width="7" height="7" x="14" y="3" rx="1.5" />
                <rect width="7" height="7" x="3" y="14" rx="1.5" />
                <rect width="7" height="7" x="14" y="14" rx="1.5" />
              </svg>
              Плитка
            </button>
          </div>
        </div>

        {/* Раскрывающаяся панель магазинов */}
        {openFilterDrawer === 'stores' && (topStores.length > 0 || storeFilter !== 'Все') && (
          <div className="db-filter-drawer">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Магазины и сети
              </span>
              <button
                type="button"
                onClick={() => setOpenFilterDrawer(null)}
                className="text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Свернуть
              </button>
            </div>
            <div className="chips-wrap">
              <button
                type="button"
                onClick={() => {
                  setStoreFilter('Все')
                  setOpenFilterDrawer(null)
                }}
                className={`chip ${storeFilter === 'Все' ? 'active' : ''}`}
                style={{ fontSize: 11.5, padding: '5px 10px' }}
              >
                Все магазины
              </button>
              {topStores.map((st) => (
                <button
                  key={st.name}
                  type="button"
                  onClick={() => {
                    setStoreFilter((cur) => (cur === st.name ? 'Все' : st.name))
                    setOpenFilterDrawer(null)
                  }}
                  className={`chip ${storeFilter === st.name ? 'active' : ''}`}
                  style={{ fontSize: 11.5, padding: '5px 10px' }}
                >
                  <span>{st.name}</span>
                  <span className="chip-count">{st.count}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Раскрывающаяся панель категорий */}
        {openFilterDrawer === 'categories' && (
          <div className="db-filter-drawer">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Категории продуктов
              </span>
              <button
                type="button"
                onClick={() => setOpenFilterDrawer(null)}
                className="text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Свернуть
              </button>
            </div>
            <div className="chips-wrap">
              {FOOD_CATEGORIES.map((cat) => {
                const count = cat === 'Все' ? allCategoriesTotal : categoryCounts.get(cat) || 0
                if (cat !== 'Все' && cat !== category && count === 0 && (search.trim() || tab !== 'all' || storeFilter !== 'Все')) {
                  return null
                }
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => {
                      setCategory(cat)
                      setVisibleLimit(DEFAULT_PAGE_SIZE)
                      setOpenFilterDrawer(null)
                    }}
                    className={`chip ${category === cat ? 'active' : ''}`}
                    style={{ fontSize: 11.5, padding: '5px 10px' }}
                  >
                    <span>{cat}</span>
                    <span className="chip-count">{count}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Статус текущей выборки */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--glass-border)] text-xs text-[var(--text-muted)]">
          <span>
            {searchingCatalog && !serverData
              ? 'Идёт поиск по базе…'
              : totalMatchedCount === shownFoods.length
                ? `Найдено позиций: ${totalMatchedCount.toLocaleString('ru-RU')}`
                : `Показано ${shownFoods.length} из ${totalMatchedCount.toLocaleString('ru-RU')} позиций`}
            {storeFilter !== 'Все' ? ` · ${storeFilter}` : ''}
            {category !== 'Все' ? ` · ${category}` : ''}
          </span>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="text-xs font-semibold hover:underline"
              style={{ color: 'var(--accent-ink)' }}
            >
              Сбросить фильтры
            </button>
          )}
        </div>
      </section>

      {/* Создание своего продукта */}
      {showNewForm && (
        <form onSubmit={handleCreateSubmit} className="bio-card glass space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-sm text-[var(--text-primary)]">
              Новый продукт или домашний рецепт (на 100 г)
            </h3>
            <button type="button" onClick={() => setShowNewForm(false)} className="icon-btn" style={{ width: 30, height: 30 }}>
              <KaloriumIcon name="zakryt" className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Название блюда или товара с этикетки"
              className="bio-input sm:col-span-2"
            />
            <select
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              className="bio-select"
            >
              {FOOD_CATEGORIES.filter((c) => c !== 'Все').map((cat) => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <input
              type="text"
              value={newBrand}
              onChange={(e) => setNewBrand(e.target.value)}
              placeholder="Бренд (напр. Простоквашино)"
              className="bio-input"
            />
            <input
              type="text"
              list="kalorium-store-datalist"
              value={newStore}
              onChange={(e) => setNewStore(e.target.value)}
              placeholder="Магазин (напр. Пятёрочка)"
              className="bio-input"
            />
            <datalist id="kalorium-store-datalist">
              {STORE_SUGGESTIONS.map((st) => (
                <option key={st} value={st} />
              ))}
            </datalist>
            <input
              type="text"
              value={newBarcode}
              onChange={(e) => setNewBarcode(e.target.value.replace(/\D/g, ''))}
              placeholder="Штрихкод (необязательно)"
              className="bio-input mono"
            />
            <select
              value={newIcon}
              onChange={(e) => setNewIcon(e.target.value as IconKey)}
              className="bio-select"
            >
              <option value="dish">Иконка: Готовое блюдо</option>
              <option value="soup">Иконка: Суп</option>
              <option value="salad">Иконка: Салат</option>
              <option value="poultry">Иконка: Птица</option>
              <option value="meat">Иконка: Мясо</option>
              <option value="fish">Иконка: Рыба</option>
              <option value="eggs">Иконка: Яйца</option>
              <option value="dairy">Иконка: Молочное</option>
              <option value="grain">Иконка: Каша / гарнир</option>
              <option value="pasta">Иконка: Паста / лапша</option>
              <option value="bread">Иконка: Хлеб / выпечка</option>
              <option value="fruit">Иконка: Фрукты</option>
              <option value="berry">Иконка: Ягоды</option>
              <option value="vegetable">Иконка: Овощи / грибы</option>
              <option value="fastfood">Иконка: Фастфуд</option>
              <option value="dessert">Иконка: Десерт</option>
              <option value="drink">Иконка: Напиток</option>
              <option value="coffee">Иконка: Кофе / чай</option>
              <option value="nuts">Иконка: Орехи / семена</option>
              <option value="sauce">Иконка: Соус / масло</option>
            </select>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Ккал / 100 г
              <input type="number" value={newKcal} onChange={(e) => setNewKcal(e.target.value)} className="bio-input mono mt-1" />
            </label>
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Белки (г)
              <input type="number" step="0.1" value={newProt} onChange={(e) => setNewProt(e.target.value)} className="bio-input mono mt-1" />
            </label>
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Жиры (г)
              <input type="number" step="0.1" value={newFat} onChange={(e) => setNewFat(e.target.value)} className="bio-input mono mt-1" />
            </label>
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Углеводы (г)
              <input type="number" step="0.1" value={newCarbs} onChange={(e) => setNewCarbs(e.target.value)} className="bio-input mono mt-1" />
            </label>
            <label className="text-[11px] font-bold uppercase text-[var(--text-muted)]">
              Порция (г)
              <input type="number" value={newDefaultGrams} onChange={(e) => setNewDefaultGrams(e.target.value)} className="bio-input mono mt-1" />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={shareToCatalog}
                onChange={(e) => setShareToCatalog(e.target.checked)}
                className="accent-[var(--accent-1)] w-4 h-4 rounded"
              />
              <span>Предложить для общего каталога после проверки</span>
            </label>
            <button type="submit" disabled={savingNewFood} className="pill-btn accent flex-none px-5 py-2.5 ml-auto">
              <KaloriumIcon name="sohranit" className="w-4 h-4" variant="on-accent" />
              {savingNewFood ? 'Сохраняем…' : 'Сохранить в личную базу'}
            </button>
          </div>
          {newFoodError && <p role="alert" className="text-sm text-[var(--c-danger)]">{newFoodError}</p>}
        </form>
      )}

      {/* Список или сетка продуктов */}
      {totalMatchedCount === 0 && !searchingCatalog ? (
        <div className="bio-card glass text-center text-sm text-[var(--text-muted)] py-10 space-y-3">
          <div>Ничего не найдено по вашему запросу. Попробуйте другое слово или добавьте товар в базу.</div>
          <div className="flex flex-wrap justify-center gap-2">
            {search.trim() && (
              <button
                type="button"
                onClick={() => {
                  setNewName(search.trim())
                  setShowNewForm(true)
                }}
                className="pill-btn accent flex-none px-4"
              >
                Добавить «{search.trim()}» в базу
              </button>
            )}
            {hasActiveFilters && (
              <button type="button" onClick={resetFilters} className="pill-btn flex-none px-4">
                Показать все продукты
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          {viewMode === 'list' ? (
            shouldGroupByCategory ? (
              <div className="catalog-groups">
                {groupedSections.map((section) => (
                  <section key={section.category} className="catalog-group glass">
                    <div className="catalog-group-head">
                      <div className="catalog-group-title">
                        <span>{section.category}</span>
                        <span className="catalog-group-badge">
                          {section.items.length < section.totalInCategory
                            ? `${section.items.length} из ${section.totalInCategory}`
                            : section.totalInCategory}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setCategory(section.category)
                          setVisibleLimit(DEFAULT_PAGE_SIZE)
                        }}
                        className="text-xs font-semibold hover:underline shrink-0"
                        style={{ color: 'var(--accent-ink)' }}
                      >
                        Вся категория →
                      </button>
                    </div>
                    <div className="catalog-list">
                      {section.items.map((food) => renderListRow(food, true))}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <section className="catalog-group glass">
                <div className="catalog-list">
                  {shownFoods.map((food) => renderListRow(food, category !== 'Все'))}
                </div>
              </section>
            )
          ) : (
            <div className="catalog-grid">
              {shownFoods.map((food) => {
                const spec = getMacroSpectrum(food.proteinPer100, food.fatPer100, food.carbsPer100)
                return (
                  <div
                    key={food.id}
                    onClick={() => handleOpenFood(food)}
                    className="prod-card glass glass-interactive"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-3 min-w-0">
                          <FoodArt iconKey={food.iconKey} imageUrl={food.imageUrl} size="sm" alt={food.name} />
                          <div className="min-w-0">
                            <div className="text-[14px] font-bold text-[var(--text-primary)] leading-snug line-clamp-2">
                              {food.name}
                            </div>
                            <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                              {food.category} · на 100 г
                            </div>
                            {food.stores && food.stores.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-1">
                                {food.stores.slice(0, 2).map((st) => (
                                  <span
                                    key={st}
                                    className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-semibold border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                                  >
                                    {st}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>

                        {renderItemActions(food)}
                      </div>

                      <div className="mono text-[13px] font-bold mt-3" style={{ color: 'var(--accent-ink)' }}>
                        {food.kcalPer100} ккал <span className="font-sans text-[11px] font-medium text-[var(--text-muted)]">на 100 г</span>
                      </div>
                      <div className="macro-pills">
                        <span className="macro-chip p">
                          Белки <strong>{food.proteinPer100}</strong>
                        </span>
                        <span className="macro-chip f">
                          Жиры <strong>{food.fatPer100}</strong>
                        </span>
                        <span className="macro-chip c">
                          Углеводы <strong>{food.carbsPer100}</strong>
                        </span>
                      </div>

                      <div className="spectrum-bar mt-2" style={{ height: 4 }}>
                        {spec.hasData && (
                          <>
                            <div className="spectrum-seg" style={{ background: 'var(--c-protein)', width: `${spec.pPct}%` }} />
                            <div className="spectrum-seg" style={{ background: 'var(--c-fat)', width: `${spec.fPct}%` }} />
                            <div className="spectrum-seg" style={{ background: 'var(--c-carb)', width: `${spec.cPct}%` }} />
                          </>
                        )}
                      </div>
                    </div>

                    <div className="btn-row">{renderQuickActionButtons(food)}</div>
                  </div>
                )
              })}
            </div>
          )}

          {totalMatchedCount > shownFoods.length && (
            <div className="flex flex-wrap justify-center gap-2.5 pt-2">
              {serverData ? (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMoreServer()}
                  className="pill-btn flex-none px-6 py-2.5"
                >
                  {loadingMore
                    ? 'Загружаем…'
                    : `Показать ещё (осталось ${(totalMatchedCount - shownFoods.length).toLocaleString('ru-RU')})`}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((v) => v + 100)}
                    className="pill-btn flex-none px-6 py-2.5"
                  >
                    Показать ещё (осталось {totalMatchedCount - shownFoods.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit(localFiltered.length)}
                    className="pill-btn flex-none px-5 py-2.5"
                  >
                    Показать все ({localFiltered.length})
                  </button>
                </>
              )}
            </div>
          )}
        </>
      )}

      {renderSelectedFoodModal()}
    </div>
  )
}
