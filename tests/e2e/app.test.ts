import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import type { Browser, Page, Route } from '@playwright/test'
import express from 'express'
import sharp from 'sharp'
import { build } from 'vite'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../../server/api.ts'
import { renderReport } from '../../server/report.ts'
import { openStore } from '../../server/store.ts'
import type { Item, Suggestion } from '../../shared/types.ts'

// The real screens, server, store and report. Only the AI is a stand-in, which always says damage.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const directory = mkdtempSync(join(tmpdir(), 'app-'))
const ai = {
  suggestLabel: async (item: Item): Promise<Suggestion> => ({
    id: `s${item.id}`, itemId: item.id, label: 'damage', reason: 'The walls are marked.', evidence: ['moveOut.rating'],
    urgency: 'routine', urgencyReason: 'It can wait.', uncertainty: null, model: 'stand-in', createdAt: '2026-12-15T12:00:00Z',
  }),
  checkPhotos: async () => { throw new Error('Not used here.') },
  aiStatus: async () => ({ ready: true, model: 'stand-in', problem: null }),
}
let store: ReturnType<typeof openStore>
let server: ReturnType<typeof createServer>
let browser: Browser
let phone: Page
let address: string
let problems: string[]

beforeAll(async () => {
  await build({ logLevel: 'silent', build: { outDir: join(directory, 'dist') } })
  store = openStore(join(directory, 'var'))
  server = createServer(express().use('/api', createApi({ store, ai, report: renderReport })).use(express.static(join(directory, 'dist'))))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  browser = await chromium.launch({ channel: 'chrome' })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
  store?.close()
  rmSync(directory, { recursive: true, force: true })
})
beforeEach(async () => {
  const current = store.get()
  if (current) store.reset(current.id)
  phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage()
  phone.setDefaultTimeout(8000)
  problems = []
  phone.on('pageerror', error => problems.push(error.message))
  await phone.goto(address)
  await phone.getByRole('button', { name: 'Use the sample apartment' }).click()
  await phone.getByRole('heading', { name: 'Maple Court 210' }).waitFor()
})

const open = (hash: string) => phone.evaluate(to => { location.hash = to }, hash)
const rate = (rating: number) => phone.getByRole('group', { name: 'Move-out rating' }).getByRole('button', { name: new RegExp(`^${rating}`) }).click()
const saved = () => phone.getByRole('status').filter({ hasText: /^Saved/ }).waitFor()

it('goes from the move-in record to a corrected label and a final report', async () => {
  await open('#/walkthrough/2')
  await phone.getByRole('heading', { name: 'Walls', level: 1 }).waitFor()
  await rate(2)
  await phone.getByLabel('Note', { exact: true }).fill('Long scuffs by the door')
  await saved()
  const picture = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer: picture })
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Taken by the inspector').waitFor()
  expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await open('#/review/2')
  await phone.getByRole('button', { name: 'Suggest a label' }).last().click()
  await phone.getByRole('button', { name: 'Accept damage, routine' }).waitFor()
  await phone.getByRole('radio', { name: 'Normal wear' }).check()
  await phone.getByLabel('Reason (optional)').fill('Light marks after two years')
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await phone.getByText('changed from the AI suggestion of damage').waitFor()

  // Everything else stays as it was, apart from the items that could not be rated at move-in.
  for (const { id, moveIn } of store.get()!.items.filter(i => i.id !== 2)) {
    store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: moveIn.rating ?? 4, note: null, skipReason: null })
  }
  await phone.reload()
  await open('#/review')
  await phone.getByText('Every decision is made.').waitFor()
  const report = await phone.context().newPage()
  expect((await report.goto(`${address}/api/report`))!.status()).toBe(200)
  const row = await report.locator('#item-2').innerText()
  expect(row).toContain('Normal wear')
  expect(row).toContain('The AI suggested damage')
  expect(row).toContain('Light marks after two years')
  expect(await report.locator('#item-2 img').count()).toBe(1)
  expect(problems).toEqual([])
})

it('labels a new defect at an unchanged rating, and offers no label where nothing changed', async () => {
  await open('#/walkthrough/16')
  await rate(4)
  await phone.getByLabel('Note', { exact: true }).fill('New chip on the edge')
  await saved()
  await open('#/review/16')
  await phone.getByRole('radio', { name: 'Damage' }).check()
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await phone.getByText('Confirmed by the manager').waitFor()
  expect(store.get()!.items.find(i => i.id === 16)!.decision).toMatchObject({ label: 'damage' })
  expect(problems).toEqual([])
})

