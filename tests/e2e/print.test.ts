import { chromium } from '@playwright/test'
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vitest'
import { renderReport } from '../../server/report.ts'
import type { Inspection, Item, Photo } from '../../shared/types.ts'

// Prints the report with the Chrome on this computer and reads the pages back. Run it with `npm run test:browser`.

const MARGIN = { x: 0.65 * 72, y: 0.7 * 72 }
const words = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}${i}x`)

/** Each photo gets its own colour, so that no two files are the same. */
const jpeg = (width: number, height: number, red: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: red, g: 120, b: 90 } } }).jpeg().toBuffer()

type Page = { text: string; boxes: { text: string; left: number; right: number; bottom: number; top: number; size: number }[]; images: { width: number; height: number; left: number; bottom: number }[] }

async function print(html: string): Promise<Page[]> {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const tab = await browser.newPage()
    await tab.setContent(html)
    const pdf = await getDocument({ data: new Uint8Array(await tab.pdf({ preferCSSPageSize: true, printBackground: false })), verbosity: 0 }).promise
    return await Promise.all(Array.from({ length: pdf.numPages }, async (_, i) => {
      const page = await pdf.getPage(i + 1)
      expect(page.view).toEqual([0, 0, 612, 792])
      const boxes = (await page.getTextContent()).items.flatMap(t => 'str' in t && t.str.trim()
        ? [{ text: t.str, left: t.transform[4], right: t.transform[4] + t.width, bottom: t.transform[5], top: t.transform[5] + t.height, size: Math.abs(t.transform[3]) }] : [])
      const { fnArray, argsArray } = await page.getOperatorList()
      const images: Page['images'] = []
      // A picture fills a square of one by one, which the transforms before it move and stretch.
      let now = [1, 0, 0, 1, 0, 0]
      const saved: number[][] = []
      fnArray.forEach((fn, at) => {
        if (fn === OPS.save) saved.push(now)
        else if (fn === OPS.restore) now = saved.pop()!
        else if (fn === OPS.transform) {
          const [a, b, c, d, e, f] = argsArray[at] as [number, number, number, number, number, number]
          const [A, B, C, D, E, F] = now as [number, number, number, number, number, number]
          now = [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F]
        } else if (fn === OPS.paintImageXObject) {
          const [a, , , d, e, f] = now as [number, number, number, number, number, number]
          images.push({ width: Math.abs(a), height: Math.abs(d), left: Math.min(e, e + a), bottom: Math.min(f, f + d) })
        }
      })
      return { text: boxes.map(b => b.text).join('').replace(/\s/g, ''), boxes, images }
    }))
  } finally {
    await browser.close()
  }
}

describe.each([['draft', true], ['final', false]] as const)('a printed %s', (_name, draft) => {
  const items: Item[] = Array.from({ length: 12 }, (_, i) => {
    const id = i + 1
    const photo = (phase: Photo['phase']): Photo => ({ id: `${id}${phase}`, itemId: id, phase, source: `Source${id}${phase}`, simulated: id === 1, createdAt: '2026-12-15T12:00:00Z' })
    return {
      id, room: id < 7 ? 'Kitchen' : 'Bathroom', name: `Fixture ${id}`,
      moveIn: { age: '2 years', rating: 5, note: words(`before${id}n`, id === 2 ? 150 : 8).join(' ') },
      moveOut: { status: 'inspected', rating: 2, note: words(`after${id}n`, id === 3 ? 700 : 8).join(' '), skipReason: null, source: 'manual', updatedAt: null },
      revision: 'r', photos: id % 3 === 1 ? [photo('moveIn'), photo('moveOut')] : [], suggestion: null, aiFailure: null, photoCheck: null,
      decision: { label: 'maintenance', urgency: 'soon', reason: words(`why${id}n`, id === 4 ? 200 : 5).join(' '), suggestion: null, photoCheckId: null, decidedAt: '2026-12-15T12:00:00Z' },
    }
  })
  if (draft) items[4]!.decision = null
  const inspection: Inspection = { id: 'i', fictional: true, unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15', items }
  let pages: Page[]
  let all: string

  beforeAll(async () => {
    const files = new Map(await Promise.all(items.flatMap(i => i.photos).map(async ({ id }, i) =>
      [id, await (i % 2 ? jpeg(1200, 1600, i * 20) : jpeg(1600, 1200, i * 20))] as const)))
    pages = await print(await renderReport(inspection, id => files.get(id) ?? null, { draft }))
    all = pages.map(p => p.text).join('')
  }, 30_000)

  it('keeps every word of every note, even one longer than a page', () => {
    expect(pages.length).toBeGreaterThan(4)
    // A move-out note is printed twice, so each table is read on its own.
    const parts = all.split('Everyroomanditem')
    expect(parts).toHaveLength(2)
    const missing = (part: string, texts: (string | null | undefined)[]) => texts.flatMap(text => text?.split(' ') ?? []).filter(word => !part.includes(word))
    expect(missing(parts[1]!, items.flatMap(i => [i.moveIn.note, i.moveOut.note, i.decision?.reason]))).toEqual([])
    expect(missing(parts[0]!, items.filter(i => i.decision).map(i => i.moveOut.note))).toEqual([])
  })

  it('keeps text inside the margins, readable and never on top of other text', () => {
    for (const { boxes } of pages) {
      for (const box of boxes) {
        expect(box.left, box.text).toBeGreaterThanOrEqual(MARGIN.x - 1)
        expect(box.right, box.text).toBeLessThanOrEqual(612 - MARGIN.x + 1)
        expect(box.bottom, box.text).toBeGreaterThan(18)
        expect(box.top, box.text).toBeLessThan(792 - 18)
        expect(box.size, box.text).toBeGreaterThanOrEqual(7)
      }
      const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.abs(a.bottom - b.bottom) < Math.min(a.size, b.size) * 0.7).map(b => [a.text, b.text]))
      expect(overlaps).toEqual([])
    }
  })

  it('prints both photos whole, in shape, above their captions on one page', () => {
    expect(pages.flatMap(p => p.images)).toHaveLength(8)
    for (const { id } of items.filter(i => i.photos.length)) {
      const page = pages.find(p => p.text.includes(`Source${id}moveIn`))!
      expect(page.text).toContain(`Source${id}moveOut`)
      expect(page.text).toContain(`Photo${id}A.Move-in:Fixture${id}`)
      expect(page.text).toContain(`Photo${id}B.Move-out:Fixture${id}`)
      const captions = ['A', 'B'].map(side => page.boxes.find(b => b.text.replace(/\s/g, '').startsWith(`Photo${id}${side}.`))!)
      for (const caption of captions) {
        const above = page.images.filter(i => caption.left > i.left - 2 && caption.left < i.left + i.width && i.bottom >= caption.top - 2 && i.bottom - caption.top < 20)
        expect(above, caption.text).toHaveLength(1)
      }
    }
    for (const { width, height, left, bottom } of pages.flatMap(p => p.images)) {
      expect(Math.min(Math.abs(width / height - 4 / 3), Math.abs(width / height - 3 / 4))).toBeLessThan(0.02)
      expect(Math.max(width, height)).toBeGreaterThan(150)
      expect(left).toBeGreaterThanOrEqual(MARGIN.x - 1)
      expect(left + width).toBeLessThanOrEqual(612 - MARGIN.x + 1)
      expect(bottom).toBeGreaterThanOrEqual(MARGIN.y - 1)
      expect(bottom + height).toBeLessThanOrEqual(792 - MARGIN.y + 1)
    }
  })

  it('numbers every page, and marks every page of a draft', () => {
    pages.forEach(({ text }, i) => {
      expect(text).toContain(`Page${i + 1}of${pages.length}`)
      expect(text.includes('Draft,notfinal')).toBe(draft)
    })
  })
})
