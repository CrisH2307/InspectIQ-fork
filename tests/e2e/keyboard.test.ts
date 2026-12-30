import { chromium } from '@playwright/test'
import type { Browser } from '@playwright/test'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { renderReport } from '../../server/report.ts'
import type { Inspection } from '../../shared/types.ts'

// Reads the report with the keyboard alone, on a phone and at 400% zoom, which leaves 320 pixels of width.

let browser: Browser
beforeAll(async () => { browser = await chromium.launch({ channel: 'chrome' }) })
afterAll(() => browser?.close())

const inspection: Inspection = {
  id: 'i', fictional: true, unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15',
  items: ['Kitchen', 'Bathroom'].map((room, i) => ({
    id: i + 1, room, name: 'Tap', moveIn: { age: '2 years', rating: 5, note: 'New' },
    moveOut: { status: 'inspected', rating: 2, note: 'Drips', skipReason: null, source: 'manual', updatedAt: null },
    revision: 'r', photos: [], suggestion: null, aiFailure: null, photoCheck: null,
    decision: { label: 'maintenance', urgency: 'soon', reason: null, suggestion: null, photoCheckId: null, decidedAt: '2026-12-15T12:00:00Z' },
  })),
}

it.each([390, 320])('reaches every column of every table at %i pixels', async width => {
  const tab = await browser.newPage({ viewport: { width, height: 700 } })
  await tab.setContent(await renderReport(inspection, () => null, { draft: false }))
  expect(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  const reached: string[] = []
  // Three tables and the two links in the first one. A sixth press would start over.
  for (let i = 0; i < 5; i++) {
    await tab.keyboard.press('Tab')
    const region = tab.locator('.scroll:focus')
    if (!await region.count()) continue
    reached.push((await region.getAttribute('aria-label'))!)
    expect(await region.evaluate(e => getComputedStyle(e).outlineStyle)).toBe('solid')
    const lastColumn = region.locator('thead th').last()
    const isInView = () => lastColumn.evaluate(e => e.getBoundingClientRect().right <= innerWidth)
    expect(await isInView()).toBe(false)
    for (let key = 0; key < 20; key++) await tab.keyboard.press('ArrowRight')
    await expect.poll(isInView).toBe(true)
  }
  expect(reached).toEqual(['Maintenance', 'Kitchen', 'Bathroom'])
  await tab.close()
})
