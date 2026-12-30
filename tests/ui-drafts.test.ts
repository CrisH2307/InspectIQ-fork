import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '../shared/types.ts'
import { createDrafts, type Entry } from '../src/drafts.ts'

const blank = (id: number): Item => ({
  id, room: 'Room', name: `Item ${id}`, moveIn: { age: null, rating: 4, note: null },
  moveOut: { status: 'unentered', rating: null, note: null, skipReason: null, source: 'manual', updatedAt: null },
  revision: 'r', photos: [], suggestion: null, aiFailure: null, photoCheck: null, decision: null,
})

let items: Map<number, Item>
let stored: Map<string, string>
let sent: Entry[]
let writes = 0
let respond: (entry: Entry, seen: string | null) => Promise<void>

function setup() {
  const drafts = createDrafts({
    storage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v), removeItem: k => void stored.delete(k), keys: () => [...stored.keys()] },
    item: id => items.get(id),
    changed: () => {},
    save: async (id, entry, _basedOn, seen) => {
      sent.push(entry)
      await respond(entry, seen)
      return write(id, entry)
    },
  })
  drafts.open('unit')
  return drafts
}
function write(id: number, entry: Entry): Item {
  const item = { ...items.get(id)!, moveOut: { ...items.get(id)!.moveOut, ...entry, source: 'manual' as const, updatedAt: `save ${++writes}` } }
  items.set(id, item)
  return item
}

beforeEach(() => {
  vi.useFakeTimers()
  items = new Map([[1, blank(1)], [2, blank(2)]])
  stored = new Map()
  sent = []
  respond = async () => {}
})

