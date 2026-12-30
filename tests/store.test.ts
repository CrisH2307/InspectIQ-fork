import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openStore } from '../server/store.ts'
import type { ImportData } from '../server/store.ts'
import { reviewReasons } from '../shared/compare.ts'
import type { PhotoCheck, Suggestion } from '../shared/types.ts'

const data: ImportData = {
  unit: 'Oak House 5', moveInDate: '2024-01-01', moveOutDate: '2025-01-01', fictional: true,
  items: [
    { id: 7, room: 'Hall', name: 'Door', age: null, rating: 4, note: null },
    { id: 2, room: 'Hall', name: 'Wall', age: '1 year', rating: null, note: 'Not checked' },
  ],
}
const suggestion: Suggestion = { id: 'suggestion', itemId: 7, label: 'damage', reason: 'r', evidence: ['moveOut.note'], urgency: 'soon', urgencyReason: 'u', uncertainty: null, model: 'm', createdAt: 'now' }
const check = (photoIds: [string, string]): PhotoCheck => ({ id: 'check', itemId: 7, outcome: 'difference', observations: ['hole'], uncertainty: null, conflict: null, model: 'm', photoIds, createdAt: 'now' })
const worse = { status: 'inspected', rating: 2, note: 'Hole', skipReason: null } as const
const damage = { label: 'damage', urgency: null, reason: null, photoCheckId: null, suggestionId: null } as const
const camera = { source: 'Taken by the inspector', simulated: false }

let directory: string
let store: ReturnType<typeof openStore>
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'store-'))
  store = openStore(directory)
  load(data)
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true })
})
const door = () => store.get()!.items[0]!
const load = (input: ImportData) => store.importMoveIn(input, store.get()?.id ?? null)
type Entry = Parameters<typeof store.recordMoveOut>[1]
type NewPhoto = Parameters<typeof store.addPhoto>[1]
const seen = (id: number) => store.get()!.items.find(i => i.id === id)?.decision?.decidedAt
const record = (id: number, entry: Omit<Entry, 'inspectionId' | 'basedOn'>) =>
  store.recordMoveOut(id, { ...entry, inspectionId: store.get()!.id, basedOn: store.get()!.items.find(i => i.id === id)?.moveOut.updatedAt ?? null, seenDecision: seen(id) })
const addPhoto = (id: number, photo: Omit<NewPhoto, 'inspectionId' | 'replaces'>, jpeg: Buffer) =>
  store.addPhoto(id, { ...photo, inspectionId: store.get()!.id, replaces: store.get()!.items.find(i => i.id === id)?.photos.find(p => p.phase === photo.phase)?.id ?? null, seenDecision: seen(id) }, jpeg)
const revision = (id = 7) => store.get()!.items.find(i => i.id === id)!.revision
const decide = (id: number, decision: Omit<Parameters<typeof store.decide>[1], 'revision'>) => store.decide(id, { ...decision, revision: revision(id) })
const files = () => readdirSync(join(directory, 'photos'))

/** The door with a photo pair, a suggestion, a photo check and a decision. */
function complete() {
  record(7, worse)
  const before = addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('before'))
  const after = addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('after'))
  store.saveSuggestion(suggestion, revision())
  store.savePhotoCheck(check([before.id, after.id]), revision())
  decide(7, { ...damage, suggestionId: suggestion.id })
  return { before, after }
}

