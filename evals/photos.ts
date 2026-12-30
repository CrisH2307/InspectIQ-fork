/**
 * Scores the real checkPhotos on pairs of real photos.
 *   node evals/photos.ts <photo folder> [--model gemma4:12b] [--only id,id] [--save]
 * Each pair is checked once per variant: the same photos with a tiny change that no person would notice.
 * Every variant then goes through the same preparation as an upload in the app.
 * The photos are not in the repository. --save writes evals/photos.json, which evals/run.ts adds to results.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import sharp from 'sharp'
import { aiStatus, checkPhotos } from '../server/ai/index.ts'
import type { Item, PhotoCheck, Rating } from '../shared/types.ts'
import { writeReport } from './report.ts'
import type { PhotoRow } from './report.ts'

type Load = () => Promise<Buffer>
interface Pair {
  id: string
  /** Pairs looked at while writing the prompt. */
  tuned: boolean
  what: string
  item: string
  after: [Rating, string | null]
  before: Load
  later: Load
  outcome: PhotoCheck['outcome']
  /** The part that changed. It must be among the observations, so a right outcome for a wrong reason fails. */
  mentions?: RegExp
  /** Other parts that really changed too. Any other claimed change is counted as false. */
  alsoReal?: RegExp
  conflict: boolean
}

const { values: args, positionals: [folder] } = parseArgs({ allowPositionals: true, options: { model: { type: 'string' }, only: { type: 'string' }, save: { type: 'boolean' } } })
if (!folder) throw new Error('Give the photo folder.')
if (args.model) process.env.AI_MODEL = args.model

const photo = (name: string): Load => async () => readFileSync(join(folder, name))
/** Darker, warmer and cropped, as if the same scene were taken again in the evening. */
const retaken = (name: string): Load => async () => {
  const { width, height } = await sharp(join(folder, name)).metadata()
  return sharp(join(folder, name)).extract({ left: Math.round(width * 0.05), top: Math.round(height * 0.04), width: Math.round(width * 0.9), height: Math.round(height * 0.92) })
    .linear([0.85, 0.75, 0.6], [0, 0, 0]).jpeg().toBuffer()
}
const rightSide = (name: string): Load => async () => {
  const { width, height } = await sharp(join(folder, name)).metadata()
  const left = Math.round(width * 0.45)
  return sharp(join(folder, name)).extract({ left, top: 0, width: width - left, height }).jpeg().toBuffer()
}

/** Same steps as toJpeg in server/api.ts. */
const upload = (image: Buffer) => sharp(image).autoOrient().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' }).jpeg({ quality: 82 }).toBuffer()

/** Cuts a share off each side. */
async function trim(image: Buffer, left: number, top: number, right: number, bottom: number) {
  const { width, height } = await sharp(image).metadata()
  const [x, y] = [Math.round(width * left), Math.round(height * top)]
  return sharp(image).extract({ left: x, top: y, width: width - x - Math.round(width * right), height: height - y - Math.round(height * bottom) }).jpeg({ quality: 95 }).toBuffer()
}

const VARIANTS: { name: string; change: (image: Buffer) => Promise<Buffer> }[] = [
  { name: 'as uploaded', change: async image => image },
  { name: 're-saved at quality 70', change: image => sharp(image).jpeg({ quality: 70 }).toBuffer() },
  { name: 're-saved at quality 92', change: image => sharp(image).jpeg({ quality: 92 }).toBuffer() },
  { name: '1 percent cut off every side', change: image => trim(image, 0.01, 0.01, 0.01, 0.01) },
  { name: '2 percent cut off the top and right', change: image => trim(image, 0, 0.02, 0.02, 0) },
]

