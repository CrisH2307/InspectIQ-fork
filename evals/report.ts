/** Writes results.md from results.json (labels) and photos.json (photo checks). */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { AiFailure, Suggestion } from '../shared/types.ts'
import { CASES } from './cases.ts'
import type { Case } from './cases.ts'

export interface Row { id: string; correct: boolean; retried: boolean; seconds: number; result: Suggestion | AiFailure }
export interface Saved { version: string; models: Record<string, Row[]> }
export interface PhotoRow {
  id: string; variant: string; falseClaims: string[]; tuned: boolean; what: string; expected: string; outcomeOk: boolean; conflictOk: boolean
  seconds: number; date: string; outcome: string; said: string[]; conflict: string | null
}

export const isCorrect = (c: Case, result: Suggestion | AiFailure) => 'label' in result && (result.label === c.expected || !!c.also?.includes(result.label))

export const urgencyOk = (c: Case, result: Suggestion | AiFailure) => 'urgency' in result && c.urgency.includes(result.urgency)
export const admitsDoubt = (result: Suggestion | AiFailure) => 'uncertainty' in result && result.uncertainty !== null

const read = <T>(name: string, fallback: T): T => {
  const file = new URL(name, import.meta.url)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : fallback
}

export const writeReport = () =>
  writeFileSync(new URL('results.md', import.meta.url), report(read('results.json', { version: '', models: {} })))

// Model text is quoted as data, so it cannot add its own formatting to the report.
const quote = (s: string) => s.replace(/\s+/g, ' ').replace(/[\\`*_<>[\]|#]/g, '\\$&')

function photoSection(): string[] {
  const out = [
    '# Photo check results', '',
    'Real photos of one kitchen and a smoke alarm, plus controls. Two of the pairs are in `photos/`. The rest are not in this repository.', '',
    'Each pair was checked once on each of five near-identical versions of its photos: as uploaded, re-saved at JPEG quality 70 and 92, 1 percent cut off every side, and 2 percent cut off the top and right. Every version went through the same preparation as an upload in the app. A person would call all five the same, so any disagreement between them is the check being unstable.', '',
    'An outcome counts only when it is right and, for a difference, names the part that changed. A false claim is a reported change to a part that did not change, or whose place is not in the second photo. Only the name of the part is checked, not what the check says happened to it, so read the claims too. The conflict flag is right when it is raised for a note the photos do not support, or for a real change that was seen and that the note leaves out.', '',
  ]
  for (const [model, rows] of Object.entries(read<Record<string, PhotoRow[]>>('photos.json', {}))) {
    const seconds = rows.map(r => r.seconds).sort((x, y) => x - y)
    const tally = (list: PhotoRow[], test: (r: PhotoRow) => boolean) => `${list.filter(test).length} of ${list.length}`
    const right = (r: PhotoRow) => r.outcomeOk
    const flagged = (r: PhotoRow) => r.falseClaims.length > 0
    const [fresh, tuned] = [rows.filter(r => !r.tuned), rows.filter(r => r.tuned)]
    out.push(`## ${model}, ${rows.at(-1)!.date} (UTC)`, '',
      line(['Pairs', 'Outcome right', 'Checks with a false claim']), line(['---', '---', '---']),
      ...([['All', rows], ['Used for tuning', tuned], ['Not used for tuning. All four are easy controls', fresh]] as const).map(([name, list]) => line([name, tally(list, right), tally(list, flagged)])), '',
      `Median ${seconds[Math.floor(seconds.length / 2)]} seconds, longest ${seconds.at(-1)}.`, '',
      line(['Pair', 'Used for tuning', 'Expected', 'Outcome right', 'Checks with a false claim', 'Conflict flag right']), line(Array(6).fill('---')))
    for (const id of new Set(rows.map(r => r.id))) {
      const group = rows.filter(r => r.id === id)
      out.push(line([group[0]!.what, group[0]!.tuned ? 'yes' : 'no', group[0]!.expected, tally(group, right), tally(group, flagged), tally(group, r => r.conflictOk)]))
    }
    const wrong = rows.filter(r => !r.outcomeOk || flagged(r) || !r.conflictOk)
    out.push('', 'Every check with something wrong:', '', ...(wrong.length ? wrong.map(r =>
      `- ${r.what}, ${r.variant}. Expected ${r.expected}, got ${r.outcome}.${r.falseClaims.length ? ` False: "${quote(r.falseClaims.join('; '))}"` : ''}${r.outcome === 'failed' ? ` "${quote(r.said.join(' '))}"` : ''}${r.conflictOk ? '' : ' Conflict flag wrong.'}`) : ['- None.']), '')
  }
  return out
}