describe('persistence', () => {
  it('keeps everything through a restart', () => {
    const { after } = complete()
    store.addItem(store.get()!.id, { room: 'Attic', name: 'Hatch', age: null, rating: 3, note: null })
    const photoId = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const again = () => store.addPhoto(8, { ...camera, photoId, phase: 'moveOut', inspectionId: store.get()!.id, replaces: null }, Buffer.from('x'))
    again()
    store.removePhoto(photoId)
    expect(() => store.addItem(store.get()!.id, { room: 'attic ', name: 'HATCH', age: null, rating: 4, note: null })).toThrow('already has')
    const [inspection, audit] = [store.get(), store.audit()]
    store.close()
    store = openStore(directory)
    expect(store.get()).toEqual(inspection)
    expect(store.audit()).toEqual(audit)
    expect(again).toThrow('replaced or removed since')
    expect(store.get()!.items.map(i => i.id)).toEqual([7, 2, 8])
    expect(store.readPhoto(after.id)!.toString()).toBe('after')
  })

  it('lets only one running app use the folder', () => {
    const { after } = complete()
    expect(() => openStore(directory)).toThrow('already running')
    expect(store.readPhoto(after.id)!.toString()).toBe('after')
    expect(record(2, worse).moveOut.note).toBe('Hole')
    store.close()
    store = openStore(directory)
    expect(store.get()!.items[1]!.moveOut.note).toBe('Hole')
  })

  it.skipIf(process.platform === 'win32')('keeps the files private to the owner, also in a folder that was open before', () => {
    complete()
    store.close()
    for (const folder of [directory, join(directory, 'photos')]) chmodSync(folder, 0o755)
    chmodSync(join(directory, 'inspection.db'), 0o644)
    store = openStore(directory)
    const access = (...path: string[]) => statSync(join(directory, ...path)).mode & 0o777
    expect([access(), access('photos')]).toEqual([0o700, 0o700])
    expect([access('inspection.db'), ...files().map(name => access('photos', name))]).toEqual([0o600, 0o600, 0o600])
  })

  it('lets go of the folder when it cannot start', () => {
    store.close()
    const path = join(directory, 'inspection.db')
    rmSync(path)
    const other = new DatabaseSync(path)
    other.exec('CREATE TABLE items (id)')
    expect(() => openStore(directory)).toThrow('already exists')
    other.exec('BEGIN EXCLUSIVE; DROP TABLE items; COMMIT')
    other.close()
    store = openStore(directory)
    expect(store.get()).toBeNull()
  })

  it('keeps the old photo when the new one cannot be flushed to the disk', () => {
    const { after } = complete()
    const [before, names] = [store.get(), files()]
    const flush = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('disk failed') })
    syncBuiltinESMExports()
    try {
      expect(() => addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('new'))).toThrow('disk failed')
    } finally {
      flush.mockRestore()
      syncBuiltinESMExports()
    }
    expect(store.get()).toEqual(before)
    expect(files()).toEqual(names)
    expect(store.readPhoto(after.id)!.toString()).toBe('after')
  })

  it.each(['missing', 'empty'])('does not delete the photos when the database is %s', state => {
    complete()
    const [names, path] = [files(), join(directory, 'inspection.db')]
    store.close()
    const saved = readFileSync(path)
    rmSync(path)
    if (state === 'empty') writeFileSync(path, '')
    for (let start = 0; start < 2; start++) expect(() => openStore(directory)).toThrow('Nothing was deleted')
    expect(files()).toEqual(names)
    writeFileSync(path, saved)
    store = openStore(directory)
    expect(store.readPhoto(door().photos[0]!.id)!.toString()).toBe('before')
  })

  it('refuses a data version it does not know', () => {
    store.close()
    const db = new DatabaseSync(join(directory, 'inspection.db'))
    db.exec('PRAGMA user_version = 99')
    expect(() => openStore(directory)).toThrow('version 99')
    db.exec('PRAGMA user_version = 1')
    db.close()
    store = openStore(directory)
  })

  it('keeps an append-only audit, separate for each inspection', () => {
    complete()
    record(7, { ...worse, rating: 1 })
    expect(store.audit().map(entry => entry.kind)).toEqual(['suggestion', 'photoCheck', 'decision'])
    store.close()
    const db = new DatabaseSync(join(directory, 'inspection.db'))
    expect(() => db.exec('DELETE FROM audit')).toThrow('append-only')
    expect(() => db.exec("UPDATE audit SET data = ''")).toThrow('append-only')
    db.close()
    store = openStore(directory)
    load(data)
    expect(store.audit()).toEqual([])
  })

  it('removes the photo files on reset', () => {
    complete()
    expect(files()).toHaveLength(2)
    store.reset(store.get()!.id)
    expect(store.get()).toBeNull()
    expect(files()).toEqual([])
  })
})