const PAIRS: Pair[] = [
  { id: 'kitchen-stripped', tuned: true, what: 'Kitchen before and after its cabinets and stove were taken out', item: 'Cabinets', after: [2, 'Cabinets are gone'], before: photo('kitchen-4.jpg'), later: photo('kitchen-6.jpg'), outcome: 'difference', mentions: /cabinet|cupboard/i, alsoReal: /counter|stove|oven|hood|sink|faucet|drawer|wall|blind|covering|light/i, conflict: false },
  { id: 'cupboard-angle', tuned: true, what: 'Same tall cupboard from two angles', item: 'Tall cupboard', after: [5, null], before: photo('kitchen-3.jpg'), later: photo('kitchen-5.jpg'), outcome: 'no difference', conflict: false },
  { id: 'corner-retaken', tuned: true, what: 'One photo, then the same photo darker, warmer and cropped', item: 'Cabinets', after: [5, null], before: photo('kitchen-4.jpg'), later: retaken('kitchen-4.jpg'), outcome: 'no difference', conflict: false },
  { id: 'corner-false-note', tuned: true, what: 'Unchanged cabinets, but the note says a door is missing', item: 'Cabinets', after: [2, 'One cabinet door is missing'], before: photo('kitchen-4.jpg'), later: retaken('kitchen-4.jpg'), outcome: 'no difference', conflict: true },
  { id: 'blind-gone', tuned: true, what: 'Window with a blind, then without it', item: 'Window and blinds', after: [2, 'Blind is gone'], before: photo('final/06-window-and-blinds-move-in.jpg'), later: photo('final/06-window-and-blinds-move-out.jpg'), outcome: 'difference', mentions: /blind|shade|cover/i, alsoReal: /counter|sink|faucet|^wall/i, conflict: false },
  { id: 'closet-doors-gone', tuned: true, what: 'Closet with doors, then an open closet. Belongings are gone too', item: 'Cabinets', after: [2, 'Closet doors are missing'], before: photo('final/09-cabinets-move-in.jpg'), later: photo('final/09-cabinets-move-out.jpg'), outcome: 'difference', mentions: /door|closet/i, alsoReal: /baseboard/i, conflict: false },
  { id: 'belongings-only', tuned: true, what: 'Cupboard with belongings on it, then cleared', item: 'Cabinets', after: [5, null], before: rightSide('final/09-cabinets-move-in.jpg'), later: rightSide('final/09-cabinets-move-out.jpg'), outcome: 'no difference', conflict: false },
  { id: 'identical', tuned: false, what: 'The same photo twice', item: 'Tall cupboard', after: [5, null], before: photo('kitchen-3.jpg'), later: photo('kitchen-3.jpg'), outcome: 'no difference', conflict: false },
  { id: 'window-retaken', tuned: false, what: 'One photo, then the same photo darker, warmer and cropped', item: 'Window and blinds', after: [5, null], before: photo('final/06-window-and-blinds-move-in.jpg'), later: retaken('final/06-window-and-blinds-move-in.jpg'), outcome: 'no difference', conflict: false },
  { id: 'window-angle', tuned: true, what: 'Same stripped wall and window from two distances', item: 'Window', after: [5, null], before: photo('kitchen-6.jpg'), later: photo('kitchen-7.jpg'), outcome: 'no difference', conflict: false },
  { id: 'other-scene', tuned: true, what: 'A window, then a closet and cupboard', item: 'Window and blinds', after: [5, null], before: photo('final/06-window-and-blinds-move-in.jpg'), later: photo('final/09-cabinets-move-out.jpg'), outcome: 'cannot compare', conflict: false },
  { id: 'cupboard-gone', tuned: true, what: 'Tall cupboard, then the wall after it was removed, from another angle', item: 'Tall cupboard', after: [2, 'Cupboard is gone'], before: photo('kitchen-5.jpg'), later: photo('kitchen-7.jpg'), outcome: 'difference', mentions: /cupboard|cabinet/i, alsoReal: /counter|sink|faucet|dishwasher|blind|covering|light|^wall/i, conflict: false },
  { id: 'closet-angle', tuned: true, what: 'Same open closet from two angles', item: 'Closet', after: [5, null], before: photo('kitchen-2.jpg'), later: photo('kitchen-1.jpg'), outcome: 'no difference', conflict: false },
  { id: 'other-kitchen', tuned: false, what: 'Two different kitchens', item: 'Cabinets', after: [5, null], before: photo('kitchen-4.jpg'), later: rightSide('kitchen-9.jpg'), outcome: 'cannot compare', conflict: false },
  { id: 'other-object', tuned: false, what: 'A smoke alarm, then a kitchen', item: 'Smoke alarm', after: [4, null], before: photo('final/03-smoke-alarm-move-in.jpg'), later: photo('kitchen-7.jpg'), outcome: 'cannot compare', conflict: false },
]