it('does not open the final report while this device holds an unsaved entry', async () => {
  for (const { id, moveIn } of store.get()!.items) {
    store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: moveIn.rating ?? 4, note: null, skipReason: null })
  }
  await phone.reload()
  await phone.route('**/move-out', route => route.abort())
  await open('#/walkthrough/2')
  await rate(1)
  await phone.getByText('Not saved', { exact: true }).waitFor()
  await open('#/record')
  await phone.getByRole('button', { name: 'Open final report' }).click()
  await phone.getByText('Not saved from this device yet.').waitFor()
  expect(phone.context().pages()).toHaveLength(1)
})

it('leaves nothing of an old apartment on the phone, even when another device replaced it', async () => {
  const kept = () => phone.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('inspectiq/')).map(key => localStorage.getItem(key)).join())
  await open('#/walkthrough/add')
  await phone.getByLabel('What to check').fill('Secret shelf')
  await phone.route('**/move-out', route => route.abort())
  await open('#/walkthrough/2')
  await rate(1)
  await phone.getByLabel('Note', { exact: true }).fill('Secret note')
  await phone.getByText('Not saved', { exact: true }).waitFor()
  expect(await kept()).toMatch(/Secret shelf[^]*Secret note|Secret note[^]*Secret shelf/)

  const { id, moveInDate, moveOutDate, fictional, items } = store.get()!
  store.importMoveIn({ unit: 'Other 5', moveInDate, moveOutDate, fictional, items: items.map(i => ({ id: i.id, room: i.room, name: i.name, ...i.moveIn })) }, id)
  await phone.getByRole('link', { name: 'Other 5' }).waitFor()
  expect(await phone.getByLabel('Note', { exact: true }).inputValue()).toBe('')
  expect(await kept()).not.toContain('Secret')
})

it('says on the walkthrough that a change removes the final label', async () => {
  const warning = phone.getByText('A change to this record or its photos removes that decision.')
  await open('#/walkthrough/2')
  await rate(2)
  await saved()
  expect(await warning.count()).toBe(0)
  const { id, revision } = store.get()!.items.find(i => i.id === 2)!
  store.decide(id, { label: 'damage', urgency: null, reason: null, suggestionId: null, photoCheckId: null, revision })
  await warning.waitFor()
  await phone.getByText('The manager already decided: damage.').waitFor()
  await rate(3)
  await saved()
  await warning.waitFor({ state: 'detached' })
  expect(store.get()!.items.find(i => i.id === 2)!.decision).toBeNull()
  expect(problems).toEqual([])
})