describe('stale work', () => {
  it.each([
    ['rating', { ...worse, rating: 1 }],
    ['note', { ...worse, note: 'Two holes' }],
    ['status', { status: 'skipped', rating: null, note: null, skipReason: 'Locked' }],
  ] as const)('is cleared when the %s changes', (_name, entry) => {
    complete()
    expect(record(7, entry)).toMatchObject({ suggestion: null, aiFailure: null, photoCheck: null, decision: null })
    expect(door().photos).toHaveLength(2)
  })

  it('stays when identical values are saved, and nobody is notified', () => {
    complete()
    const before = store.get()
    let changes = 0
    store.onChange(() => changes++)
    record(7, { ...worse, note: ' Hole ', skipReason: '' })
    expect(store.get()).toEqual(before)
    expect(changes).toBe(0)
  })

  it('keeps the suggestion but not the photo check when a photo is replaced', () => {
    const { after } = complete()
    addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('new'))
    expect(door()).toMatchObject({ suggestion, photoCheck: null, decision: null })
    expect(door().photos).toHaveLength(2)
    expect(files()).toHaveLength(2)
    expect(store.readPhoto(after.id)).toBeNull()
  })

  it('clears the photo check when a photo is removed', () => {
    const { before } = complete()
    store.removePhoto(before.id, seen(7))
    expect(door()).toMatchObject({ suggestion, photoCheck: null, decision: null })
  })
})

describe('late AI results', () => {
  it('are refused once the record, a photo or the inspection changed', () => {
    const { before, after } = complete()
    const seen = revision()
    const refused = () => {
      expect(() => store.saveSuggestion(suggestion, seen)).toThrow('changed in the meantime')
      expect(() => store.savePhotoCheck(check([before.id, after.id]), seen)).toThrow('changed in the meantime')
    }
    const audit = store.audit().length
    addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('new'))
    refused()
    store.removePhoto(before.id)
    refused()
    record(7, { ...worse, note: 'Other' })
    refused()
    expect(door()).toMatchObject({ suggestion: null, photoCheck: null })
    expect(store.audit()).toHaveLength(audit)
    load(data)
    refused()
    load({ ...data, items: [data.items[1]!] })
    refused()
    store.reset(store.get()!.id)
    refused()
  })

  it('are refused for an item that did not get worse or for other photos', () => {
    for (const rating of [4, 5] as const) {
      record(7, { ...worse, rating })
      expect(() => store.saveSuggestion(suggestion, revision())).toThrow('rating dropped')
    }
    const before = addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('a'))
    expect(() => store.savePhotoCheck(check([before.id, 'gone']), revision())).toThrow('not about the photos')
    const after = addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('b'))
    expect(() => store.savePhotoCheck(check([after.id, before.id]), revision())).toThrow('not about the photos')
  })
})

describe('a decision made from an old screen', () => {
  it('is refused once the note or a photo changed, so a new defect cannot be hidden', () => {
    const same = { status: 'inspected', rating: 4, note: null, skipReason: null } as const
    const noLabel = { ...damage, label: null }
    record(7, same)
    const opened = revision()
    record(7, { ...same, note: 'New crack' })
    expect(() => store.decide(7, { ...noLabel, revision: opened })).toThrow('changed in the meantime')
    const reopened = revision()
    addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('a'))
    expect(() => store.decide(7, { ...noLabel, revision: reopened })).toThrow('changed in the meantime')
    expect(door().decision).toBeNull()
    expect(decide(7, noLabel).decision).toMatchObject({ label: null })
  })
})

