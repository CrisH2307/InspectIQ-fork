import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApi } from '../server/api.ts'
import { openStore } from '../server/store.ts'
import type { Inspection, Item, Photo, PhotoCheck, Suggestion } from '../shared/types.ts'

const suggestion = (itemId: number): Suggestion => ({ id: `suggestion-${itemId}`, itemId, label: 'damage', reason: 'r', evidence: ['moveOut.note'], urgency: 'soon', urgencyReason: 'u', uncertainty: null, model: 'fake', createdAt: 'now' })
const photoCheck = (item: Item): PhotoCheck => ({
  id: 'check-1', itemId: item.id, outcome: 'difference', observations: ['hole'], uncertainty: null, conflict: 'The photos show a hole.', model: 'fake',
  photoIds: [item.photos[0]!.id, item.photos[1]!.id], createdAt: 'now',
})

let directory: string
let store: ReturnType<typeof openStore>
let server: ReturnType<typeof createServer>
let port: number
let whileRunning: () => unknown
let modelError: Error | null

async function start() {
  store = openStore(directory)
  const run = async <T>(result: T) => {
    await whileRunning()
    if (modelError) throw modelError
    return result
  }
  const ai = {
    suggestLabel: (item: Item) => run(suggestion(item.id)),
    checkPhotos: (item: Item) => run(photoCheck(item)),
    aiStatus: async () => ({ ready: true, model: 'fake', problem: null }),
  }
  server = createServer(express().use('/api', createApi({ store, ai, report: async (_inspection, _read, { draft }) => { await whileRunning(); return `<p>draft ${draft}</p>` } })))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  port = (server.address() as AddressInfo).port
}
async function stop() {
  server.closeAllConnections()
  await new Promise(done => server.close(done))
  store.close()
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'api-'))
  whileRunning = () => undefined
  modelError = null
  await start()
})
afterEach(async () => {
  await stop()
  rmSync(directory, { recursive: true })
})

