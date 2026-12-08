import { useEffect, useState } from 'react'
import type { FoodCatalogSearchResponse } from '@/types'
import { api } from '@/lib/api'
import { FoodArt } from './FoodArt'

const pageSize = 24
const sources = {
  builtin: 'Встроенные', catalog: 'Импортированные', community: 'Сообщество',
  barcode: 'Штрихкоды', reference: 'Справочники', custom: 'Добавленные вручную', ai: 'Ранее добавленные ассистентом',
  pending: 'На проверке',
}

export function AdminFoodCatalog() {
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<FoodCatalogSearchResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setError('')
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.getAdminCatalog(query.trim(), source, (page - 1) * pageSize, request.signal)
        if (request.signal.aborted) return
        const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
        if (page > lastPage) setPage(lastPage)
        else setData(result)
      } catch (reason) {
        if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : 'Не удалось загрузить каталог')
      } finally {
        if (!request.signal.aborted) setLoading(false)
      }
    }, 180)
    return () => { window.clearTimeout(timer); request.abort() }
  }, [query, source, page, revision])

  const review = async (id: string, approve: boolean) => {
    setReviewing(true)
    setReviewError('')
    try {
      await api.reviewCatalogFood(id, approve)
      setRevision((value) => value + 1)
    } catch (reason) {
      setReviewError(reason instanceof Error ? reason.message : 'Не удалось сохранить решение')
    } finally {
      setReviewing(false)
    }
  }

  const pageCount = Math.max(1, Math.ceil((data?.total || 0) / pageSize))
  const results = data?.items || []

  return (
    <section className="bio-card glass space-y-4" aria-labelledby="admin-catalog-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id="admin-catalog-title" className="section-title">Состав базы продуктов</h3>
          {data && <p className="text-xs text-[var(--text-secondary)] mt-1">
            Всего позиций — {data.catalogTotal.toLocaleString('ru-RU')}
            {!loading && (query.trim() || source) && ` · найдено ${data.total.toLocaleString('ru-RU')}`}
          </p>}
        </div>
        <input type="search" aria-label="Поиск по базе продуктов" placeholder="Название продукта"
          className="bio-input admin-food-search" value={query} onChange={(event) => {
            setQuery(event.target.value)
            setPage(1)
          }} />
        <select className="bio-select w-auto" aria-label="Источник продуктов" value={source} onChange={(event) => {
          setSource(event.target.value)
          setPage(1)
        }}>
          <option value="">Все источники</option>
          {Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </div>
      {reviewError && <p role="alert" className="text-sm text-[var(--c-danger)]">{reviewError}</p>}
      {error ? <p role="alert" className="text-sm text-[var(--c-danger)]">{error}</p>
        : loading ? <p role="status" className="text-sm text-[var(--text-secondary)]">Загружаем каталог…</p>
        : results.length ? (
        <ul className="admin-food-list">
          {results.map((food) => (
            <li key={food.id}>
              <FoodArt iconKey={food.iconKey} imageUrl={food.imageUrl} size="sm" alt={food.name} />
              <div className="min-w-0">
                <strong className="text-sm break-words">{food.name}</strong>
                <div className="text-xs text-[var(--text-secondary)]">
                  {food.category}{food.source && sources[food.source] ? ` · ${sources[food.source]}` : ''}
                </div>
                {food.source === 'pending' && <div className="text-xs text-[var(--text-secondary)]">
                  {[food.brand, food.barcode].filter(Boolean).join(' · ')}
                </div>}
              </div>
              {food.source === 'pending' && <div className="flex flex-wrap gap-2">
                <button type="button" className="pill-btn accent" disabled={reviewing} onClick={() => void review(food.id, true)}>Опубликовать</button>
                <button type="button" className="pill-btn" disabled={reviewing} onClick={() => void review(food.id, false)}>Оставить личной</button>
              </div>}
              <div className="admin-food-nutrients">
                <span className="mono">{food.kcalPer100} ккал / 100 г</span>
                <span className="text-[var(--text-secondary)]">Б {food.proteinPer100} · Ж {food.fatPer100} · У {food.carbsPer100}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-[var(--text-secondary)]">По этому запросу ничего не найдено.</p>}
      {!loading && !error && pageCount > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <button type="button" className="pill-btn px-3" disabled={page === 1} onClick={() => setPage(page - 1)}>Назад</button>
          <span>{page} из {pageCount}</span>
          <button type="button" className="pill-btn px-3" disabled={page === pageCount} onClick={() => setPage(page + 1)}>Далее</button>
        </div>
      )}
    </section>
  )
}