describe('a phone left open on an old screen', () => {
  it('cannot write into an apartment loaded since', () => {
    const inspectionId = store.get()!.id
    load(data)
    const before = store.get()
    expect(before!.id).not.toBe(inspectionId)
    const refused = 'replaced or removed on another screen'
    expect(() => store.recordMoveOut(7, { ...worse, inspectionId, basedOn: null })).toThrow(refused)
    expect(() => store.addPhoto(7, { ...camera, phase: 'moveOut', inspectionId, replaces: null }, Buffer.from('private'))).toThrow(refused)
    expect(() => store.addItem(inspectionId, { room: 'Hall', name: 'Lamp', age: null, rating: 3, note: null })).toThrow(refused)
    for (const old of [inspectionId, null]) expect(() => store.importMoveIn(data, old)).toThrow('Another apartment')
    expect(() => store.reset(inspectionId)).toThrow(refused)
    expect(() => store.fillPractice(inspectionId, [{ id: 7, room: 'Hall', name: 'Door', rating: 1, note: null }])).toThrow(refused)
    expect(store.get()).toEqual(before)
    expect(files()).toEqual([])
    store.reset(store.get()!.id)
    expect(() => store.recordMoveOut(7, { ...worse, inspectionId, basedOn: null })).toThrow(refused)
  })

  it('cannot overwrite what another device recorded, but may repeat a save whose reply was lost', () => {
    const inspectionId = store.get()!.id
    record(7, worse)
    expect(() => store.recordMoveOut(7, { ...worse, note: 'Mine', inspectionId, basedOn: null })).toThrow('Another device')
    expect(store.recordMoveOut(7, { ...worse, inspectionId, basedOn: null }).moveOut.note).toBe('Hole')
  })
})

it('deletes only photo files it made itself', () => {
  addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('a'))
  const others = [join(directory, 'photo-family.jpg'), join(directory, 'photos', 'family.jpg'), join(directory, 'photos', '6f1b0c1e-2d3a-4b5c-8d9e-0a1b2c3d4e5f.jpg')]
  for (const path of others) writeFileSync(path, 'mine')
  addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('b'))
  load(data)
  store.reset(store.get()!.id)
  store.close()
  store = openStore(directory)
  for (const path of others) expect(existsSync(path)).toBe(true)
  expect(files()).toHaveLength(2)
})

it('refuses a suggestion whose evidence is missing', () => {
  record(7, { ...worse, note: null })
  for (const evidence of [[], ['moveOut.note'], ['moveIn.age', 'moveOut.rating'], ['toString'], null, [['moveOut.rating']], [{}], 'tenancy']) {
    expect(() => store.saveSuggestion({ ...suggestion, evidence } as Suggestion, revision())).toThrow('evidence this item does not have')
  }
  expect(door().suggestion).toBeNull()
  expect(store.audit()).toEqual([])
  store.saveSuggestion({ ...suggestion, evidence: ['moveOut.rating', 'tenancy'] }, revision())
  expect(door().suggestion).not.toBeNull()
})

describe('two screens on the same item', () => {
  it('cannot silently overwrite each other\'s decision', () => {
    record(7, worse)
    const both = revision()
    store.decide(7, { ...damage, label: 'normal wear', revision: both })
    expect(() => store.decide(7, { ...damage, revision: both })).toThrow('changed in the meantime')
    expect(door().decision!.label).toBe('normal wear')
    expect(decide(7, damage).decision!.label).toBe('damage')
  })

  it('cannot replace a photo the other one just took', () => {
    const inspectionId = store.get()!.id
    const old = addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('old'))
    const newer = addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('newer'))
    for (const replaces of [old.id, null]) {
      expect(() => store.addPhoto(7, { ...camera, phase: 'moveOut', inspectionId, replaces }, Buffer.from('late'))).toThrow('changed this photo first')
    }
    expect(store.readPhoto(newer.id)!.toString()).toBe('newer')
    expect(files()).toHaveLength(1)
  })

  it('are told apart even when two edits happen in the same millisecond', () => {
    vi.useFakeTimers({ now: new Date('2026-12-29T12:00:00Z'), toFake: ['Date'] })
    try {
      const inspectionId = store.get()!.id
      const first = record(7, worse).moveOut.updatedAt
      record(7, { ...worse, note: 'Second' })
      expect(() => store.recordMoveOut(7, { ...worse, note: 'Late', inspectionId, basedOn: first })).toThrow('Another device')
      expect(door().moveOut.note).toBe('Second')
    } finally {
      vi.useRealTimers()
    }
  })
})

