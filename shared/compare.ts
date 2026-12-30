import type { EvidenceRef, Item, Urgency } from './types.ts'

export type Change =
  | { kind: 'pending' }
  | { kind: 'incomparable'; missing: 'moveIn' | 'moveOut' | 'both'; why: string }
  | { kind: 'worse' | 'same' | 'better'; from: number; to: number }

type Observed = Pick<Item, 'moveIn' | 'moveOut'>

/** The rating comparison is plain arithmetic. AI never takes part in it. */
export function compare({ moveIn, moveOut }: Observed): Change {
  if (moveOut.status === 'unentered') return { kind: 'pending' }
  const from = moveIn.rating
  const to = moveOut.rating
  if (from === null || to === null) {
    const missing = from === null && to === null ? 'both' : from === null ? 'moveIn' : 'moveOut'
    const parts = []
    if (from === null) parts.push(`No move-in rating${moveIn.note ? `: ${moveIn.note}` : ''}`)
    if (to === null) parts.push(`No move-out rating${moveOut.skipReason ? `: ${moveOut.skipReason}` : ''}`)
    return { kind: 'incomparable', missing, why: parts.join('. ') }
  }
  return { kind: to < from ? 'worse' : to > from ? 'better' : 'same', from, to }
}

/** An item whose rating dropped must get a wear, damage or maintenance label. The AI only suggests one here. */
export const needsLabel = (item: Observed) => compare(item).kind === 'worse'

/** Ignores capitals, spacing, a final full stop and a leading age remark, which describes no defect. */
const tidy = (note: string | null) =>
  (note ?? '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/\.$/, '').replace(/^older, /, '')

/**
 * An unchanged rating can hide a new defect, such as a chip on a sink that is still rated 4.
 * Only the same note counts as a repeat ("Older, light scratches" then "Light scratches").
 * Any other wording goes to the manager, because dropping a word can reverse a note's meaning.
 */
export function hasNewNoteAtSameRating(item: Observed): boolean {
  if (compare(item).kind !== 'same') return false
  const after = tidy(item.moveOut.note)
  return after !== '' && after !== tidy(item.moveIn.note)
}

/** A move-out rating of 1 means unsafe, so it is urgent whatever the AI or its label says. */
export function effectiveUrgency(item: Pick<Item, 'moveOut' | 'suggestion' | 'decision'>): Urgency | null {
  if (item.decision?.urgency) return item.decision.urgency
  if (item.moveOut.rating === 1) return 'urgent'
  return item.suggestion?.urgency ?? null
}

/** A photo check raised something and the manager has not decided with it on screen. */
export const hasOpenConflict = ({ photoCheck, decision }: Item) => !!photoCheck?.conflict && decision?.photoCheckId !== photoCheck.id

/** Why an item needs the manager's attention before the report can be final. Empty when it does not. */
export function reviewReasons(item: Item): string[] {
  const { decision, photoCheck } = item
  const reasons: string[] = []
  if (needsLabel(item)) {
    if (!decision?.label) reasons.push('Rating dropped. Choose a label.')
  } else if (!decision) {
    if (hasNewNoteAtSameRating(item)) reasons.push('Rating unchanged, but the note describes something new.')
    if (item.moveOut.status === 'inspected' && item.moveIn.rating === null && item.moveOut.note?.trim()) {
      reasons.push('No move-in rating to compare with. Check what the move-out note describes.')
    }
    if (item.moveOut.rating === 1) reasons.push('Rated unsafe.')
  }
  // A decision only covers photo conflicts the manager had on screen.
  if (hasOpenConflict(item)) reasons.push(photoCheck!.conflict!)
  return reasons
}

/**
 * Whether the manager may choose a label: the rating dropped, or something else was flagged, such as a new chip at the same rating.
 * A label chosen for a photo conflict stays valid when a later check sees nothing.
 */
export const canLabel = (item: Item) => needsLabel(item) || (compare(item).kind !== 'better'
  && (reviewReasons({ ...item, decision: null }).length > 0 || !!(item.decision?.label && item.decision.photoCheckId)))

/** Whether every field the AI cites exists and has something in it. At least one is needed. */
export function hasEvidence({ moveIn, moveOut }: Item, refs: readonly EvidenceRef[]): boolean {
  const cells: Record<EvidenceRef, unknown> = {
    'moveIn.age': moveIn.age, 'moveIn.rating': moveIn.rating, 'moveIn.note': moveIn.note,
    'moveOut.rating': moveOut.rating, 'moveOut.note': moveOut.note, tenancy: 'known',
  }
  // The list came from a model, so it may not be a list at all.
  return Array.isArray(refs) && refs.length > 0 && (refs as EvidenceRef[]).every(ref => typeof ref === 'string' && Object.hasOwn(cells, ref) && !!String(cells[ref] ?? '').trim())
}

export function summarise(items: Observed[]) {
  const counts = { pending: 0, worse: 0, same: 0, better: 0, incomparable: 0 }
  for (const item of items) counts[compare(item).kind]++
  return counts
}

/** What the screen says about a suggestion when there is no move-out note. Anything the AI said about the condition would be invented. */
export const withoutNote = ({ moveIn, moveOut }: Item) => ({
  reason: `The rating dropped from ${moveIn.rating} to ${moveOut.rating}, and there is no move-out note that says why. The label is a guess.`,
  urgencyReason: 'Without a note, how long it can wait is a guess too.',
  uncertainty: 'What happened to the item is not recorded.',
})