it('keeps a chosen photo that was not added yet, and says so', async () => {
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await rate(5)
  await saved()
  await phone.getByLabel(/^Choose a file, move-out/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByLabel('Staged or generated image').check()
  await phone.getByRole('status').filter({ hasText: 'Photo not added yet' }).waitFor()
  await phone.getByRole('link', { name: /^Next/ }).click()
  await phone.getByRole('heading', { name: 'Smoke alarm', level: 1 }).waitFor()
  expect(await phone.getByRole('button', { name: 'Add photo' }).count()).toBe(0)

  await open('#/walkthrough')
  await phone.getByText('Photo not added', { exact: true }).waitFor()
  await open('#/walkthrough/2')
  await phone.getByText('Add walls.jpg').waitFor()
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await saved()
  expect(store.get()!.items.find(i => i.id === 2)!.photos).toMatchObject([{ phase: 'moveOut', simulated: true }])
  expect(problems).toEqual([])
})

it('sends a waiting entry and photo by itself once the connection is back', async () => {
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await phone.context().setOffline(true)
  await rate(2)
  await phone.getByText('Not saved', { exact: true }).waitFor()
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByLabel('Staged or generated image').check()
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Photo not saved.').waitFor()
  await phone.getByText('Staged or generated', { exact: true }).waitFor()
  await phone.context().setOffline(false)
  await saved()
  await phone.getByText('Taken by the inspector').waitFor()
  const { moveOut, photos } = store.get()!.items.find(i => i.id === 2)!
  expect(moveOut.rating).toBe(2)
  expect(photos).toHaveLength(1)
  expect(problems).toEqual([])
})

it('does not replace a photo another device added after this one was chosen', async () => {
  await open('#/walkthrough/2')
  await rate(5)
  await saved()
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'mine.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByText('Add mine.jpg').waitFor()
  const theirs = store.addPhoto(2, { inspectionId: store.get()!.id, replaces: null, phase: 'moveOut', source: 'Desktop', simulated: false }, buffer)
  await phone.getByText('Desktop').waitFor()
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Another device changed this photo first').waitFor()
  await phone.getByRole('status').filter({ hasText: 'Photo not saved' }).waitFor()
  expect(store.get()!.items.find(i => i.id === 2)!.photos).toMatchObject([{ id: theirs.id }])
  expect(await phone.getByRole('button', { name: 'Retry' }).count()).toBe(0)
  await phone.getByRole('button', { name: 'Replace the photo above' }).click()
  await saved()
  expect(store.get()!.items.find(i => i.id === 2)!.photos).toMatchObject([{ source: 'Taken by the inspector' }])
  expect(problems).toEqual([])
})

it('keeps a reason typed before the suggestion was accepted', async () => {
  await open('#/walkthrough/2')
  await rate(2)
  await saved()
  await open('#/review/2')
  await phone.getByLabel('Reason (optional)').fill('Deep scratch by the door')
  await phone.getByRole('button', { name: 'Suggest a label' }).last().click()
  await phone.getByRole('button', { name: 'Accept damage, routine' }).click()
  await phone.getByText('same as the AI suggestion').waitFor()
  expect(store.get()!.items.find(i => i.id === 2)!.decision).toMatchObject({ label: 'damage', reason: 'Deep scratch by the door' })
  expect(problems).toEqual([])
})

it('takes no changes to a new item while it is being added', async () => {
  let release = () => {}
  await phone.route('**/api/items', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await open('#/walkthrough/add')
  await phone.getByLabel('Room').fill('Kitchen')
  await phone.getByLabel('What to check').fill('Spice rack')
  await phone.getByRole('button', { name: 'Add item' }).click()
  const locked = () => vi.waitFor(async () => expect(await phone.getByLabel('What to check').isDisabled()).toBe(true))
  await locked()
  await open('#/walkthrough')
  await phone.getByRole('heading', { name: 'Kitchen' }).waitFor()
  await open('#/walkthrough/add')
  await locked()
  release()
  await phone.getByRole('heading', { name: 'Spice rack', level: 1 }).waitFor()
  expect(problems).toEqual([])
})

it('adds a new item once, even when its answer was cut off and the page was loaded again', async () => {
  await phone.route('**/api/items', async route => { await route.fetch(); await route.fulfill({ status: 201, contentType: 'application/json', body: '{"id":' }) })
  await open('#/walkthrough/add')
  await phone.getByLabel('Room').fill('Kitchen')
  await phone.getByLabel('What to check').fill('Spice rack')
  await phone.getByRole('button', { name: 'Add item' }).click()
  await phone.getByText('the item may have been added already').waitFor()
  await phone.unroute('**/api/items')
  await phone.reload()
  await phone.getByRole('button', { name: 'Add item' }).click()
  await phone.getByText('Kitchen already has "Spice rack"').waitFor()
  expect(store.get()!.items.filter(i => i.name === 'Spice rack')).toHaveLength(1)
  expect(problems).toEqual([])
})

it('does not say a photo, rating or decision was not saved when only the answer was cut off', async () => {
  const cut = async (route: Route) => { const status = (await route.fetch()).status(); await route.fulfill({ status, contentType: 'application/json', body: '{"id":' }) }
  for (const path of ['photos?*', 'move-out', 'decision']) await phone.route(`**/api/items/2/${path}`, cut)
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByLabel('Staged or generated image').check()
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Taken by the inspector').waitFor()
  await saved()
  await open('#/review/2')
  await phone.getByRole('radio', { name: 'Damage' }).check()
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await phone.getByText('Confirmed by the manager').waitFor()
  expect(await phone.getByText('Not saved').count()).toBe(0)
  expect(store.get()!.items.find(i => i.id === 2)).toMatchObject({ moveOut: { rating: 1 }, photos: [{ simulated: true }], decision: { label: 'damage' } })

  // The full-size view says it is staged too.
  const full = phone.context().waitForEvent('page')
  await phone.getByRole('link', { name: /Open full size/ }).click()
  await (await full).getByText('Staged or generated', { exact: true }).waitFor()
  await (await full).getByRole('img', { name: 'Walls, move-out' }).waitFor()
  expect(problems).toEqual([])
})

it('follows a rating changed to unsafe after a decision was refused', async () => {
  await open('#/walkthrough/2')
  await rate(2)
  await phone.getByLabel('Note', { exact: true }).fill('Loose panel')
  await saved()
  const now = () => store.get()!.items.find(i => i.id === 2)!
  store.saveSuggestion(await ai.suggestLabel(now()), now().revision)
  await open('#/review/2')
  await phone.getByRole('button', { name: 'Accept damage, routine' }).waitFor()
  await phone.getByRole('radio', { name: 'Maintenance' }).check()
  await phone.route('**/decision', async route => {
    if (now().moveOut.rating !== 1) store.recordMoveOut(2, { inspectionId: store.get()!.id, basedOn: now().moveOut.updatedAt, status: 'inspected', rating: 1, note: 'Loose panel', skipReason: null })
    await route.continue()
  })
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await phone.getByText('Your choices are kept.').waitFor()
  await phone.getByText('Urgent because it was rated unsafe.').waitFor()
  expect(await phone.getByRole('radio', { name: 'Urgent', exact: true }).isChecked()).toBe(true)
  expect(await phone.getByRole('radio', { name: 'Maintenance' }).isChecked()).toBe(true)
  expect(problems).toEqual([])
})

it('offers to add a photo again that arrived and was then removed elsewhere', async () => {
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  const photos = () => store.get()!.items.find(i => i.id === 2)!.photos
  let isFirst = true
  await open('#/walkthrough/2')
  await rate(5)
  await saved()
  await phone.route('**/api/items/2/photos?*', async route => {
    if (!isFirst) return route.continue()
    isFirst = false
    await route.fetch()
    store.removePhoto(photos()[0]!.id)
    await route.abort()
  })
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByLabel('Staged or generated image').check()
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('has been replaced or removed since').waitFor()
  expect(photos()).toEqual([])
  await phone.getByRole('button', { name: 'Add it again' }).click()
  await saved()
  expect(photos()).toMatchObject([{ simulated: true }])
  expect(problems).toEqual([])
})

it('keeps a label chosen back while the change before it is being saved', async () => {
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  const now = () => store.get()!.items.find(i => i.id === 2)!
  store.decide(2, { label: 'damage', urgency: 'urgent', reason: null, suggestionId: null, photoCheckId: null, revision: now().revision })
  await open('#/review/2')
  await phone.getByText('Confirmed by the manager').waitFor()
  let release = () => {}
  await phone.route('**/decision', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await phone.getByRole('radio', { name: 'Maintenance' }).check()
  await phone.getByRole('button', { name: 'Update final label' }).click()
  await phone.getByRole('radio', { name: 'Damage' }).check()
  // Any change elsewhere makes the phone load the inspection again.
  const loaded = phone.waitForResponse('**/api/inspection')
  store.recordMoveOut(3, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: 5, note: null, skipReason: null })
  await loaded
  release()
  await vi.waitFor(() => expect(now().decision).toMatchObject({ label: 'maintenance' }))
  await phone.getByText('Your change is not confirmed yet.').waitFor()
  expect(await phone.getByRole('radio', { name: 'Damage' }).isChecked()).toBe(true)
  expect(problems).toEqual([])
})

it('finds out after reconnecting that a photo and a decision were saved', async () => {
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  // The server does the work, and from then on nothing reaches the phone.
  const lose = async (route: Route) => { await phone.route('**/api/inspection', r => r.abort()); await route.fetch(); await route.abort() }
  await phone.route('**/api/items/2/photos?*', lose)
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Photo not saved.').waitFor()
  await phone.unroute('**/api/items/2/photos?*')
  await phone.unroute('**/api/inspection')
  await phone.evaluate(() => dispatchEvent(new Event('online')))
  await saved()
  await phone.getByText('Photo not saved.').waitFor({ state: 'detached' })
  expect(store.get()!.items.find(i => i.id === 2)!.photos).toHaveLength(1)

  // The reason stays as it was, so only the label is typed here.
  store.decide(2, { label: 'maintenance', urgency: 'urgent', reason: 'Old hinge', suggestionId: null, photoCheckId: null, revision: store.get()!.items.find(i => i.id === 2)!.revision })
  await open('#/review/2')
  await phone.getByText('Confirmed by the manager').waitFor()
  await phone.route('**/decision', lose)
  await phone.getByRole('radio', { name: 'Damage' }).check()
  await phone.getByRole('button', { name: 'Update final label' }).click()
  await phone.getByText('Your choices are kept.').waitFor()
  await phone.unroute('**/api/inspection')
  await phone.evaluate(() => dispatchEvent(new Event('online')))
  await phone.getByText('Your choices are kept.').waitFor({ state: 'detached' })
  expect(store.get()!.items.find(i => i.id === 2)!.decision).toMatchObject({ label: 'damage', reason: 'Old hinge' })
  expect(await phone.getByText('Your change is not confirmed yet.').count()).toBe(0)
  expect(problems).toEqual([])
})

it('keeps a photo that a Wi-Fi sign-in page answered', async () => {
  const buffer = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } }).jpeg().toBuffer()
  await open('#/walkthrough/2')
  await rate(5)
  await saved()
  await phone.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Sign in to the Wi-Fi</p>' }))
  await phone.getByLabel(/^Take photo/).setInputFiles({ name: 'walls.jpg', mimeType: 'image/jpeg', buffer })
  await phone.getByRole('button', { name: 'Add photo' }).click()
  await phone.getByText('Photo not saved.').waitFor()
  await phone.unroute('**/api/**')
  await phone.evaluate(() => dispatchEvent(new Event('online')))
  await phone.getByText('Taken by the inspector').waitFor()
  await saved()
  expect(problems).toEqual([])
})

