import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSheet } from 'read-excel-file/node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readMoveIn, readPractice, SAMPLE as SAMPLE_FILE, SAMPLE_DETAILS } from '../server/import.ts'
import { openStore, UserError } from '../server/store.ts'
import { unzip, zip } from '../server/zip.ts'
import type { Inspection } from '../shared/types.ts'

type Cell = string | number | null
type Tabs = Record<string, Cell[][]>

/** `broken` names a tab whose content is not valid XML. `extra` is XML added after the last row of the last tab. */
function workbook(tabs: Tabs, broken?: string, extra = ''): Buffer {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const cell = (value: Cell, row: number, column: number) => {
    const ref = `r="${String.fromCharCode(65 + column)}${row + 1}"`
    if (value === null) return ''
    return typeof value === 'number' ? `<c ${ref}><v>${value}</v></c>` : `<c ${ref} t="inlineStr"><is><t>${escape(value)}</t></is></c>`
  }
  const names = Object.keys(tabs)
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const relations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  const files = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}.sheet.main+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${types}.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relations}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${relations}"><sheets>${names.map((name, i) => `<sheet name="${escape(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${relations}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    ...Object.fromEntries(names.map((name, i) => [`xl/worksheets/sheet${i + 1}.xml`, name === broken ? '<worksheet><sheetData><row' : `<worksheet xmlns="${main}"><sheetData>${tabs[name]!.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, r, c)).join('')}</row>`).join('')}${i === names.length - 1 ? extra : ''}</sheetData></worksheet>`])),
  }
  return zip(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, Buffer.from(content)])), true)
}

const HEADER = ['Item', 'Room', 'What to check', 'Age at move-in', 'Rating (1 to 5)', 'Note']
const INTRO: Cell[][] = []
const REAL = { unit: 'Oak House 5', moveInDate: '2024-01-31', moveOutDate: '2025-02-28', fictional: 'false' }
const book = (rows: Cell[][], intro: Cell[][] = INTRO, header: Cell[] = HEADER) => workbook({ 'Read first': intro, 'Move-in': [header, ...rows] })
const ROW: Cell[] = [1, 'Hall', 'Door', null, 4, null]

let directory: string
let store: ReturnType<typeof openStore>
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'import-'))
  store = openStore(directory)
})
afterEach(() => {
  store.close()
  rmSync(directory, { recursive: true })
})

describe('a workbook that would lose a value', () => {
  const file = (extra: string) => workbook({ 'Move-in': [HEADER, ROW] }, undefined, `<row r="3"><c r="A3"><v>2</v></c><c r="B3" t="inlineStr"><is><t>Hall</t></is></c><c r="C3" t="inlineStr"><is><t>Lock</t></is></c>${extra}</row>`)

  it.each([
    ['a formula without a saved result', '<c r="E3"><f>2+2</f></c>'],
    ['a formula with an empty result', '<c r="E3"><f>2+2</f><v></v></c>'],
    ['a text formula without a saved result', '<c r="F3" t="str"><f>CONCATENATE(B3,C3)</f></c>'],
    ['an Excel error after an empty cell', '<c r="D3"/><c r="E3" t="e"><v>#REF!</v></c>'],
    ['an Excel error', '<c r="E3" t="e"><v>#REF!</v></c>'],
    ['an Excel error after a closing tag with a space', '<c r="D3"></c ><c r="E3" t="e"><v>#REF!</v></c>'],
    ['a formula whose only value belongs to an extension', '<c r="E3"><f>2+2</f><extLst><ext xmlns:x="urn:x"><x:v>4</x:v></ext></extLst></c>'],
    ['a formula with a value of another kind beside it', '<c r="E3"><f>2+2</f><x:v xmlns:x="urn:x">4</x:v></c>'],
    ['an Excel error after a comment', '<c r="D3"><!-- </c> <c> --></c><c r="E3" t="e"><v>#REF!</v></c>'],
  ])('is refused for %s', async (_name, cell) => {
    const before = seed()
    expect(await upload(file(cell))).toMatchObject({ status: 422, body: { error: expect.stringContaining('Replace formulas with their values') } })
    expect(store.get()).toEqual(before)
  })

  it('is read when the formula has its result', async () => {
    expect((await readMoveIn(file('<c r="E3"><f>2+2</f><v>4</v></c>'), REAL)).items[1]!.rating).toBe(4)
  })

  it('is refused when an extension has an attribute that could pass for the type of a cell', async () => {
    const before = seed()
    expect(await upload(file('<c r="E3" t="e" x:t="str" xmlns:x="urn:x"><v>#REF!</v></c>'))).toMatchObject({ status: 422 })
    expect(store.get()).toEqual(before)
  })

  /** Puts a commented-out tab that points to the other tab's file in front of the real ones. */
  const withComment = (book: Buffer, id: string) => {
    const files = unzip(book, /./, 1e6)
    files['xl/workbook.xml'] = Buffer.from(files['xl/workbook.xml']!.toString().replace('<sheets>', `<sheets><!-- <sheet name="Old" sheetId="9" r:id="${id}"/> -->`))
    return zip(files)
  }
  it('is refused even when a commented-out tab comes before it', async () => {
    const broken = '<row r="3"><c r="A3"><v>2</v></c><c r="B3" t="inlineStr"><is><t>Hall</t></is></c><c r="C3" t="inlineStr"><is><t>Lock</t></is></c><c r="E3" t="e"><v>#REF!</v></c></row>'
    expect(await upload(withComment(workbook({ Other: [['x']], 'Move-in': [HEADER, ROW] }, undefined, broken), 'rId1'))).toMatchObject({ status: 422, body: { error: expect.stringContaining('Replace formulas with their values') } })
    const intro = workbook({ 'Move-in': [HEADER, ROW], 'Read first': [] }, undefined, '<row r="1"><c r="A1" t="e"><v>#N/A</v></c></row>')
    expect(await upload(withComment(intro, 'rId1'))).toMatchObject({ status: 422, body: { missing: ['fictional'] } })
  })

  it('is refused when a rating was altered in the file', async () => {
    const whole = Buffer.from(zip({ 'a.xml': Buffer.from('<v>4</v>') }))
    whole[whole.indexOf('<v>4') + 3] = '5'.charCodeAt(0)
    expect(() => unzip(whole, /xml/, 1000)).toThrow('Damaged')
  })
})

/** The inspection that a refused workbook must leave alone. */
const seed = () => store.importMoveIn({ unit: 'Old 1', moveInDate: '2020-01-01', moveOutDate: '2021-01-01', fictional: false, items: [{ id: 1, room: 'Hall', name: 'Door', age: null, rating: 4, note: null }] }, null)

/** What the import route answers, without a server in between. */
async function upload(file: Buffer, details: Parameters<typeof readMoveIn>[1] = REAL) {
  type Body = Inspection & { error: string; missing?: string[] }
  try {
    const data = await readMoveIn(file, details)
    return { status: 200, body: store.importMoveIn(data, store.get()?.id ?? null) as Body }
  } catch (error) {
    if (!(error instanceof UserError)) throw error
    return { status: error.status, body: { error: error.message, missing: error.missing } as Body }
  }
}

describe('the supplied workbook', () => {
  const SAMPLE = readFileSync(SAMPLE_FILE)

  it('says what the fixed sample details say', async () => {
    const intro = (await readSheet(SAMPLE, 'Read first')).flat().join('\n')
    expect(intro).toContain('are made up: apartment 210 at Maple Court. The tenant moved in on 2024-09-01 and left on 2026-12-15.')
    expect(SAMPLE_DETAILS).toEqual({ unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15', fictional: 'true' })
  })

  it('cannot be loaded as a real apartment', async () => {
    expect(await upload(SAMPLE)).toMatchObject({ status: 422, body: { missing: ['fictional'] } })
    expect(store.get()).toBeNull()
  })

  it('is known by its records when the Read first tab is removed or renamed', async () => {
    const [header, ...rows] = await readSheet(SAMPLE, 'Move-in') as Cell[][]
    const renumbered = rows.toReversed().map(([, room, ...rest], i) => [i + 100, ` ${room}`.toUpperCase(), ...rest])
    for (const file of [
      workbook({ 'Move-in': [header!, ...rows] }),
      workbook({ 'Move-in': [header!, ...rows.map(([id, room, name, , ...rest]) => [id, room, name, null, ...rest] as Cell[])] }),
      workbook({ Intro: [['The results are made up']], 'Move-in': [header!, ...renumbered.slice(0, 13)] }),
    ]) expect(await upload(file)).toMatchObject({ status: 422, body: { missing: ['fictional'], error: expect.stringContaining('sample apartment') } })
    expect((await upload(workbook({ 'Move-in': [header!, ...rows.slice(0, 3), [99, 'Attic', 'Hatch', null, 4, null]] }))).body.fictional).toBe(false)
  })

  it('gives 26 items in seven rooms, with nothing from the Move-out tab', async () => {
    const { status, body } = await upload(SAMPLE, SAMPLE_DETAILS)
    expect(status).toBe(200)
    expect(body).toMatchObject({ unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15', fictional: true })
    expect(body.items).toHaveLength(26)
    expect(new Set(body.items.map(i => i.room)).size).toBe(7)
    expect(body.items.every(i => i.moveOut.status === 'unentered' && i.moveOut.note === null)).toBe(true)
    expect(body.items.find(i => i.id === 22)!.moveIn).toEqual({ age: 'Painted before move-in', rating: null, note: 'Not checked, boxes in the way' })
  })
})

describe('matching', () => {
  it('does not depend on the order of columns or rows', async () => {
    const { status, body } = await upload(book(
      [['Loose', 2, 'Tap', 9, null, 'Kitchen'], [null, null, null, null, null, null], [null, 5, 'Door', 3, '1 year', 'Hall']],
      INTRO, ['Note', 'rating (1 to 5)', 'What to check', 'Item', 'Age at move-in', 'Room']))
    expect(status).toBe(200)
    expect(body.items.map(({ id, room, name, moveIn }) => ({ id, room, name, moveIn }))).toEqual([
      { id: 9, room: 'Kitchen', name: 'Tap', moveIn: { age: null, rating: 2, note: 'Loose' } },
      { id: 3, room: 'Hall', name: 'Door', moveIn: { age: '1 year', rating: 5, note: null } },
    ])
  })
})

describe('a refused workbook', () => {
  it.each([
    ['is not an xlsx', Buffer.from('hello'), 'not a readable .xlsx'],
    ['has no Move-in tab', workbook({ 'Read first': INTRO }), 'no "Move-in" tab'],
    ['lacks a column', book([ROW], INTRO, HEADER.slice(0, 5)), 'no "Note" column'],
    ['has an unknown column', book([[...ROW, 'x']], INTRO, [...HEADER, 'Cost']), '"Cost"'],
    ['has values without a heading', book([[...ROW, 'x']]), 'no heading'],
    ['has a repeated column', book([ROW], INTRO, [...HEADER, 'note']), 'twice'],
    ['repeats an item', book([ROW, ROW]), 'repeats item 1'],
    ['has a fractional item number', book([[1.5, ...ROW.slice(1)]]), 'whole number'],
    ['has no item number', book([[null, ...ROW.slice(1)]]), 'whole number'],
    ['has a rating of 6', book([[1, 'Hall', 'Door', null, 6, null]]), 'rating "6"'],
    ['has a rating of 3.5', book([[1, 'Hall', 'Door', null, 3.5, null]]), 'rating "3.5"'],
    ['has a rating in words', book([[1, 'Hall', 'Door', null, 'good', null]]), 'rating "good"'],
    ['has no items', book([]), 'no items'],
  ])('%s', async (_name, file, message) => {
    seed()
    const { status, body } = await upload(file)
    expect(status).toBe(422)
    expect(body.error).toContain(message)
    expect(store.get()!.items).toHaveLength(1)
  })
})

describe('the details the manager gives', () => {
  it('asks for all of them, and takes none from the workbook', async () => {
    const file = book([ROW], [['Unit 9 at Elm Court, rented by Jane Doe. The tenant moved in on 2020-01-01 and left on 2021-01-01.']])
    const answers = { ...REAL, fictional: 'true' }
    const { status, body } = await upload(file, {})
    expect([status, body.missing]).toEqual([422, ['unit', 'moveInDate', 'moveOutDate', 'fictional']])
    expect(store.get()).toBeNull()
    const saved = (await upload(file, answers)).body
    expect(saved).toMatchObject({ ...REAL, fictional: true })
    expect(JSON.stringify(saved)).not.toMatch(/Jane|Elm/)
  })

  it('takes item numbers as large as can be saved exactly, on both tabs', async () => {
    const tabs = (id: Cell) => workbook({ 'Move-in': [HEADER, [id, ...ROW.slice(1)]], 'Move-out': [['Item', 'Room', 'What to check', 'Rating (1 to 5)', 'Note'], [id, 'Hall', 'Door', 2, null]] })
    for (const id of [1_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect((await upload(tabs(id))).body.items[0]!.id).toBe(id)
      expect((await readPractice(tabs(id)))[0]!.id).toBe(id)
    }
    for (const id of ['9007199254740992', '1e21', 0, -1]) {
      expect((await upload(tabs(id))).body.error).toContain('whole number of 1 or more')
      await expect(readPractice(tabs(id))).rejects.toThrow('whole number of 1 or more')
    }
  })

  it.each([
    ['a date that does not exist', { moveInDate: '2023-02-29' }, ['moveInDate']],
    ['a move-out on the move-in day', { moveOutDate: '2024-01-31' }, ['moveInDate', 'moveOutDate']],
    ['a blank unit', { unit: ' ' }, ['unit']],
    ['an unclear answer', { fictional: 'maybe' }, ['fictional']],
  ])('refuses %s, and keeps the old inspection', async (_name, change, missing) => {
    const old = seed()
    expect(await upload(book([ROW]), { ...REAL, ...change })).toMatchObject({ status: 422, body: { missing } })
    expect(store.get()).toEqual(old)
  })

  it.each([
    ['any sentence', [['All inspection results are fabricated for training.']]],
    ['one word far down', [[null], [null, null], [null, 'up']]],
  ])('refuses the answer "real" when the Read first tab has %s, and keeps the old inspection', async (_name, intro) => {
    const old = seed()
    expect(await upload(book([ROW], intro))).toMatchObject({ status: 422, body: { missing: ['fictional'] } })
    expect(store.get()).toEqual(old)
    expect((await upload(book([ROW], intro), { ...REAL, fictional: 'true' })).body.fictional).toBe(true)
  })

  it.each([
    ['a formula without a saved result', '<row r="1"><c r="A1"><f>"Made up"</f></c></row>'],
    ['a value that belongs to an extension', '<row r="1"><c r="A1"><f>"Made up"</f><extLst><ext xmlns:x="urn:x"><x:v/></ext></extLst></c></row>'],
    ['an Excel error', '<row r="1"><c r="A1" t="e"><v>#N/A</v></c></row>'],
  ])('refuses the answer "real" when the Read first tab only has %s', async (_name, row) => {
    const file = workbook({ 'Move-in': [HEADER, ROW], 'Read first': [] }, undefined, row)
    expect(await upload(file)).toMatchObject({ status: 422, body: { missing: ['fictional'] } })
  })

  it('takes "real" when that tab is empty or missing', async () => {
    for (const file of [book([ROW], [[null, ' ']]), workbook({ 'Move-in': [HEADER, ROW] })]) expect((await upload(file)).body.fictional).toBe(false)
  })
})

describe('a workbook made to use everything up', () => {
  const sheet = (cells: string) => workbook({ 'Read first': INTRO, 'Move-in': [HEADER, ROW] }, undefined, cells)
  it.each([
    ['a file over the size limit', () => Buffer.concat([book([ROW]), Buffer.alloc(600 * 1024)]), 'up to 500 KB'],
    ['too many rows', () => sheet('<row r="6000"><c r="A6000"><v>1</v></c></row>'), 'up to 5000 rows'],
    ['one cell in the last corner', () => sheet('<row r="1048576"><c r="XFD1048576"><v>1</v></c></row>'), 'too large'],
    ['a very long text', () => sheet(`<row r="3"><c r="A3" t="inlineStr"><is><t>${'x'.repeat(2001)}</t></is></c></row>`), 'more than 2000 characters'],
    ['one text repeated in many cells', () => sheet(Array.from({ length: 600 }, (_, i) => `<row r="${i + 3}"><c r="A${i + 3}" t="inlineStr"><is><t>${'x'.repeat(1990)}</t></is></c></row>`).join('')), 'too much text'],
    ['a huge unpacked size', () => sheet(`<row r="3">${'<c><v>1</v></c>'.repeat(8_000_000)}</row>`), 'too large'],
  ])('is refused for %s, and the old inspection stays', async (_name, make, message) => {
    const old = seed()
    const { status, body } = await upload(make())
    expect([status, body.error]).toEqual([422, expect.stringContaining(message)])
    expect(store.get()).toEqual(old)
  }, 30_000)
})

describe('several bad workbooks at once', () => {
  it('are refused one after another, the rest are told to wait, and a good one still loads', async () => {
    seed()
    // Claims to be tiny. Only unpacking it shows its size.
    const bomb = workbook({ 'Move-in': [HEADER, ROW] }, undefined, ' '.repeat(30 * 1024 * 1024))
    for (let at = bomb.length - 4000; at < bomb.length - 4; at++) if (bomb.readUInt32LE(at) > 30 * 1024 * 1024 && bomb.readUInt32LE(at) < 31 * 1024 * 1024) bomb.writeUInt32LE(100, at)
    const replies = await Promise.all(Array.from({ length: 12 }, () => upload(bomb)))
    expect(replies.map(r => r.status).sort()).toEqual([...Array<number>(8).fill(422), ...Array<number>(4).fill(503)])
    expect(replies.filter(r => r.status === 422).every(r => r.body.error.includes('too large'))).toBe(true)
    expect(store.get()!.unit).toBe('Old 1')
    expect((await upload(book([ROW]))).body.unit).toBe('Oak House 5')
  }, 30_000)
})

it('calls a damaged file unreadable, not too large', async () => {
  const good = book([ROW])
  const wrongStart = Buffer.from(good)
  wrongStart.writeUInt32LE(0xfffffff0, good.length - 6)
  for (const file of [good.subarray(0, good.length / 2), good.subarray(100), wrongStart]) {
    expect(await upload(file)).toMatchObject({ status: 422, body: { error: expect.stringContaining('not a readable .xlsx') } })
  }
})

describe('tabs', () => {
  const OUT: Cell[][] = [['Item', 'Room', 'What to check', 'Rating (1 to 5)', 'Note'], [1, 'Hall', 'Door', 2, 'Dent']]
  const tabs = { 'Read first': INTRO, 'Move-in': [HEADER, ROW], 'Move-out': OUT }

  it('imports without opening the Move-out tab', async () => {
    const file = workbook(tabs, 'Move-out')
    expect((await upload(file)).status).toBe(200)
    await expect(readPractice(file)).rejects.toThrow('not a readable')
  })

  it('reads practice data from the Move-out tab alone', async () => {
    expect(await readPractice(workbook(tabs, 'Move-in'))).toEqual([{ id: 1, room: 'Hall', name: 'Door', rating: 2, note: 'Dent' }])
    await expect(readPractice(book([ROW]))).rejects.toThrow('no "Move-out" tab')
  })

  it('finds a tab with other capitals or spaces in its name', async () => {
    expect((await upload(workbook({ 'READ FIRST': [['Made up']], ' move-in ': [HEADER, ROW] }), { ...REAL, fictional: 'true' })).body).toMatchObject({ unit: 'Oak House 5', items: [{ id: 1 }] })
  })

  it.each([[' Move-in', 'Move-in '], ['Move-in', ' Move-in'], ['MOVE-IN', 'Move-in']])('refuses "%s" next to "%s", and keeps the old inspection', async (first, second) => {
    const old = seed()
    const { status, body } = await upload(workbook({ 'Read first': INTRO, [first]: [HEADER, ROW], [second]: [HEADER, [2, ...ROW.slice(1)]] }))
    expect([status, body.error]).toEqual([422, 'The workbook has 2 tabs that could be "Move-in". Keep one and try again.'])
    expect(store.get()).toEqual(old)
  })
})