const url = (path: string) => `http://127.0.0.1:${port}/api${path}`
/** What a screen adds to every save: the apartment it shows and the record it started from. */
function context(path: string) {
  const inspection = store.get()
  const item = inspection?.items.find(i => String(i.id) === path.split('/')[2])
  return { inspectionId: inspection?.id ?? null, basedOn: item?.moveOut.updatedAt ?? null, revision: item?.revision, seenDecision: item?.decision?.decidedAt ?? null }
}
async function call<T = { error: string }>(method: string, path: string, input?: unknown) {
  const body = input === undefined || Buffer.isBuffer(input) || Array.isArray(input) ? input : { ...context(path), ...input as object }
  const raw = Buffer.isBuffer(body)
  const response = await fetch(url(path), {
    method,
    headers: raw || body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: raw ? new Uint8Array(body) : body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: (response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as T }
}
const sample = () => call<Inspection>('POST', '/import/sample', {})
const worse = { status: 'inspected', rating: 2, note: 'Hole', skipReason: null }
const decision = { label: 'damage', urgency: null, reason: null, suggestionId: null, photoCheckId: null }
const revision = (id: number) => store.get()!.items.find(i => i.id === id)!.revision
const decide = <T = { error: string }>(id: number, input: object) => call<T>('PUT', `/items/${id}/decision`, { revision: revision(id), ...input })
const jpeg = () => sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).jpeg().toBuffer()
const addPhoto = async (phase: string, image?: Buffer) => call<Photo & { error: string }>('POST', `/items/1/photos?photoId=${randomUUID()}&phase=${phase}&source=Test&simulated=true&inspectionId=${store.get()!.id}&replaces=${store.get()!.items.find(i => i.id === 1)!.photos.find(p => p.phase === phase)?.id ?? ''}`, image ?? await jpeg())

describe('a workbook upload', () => {
  const DETAILS = 'unit=Elm%201&moveInDate=2024-09-01&moveOutDate=2026-12-15&fictional=true'

  it('and a reset cannot erase an apartment the screen did not show', async () => {
    const old = (await sample()).body.id
    const { id } = (await sample()).body
    for (const inspectionId of [old, null]) {
      expect((await call('POST', '/import/sample', { inspectionId })).status).toBe(409)
      expect((await call('POST', `/import?${DETAILS}&inspectionId=${inspectionId ?? ''}`, readFileSync('data/sample-data.xlsx'))).status).toBe(409)
    }
    expect((await call('POST', '/reset', { inspectionId: old })).status).toBe(409)
    expect((await call('POST', '/reset', { inspectionId: null })).status).toBe(422)
    expect((await call<Inspection>('GET', '/inspection')).body.id).toBe(id)
    expect(await call('POST', '/cleanup')).toEqual({ status: 200, body: { photosLeft: 0 } })
  })

  it('imports the file with the typed details and keeps the old inspection when it is refused', async () => {
    const file = readFileSync('data/sample-data.xlsx')
    const { status, body } = await call<Inspection>('POST', `/import?${DETAILS}`, file)
    expect(status).toBe(200)
    expect(body).toMatchObject({ unit: 'Elm 1', moveInDate: '2024-09-01', fictional: true })
    expect(body.items).toHaveLength(26)
    expect(await call('POST', `/import?${DETAILS.replace('2026', '2020')}&inspectionId=${body.id}`, file)).toMatchObject({ status: 422, body: { missing: ['moveInDate', 'moveOutDate'] } })
    expect((await call('POST', '/import', Buffer.from('not a workbook'))).status).toBe(422)
    expect((await call<Inspection>('GET', '/inspection')).body.unit).toBe('Elm 1')
  })
})

describe('a decision', () => {
  it('is refused when the suggestion or the record on screen was replaced', async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    await call('POST', '/items/1/suggest', {})
    expect((await decide(1, decision)).status).toBe(409)
    expect((await decide(1, { ...decision, suggestionId: 'older' })).status).toBe(409)
    const old = revision(1)
    await call('PUT', '/items/1/move-out', { ...worse, note: 'Bigger hole' })
    await call('POST', '/items/1/suggest', {})
    const current = { ...decision, suggestionId: 'suggestion-1' }
    expect((await decide(1, { ...current, revision: old })).status).toBe(409)
    expect((await decide(1, { ...current, revision: null })).status).toBe(422)
    const { status, body } = await decide<Item>(1, current)
    expect(status).toBe(200)
    expect(body.decision!.suggestion!.id).toBe('suggestion-1')
  })
})

describe('a decision the phone never saw', () => {
  it('is not removed by a late entry, photo or photo removal', async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    const photo = (await addPhoto('moveOut')).body
    const { decidedAt } = (await decide<Item>(1, decision)).body.decision!
    const query = `phase=moveOut&source=x&simulated=false&inspectionId=${store.get()!.id}&replaces=${photo.id}`
    expect((await call('PUT', '/items/1/move-out', { ...worse, note: 'Late', seenDecision: null })).status).toBe(409)
    expect((await call('POST', `/items/1/photos?photoId=${randomUUID()}&${query}`, await jpeg())).status).toBe(409)
    expect((await call('DELETE', `/photos/${photo.id}`)).status).toBe(409)
    expect(store.get()!.items[0]).toMatchObject({ decision: { decidedAt }, moveOut: { note: 'Hole' }, photos: [{ id: photo.id }] })
    expect((await call('POST', `/items/1/photos?photoId=${randomUUID()}&${query}&seenDecision=${decidedAt}`, await jpeg())).status).toBe(201)
    expect(store.get()!.items[0]!.decision).toBeNull()
  })
})