it('marks practice results in the review list', async () => {
  await open('#/walkthrough')
  await phone.getByRole('button', { name: 'Fill every room with sample data' }).click()
  await vi.waitFor(() => expect(store.get()!.items.some(i => i.moveOut.source === 'practice')).toBe(true))
  await open('#/review')
  await phone.getByText('Practice data', { exact: true }).first().waitFor()
})

it('gives no link to the final report while a new item is not added', async () => {
  for (const { id, moveIn } of store.get()!.items) {
    store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: moveIn.rating ?? 4, note: null, skipReason: null })
  }
  await phone.reload()
  await open('#/record')
  await phone.getByRole('link', { name: 'Open final report' }).waitFor()
  let release = () => {}
  await phone.route('**/api/items', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await open('#/walkthrough/add')
  await phone.getByLabel('Room').fill('Kitchen')
  await phone.getByLabel('What to check').fill('Spice rack')
  await phone.getByRole('button', { name: 'Add item' }).click()
  await open('#/record')
  await phone.getByRole('button', { name: 'Open final report' }).click()
  await phone.getByText('Not added yet.').waitFor()
  expect(await phone.getByRole('link', { name: 'Open final report' }).count()).toBe(0)
  release()
  await phone.getByText('27 items in').waitFor()

  // Another tab that already shows the link takes it away as soon as an item is typed here.
  store.recordMoveOut(27, { inspectionId: store.get()!.id, basedOn: null, status: 'skipped', rating: null, note: null, skipReason: 'New' })
  const item = store.get()!.items.find(i => i.id === 27)!
  store.decide(27, { label: null, urgency: null, reason: null, suggestionId: null, photoCheckId: null, revision: item.revision })
  const other = await phone.context().newPage()
  await other.goto(`${address}/#/record`)
  await other.getByRole('link', { name: 'Open final report' }).waitFor()
  await open('#/walkthrough/add')
  await phone.getByLabel('Rating at move-in').selectOption('4')
  await other.getByRole('button', { name: 'Open final report' }).waitFor()
  await phone.getByLabel('What to check').fill('Shelf')
  await phone.getByRole('link', { name: 'Cancel' }).click()
  await other.getByRole('link', { name: 'Open final report' }).waitFor()
  await open('#/walkthrough/add')
  expect(await phone.getByLabel('What to check').inputValue()).toBe('')
  expect(problems).toEqual([])
})

