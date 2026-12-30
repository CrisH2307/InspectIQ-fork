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
let respond: (entry: Entry) => Promise<void>

function setup() {
  const drafts = createDrafts({
    storage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v) },
    item: id => items.get(id),
    changed: () => {},
    save: async (id, entry) => {
      sent.push(entry)
      await respond(entry)
      return write(id, entry)
    },
  })
  drafts.open('unit')
  return drafts
}
function write(id: number, entry: Entry): Item {
  const item = { ...items.get(id)!, moveOut: { ...items.get(id)!.moveOut, ...entry, source: 'manual' as const } }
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

  it('does not call its own save a conflict when the reply was lost', async () => {
    respond = async entry => { write(1, entry); throw new Error('Timed out') }
    const drafts = setup()
    drafts.edit(1, { rating: 2 }, true)
    await vi.runAllTimersAsync()
    respond = async () => {}
    drafts.edit(1, { note: 'More' })
    await vi.runAllTimersAsync()
    expect(items.get(1)!.moveOut).toMatchObject({ rating: 2, note: 'More' })
  })
})