describe('the walkthrough', () => {
  it('shows null before an import and says what to do', async () => {
    expect((await call('GET', '/inspection')).body).toBeNull()
    expect(await call('PUT', '/items/1/move-out', worse)).toMatchObject({ status: 404, body: { error: expect.stringContaining('Import a workbook') } })
  })

  it('fills practice data only where nothing was recorded, and keeps missing ratings missing', async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    const { body } = await call<Inspection>('POST', '/practice', { exceptRooms: ['Kitchen'] })
    const item = (id: number) => body.items.find(i => i.id === id)!
    expect(item(1).moveOut).toMatchObject({ rating: 2, source: 'manual' })
    expect(body.items.filter(i => i.moveOut.status === 'unentered').every(i => i.room === 'Kitchen')).toBe(true)
    expect(item(22)).toMatchObject({ moveIn: { rating: null }, moveOut: { rating: 3, source: 'practice' } })
    expect(item(26).moveOut).toMatchObject({ status: 'skipped', rating: null, skipReason: 'Covered in snow, not checked', source: 'practice' })
    expect((await decide(26, decision)).status).toBe(422)
  })

  it('keeps an added item through a restart', async () => {
    await sample()
    const added = await call<Item>('POST', '/items', { room: 'Attic', name: 'Hatch', age: null, rating: 3, note: null })
    expect(added).toMatchObject({ status: 201, body: { id: 27 } })
    await stop()
    await start()
    const { body } = await call<Inspection>('GET', '/inspection')
    expect(body.items).toHaveLength(27)
    expect(body.items.at(-1)).toEqual(added.body)
  })

  it('clears a stale decision', async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    expect((await decide<Item>(1, decision)).body.decision).toMatchObject({ label: 'damage' })
    expect((await call<Item>('PUT', '/items/1/move-out', worse)).body.decision).not.toBeNull()
    expect((await call<Item>('PUT', '/items/1/move-out', { ...worse, rating: 1 })).body.decision).toBeNull()
  })

  it('refuses bad input', async () => {
    await sample()
    for (const rating of [0, 6, 2.5, '3', true]) expect((await call('PUT', '/items/1/move-out', { ...worse, rating })).status).toBe(422)
    expect((await call('PUT', '/items/1/move-out', { ...worse, status: 'done' })).status).toBe(422)
    expect((await call('PUT', '/items/1/move-out', [])).status).toBe(400)
    expect((await decide(1, { ...decision, label: 'tenant pays' })).status).toBe(422)
    expect((await call('POST', '/items', { room: ' ', name: 'x' })).status).toBe(422)
    expect((await call('POST', '/practice', {})).status).toBe(422)
    expect((await call('GET', '/nothing')).body.error).toBeTruthy()
  })
})