it('erases everything on reset and on a new import, down to the file', () => {
  for (const erase of [() => store.reset(store.get()!.id), () => void load(data)]) {
    load(data)
    record(7, { ...worse, note: 'Private-Words' })
    decide(7, { ...damage, reason: 'Private-Reason' })
    addPhoto(7, { ...camera, source: 'Private-Source', phase: 'moveIn' }, Buffer.from('a'))
    expect(readFileSync(join(directory, 'inspection.db')).includes('Private-Words')).toBe(true)
    erase()
    for (const name of readdirSync(directory).filter(name => name.startsWith('inspection.db'))) {
      expect(readFileSync(join(directory, name)).toString('latin1')).not.toMatch(/Private-(Words|Reason|Source)/)
    }
    expect(store.audit()).toEqual([])
    expect(files()).toEqual([])
  }
})

it('reports the real outcome when the photo folder cannot be used', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const folder = join(directory, 'photos')
  rmdirSync(folder)
  expect(() => addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('a'))).toThrow('ENOENT')
  expect(door().photos).toEqual([])
  store.reset(store.get()!.id)
  expect(store.get()).toBeNull()
  expect(store.cleanUp()).toBeNull()
  mkdirSync(folder)
  for (const id of ['1', '2']) writeFileSync(join(folder, `inspectiq-photo-6f1b0c1e-2d3a-4b5c-8d9e-0a1b2c3d4e5${id}.jpg`), 'old')
  expect(store.cleanUp()).toBe(0)
  expect(files()).toEqual([])
  log.mockRestore()
})

it('keeps a photo conflict until the manager decides, even when an overlapping check sees nothing', () => {
  record(7, { ...worse, rating: 4, note: null })
  const ids = (['moveIn', 'moveOut'] as const).map(phase => addPhoto(7, { ...camera, phase }, Buffer.from(phase)).id) as [string, string]
  const started = revision()
  store.savePhotoCheck({ ...check(ids), id: 'first', conflict: 'The photos show a hole.' }, started)
  const second = { ...check(ids), id: 'second' }
  expect(() => store.savePhotoCheck(second, started)).toThrow('Decide on that first')
  expect(door().photoCheck!.id).toBe('first')
  decide(7, { ...damage, label: null, photoCheckId: 'first' })
  store.savePhotoCheck(second, revision())
  expect(door().photoCheck!.id).toBe('second')
})

it('keeps the old inspection when an item number cannot be used', () => {
  const { after } = complete()
  const [before, audit] = [store.get(), store.audit()]
  for (const id of [Number.MAX_SAFE_INTEGER + 1, 1.5, 0]) {
    expect(() => load({ ...data, items: [data.items[1]!, { ...data.items[0]!, id }] })).toThrow('item number')
  }
  expect(store.get()).toEqual(before)
  expect(store.audit()).toEqual(audit)
  expect(store.readPhoto(after.id)!.toString()).toBe('after')
  load({ ...data, items: [{ ...data.items[0]!, id: Number.MAX_SAFE_INTEGER }] })
  expect(() => store.addItem(store.get()!.id, { room: 'Hall', name: 'Lamp', age: null, rating: 3, note: null })).toThrow('item number')
  expect(store.get()!.items).toHaveLength(1)
})

it('ties a decision only to the photo check on that item', () => {
  record(7, worse)
  record(2, { ...worse, note: null })
  const ids = (['moveIn', 'moveOut'] as const).map(phase => addPhoto(7, { ...camera, phase }, Buffer.from(phase)).id) as [string, string]
  store.savePhotoCheck({ ...check(ids), conflict: 'The photos show a hole.' }, revision())
  expect(() => decide(7, { ...damage, photoCheckId: 'unknown' })).toThrow('photo check changed')
  expect(() => decide(2, { ...damage, label: null, photoCheckId: 'check' })).toThrow('photo check changed')
  expect(reviewReasons(decide(7, damage))).toEqual(['The photos show a hole.'])
  expect(reviewReasons(decide(7, { ...damage, photoCheckId: 'check' }))).toEqual([])
})

it('gives every decision its own time, and does not announce practice data that changes nothing', () => {
  record(7, worse)
  vi.useFakeTimers({ now: new Date('2026-01-01') })
  try {
    const [one, two] = [decide(7, damage), decide(7, { ...damage, reason: 'Again' })].map(i => i.decision!.decidedAt)
    expect(one! < two!).toBe(true)
  } finally {
    vi.useRealTimers()
  }
  let changes = 0
  store.onChange(() => changes++)
  store.fillPractice(store.get()!.id, [{ id: 7, room: 'Hall', name: 'Door', rating: 3, note: null }])
  expect(changes).toBe(0)
})

