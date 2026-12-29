/** The one data model shared by the server, both screens, the AI step and the report. */

export type Rating = 1 | 2 | 3 | 4 | 5
export type Phase = 'moveIn' | 'moveOut'
export type Label = 'normal wear' | 'damage' | 'maintenance'
export type Urgency = 'urgent' | 'soon' | 'routine'

export const LABELS: readonly Label[] = ['normal wear', 'damage', 'maintenance']
export const URGENCIES: readonly Urgency[] = ['urgent', 'soon', 'routine']

/** A row from the workbook's Move-in tab, kept exactly as imported. */
export interface MoveIn {
  age: string | null
  rating: Rating | null
  note: string | null
}

/**
 * What the manager recorded on the walkthrough.
 * - unentered: nobody has recorded this item yet
 * - inspected: rating is set
 * - skipped: could not be inspected; skipReason says why and rating stays null
 */
export interface MoveOut {
  status: 'unentered' | 'inspected' | 'skipped'
  rating: Rating | null
  note: string | null
  skipReason: string | null
  /** Rows filled from the workbook's Move-out tab instead of being entered by hand. */
  source: 'manual' | 'practice'
  updatedAt: string | null
}

export interface Photo {
  id: string
  itemId: number
  phase: Phase
  /** Where the photo came from, for example "Taken by the inspector" or a licence credit. */
  source: string
  /** True for staged or generated images, which must be disclosed wherever they appear. */
  simulated: boolean
  createdAt: string
}

/** Paths into an item that the AI may cite. Anything else is rejected. */
export type EvidenceRef = 'moveIn.age' | 'moveIn.rating' | 'moveIn.note' | 'moveOut.rating' | 'moveOut.note' | 'tenancy'

export interface Suggestion {
  /** Unique for every run. A decision must name the suggestion that was on screen. */
  id: string
  itemId: number
  label: Label
  reason: string
  evidence: EvidenceRef[]
  urgency: Urgency
  urgencyReason: string
  uncertainty: string | null
  model: string
  createdAt: string
}

/** A label request that produced nothing usable. The item then needs a manual label. */
export interface AiFailure {
  itemId: number
  error: string
  createdAt: string
}

/** Result of comparing the two photos without seeing the notes or ratings. */
export interface PhotoCheck {
  /** Unique for every run, even when the same photos are checked again. */
  id: string
  itemId: number
  outcome: 'difference' | 'no difference' | 'cannot compare'
  observations: string[]
  uncertainty: string | null
  /** Set by a separate step that compares the observations with the written record. */
  conflict: string | null
  model: string
  /** The photo ids compared, so a replaced photo makes the check stale. */
  photoIds: [string, string]
  createdAt: string
}

/** The manager's final call. Only this reaches the report as a label. */
export interface Decision {
  /** Null only when the item did not get worse and the manager just confirmed a review flag. A decline stays open without one. */
  label: Label | null
  urgency: Urgency | null
  /** Why the manager changed the suggestion, if they gave a reason. */
  reason: string | null
  /** A copy of the suggestion on screen when the manager decided. History only: `label` is the outcome, even when they differ. */
  suggestion: Suggestion | null
  /** The id of the photo check on screen when the manager decided. A different check reopens a conflict. */
  photoCheckId: string | null
  decidedAt: string
}

export interface Item {
  id: number
  room: string
  name: string
  moveIn: MoveIn
  moveOut: MoveOut
  /** Changes with every edit to the move-out record or a photo, and with every decision. A decision or AI result must name the one it is about. */
  revision: string
  /** At most one per phase. A new one replaces the old. */
  photos: Photo[]
  suggestion: Suggestion | null
  aiFailure: AiFailure | null
  photoCheck: PhotoCheck | null
  decision: Decision | null
}

export interface Inspection {
  /** New for every import. A save must name it, so a screen left open on an old apartment cannot write into a new one. */
  id: string
  /** True when the workbook says its apartment is made up. Kept through every edit and disclosed in the report. */
  fictional: boolean
  unit: string
  /** Calendar dates, YYYY-MM-DD. */
  moveInDate: string
  moveOutDate: string
  /** In workbook order. Rooms are shown in the order they first appear. */
  items: Item[]
}
