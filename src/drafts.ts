import type { Item, MoveOut, Rating } from '../shared/types.ts'

export type Entry = Pick<MoveOut, 'status' | 'rating' | 'note' | 'skipReason'>
export interface Draft { rating: Rating | null; note: string; skipped: boolean; skipReason: string }

export interface Slot {
  draft: Draft
  /** `updatedAt` of the server record this draft started from. A different one means the record was saved again since. */
  base: string | null
  /** Records sent without an answer. Any of them may have reached the server, or none. */
  sent: string[]
  /** `decidedAt` of the decision on screen when this draft began. Saving removes a decision, so a newer one needs a yes first. */
  seen: string | null
  state: 'waiting' | 'saving' | 'saved' | 'failed' | 'incomplete' | 'conflict'
  error: string | null
}

export const draftFrom = (out: MoveOut): Draft =>
  ({ rating: out.rating, note: out.note ?? '', skipped: out.status === 'skipped', skipReason: out.skipReason ?? '' })

/** What is still needed before the record can be saved, or null when nothing is. */
export function missing(draft: Draft): string | null {
  if (draft.skipped) return draft.skipReason.trim() ? null : 'Add the reason it could not be inspected.'
  return draft.rating === null ? 'Choose a rating, or mark it as could not inspect.' : null
}

export function entryFrom(draft: Draft): Entry | null {
  if (missing(draft)) return null
  const note = draft.note.trim() || null
  return draft.skipped
    ? { status: 'skipped', rating: null, note, skipReason: draft.skipReason.trim() }
    : { status: 'inspected', rating: draft.rating, note, skipReason: null }
}

const decided = (item: Item) => item.decision?.decidedAt ?? null
const print = (e: Entry) => JSON.stringify([e.status, e.rating, e.note, e.skipReason])

interface Options {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & { keys: () => string[] }
  item: (id: number) => Item | undefined
  /**
   * Sends the record and returns the saved item. `item()` must already return it by then.
   * When it rejects with status 409, `item()` should return what the server has now.
   */
  save: (id: number, entry: Entry, basedOn: string | null, seenDecision: string | null) => Promise<Item>
  changed: () => void
  wait?: number
}

/** Longer than a save can take, so by then the tab that made the draft is gone. */
const ABANDONED = 20_000