describe('the audit', () => {
  it('keeps the record each result was about, even after it changes', () => {
    const { before, after } = complete()
    record(7, { ...worse, note: 'Rewritten' })
    addPhoto(7, { ...camera, phase: 'moveOut' }, Buffer.from('new'))
    for (const { evidence } of store.audit()) {
      expect(evidence).toMatchObject({ name: 'Door', moveInDate: '2024-01-01', moveIn: { rating: 4 }, moveOut: { rating: 2, note: 'Hole' } })
      expect(evidence.photos.map(p => p.id).sort()).toEqual([before.id, after.id].sort())
    }
    expect(store.audit()).toHaveLength(3)
  })
})

it('saves the change when an old photo file cannot be deleted, and deletes it at the next start', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const photo = addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('a'))
  const path = join(directory, 'photos', `inspectiq-photo-${photo.id}.jpg`)
  // A folder in its place cannot be removed as a file, which stands in for a locked file.
  rmSync(path)
  mkdirSync(path)
  store.reset(store.get()!.id)
  expect(store.get()).toBeNull()
  expect(log).toHaveBeenCalled()
  expect(store.cleanUp()).toBe(1)
  rmdirSync(path)
  writeFileSync(path, 'a')
  expect(store.cleanUp()).toBe(0)
  writeFileSync(path, 'a')
  store.close()
  store = openStore(directory)
  expect(files()).toEqual([])
  log.mockRestore()
})

describe('practice data', () => {
  const row = { id: 7, room: 'Hall', name: 'Door', rating: 4, note: ' New crack ' } as const

  it('stays marked until nothing of it is left', () => {
    store.fillPractice(store.get()!.id, [row])
    const same = { status: 'inspected', rating: 4, note: 'New crack', skipReason: null } as const
    record(7, same)
    store.close()
    store = openStore(directory)
    expect(door().moveOut.source).toBe('practice')
    expect(record(7, { ...same, rating: 3 }).moveOut).toMatchObject({ rating: 3, note: 'New crack', source: 'practice' })
    store.close()
    store = openStore(directory)
    expect(record(7, { ...same, rating: 3, note: 'Old crack' }).moveOut.source).toBe('manual')
    expect(record(7, same).moveOut.source).toBe('manual')
  })

  it('stays marked while the rating is from the sample, whichever part changes first', () => {
    store.fillPractice(store.get()!.id, [row])
    const mine = { status: 'inspected', rating: 4, note: 'Mine', skipReason: null } as const
    expect(record(7, mine).moveOut.source).toBe('practice')
    expect(record(7, { ...mine, note: 'Mine again' }).moveOut.source).toBe('practice')
    expect(record(7, { ...mine, rating: 2 }).moveOut.source).toBe('manual')
  })

  it('stays marked when only the note changes, and not because both notes are empty', () => {
    store.fillPractice(store.get()!.id, [{ ...row, note: null }])
    expect(record(7, { status: 'inspected', rating: 4, note: 'Mine', skipReason: null }).moveOut.source).toBe('practice')
    load(data)
    store.fillPractice(store.get()!.id, [{ ...row, note: null }])
    expect(record(7, { status: 'inspected', rating: 3, note: null, skipReason: null }).moveOut.source).toBe('manual')
  })

  it('leaves an item alone once someone started on it', () => {
    const move = (phase: 'moveIn' | 'moveOut') => addPhoto(7, { ...camera, phase }, Buffer.from(phase)).id
    const fill = () => store.fillPractice(store.get()!.id, [row]).items[0]!
    const ids: [string, string] = [move('moveIn'), move('moveOut')]
    expect(fill()).toMatchObject({ moveOut: { status: 'unentered' }, photos: [{ id: ids[0] }, { id: ids[1] }] })
    store.savePhotoCheck({ ...check(ids), conflict: 'The photos show a hole.' }, revision())
    expect(reviewReasons(fill())).toEqual(['The photos show a hole.'])
    decide(7, { ...damage, label: null, photoCheckId: 'check' })
    const decided = door()
    expect(fill()).toEqual(decided)
  })

  it('leaves out a decided item without photos, and fills one that only has a move-in photo', () => {
    decide(7, { ...damage, label: null })
    expect(store.fillPractice(store.get()!.id, [row]).items[0]!.moveOut.status).toBe('unentered')
    load(data)
    addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('a'))
    expect(store.fillPractice(store.get()!.id, [row]).items[0]!.moveOut.note).toBe('New crack')
  })
})