const line = (cells: unknown[]) => `| ${cells.join(' | ')} |`

function report({ models }: Saved): string {
  const byId = new Map(CASES.map(c => [c.id, c]))
  const share = (all: Row[], cause: Case['cause']) => {
    const group = all.filter(r => byId.get(r.id)!.cause === cause)
    return `${group.filter(r => admitsDoubt(r.result)).length} of ${group.length}`
  }
  const scores = Object.entries(models).map(([model, all]) => {
    const seconds = all.map(r => r.seconds).sort((a, b) => a - b)
    return {
      model, all, misses: all.filter(r => !r.correct), correct: all.filter(r => r.correct).length,
      blamed: all.filter(r => !r.correct && 'label' in r.result && r.result.label === 'damage').length,
      failed: all.filter(r => 'error' in r.result).length, retried: all.filter(r => r.retried).length,
      urgency: all.filter(r => urgencyOk(byId.get(r.id)!, r.result)).length,
      over: all.filter(r => 'urgency' in r.result && r.result.urgency === 'urgent' && !byId.get(r.id)!.urgency.includes('urgent')).length,
      doubt: share(all, 'not stated'), needless: share(all, 'stated'),
      median: seconds[Math.floor(seconds.length / 2)]!,
      date: all.map(r => r.result.createdAt.slice(0, 10)).sort().at(-1)!,
    }
  }).sort((a, b) => b.correct - a.correct || a.blamed - b.blamed || a.median - b.median)
  const complete = scores.filter(s => s.all.length === CASES.length)
  const out = [
    '# Label suggestion results', '',
    `${CASES.length} made-up items, none from the sample workbook. ${CASES.filter(c => c.also).length} are ambiguous and accept more than one label. A failure counts as wrong.`,
    'The expected labels are one author\'s judgement, and the set is small, so a gap of an item or two between models means little.', 'The prompt was written with qwen3.5:9b on separate development items, which are not scored here.', '',
    line(['Model', 'Date (UTC)', 'Label correct', 'Wrongly called damage', 'Urgency correct', 'Urgent when it is not', 'Says so when cause is not stated', 'Doubt added when cause is stated', 'Retried', 'Failed', 'Median seconds']), line(Array(11).fill('---')),
    ...scores.map(s => line([s.model, s.date, `${s.correct} of ${s.all.length}`, s.blamed, `${s.urgency} of ${s.all.length}`, s.over, s.doubt, s.needless, s.retried, s.failed, s.median])), '',
    ...(complete.length > 1 ? [`Best on labels alone: **${complete[0]!.model}**. Models are ranked by items correct, then fewest wrongly called damage, then speed.${complete[0]!.correct - complete[1]!.correct <= 2 ? ' This is a close call: the label scores are within two items, so compare the other columns and the photo results below too.' : ''}`, ''] : []),
  ]
  for (const s of scores) {
    out.push(`## Misses: ${s.model}`, '')
    if (!s.misses.length) out.push('None.', '')
    for (const { id, result } of s.misses) {
      const c = byId.get(id)!
      out.push(`- **${id}** (${c.kind}). ${c.name}, rated ${c.before[0]} then ${c.after[0]}. Move-out note: "${quote(c.after[1] ?? 'none')}"`,
        `  - Expected ${[c.expected, ...(c.also ?? [])].join(' or ')}: ${c.why}`,
        'label' in result
          ? `  - Got ${result.label}: "${quote(result.reason)}" Uncertainty: ${result.uncertainty ? `"${quote(result.uncertainty)}"` : 'none given'}`
          : `  - Failed: ${quote(result.error)}`)
    }
    if (s.misses.length) out.push('')
    out.push(`## Urgency and doubt problems: ${s.model}`, '')
    const other = s.all.flatMap(({ id, result }) => {
      const c = byId.get(id)!
      if (!('label' in result)) return []
      return [
        ...(urgencyOk(c, result) ? [] : [`- **${id}**: ${result.urgency}, expected ${c.urgency.join(' or ')}. "${quote(result.urgencyReason)}"`]),
        ...(c.cause === 'not stated' && !admitsDoubt(result) ? [`- **${id}**: did not say the cause is unknown. "${quote(result.reason)}"`] : []),
        ...(c.cause === 'stated' && admitsDoubt(result) ? [`- **${id}**: cause is stated, yet it said "${quote(result.uncertainty!)}"`] : []),
      ]
    })
    out.push(...(other.length ? other : ['None.']), '')
  }
  out.push(...photoSection())
  return out.join('\n').trimEnd() + '\n'
}