/** Observations read "part: before at move-in, after at move-out (where)". */
const partOf = (observation: string) => observation.split(':')[0]!

const status = await aiStatus()
if (!status.ready) throw new Error(status.problem!)
const only = args.only?.split(',')
const strange = only?.filter(id => !PAIRS.some(p => p.id === id))
if (strange?.length) throw new Error(`There is no pair called ${strange.join(', ')}.`)
if (only && args.save) throw new Error('--save needs a run of every pair, so leave out --only.')
const chosen = PAIRS.filter(p => !only || only.includes(p.id))

const rows: PhotoRow[] = []
for (const { name: variant, change } of VARIANTS) for (const p of chosen) {
  const [before, later] = await Promise.all([p.before, p.later].map(async load => upload(await change(await load())))) as [Buffer, Buffer]
  const item: Item = {
    id: 1, revision: 'r', room: 'Kitchen', name: p.item,
    moveIn: { age: null, rating: 5, note: null },
    moveOut: { status: 'inspected', rating: p.after[0], note: p.after[1], skipReason: null, source: 'manual', updatedAt: null },
    photos: (['moveIn', 'moveOut'] as const).map(phase => ({ id: phase, itemId: 1, phase, source: '', simulated: false, createdAt: '' })),
    suggestion: null, aiFailure: null, photoCheck: null, decision: null,
  }
  const began = performance.now()
  const result = await checkPhotos(item, before, later).catch((error: Error) => error.message)
  const seconds = Math.round((performance.now() - began) / 100) / 10
  const failed = typeof result === 'string'
  const outcomeOk = !failed && result.outcome === p.outcome && (!p.mentions || result.observations.some(o => p.mentions!.test(partOf(o))))
  const falseClaims = failed ? [] : result.observations.filter(o => ![p.mentions, p.alsoReal].some(real => real?.test(partOf(o))))
  // The note covers the named part only, so another real change that was seen should be flagged.
  const unnoted = !failed && !!p.after[1] && result.observations.some(o => !p.mentions?.test(partOf(o)) && p.alsoReal?.test(partOf(o)))
  const row: PhotoRow = {
    id: p.id, variant, falseClaims, tuned: p.tuned, what: p.what, expected: p.outcome, outcomeOk,
    conflictOk: !failed && (result.conflict !== null) === (p.conflict || unnoted), seconds, date: new Date().toISOString().slice(0, 10),
    outcome: failed ? 'failed' : result.outcome, said: failed ? [result] : result.observations, conflict: failed ? null : result.conflict,
  }
  rows.push(row)
  console.log(`${p.id} [${variant}]: ${outcomeOk ? 'ok  ' : 'MISS'} ${row.conflictOk ? '' : 'CONFLICT-WRONG '}${falseClaims.length ? `FALSE-CLAIMS ${falseClaims.length} ` : ''}${row.outcome} ${seconds}s\n     ${row.said.join(' | ')}${row.conflict ? `\n     conflict: ${row.conflict}` : ''}`)
}
console.log(`${status.model}: outcome ${rows.filter(r => r.outcomeOk).length}/${rows.length}, conflict ${rows.filter(r => r.conflictOk).length}/${rows.length}, checks with a false claim ${rows.filter(r => r.falseClaims.length).length}`)
if (args.save) {
  const file = new URL('photos.json', import.meta.url)
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, PhotoRow[]> : {}
  writeFileSync(file, JSON.stringify({ ...saved, [status.model]: rows }, null, 2) + '\n')
  writeReport()
}