describe('autosave', () => {
  it('sends one save after typing stops', async () => {
    const drafts = setup()
    drafts.edit(1, { rating: 3 })
    drafts.edit(1, { note: 'Scu' })
    drafts.edit(1, { note: 'Scuffs ' })
    await vi.runAllTimersAsync()
    expect(sent).toEqual([{ status: 'inspected', rating: 3, note: 'Scuffs', skipReason: null }])
    expect(drafts.get(1)).toBeUndefined()
  })

  it('keeps a note without a rating on the device and does not send it', async () => {
    const drafts = setup()
    drafts.edit(1, { note: 'Loose' })
    await vi.runAllTimersAsync()
    expect(sent).toEqual([])
    expect(drafts.get(1)).toMatchObject({ state: 'incomplete', draft: { note: 'Loose' } })
    expect(setup().get(1)?.draft.note).toBe('Loose')
  })

  it('needs a reason before a skipped item is saved', async () => {
    const drafts = setup()
    drafts.edit(1, { skipped: true }, true)
    expect(drafts.get(1)?.state).toBe('incomplete')
    drafts.edit(1, { skipReason: 'Covered in snow' })
    await vi.runAllTimersAsync()
    expect(sent).toEqual([{ status: 'skipped', rating: null, note: null, skipReason: 'Covered in snow' }])
  })

  it('keeps a failed entry through a refresh and sends it on the next visit', async () => {
    respond = async () => { throw new Error('Offline') }
    const drafts = setup()
    drafts.edit(1, { rating: 2, note: 'Hole' }, true)
    await vi.runAllTimersAsync()
    expect(drafts.get(1)).toMatchObject({ state: 'failed', error: 'Offline', draft: { note: 'Hole' } })
    respond = async () => {}
    setup()
    await vi.runAllTimersAsync()
    expect(items.get(1)!.moveOut).toMatchObject({ rating: 2, note: 'Hole' })
  })

  it('sends text typed while a save was on its way', async () => {
    let finish = () => {}
    respond = () => new Promise(done => { finish = done })
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    drafts.edit(1, { note: 'Later' })
    finish()
    respond = async () => {}
    await vi.runAllTimersAsync()
    expect(sent).toHaveLength(2)
    expect(items.get(1)!.moveOut.note).toBe('Later')
  })

  it('does not trim the text under the cursor, and lets go when the cursor leaves', async () => {
    const drafts = setup()
    drafts.focus(1)
    drafts.edit(1, { rating: 3, note: 'Dull ' })
    await vi.runAllTimersAsync()
    expect(drafts.get(1)).toMatchObject({ state: 'saved', draft: { note: 'Dull ' } })
    drafts.focus(null)
    expect(drafts.get(1)).toBeUndefined()
  })

  it('asks before replacing a change made on another device', async () => {
    respond = async () => { throw new Error('Offline') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    write(1, { status: 'inspected', rating: 5, note: 'Fine', skipReason: null })
    respond = async () => {}
    drafts.retry()
    await vi.runAllTimersAsync()
    expect(drafts.get(1)?.state).toBe('conflict')
    expect(items.get(1)!.moveOut.rating).toBe(5)
    drafts.keepMine(1)
    await vi.runAllTimersAsync()
    expect(items.get(1)!.moveOut.rating).toBe(2)
  })

  it('sends a value again when an unanswered save may have replaced it, and asks once it is known to have', async () => {
    write(1, { status: 'inspected', rating: 4, note: null, skipReason: null })
    respond = async () => { throw new Error('Timed out') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    // The screen still shows 4. The server refuses, because its record is newer, and the refresh brings in the 2.
    respond = async () => {
      if (items.get(1)!.moveOut.rating !== 2) { write(1, { status: 'inspected', rating: 2, note: null, skipReason: null }); throw Object.assign(new Error('Changed'), { status: 409 }) }
    }
    drafts.edit(1, { rating: 4 }, true)
    await vi.runAllTimersAsync()
    expect(sent.map(e => e.rating)).toEqual([2, 4])
    expect(drafts.get(1)?.state).toBe('conflict')
    drafts.keepMine(1)
    await vi.runAllTimersAsync()
    expect(items.get(1)!.moveOut.rating).toBe(4)
    expect(drafts.get(1)).toBeUndefined()
  })

  it('asks before replacing a newer record that matches a rating tried here earlier', async () => {
    respond = async () => { throw new Error('Offline') }
    const drafts = setup()
    for (const rating of [1, 3] as const) {
      drafts.edit(1, { rating }, true)
      await vi.runAllTimersAsync()
    }
    write(1, { status: 'inspected', rating: 1, note: null, skipReason: null })
    respond = async () => {}
    drafts.retry()
    await vi.runAllTimersAsync()
    expect(drafts.get(1)?.state).toBe('conflict')
    expect(items.get(1)!.moveOut.rating).toBe(1)
  })

  it('sends "mine" even when this device could not load what the server has', async () => {
    write(1, { status: 'inspected', rating: 4, note: null, skipReason: null })
    respond = async () => { throw new Error('Timed out') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    respond = async () => { throw Object.assign(new Error('Changed'), { status: 409 }) }
    drafts.edit(1, { rating: 4 }, true)
    await vi.runAllTimersAsync()
    expect(drafts.get(1)?.state).toBe('conflict')
    respond = async () => {}
    drafts.keepMine(1)
    await vi.runAllTimersAsync()
    expect(sent.map(e => e.rating)).toEqual([2, 4, 4])
  })

  it('asks before removing a decision made after the entry began', async () => {
    respond = async () => { throw new Error('Offline') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    items.set(1, { ...items.get(1)!, decision: { label: 'damage', urgency: null, reason: null, suggestion: null, photoCheckId: null, decidedAt: 'later' } })
    const seen: (string | null)[] = []
    respond = async (_entry, s) => { seen.push(s) }
    drafts.retry()
    await vi.runAllTimersAsync()
    expect(drafts.get(1)?.state).toBe('conflict')
    expect(seen).toEqual([])
    drafts.keepMine(1)
    await vi.runAllTimersAsync()
    expect(seen).toEqual(['later'])
  })

  it('keeps the drafts of another tab', async () => {
    const [one, two] = [setup(), setup()]
    one.edit(1, { note: 'Loose' })
    two.edit(2, { rating: 3 }, true)
    await vi.runAllTimersAsync()
    expect(setup().get(1)?.draft.note).toBe('Loose')
  })

  it('keeps what another tab typed about the item this one just saved', async () => {
    const [one, two] = [setup(), setup()]
    let finish = () => {}
    respond = () => new Promise(done => { finish = done })
    one.edit(1, { rating: 2 }, true)
    two.edit(1, { note: 'From tab two' })
    finish()
    await vi.advanceTimersByTimeAsync(1)
    expect(one.get(1)).toBeUndefined()
    expect(setup().get(1)?.draft.note).toBe('From tab two')
  })

  it('does not send or store an older copy after another tab changed the draft', async () => {
    respond = async () => { throw new Error('Offline') }
    const one = setup()
    one.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    const two = setup()
    await vi.runAllTimersAsync()
    one.edit(1, { rating: 3, note: 'Newer' }, true)
    await vi.runAllTimersAsync()
    sent = []
    respond = async () => {}
    two.retry()
    await vi.runAllTimersAsync()
    expect(sent).toMatchObject([{ rating: 3, note: 'Newer' }])
    expect(items.get(1)!.moveOut).toMatchObject({ rating: 3, note: 'Newer' })
  })

  it('adds a rating to the note another tab left behind, whether or not it heard about it', async () => {
    for (const heard of [true, false]) {
      stored.clear()
      items.set(1, blank(1))
      const [one, two] = [setup(), setup()]
      one.edit(1, { note: 'Loose' })
      await vi.runAllTimersAsync()
      if (heard) {
        two.sync()
        expect(two.get(1)?.draft.note).toBe('Loose')
      }
      two.edit(1, { rating: 2 }, true)
      await vi.runAllTimersAsync()
      expect(items.get(1)!.moveOut).toMatchObject({ rating: 2, note: 'Loose' })
      one.sync()
      expect(one.get(1)).toBeUndefined()
    }
  })

  it('sends the entry of a tab that was closed before it could', async () => {
    const [one, two] = [setup(), setup()]
    one.edit(1, { rating: 2 })
    vi.clearAllTimers()
    two.sync()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sent).toEqual([])
    await vi.runAllTimersAsync()
    expect(sent).toMatchObject([{ rating: 2 }])
    expect(two.get(1)).toBeUndefined()
  })

  it('asks again when the answer to one save brings a decision nobody here saw', async () => {
    const decision = { label: 'damage' as const, urgency: null, reason: null, suggestion: null, photoCheckId: null, decidedAt: 'later' }
    let finish = () => {}
    respond = () => new Promise(done => { finish = done })
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    drafts.edit(1, { note: 'Later' })
    items.set(1, { ...items.get(1)!, decision })
    finish()
    await vi.runAllTimersAsync()
    expect(drafts.get(1)?.state).toBe('conflict')
    expect(sent).toHaveLength(1)
  })

  it('is not held up by a slow save for an old apartment', async () => {
    let finish = () => {}
    respond = () => new Promise(done => { finish = done })
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    drafts.open('another unit')
    respond = async () => {}
    drafts.edit(1, { rating: 5 }, true)
    await vi.runAllTimersAsync()
    expect(sent.map(e => e.rating)).toEqual([2, 5])
    finish()
  })

  it('takes over the drafts of the version before this one, and asks before saving them', async () => {
    const old = (rating: number | null, note: string, state: string) => ({ draft: { rating, note, skipped: false, skipReason: '' }, base: '["unentered",null,null,null]', sent: null, state, error: null })
    stored.set('unit', JSON.stringify([[1, old(2, 'Hole', 'failed')], [2, old(null, 'Loose', 'incomplete')]]))
    const drafts = setup()
    await vi.runAllTimersAsync()
    expect(stored.has('unit')).toBe(false)
    expect(sent).toEqual([])
    expect(drafts.get(1)).toMatchObject({ state: 'conflict', draft: { note: 'Hole' } })
    expect(drafts.get(2)).toMatchObject({ state: 'incomplete', draft: { note: 'Loose' } })
    drafts.keepMine(1)
    await vi.runAllTimersAsync()
    expect(items.get(1)!.moveOut).toMatchObject({ rating: 2, note: 'Hole' })
  })

  it('asks before replacing a record that was changed and changed back', async () => {
    write(1, { status: 'inspected', rating: 1, note: null, skipReason: null })
    respond = async () => { throw new Error('Offline') }
    setup().edit(1, { rating: 3 }, true)
    await vi.runAllTimersAsync()
    for (const rating of [2, 1] as const) write(1, { status: 'inspected', rating, note: null, skipReason: null })
    sent = []
    respond = async () => {}
    const reopened = setup()
    await vi.runAllTimersAsync()
    expect(reopened.get(1)?.state).toBe('conflict')
    expect(sent).toEqual([])
  })

  it('does not call its own save a conflict when the reply was lost', async () => {
    respond = async entry => { write(1, entry); throw new Error('Timed out') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    drafts.retry()
    await vi.runAllTimersAsync()
    expect(sent).toHaveLength(1)
    expect(drafts.get(1)).toBeUndefined()
  })

  it('does not ask when the server refuses a repeat of what it already has', async () => {
    respond = async entry => { write(1, entry); throw Object.assign(new Error('Changed'), { status: 409 }) }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    expect(sent).toHaveLength(1)
    expect(drafts.get(1)).toBeUndefined()
  })
})