/** Unsaved move-out entries. They outlive the screen that made them, a failed save and a refresh. */
export function createDrafts({ storage, item, save, changed, wait = 600 }: Options) {
  const slots = new Map<number, Slot>()
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  /** By inspection and item, so a slow save for an old apartment cannot hold up the next one. */
  const saving = new Set<string>()
  /** What this tab last stored for each item. */
  const written = new Map<number, string>()
  let typing: number | null = null
  let key = ''

  const busy = (id: number) => saving.has(`${key}/${id}`)

  /**
   * Stores one draft under its own key. Another tab may have written about the same item since, and its text is only replaced
   * when the person types here.
   */
  function commit(id: number, typed = false) {
    const slot = slots.get(id)
    const place = `${key}/draft/${id}`
    try {
      const isOurs = storage.getItem(place) === (written.get(id) ?? null)
      if (slot && slot.state !== 'saved') {
        const text = JSON.stringify(slot)
        if (typed || isOurs) {
          storage.setItem(place, text)
          written.set(id, text)
        }
      } else if (isOurs) {
        storage.removeItem(place)
        written.delete(id)
      }
    } catch { /* Storage is full or blocked. The copy in memory still works. */ }
    changed()
  }

  /** Takes over what another tab did with this draft since, so an older copy is never sent or typed over. */
  function catchUp(id: number) {
    try {
      const text = storage.getItem(`${key}/draft/${id}`)
      if (text === (written.get(id) ?? null)) return
      clearTimeout(timers.get(id))
      if (text === null) {
        slots.delete(id)
        written.delete(id)
      } else {
        slots.set(id, JSON.parse(text) as Slot)
        written.set(id, text)
      }
    } catch { /* Storage is blocked, so no other tab could use it either. */ }
  }

  function settle(id: number) {
    const slot = slots.get(id)
    // Dropping the draft mid-word would swap in the server's trimmed copy under the cursor.
    if (slot && typing === id) slots.set(id, { ...slot, state: 'saved', error: null })
    else slots.delete(id)
  }

  async function push(id: number): Promise<void> {
    clearTimeout(timers.get(id))
    const slot = slots.get(id)
    const current = item(id)
    if (!slot || !current || busy(id)) return
    const entry = entryFrom(slot.draft)
    const theirs = print(current.moveOut)
    const isNewer = current.moveOut.updatedAt !== slot.base
    if (!entry) {
      if (JSON.stringify(slot.draft) === JSON.stringify(draftFrom(current.moveOut))) settle(id)
      else slots.set(id, { ...slot, state: 'incomplete', error: null })
      return commit(id)
    }
    const mine = print(entry)
    // An earlier save with no answer may have replaced what this device still shows, so then it has to be sent anyway.
    if (theirs === mine && (isNewer || slot.sent.every(s => s === mine))) { settle(id); return commit(id) }
    // The new record may be such an earlier save, but it may as well be the same value entered on another device.
    if (isNewer || (current.decision && decided(current) !== slot.seen)) {
      slots.set(id, { ...slot, state: 'conflict', error: null })
      return commit(id)
    }
    const startedIn = key
    let again = false
    saving.add(`${startedIn}/${id}`)
    slots.set(id, { ...slot, state: 'saving', sent: [...slot.sent.filter(s => s !== mine), mine], error: null })
    commit(id)
    try {
      const saved = await save(id, entry, slot.base, slot.seen)
      const latest = slots.get(id)
      if (key === startedIn && latest) {
        slots.set(id, { ...latest, base: saved.moveOut.updatedAt, sent: [] })
        again = latest.draft !== slot.draft
        if (!again) settle(id)
      }
    } catch (e) {
      const latest = slots.get(id)
      if (key === startedIn && latest) {
        const refused = (e as { status?: number }).status === 409
        const now = item(id)
        // The server may already have this very record, from a save whose answer was lost.
        again = refused && !!now && now.moveOut.updatedAt !== slot.base && print(now.moveOut) === mine
        slots.set(id, { ...latest, state: refused ? 'conflict' : 'failed', error: (e as Error).message })
      }
    }
    saving.delete(`${startedIn}/${id}`)
    if (key !== startedIn) return
    commit(id)
    if (again) await push(id)
  }

  return {
    get: (id: number) => slots.get(id),
    push,
    /** Switches to the drafts of one inspection and sends whatever an earlier visit left unsent. */
    open(next: string) {
      if (next === key) return
      key = next
      for (const timer of timers.values()) clearTimeout(timer)
      slots.clear()
      written.clear()
      try {
        // The version before this one kept all drafts in one list. It did not note which save they started from, so a changed record always asks first.
        const old = JSON.parse(storage.getItem(key) ?? '[]') as [number, Slot & { sent: string | null }][]
        for (const [id, slot] of old) {
          const place = `${key}/draft/${id}`
          if (storage.getItem(place) === null) storage.setItem(place, JSON.stringify({ ...slot, base: 'unknown', sent: slot.sent ? [slot.sent] : [], seen: null }))
        }
        if (old.length) storage.removeItem(key)
        for (const place of storage.keys().filter(k => k.startsWith(`${key}/draft/`))) {
          const [id, text] = [Number(place.slice(key.length + 7)), storage.getItem(place)!]
          slots.set(id, JSON.parse(text) as Slot)
          written.set(id, text)
        }
      } catch { /* Unreadable storage holds nothing to restore. */ }
      for (const id of [...slots.keys()]) void push(id)
    },
    edit(id: number, patch: Partial<Draft>, now = false) {
      const current = item(id)
      if (!current) return
      catchUp(id)
      const slot = slots.get(id) ?? { draft: draftFrom(current.moveOut), base: current.moveOut.updatedAt, sent: [], seen: decided(current) }
      slots.set(id, { ...slot, draft: { ...slot.draft, ...patch }, state: busy(id) ? 'saving' : 'waiting', error: null })
      clearTimeout(timers.get(id))
      commit(id, true)
      if (now) void push(id)
      else timers.set(id, setTimeout(() => void push(id), wait))
    },
    /** Call with the item whose text field has the cursor, and null when it leaves. */
    focus(id: number | null) {
      const left = typing
      typing = id
      if (left === null || left === id) return
      const slot = slots.get(left)
      if (slot?.state === 'saved') { slots.delete(left); commit(left) }
      else if (slot?.state === 'waiting') void push(left)
    },
    /** One item, or every one that failed. */
    retry(only?: number) {
      for (const [id, slot] of [...slots]) if (only === undefined ? slot.state === 'failed' : id === only) { catchUp(id); void push(id) }
    },
    /** Shows what another tab stored. That tab sends it, unless it was closed first. */
    sync() {
      let places: string[] = []
      try { places = storage.keys().filter(k => k.startsWith(`${key}/draft/`)) } catch { /* Storage is blocked, so there is nothing to show. */ }
      for (const id of new Set([...slots.keys(), ...places.map(place => Number(place.slice(key.length + 7)))])) {
        const before = slots.get(id)
        catchUp(id)
        const slot = slots.get(id)
        if (slot && slot !== before && (slot.state === 'waiting' || slot.state === 'saving')) {
          timers.set(id, setTimeout(() => { catchUp(id); void push(id) }, ABANDONED))
        }
      }
      changed()
    },
    keepMine(id: number) {
      const slot = slots.get(id)
      const current = item(id)
      if (!slot || !current) return
      slots.set(id, { ...slot, base: current.moveOut.updatedAt, seen: decided(current) })
      void push(id)
    },
    useTheirs(id: number) { slots.delete(id); commit(id) },
    clear() { slots.clear(); changed() },
  }
}