describe('photos', () => {
  it('are turned upright, shrunk and stripped of location', async () => {
    await sample()
    const original = await sharp({ create: { width: 3200, height: 1000, channels: 3, background: 'red' } })
      .withExif({ IFD0: { Make: 'TestCamera' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '43/1 0/1 0/1' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const before = await sharp(original).metadata()
    expect(before.orientation).toBe(6)
    expect(before.exif!.includes('TestCamera')).toBe(true)
    // GPS tags live in their own directory, which tag 0x8825 points to.
    const gpsTag = (exif: Buffer) => exif.includes(Buffer.from([0x25, 0x88])) || exif.includes(Buffer.from([0x88, 0x25]))
    expect(gpsTag(before.exif!)).toBe(true)

    const { status, body } = await addPhoto('moveIn', original)
    expect(status).toBe(201)
    expect(body).toMatchObject({ itemId: 1, phase: 'moveIn', source: 'Test', simulated: true })
    const saved = Buffer.from(await (await fetch(url(`/photos/${body.id}`))).arrayBuffer())
    const after = await sharp(saved).metadata()
    expect(after).toMatchObject({ format: 'jpeg', width: 500, height: 1600 })
    expect(after.exif).toBeUndefined()
    expect(after.orientation).toBeUndefined()
    expect(saved.includes('TestCamera')).toBe(false)
  })

  it('accepts PNG and WebP, and keeps one per phase', async () => {
    await sample()
    const first = await addPhoto('moveOut', await sharp(await jpeg()).png().toBuffer())
    const second = await addPhoto('moveOut', await sharp(await jpeg()).webp().toBuffer())
    expect([first.status, second.status]).toEqual([201, 201])
    expect(store.get()!.items[0]!.photos.map(p => p.id)).toEqual([second.body.id])
    expect((await call('GET', `/photos/${first.body.id}`)).status).toBe(404)
    expect((await call('DELETE', `/photos/${second.body.id}`)).status).toBe(204)
    expect(store.get()!.items[0]!.photos).toEqual([])
  })

  it('refuses a small file that unpacks to an enormous picture', async () => {
    const huge = await sharp({ create: { width: 10_100, height: 10_000, channels: 3, background: 'white' }, limitInputPixels: false }).png().toBuffer()
    expect(huge.length).toBeLessThan(1_000_000)
    store.importMoveIn({ unit: 'A', moveInDate: '2024-01-01', moveOutDate: '2025-01-01', fictional: true, items: [{ id: 1, room: 'Hall', name: 'Door', age: null, rating: 4, note: null }] }, store.get()?.id ?? null)
    expect((await call('POST', `/items/1/photos?photoId=${randomUUID()}&phase=moveOut&source=x&simulated=false&inspectionId=${store.get()!.id}`, huge)).status).toBe(415)
  }, 20_000)

  it('stores a photo once, however often it is sent', async () => {
    await sample()
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const send = async (item: number, photoId: string) => call<Photo>('POST', `/items/${item}/photos?phase=moveOut&source=Test&simulated=false&inspectionId=${store.get()!.id}&photoId=${photoId}`, await jpeg())
    const first = await send(1, id)
    expect(first).toMatchObject({ status: 201, body: { id } })
    expect((await send(1, id)).body).toEqual(first.body)
    expect((await send(2, id)).status).toBe(409)
    // A repeat that arrives after another device removed the photo must not bring it back.
    store.removePhoto(id)
    expect(await send(1, id)).toMatchObject({ status: 409 })
    expect(store.get()!.items.find(i => i.id === 1)!.photos).toEqual([])
    expect(await call('POST', `/items/1/photos?phase=moveOut&source=Test&simulated=false&inspectionId=${store.get()!.id}`, await jpeg())).toMatchObject({ status: 422, body: { error: expect.stringContaining('Load it again') } })
    for (const bad of ['', '..%2F..%2Fsecret', id.toUpperCase()]) expect((await send(2, bad)).status).toBe(422)
  })

  it('must say whether they are staged', async () => {
    await sample()
    const query = `phase=moveOut&source=x&inspectionId=${store.get()!.id}`
    for (const answer of ['', '&simulated=', '&simulated=maybe']) expect((await call('POST', `/items/1/photos?photoId=${randomUUID()}&${query}${answer}`, await jpeg())).status).toBe(422)
    expect(store.get()!.items[0]!.photos).toEqual([])
  })

  it('refuses files it cannot use and says why', async () => {
    await sample()
    expect(await addPhoto('moveIn', Buffer.from('not a photo'))).toMatchObject({ status: 415, body: { error: expect.stringContaining('JPEG, PNG or WebP') } })
    expect((await addPhoto('moveIn', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'))).status).toBe(415)
    expect((await addPhoto('moveIn', (await jpeg()).subarray(0, 200))).status).toBe(415)
    expect(await addPhoto('moveIn', Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic'))).toMatchObject({ status: 415, body: { error: expect.stringContaining('HEIC') } })
    expect(await addPhoto('moveIn', Buffer.alloc(15 * 1024 * 1024 + 1))).toMatchObject({ status: 413, body: { error: expect.stringContaining('15 MB') } })
    expect((await addPhoto('sideways')).status).toBe(422)
    expect(store.get()!.items[0]!.photos).toEqual([])
  })
})

describe('AI results', () => {
  beforeEach(async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
  })

  it('are saved on the item', async () => {
    expect((await call<Item>('POST', '/items/1/suggest', {})).body.suggestion).toEqual(suggestion(1))
    await addPhoto('moveIn')
    await addPhoto('moveOut')
    expect((await call<Item>('POST', '/items/1/photo-check', {})).body.photoCheck).toMatchObject({ id: 'check-1' })
  })

  it('are dropped when the item changed while the model ran', async () => {
    whileRunning = () => call('PUT', '/items/1/move-out', { ...worse, note: 'Changed' })
    expect((await call('POST', '/items/1/suggest', {})).status).toBe(409)
    whileRunning = () => undefined
    await addPhoto('moveIn')
    await addPhoto('moveOut')
    whileRunning = () => addPhoto('moveOut')
    expect((await call('POST', '/items/1/photo-check', {})).status).toBe(409)
    whileRunning = () => call('POST', '/reset', {})
    expect((await call('POST', '/items/1/suggest', {})).status).toBe(409)
    expect(store.audit()).toEqual([])
  })

  it('are not requested for a record the screen did not show', async () => {
    const old = revision(1)
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    let asked = 0
    whileRunning = () => { asked++ }
    expect((await call('POST', '/items/1/suggest', { revision: old })).status).toBe(409)
    expect((await call('POST', '/items/1/suggest', { revision: null })).status).toBe(422)
    expect(asked).toBe(0)
  })

  it('are not requested when there is nothing to judge, and a failure is explained', async () => {
    expect((await call('POST', '/items/2/suggest', {})).status).toBe(409)
    expect((await call('POST', '/items/1/photo-check', {})).status).toBe(409)
    modelError = new Error('The model stopped.')
    expect(await call('POST', '/items/1/suggest', {})).toMatchObject({ status: 502, body: { error: expect.stringContaining('The model stopped.') } })
  })
})

describe('the report', () => {
  it('lists what is unfinished unless a draft is asked for', async () => {
    await sample()
    await call('PUT', '/items/1/move-out', worse)
    const final = await call('GET', '/report')
    expect(final.status).toBe(409)
    expect(final.body.error).toContain('Entrance, Door and lock: Rating dropped. Choose a label.')
    expect(final.body.error).toContain('Entrance, Walls: Not recorded yet.')
    expect(await call<string>('GET', '/report?draft=1')).toEqual({ status: 200, body: '<p>draft true</p>' })
  })

  it('is not final when something changed while it was made', async () => {
    await sample()
    for (const { id, moveIn } of store.get()!.items) store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: moveIn.rating ?? 3, note: null, skipReason: null })
    whileRunning = () => call('PUT', '/items/1/move-out', worse)
    expect(await call('GET', '/report')).toMatchObject({ status: 409, body: { error: expect.stringContaining('Open it again') } })
    whileRunning = () => undefined
    expect((await call('GET', '/report')).status).toBe(409)
  })

  it('is final once everything is recorded and decided', async () => {
    await sample()
    for (const { id, moveIn } of store.get()!.items) store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: moveIn.rating ?? 3, note: null, skipReason: null })
    expect(await call<string>('GET', '/report')).toEqual({ status: 200, body: '<p>draft false</p>' })
  })
})

it('keeps every answer out of the browser cache', async () => {
  for (const path of ['/inspection', '/report?draft=1', '/photos/none', '/nothing']) expect((await fetch(url(path))).headers.get('cache-control')).toBe('no-store')
})

describe('other websites', () => {
  /** fetch does not let a caller set Host or Origin, so this uses the plain client. */
  const reset = (headers: Record<string, string>) => new Promise<number>((done, fail) => {
    request({ port, host: '127.0.0.1', path: '/api/reset', method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, response => {
      response.resume()
      done(response.statusCode!)
    }).on('error', fail).end(JSON.stringify({ inspectionId: store.get()?.id }))
  })

  it('cannot write', async () => {
    await sample()
    expect(await reset({ Origin: 'https://evil.example' })).toBe(403)
    expect(await reset({ Origin: 'null' })).toBe(403)
    expect(await reset({ Origin: `http://127.0.0.1:${port + 1}` })).toBe(403)
    expect(await reset({ Host: 'evil.example', Origin: 'http://evil.example' })).toBe(403)
    expect(store.get()).not.toBeNull()
    expect(await reset({ Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).toBe(204)
    expect(store.get()).toBeNull()
  })
})

describe('live updates', () => {
  it('sends a change event after a save', async () => {
    const response = await fetch(url('/events'))
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    await reader.read()
    await sample()
    expect((await reader.read()).value).toContain('event: change\ndata:')
    await reader.cancel()
  })
})
