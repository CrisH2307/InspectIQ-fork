import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import type { Browser, Page } from '@playwright/test'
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
  await phone.getByRole('link', { name: 'Open final report' }).click()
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
  await phone.getByText('Photo not saved.').waitFor()
  await phone.context().setOffline(false)
  await saved()
  await phone.getByText('Taken by the inspector').waitFor()
  const { moveOut, photos } = store.get()!.items.find(i => i.id === 2)!
  expect(moveOut.rating).toBe(2)
  expect(photos).toHaveLength(1)
  expect(problems).toEqual([])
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