it('shows no AI sentence about an item without a note, even one saved earlier', async () => {
  await open('#/walkthrough/2')
  await rate(2)
  await saved()
  store.saveSuggestion({ ...await ai.suggestLabel(store.get()!.items.find(i => i.id === 2)!), reason: 'The track is still in place.' }, store.get()!.items.find(i => i.id === 2)!.revision)
  await open('#/review/2')
  await phone.getByText('there is no move-out note that says why').waitFor()
  expect(await phone.getByText('still in place').count()).toBe(0)
})

it('keeps a saved decision confirmed when another tab changes a different one', async () => {
  for (const id of [1, 2]) store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: 1, note: null, skipReason: null })
  await open('#/review/2')
  let release = () => {}
  await phone.route('**/decision', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await phone.getByRole('radio', { name: 'Damage' }).check()
  const other = await phone.context().newPage()
  await other.goto(`${address}/#/review/1`)
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await other.getByRole('radio', { name: 'Maintenance' }).check()
  await other.close()
  await phone.waitForTimeout(200)
  release()
  await phone.getByText('Confirmed by the manager').waitFor()
  await phone.getByRole('button', { name: 'Undo changes' }).waitFor({ state: 'detached' })
  expect(problems).toEqual([])
})

it('adds a rating to a note typed in another tab', async () => {
  const other = await phone.context().newPage()
  await other.goto(`${address}/#/walkthrough/2`)
  await other.getByLabel('Note', { exact: true }).fill('Loose hook')
  await other.close()
  await open('#/walkthrough/2')
  await rate(2)
  await saved()
  expect(store.get()!.items.find(i => i.id === 2)!.moveOut).toMatchObject({ rating: 2, note: 'Loose hook' })
  expect(problems).toEqual([])
})

