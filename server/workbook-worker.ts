import { parentPort, workerData } from 'node:worker_threads'
import { readSheet, SheetNotFoundError } from 'read-excel-file/node'
import { Parser } from 'saxen'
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

interface Tag { name: string; prefix: string; depth: number }
interface Visitor { open: (tag: Tag, attributes: () => Record<string, string>) => void; close?: (tag: Tag) => void; text?: (text: string) => void }
const split = (name: string): [string, string] => [name.slice(0, name.indexOf(':') + 1), name.slice(name.indexOf(':') + 1)]

/** Walks through XML with the parser the library uses too, so both see the same tags. Damaged XML throws. */
function visit(xml: Buffer | undefined, { open, close, text }: Visitor) {
  let depth = 0
  const tag = (full: string, depth: number): Tag => { const [prefix, name] = split(full); return { name, prefix, depth } }
  new Parser()
    .on('openTag', (name, attributes, decode) => open(tag(name, ++depth), () => {
      const values: Record<string, string> = {}
      for (const [key, value] of Object.entries(attributes())) {
        const [prefix, name] = split(key)
        // The library drops prefixes, so an extension's attribute could pass for the real one. Only a tab's "r:id" has a prefix by right.
        if (name in values || (prefix && ['t', 'name', 'Id', 'Target'].includes(name))) throw new Error('Unclear attribute')
        if (prefix !== 'xmlns:') values[name] = decode(value)
      }
      return values
    }))
    .on('closeTag', name => close?.(tag(name, depth--)))
    .on('text', (value, decode) => text?.(decode(value)))
    .on('cdata', value => text?.(value))
    .on('error', error => { throw error })
    .parse(xml?.toString() ?? '')
}

/**
 * Whether a tab has a cell the library would read as empty although it is not: an Excel error, or a formula whose result was not saved.
 * Null when the tab's own file could not be found.
 */
function hasLostValue(files: Record<string, Buffer>, tab: string): boolean | null {
  const ids: string[] = []
  visit(files['xl/workbook.xml'], { open: ({ name }, attributes) => {
    if (name !== 'sheet') return
    const { name: title, id } = attributes()
    if (title === tab) ids.push(id ?? '')
  } })
  const targets: string[] = []
  visit(files['xl/_rels/workbook.xml.rels'], { open: ({ name }, attributes) => {
    if (name !== 'Relationship') return
    const { Id, Target } = attributes()
    if (Id === ids[0] && Target) targets.push(Target)
  } })
  const sheet = ids.length === 1 && targets.length === 1 && files[targets[0]!.startsWith('/') ? targets[0]!.slice(1) : `xl/${targets[0]}`]
  if (!sheet) return null

  let lost = false
  let cell: Tag & { type: string | undefined; hasFormula: boolean; result: string | null } | null = null
  let isResult = false
  visit(sheet, {
    open: (tag, attributes) => {
      if (tag.name === 'c') {
        // A cell inside a cell is not part of the format.
        if (cell) lost = true
        cell = { ...tag, type: attributes().t, hasFormula: false, result: null }
      } else if (cell && tag.name === 'f') cell.hasFormula = true
      // An extension further inside may hold a "v" of its own, which is not this cell's result.
      else if (cell && tag.name === 'v') {
        if (tag.prefix !== cell.prefix || tag.depth !== cell.depth + 1) return
        cell.result ??= ''
        isResult = true
      }
    },
    text: text => { if (cell && isResult) cell.result += text },
    close: ({ name }) => {
      if (name === 'v') isResult = false
      if (name !== 'c' || !cell) return
      // A formula can give an empty text on purpose, but never an empty number.
      const isMissing = cell.type === 'str' ? cell.result === null : !cell.result?.trim()
      if (cell.type === 'e' || (cell.hasFormula && isMissing)) lost = true
      cell = null
    },
  })
  return lost
}

async function read(original: Buffer, name: string, onlyWhetherFilled: boolean): Promise<TabReply> {
  try {
    // The library unpacks without a limit, so it only gets a copy that was unpacked here. Pictures are left out.
    const files = unzip(original, /^(?:\[Content_Types\]\.xml|(?:_rels|xl)\/.*\.(?:xml|rels))$/i, MAX_UNPACKED)
    const file = zip(files)
    const names = await tabNames(file)
    const [found, ...others] = names.filter(tab => key(tab) === key(name))
    if (others.length) return { problem: `The workbook has ${others.length + 1} tabs that could be "${name}". Keep one and try again.` }
    if (found === undefined) return { rows: null }
    const rows = await readSheet(file, found)
    // A cell whose value was lost still counts as filled.
    if (onlyWhetherFilled) return { rows: rows.some(row => row.some(cell => String(cell ?? '').trim())) || hasLostValue(files, found) !== false ? [['filled']] : [] }
    if (rows.length > MAX_ROWS || rows.some(row => row.length > MAX_COLUMNS)) {
      return { problem: `The "${name}" tab is too large. It can have up to ${MAX_ROWS} rows and ${MAX_COLUMNS} columns.` }
    }
    if (hasLostValue(files, found) !== false) {
      return { problem: `The "${name}" tab has a formula without a saved result, or an Excel error. Replace formulas with their values, save the workbook and try again.` }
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
