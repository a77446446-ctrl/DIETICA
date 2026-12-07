import type { FoodHealthAdvice } from '@/lib/healthLabs'
import type { DailyTargets } from '@/types'
import { formatNutritionFocus } from '@/lib/nutrition'
import { KaloriumIcon } from './KaloriumIcons'

export function LabAdvice({ advice }: { advice: FoodHealthAdvice | null | undefined }) {
  if (!advice) return null

  return (
    <div className="lab-advice" data-tone={advice.tone}>
      <KaloriumIcon name="analizy" className="w-6 h-6" />
      <div>
        <strong>{advice.title}</strong>
        {advice.reasons.map((reason) => <p key={reason}>{reason}</p>)}
      </div>
    </div>
  )
}

export function LabNutritionFocus({ focus }: { focus: DailyTargets['nutritionFocus'] }) {
  const targets = formatNutritionFocus(focus)
  if (!targets.length) return null
  return (
    <div className="flex items-start gap-2 text-xs text-[var(--text-secondary)]">
      <KaloriumIcon name="analizy" className="h-5 w-5" />
      <div>
        <strong className="text-[var(--text-primary)]">Ориентиры питания на день</strong>
        <p>{targets.join(' · ')}</p>
        {(focus?.freeSugarMax !== undefined || focus?.saturatedFatMax !== undefined) && (
          <p>Сахара и насыщенные жиры сверяйте по составу и этикетке, если они указаны.</p>
        )}
      </div>
    </div>
  )
}

export function LabReviewNote({ notice }: { notice?: string }) {
  if (!notice) return null
  return (
    <aside className="rounded-xl border border-[var(--c-danger)]/35 bg-[var(--c-danger)]/10 px-3 py-2 text-xs text-[var(--text-secondary)]">
      <strong className="text-[var(--c-danger)]">Внимание. </strong>{notice}
    </aside>
  )
}
