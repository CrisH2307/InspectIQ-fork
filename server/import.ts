import { readFile } from 'node:fs/promises'
import type { Rating } from '../shared/types.ts'
import { UserError } from './store.ts'
import type { ImportData, ImportedItem, PracticeRow } from './store.ts'
import { isFilled, openTab } from './workbook.ts'

const MOVE_IN = { id: 'Item', room: 'Room', name: 'What to check', age: 'Age at move-in', rating: 'Rating (1 to 5)', note: 'Note' }
const MOVE_OUT = { id: 'Item', room: 'Room', name: 'What to check', rating: 'Rating (1 to 5)', note: 'Note' }

const fail = (message: string) => new UserError(422, message)
const text = (cell: unknown) => (cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell ?? '').trim()) || null
const key = (value: string) => value.toLowerCase().replace(/\s+/g, ' ')

/** Reads a tab by its headers, so the order of columns and rows does not matter. */
async function readTab<K extends string>(file: Buffer, tab: string, columns: Record<K, string>) {
  const data = await openTab(file, tab)
  if (!data) throw fail(`The workbook has no "${tab}" tab.`)
  const headers = (data[0] ?? []).map(text)
  const position = new Map<string, number>()
  headers.forEach((header, index) => {
    if (!header) {
      if (data.some(row => text(row[index]))) throw fail(`Column ${index + 1} of the "${tab}" tab has values but no heading.`)
      return
    }
    if (position.has(key(header))) throw fail(`The "${tab}" tab has the column "${header}" twice.`)
    position.set(key(header), index)
  })
  const expected = Object.entries(columns) as [K, string][]
  for (const [, header] of expected) if (!position.has(key(header))) throw fail(`The "${tab}" tab has no "${header}" column.`)
  const unknown = headers.find(h => h && !expected.some(([, header]) => key(header) === key(h)))
  if (unknown) throw fail(`The "${tab}" tab has a column this app does not know: "${unknown}". Remove it and try again.`)

  const seen = new Set<number>()
  const rows = data.slice(1).flatMap((row, index) => {
    if (!row.some(text)) return []
    const cell = Object.fromEntries(expected.map(([name, header]) => [name, text(row[position.get(key(header))!])])) as Record<K | 'id' | 'room' | 'name' | 'rating' | 'note', string | null>
    const where = `Row ${index + 2} of the "${tab}" tab`
    if (!cell.id || !/^[1-9]\d*$/.test(cell.id) || !Number.isSafeInteger(Number(cell.id))) throw fail(`${where} needs a whole number of 1 or more in "Item", but has "${cell.id ?? ''}".`)
    const id = Number(cell.id)
    if (seen.has(id)) throw fail(`${where} repeats item ${id}. Each item needs its own number.`)
    seen.add(id)
    if (cell.rating && !/^[1-5]$/.test(cell.rating)) throw fail(`${where} (item ${id}) has the rating "${cell.rating}". Use 1 to 5, or leave it blank.`)
    if (!cell.room || !cell.name) throw fail(`${where} (item ${id}) needs both a room and what to check.`)
    return [{ ...cell, id, room: cell.room, name: cell.name, rating: cell.rating ? (Number(cell.rating) as Rating) : null }]
  })
  if (!rows.length) throw fail(`The "${tab}" tab has no items.`)
  return rows
}

function isDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
}

/** What the manager says about the inspection. `fictional` is "true" or "false". */
export type Details = Record<'unit' | 'moveInDate' | 'moveOutDate' | 'fictional', string>

export const SAMPLE = new URL('../data/sample-data.xlsx', import.meta.url)
/** That workbook says this in a sentence on its Read first tab. */
export const SAMPLE_DETAILS: Details = { unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15', fictional: 'true' }

let sampleItems: ImportedItem[] | undefined
/** Whether half of the sample's results are in here, in any order, under any number and with any age. A real apartment can share a few. */
async function isSample(items: ImportedItem[]) {
  const words = ({ room, name, rating, note }: ImportedItem) => key([room, name, rating, note].join('|'))
  const given = new Set(items.map(words))
  sampleItems ??= await readTab(await readFile(SAMPLE), 'Move-in', MOVE_IN)
  return sampleItems.filter(item => given.has(words(item))).length * 2 >= sampleItems.length
}

/**
 * Reads the Move-in tab. The Move-out tab is deliberately not opened.
 * The unit and dates are never taken from the workbook, where they stand in free text that is easy to misread.
 */
export async function readMoveIn(file: Buffer, details: Partial<Details> = {}): Promise<ImportData> {
  const items: ImportedItem[] = await readTab(file, 'Move-in', MOVE_IN)
  const [unit, moveInDate, moveOutDate, fictional] = (['unit', 'moveInDate', 'moveOutDate', 'fictional'] as const).map(name => details[name]?.trim() ?? '') as [string, string, string, string]

  const problems: [string, string][] = []
  if (!unit) problems.push(['unit', 'Enter the apartment.'])
  for (const [field, name, value] of [['moveInDate', 'move-in', moveInDate], ['moveOutDate', 'move-out', moveOutDate]] as const) {
    if (!value) problems.push([field, `Enter the ${name} date.`])
    else if (!isDate(value)) problems.push([field, `"${value}" is not a real ${name} date. Use YYYY-MM-DD.`])
  }
  if (!problems.some(([field]) => field.endsWith('Date')) && moveOutDate <= moveInDate) {
    problems.push(['moveInDate', 'The move-out date must be after the move-in date.'], ['moveOutDate', ''])
  }
  if (fictional !== 'true' && fictional !== 'false') problems.push(['fictional', 'Say whether the apartment is real or made up.'])
  else if (fictional === 'false' && await isSample(items)) {
    problems.push(['fictional', 'These are the records of the sample apartment, which are made up. Answer that the apartment is made up.'])
  // The sample explains on this tab that it is made up. No word list catches every way to say that, so any text here rules out "real".
  } else if (fictional === 'false' && await isFilled(file, 'Read first')) {
    problems.push(['fictional', 'This workbook has a "Read first" tab, which the sample uses to say that its data is made up. Answer that the apartment is made up, or delete that tab if it is real.'])
  }
  if (problems.length) {
    throw new UserError(422, problems.map(([, message]) => message).filter(Boolean).join(' '), problems.map(([field]) => field))
  }

  return { unit, moveInDate, moveOutDate, fictional: fictional === 'true', items }
}

/** Reads the Move-out tab. Used only to fill in practice data, never by an import. */
export async function readPractice(file: Buffer): Promise<PracticeRow[]> {
  return readTab(file, 'Move-out', MOVE_OUT)
}
