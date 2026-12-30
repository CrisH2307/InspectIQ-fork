import type { Item, MoveOut, Rating } from '../shared/types.ts'

export type Entry = Pick<MoveOut, 'status' | 'rating' | 'note' | 'skipReason'>
export interface Draft { rating: Rating | null; note: string; skipped: boolean; skipReason: string }

export interface Slot {
  draft: Draft
  /** The server record this draft started from. A different one means another device changed the item. */
  base: string
  /** The last record sent. A save can reach the server even when its reply is lost. */
  sent: string | null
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

const print = (e: Entry) => JSON.stringify([e.status, e.rating, e.note, e.skipReason])

interface Options {
  storage: Pick<Storage, 'getItem' | 'setItem'>
  item: (id: number) => Item | undefined
  /** Sends the record and returns the saved item. `item()` must already return it by then. */
  save: (id: number, entry: Entry) => Promise<Item>
  changed: () => void
  wait?: number
}

/** Unsaved move-out entries. They outlive the screen that made them, a failed save and a refresh. */
export function createDrafts({ storage, item, save, changed, wait = 600 }: Options) {
  const slots = new Map<number, Slot>()
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const saving = new Set<number>()
  let typing: number | null = null
  let key = ''

  function commit() {
    // shortcut: two tabs in one browser overwrite each other's stored drafts, key by tab if that is ever a real use
    try {
      storage.setItem(key, JSON.stringify([...slots].filter(([, s]) => s.state !== 'saved')))
    } catch { /* Storage is full or blocked. The copy in memory still works. */ }
    changed()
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
    if (!slot || !current || saving.has(id)) return
    const entry = entryFrom(slot.draft)
    const theirs = print(current.moveOut)
    if (!entry) {
      if (JSON.stringify(slot.draft) === JSON.stringify(draftFrom(current.moveOut))) settle(id)
      else slots.set(id, { ...slot, state: 'incomplete', error: null })
      return commit()
    }
    const mine = print(entry)
    if (theirs === mine) { settle(id); return commit() }
    if (theirs !== slot.base && theirs !== slot.sent) {
      slots.set(id, { ...slot, state: 'conflict', error: null })
      return commit()
    }
    const startedIn = key
    let again = false
    saving.add(id)
    slots.set(id, { ...slot, state: 'saving', sent: mine, error: null })
    commit()
    try {
      const saved = await save(id, entry)
      const latest = slots.get(id)
      if (key === startedIn && latest) {
        slots.set(id, { ...latest, base: print(saved.moveOut) })
        again = latest.draft !== slot.draft
        if (!again) settle(id)
      }
    } catch (e) {
      const latest = slots.get(id)
      if (key === startedIn && latest) slots.set(id, { ...latest, state: 'failed', error: (e as Error).message })
    }
    saving.delete(id)
    commit()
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
      try {
        for (const [id, slot] of JSON.parse(storage.getItem(key) ?? '[]') as [number, Slot][]) slots.set(id, slot)
      } catch { /* Unreadable storage holds nothing to restore. */ }
      for (const id of [...slots.keys()]) void push(id)
    },
    edit(id: number, patch: Partial<Draft>, now = false) {
      const current = item(id)
      if (!current) return
      const slot = slots.get(id) ?? { draft: draftFrom(current.moveOut), base: print(current.moveOut), sent: null }
      slots.set(id, { ...slot, draft: { ...slot.draft, ...patch }, state: saving.has(id) ? 'saving' : 'waiting', error: null })
      clearTimeout(timers.get(id))
      commit()
      if (now) void push(id)
      else timers.set(id, setTimeout(() => void push(id), wait))
    },
    /** Call with the item whose text field has the cursor, and null when it leaves. */
    focus(id: number | null) {
      const left = typing
      typing = id
      if (left === null || left === id) return
      const slot = slots.get(left)
      if (slot?.state === 'saved') { slots.delete(left); commit() }
      else if (slot?.state === 'waiting') void push(left)
    },
    retry() {
      for (const [id, slot] of [...slots]) if (slot.state === 'failed') void push(id)
    },
    keepMine(id: number) {
      const slot = slots.get(id)
      const current = item(id)
      if (!slot || !current) return
      slots.set(id, { ...slot, base: print(current.moveOut) })
      void push(id)
    },
    useTheirs(id: number) { slots.delete(id); commit() },
    clear() { slots.clear(); commit() },
  }
}