it('asks before a waiting entry removes a decision made meanwhile', async () => {
  await open('#/walkthrough/2')
  await rate(2)
  await saved()
  await phone.context().setOffline(true)
  await phone.getByLabel('Note', { exact: true }).fill('Late note')
  await phone.getByText('Not saved', { exact: true }).waitFor()
  store.decide(2, { label: 'damage', urgency: null, reason: null, suggestionId: null, photoCheckId: null, revision: store.get()!.items.find(i => i.id === 2)!.revision })
  await phone.context().setOffline(false)
  await phone.getByText('The manager decided on this item in the meantime: damage.').waitFor()
  expect(store.get()!.items.find(i => i.id === 2)).toMatchObject({ decision: { label: 'damage' }, moveOut: { note: null } })
  await phone.getByRole('button', { name: 'Save mine instead' }).click()
  await saved()
  expect(store.get()!.items.find(i => i.id === 2)).toMatchObject({ decision: null, moveOut: { note: 'Late note' } })
  expect(problems).toEqual([])
})

it('does not offer the other version before it could load it', async () => {
  await open('#/walkthrough/2')
  await rate(4)
  await saved()
  await phone.route('**/api/inspection', route => route.abort())
  const { id, items } = store.get()!
  store.recordMoveOut(2, { inspectionId: id, basedOn: items.find(i => i.id === 2)!.moveOut.updatedAt, status: 'inspected', rating: 2, note: null, skipReason: null })
  await rate(5)
  await phone.getByText('its version could not be loaded yet').waitFor()
  expect(await phone.getByRole('button', { name: 'Use the other version' }).count()).toBe(0)
  await phone.unroute('**/api/inspection')
  await phone.getByRole('button', { name: 'Retry' }).click()
  await phone.getByText('It now says 2 Poor').waitFor()
  await phone.getByRole('button', { name: 'Use the other version' }).click()
  await saved()
  expect(await phone.getByRole('button', { name: /^2/ }).getAttribute('aria-pressed')).toBe('true')
})

it('does not open the final report while a label change is not confirmed', async () => {
  for (const { id, moveIn } of store.get()!.items) {
    store.recordMoveOut(id, { inspectionId: store.get()!.id, basedOn: null, status: 'inspected', rating: id === 2 ? 1 : moveIn.rating ?? 4, note: null, skipReason: null })
  }
  store.decide(2, { label: 'damage', urgency: null, reason: null, suggestionId: null, photoCheckId: null, revision: store.get()!.items.find(i => i.id === 2)!.revision })
  await phone.reload()
  await open('#/review/2')
  await phone.route('**/decision', route => route.abort())
  await phone.getByRole('radio', { name: 'Normal wear' }).check()
  await phone.getByRole('button', { name: 'Update final label' }).click()
  await phone.getByText('Your choices are kept.').waitFor()
  await phone.reload()
  await open('#/record')
  await phone.getByRole('button', { name: 'Open final report' }).click()
  await phone.getByText('A label change on this device is not confirmed.').waitFor()
  expect(phone.context().pages()).toHaveLength(1)
  await open('#/review/2')
  await phone.getByRole('button', { name: 'Undo changes' }).click()
  await open('#/record')
  const report = phone.context().waitForEvent('page')
  await phone.getByRole('link', { name: 'Open final report' }).click()
  await report
})