it('keeps a saved photo when a listener fails', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  store.onChange(() => { throw new Error('listener') })
  const heard = vi.fn()
  store.onChange(heard)
  const saved = addPhoto(7, { ...camera, phase: 'moveIn' }, Buffer.from('kept'))
  store.close()
  store = openStore(directory)
  expect(store.readPhoto(saved.id)!.toString()).toBe('kept')
  expect(heard).toHaveBeenCalledOnce()
  expect(log).toHaveBeenCalledOnce()
  log.mockRestore()
})

describe('rules', () => {
  it('validates a move-out record', () => {
    expect(() => record(7, { ...worse, rating: null })).toThrow('Choose a rating')
    expect(() => record(7, { status: 'skipped', rating: null, note: null, skipReason: ' ' })).toThrow('Say why')
    expect(() => record(7, { status: 'skipped', rating: 3, note: null, skipReason: 'Locked' })).toThrow('no rating')
    expect(() => record(99, worse)).toThrow('Item 99')
    expect(door().moveOut.status).toBe('unentered')
  })

  it('accepts a label when a new note is flagged at an unchanged rating', () => {
    record(7, { ...worse, rating: 4, note: 'New chip' })
    expect(reviewReasons(door())).toHaveLength(1)
    expect(reviewReasons(decide(7, damage))).toEqual([])
    expect(door().decision).toMatchObject({ label: 'damage' })
    expect(decide(7, { ...damage, label: 'normal wear' }).decision).toMatchObject({ label: 'normal wear' })
  })

  it('requires a label for a decline and refuses one when nothing was flagged', () => {
    record(7, worse)
    expect(() => decide(7, { ...damage, label: null })).toThrow('got worse')
    record(7, { ...worse, rating: 4, note: null })
    expect(() => decide(7, damage)).toThrow('nothing to label')
    expect(decide(7, { ...damage, label: null }).decision).toMatchObject({ label: null })
    expect(() => decide(2, damage)).toThrow('nothing to label')
  })

  it('refuses a decision about a suggestion that is no longer current', () => {
    record(7, worse)
    store.saveSuggestion(suggestion, revision())
    store.saveSuggestion({ ...suggestion, id: 'newer', label: 'maintenance' }, revision())
    expect(() => decide(7, { ...damage, suggestionId: suggestion.id })).toThrow('suggestion changed')
    expect(() => decide(7, damage)).toThrow('suggestion changed')
    expect(decide(7, { ...damage, suggestionId: 'newer' }).decision?.suggestion?.id).toBe('newer')
  })

  it('keeps a full copy of the suggestion in the decision', () => {
    record(7, worse)
    store.saveSuggestion(suggestion, revision())
    expect(decide(7, { ...damage, label: 'maintenance', suggestionId: suggestion.id }).decision).toMatchObject({ label: 'maintenance', suggestion })
  })

  it('fills only untouched items that really are the same thing', () => {
    record(7, worse)
    store.addItem(store.get()!.id, { room: 'Attic', name: 'Hatch', age: null, rating: 3, note: null })
    store.fillPractice(store.get()!.id, [
      { id: 7, room: 'Hall', name: 'Door', rating: 5, note: null },
      { id: 2, room: 'Hall', name: 'Wall', rating: null, note: 'Snow' },
      { id: 8, room: 'Balcony', name: 'Floor', rating: 1, note: 'Loose' },
    ])
    const [first, second, third] = store.get()!.items
    expect(first!.moveOut).toMatchObject({ rating: 2, source: 'manual' })
    expect(second!.moveOut).toMatchObject({ status: 'skipped', rating: null, note: null, skipReason: 'Snow', source: 'practice' })
    expect(third!.moveOut.status).toBe('unentered')
  })
})
