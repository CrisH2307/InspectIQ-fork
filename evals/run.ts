/**
 * Scores the real suggestLabel on made-up items.
 *   node evals/run.ts [--model gemma4:12b] [--slice 0:12] [--dev]
 * A slice updates only its own items in results.json, so a long run can be done in parts.
 * --dev runs the prompt-writing items and saves nothing.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { aiStatus, suggestLabel } from '../server/ai/index.ts'
import type { Item } from '../shared/types.ts'
import { CASES, DEV_CASES } from './cases.ts'
import type { Case } from './cases.ts'
import { admitsDoubt, isCorrect, urgencyOk, writeReport } from './report.ts'
import type { Row, Saved } from './report.ts'

const { values: args } = parseArgs({ options: { model: { type: 'string' }, slice: { type: 'string' }, dev: { type: 'boolean' } } })
if (args.model) process.env.AI_MODEL = args.model
const [start, end] = (args.slice ?? '0:').split(':').map(n => n === '' ? undefined : Number(n))
const chosen = (args.dev ? DEV_CASES : CASES).slice(start, end)
if (!chosen.length || [start, end].some(Number.isNaN)) throw new Error('--slice takes start:end, for example 0:12')

const status = await aiStatus()
if (!status.ready) throw new Error(status.problem!)

// Counting requests shows which items needed the retry without changing suggestLabel.
let requests = 0
const realFetch = globalThis.fetch
globalThis.fetch = (...call) => { if (String(call[0]).endsWith('/api/chat')) requests++; return realFetch(...call) }

const toItem = (c: Case, id: number): Item => ({
  id, revision: 'r', room: c.room, name: c.name,
  moveIn: { age: c.age, rating: c.before[0], note: c.before[1] },
  moveOut: { status: 'inspected', rating: c.after[0], note: c.after[1], skipReason: null, source: 'manual', updatedAt: null },
  photos: [], suggestion: null, aiFailure: null, photoCheck: null, decision: null,
})
const rows: Row[] = []
for (const [n, c] of chosen.entries()) {
  requests = 0
  const began = performance.now()
  const result = await suggestLabel(toItem(c, 100 + n), { from: c.stay[0], to: c.stay[1] })
  const row = { id: c.id, correct: isCorrect(c, result), retried: requests > 1, seconds: Math.round((performance.now() - began) / 100) / 10, result }
  rows.push(row)
  const said = 'label' in result ? `${result.label}, ${result.urgency}` : `FAILED ${result.error}`
  const other = [urgencyOk(c, result) ? '' : ' [urgency]', c.cause === 'not stated' && !admitsDoubt(result) ? ' [no doubt given]' : '', c.cause === 'stated' && admitsDoubt(result) ? ' [needless doubt]' : ''].join('')
  console.log(`${n + 1}/${chosen.length} ${row.correct ? 'ok  ' : 'MISS'} ${c.id}: ${said}${row.retried ? ' (retried)' : ''}${other} ${row.seconds}s`)
  if (args.dev && 'label' in result) console.log(`     ${result.reason} | ${result.urgencyReason} | ${result.uncertainty}`)
}
console.log(`${status.model}: ${rows.filter(r => r.correct).length}/${rows.length} correct`)
if (!args.dev) save()

function save() {
  const file = new URL('results.json', import.meta.url)
  // Scores from an older prompt, check or item set must not be mixed with new ones.
  const sources = ['../server/ai/index.ts', '../server/ai/ask.ts', '../server/ai/validate.ts', '../server/ai/ollama.ts', 'cases.ts']
  const hash = createHash('sha256')
  for (const source of sources) hash.update(readFileSync(new URL(source, import.meta.url), 'utf8').replaceAll('\r\n', '\n'))
  const version = hash.digest('hex').slice(0, 12)
  const old = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Saved : null
  const saved: Saved = old?.version === version ? old : { version, models: {} }
  const merged = new Map([...(saved.models[status.model] ?? []), ...rows].map(r => [r.id, r]))
  saved.models[status.model] = CASES.flatMap(c => merged.get(c.id) ?? [])
  writeFileSync(file, JSON.stringify(saved, null, 2) + '\n')
  writeReport()
}