it('shows a label change made in another tab, and keeps it', async () => {
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  store.decide(2, { label: 'damage', urgency: null, reason: null, suggestionId: null, photoCheckId: null, revision: store.get()!.items.find(i => i.id === 2)!.revision })
  await open('#/record')
  const other = await phone.context().newPage()
  await other.goto(`${address}/#/review/2`)
  await other.getByRole('radio', { name: 'Maintenance' }).check()
  await other.close()
  await open('#/review/2')
  await phone.getByText('Your change is not confirmed yet.').waitFor()
  await phone.getByLabel('Reason (optional)').fill('Old hinge')
  expect(await phone.getByRole('radio', { name: 'Maintenance' }).isChecked()).toBe(true)
  expect(problems).toEqual([])
})

it('can undo a label change on an item that no longer needs one', async () => {
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  await open('#/review/2')
  await phone.getByRole('radio', { name: 'Damage' }).check()
  await open('#/walkthrough/2')
  await rate(5)
  await saved()
  await open('#/review/2')
  expect(await phone.getByRole('button', { name: 'Confirm final label' }).isDisabled()).toBe(true)
  await phone.getByRole('button', { name: 'Undo changes' }).click()
  await phone.getByText('No decision needed', { exact: true }).last().waitFor()
  expect(problems).toEqual([])
})

it('keeps a label chosen while the one before it was being saved', async () => {
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  await open('#/review/2')
  let release = () => {}
  await phone.route('**/decision', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await phone.getByRole('radio', { name: 'Normal wear' }).check()
  await phone.getByRole('button', { name: 'Confirm final label' }).click()
  await phone.getByRole('radio', { name: 'Maintenance' }).check()
  release()
  await phone.getByText('Your change is not confirmed yet.').waitFor()
  expect(await phone.getByRole('radio', { name: 'Maintenance' }).isChecked()).toBe(true)
  expect(store.get()!.items.find(i => i.id === 2)!.decision).toMatchObject({ label: 'normal wear' })
})

it('keeps a label chosen while the accepted suggestion was being saved', async () => {
  await open('#/walkthrough/2')
  await rate(1)
  await saved()
  await open('#/review/2')
  await phone.getByRole('button', { name: 'Suggest a label' }).last().click()
  let release = () => {}
  await phone.route('**/decision', async route => { await new Promise<void>(done => { release = done }); await route.continue() })
  await phone.getByRole('button', { name: /^Accept damage/ }).click()
  await phone.getByRole('radio', { name: 'Maintenance' }).check()
  release()
  await phone.getByText('Your change is not confirmed yet.').waitFor()
  expect(await phone.getByRole('radio', { name: 'Maintenance' }).isChecked()).toBe(true)
})

it('closes a question and empties a form when another device replaces the apartment', async () => {
  const replace = () => {
    const { id, items, ...rest } = store.get()!
    store.importMoveIn({ ...rest, unit: `Other ${id.slice(0, 4)}`, items: items.map(i => ({ id: i.id, room: i.room, name: i.name, ...i.moveIn })) }, id)
    return phone.getByRole('link', { name: `Other ${id.slice(0, 4)}` }).waitFor()
  }
  await open('#/record')
  await phone.getByRole('button', { name: 'Remove this inspection' }).click()
  await phone.getByRole('button', { name: 'Remove inspection', exact: true }).waitFor()
  await replace()
  expect(await phone.getByRole('button', { name: 'Remove inspection', exact: true }).count()).toBe(0)
  await open('#/walkthrough/add')
  await phone.getByLabel('What to check').fill('Secret shelf')
  await replace()
  expect(await phone.getByLabel('What to check').inputValue()).toBe('')
})

it('explains an unreadable answer and a mistyped address instead of breaking', async () => {
  await open('#/walkthrough/add/%E0%A4%A')
  await phone.getByRole('heading', { name: 'Add an item' }).waitFor()
  await phone.route('**/api/inspection', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Sign in to the Wi-Fi</p>' }))
  await phone.reload()
  await phone.getByRole('button', { name: 'Try again' }).waitFor()
  expect(await phone.getByRole('heading', { name: 'Load the move-in record' }).count()).toBe(0)
  expect(problems).toEqual([])
})
