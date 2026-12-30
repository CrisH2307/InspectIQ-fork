import { parentPort, workerData } from 'node:worker_threads'
import { readSheet, SheetNotFoundError } from 'read-excel-file/node'
import type { TabReply } from './workbook.ts'
import { unzip, zip } from './zip.ts'

const MAX_UNPACKED = 20 * 1024 * 1024
const MAX_ROWS = 5000
const MAX_COLUMNS = 100
const MAX_TEXT = 2000
/** For all cells of a tab together. A workbook can repeat one stored text in every cell. */
const MAX_TOTAL = 1_000_000
const key = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ')

/** The library names a workbook's tabs only when asked for one that is not there. Excel does not allow "?" in a tab name. */
async function tabNames(file: Buffer): Promise<string[]> {
  try {
    await readSheet(file, '?')
  } catch (error) {
    if (error instanceof SheetNotFoundError) return (error as unknown as { sheets: string[] }).sheets
  }
  throw new Error('No list of tabs')
}

async function read(original: Buffer, name: string, onlyWhetherFilled: boolean): Promise<TabReply> {
  try {
    // The library unpacks without a limit, so it only gets a copy that was unpacked here. Pictures are left out.
    const file = zip(unzip(original, /^(?:\[Content_Types\]\.xml|(?:_rels|xl)\/.*\.(?:xml|rels))$/i, MAX_UNPACKED))
    const [found, ...others] = (await tabNames(file)).filter(tab => key(tab) === key(name))
    if (others.length) return { problem: `The workbook has ${others.length + 1} tabs that could be "${name}". Keep one and try again.` }
    if (found === undefined) return { rows: null }
    const rows = await readSheet(file, found)
    if (onlyWhetherFilled) return { rows: rows.some(row => row.some(cell => String(cell ?? '').trim())) ? [['filled']] : [] }
    if (rows.length > MAX_ROWS || rows.some(row => row.length > MAX_COLUMNS)) {
      return { problem: `The "${name}" tab is too large. It can have up to ${MAX_ROWS} rows and ${MAX_COLUMNS} columns.` }
    }
    let total = 0
    for (const cell of rows.flat()) {
      if (typeof cell !== 'string') continue
      total += cell.length
      if (cell.length > MAX_TEXT) return { problem: `The "${name}" tab has a cell with more than ${MAX_TEXT} characters. Shorten it and try again.` }
      if (total > MAX_TOTAL) return { problem: `The "${name}" tab has too much text. Shorten it and try again.` }
    }
    return { rows }
  } catch (error) {
    // Reading past the end of a damaged file is a RangeError too, with this code.
    if (error instanceof RangeError && (error as NodeJS.ErrnoException).code !== 'ERR_OUT_OF_RANGE') return { problem: 'This workbook is too large to read. Keep only the inspection tabs and try again.' }
    return { problem: 'This file is not a readable .xlsx workbook. Save it from Excel as .xlsx and try again.' }
  }
}

const { file, name, onlyWhetherFilled } = workerData as { file: Uint8Array; name: string; onlyWhetherFilled: boolean }
parentPort!.postMessage(await read(Buffer.from(file), name, onlyWhetherFilled))
