import type { EvidenceRef, Item } from '../../shared/types.ts'

/** Thrown when a model reply breaks a rule. The message goes back to the model for its one retry. */
export class BadReply extends Error {}

export interface Tenancy { from: string; to: string }

export function parseObject(reply: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(reply)
  } catch {
    throw new BadReply('the reply is not valid JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadReply('the reply is not a JSON object')
  return value as Record<string, unknown>
}

export function oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new BadReply(`${field} must be one of: ${allowed.join(', ')}`)
  return value as T
}

// "Age was responsible for it" only names a cause, so "responsible" is blocked only when it is about a person.
const MONEY_OR_LAW = /[$€£]|\b(pay(s|ing|ments?|able)?|paid|costs?|costly|expens\w*|prices?|deposits?|deduct\w*|refund\w*|reimburs\w*|compensat\w*|charge[ds]?|charging|chargeable|fees?|bill(s|ed|ing)?|invoic\w*|owe[ds]?|liab\w*|responsibilit\w*|(tenant|landlord|manager|owner|who)\b[^.]{0,30}\bresponsible|at fault|negligen\w*|legal\w*|law(s|ful|suit|yer)?|insurance)\b/i

/** Text a person will read: present, short, and free of money, blame-in-law and legal wording. */
export function text(field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadReply(`${field} must not be empty`)
  if (value.length > 600) throw new BadReply(`${field} is too long`)
  const banned = MONEY_OR_LAW.exec(value)
  if (banned) throw new BadReply(`${field} must not mention payment, cost, deposit, liability or law (found "${banned[0]}")`)
  return value.trim()
}

export function sentence(field: string, value: unknown): string {
  const words = text(field, value)
  if (words.split(/\s+/).length < 3) throw new BadReply(`${field} must be a full sentence`)
  return words
}

/** Models sometimes write the word "null" instead of leaving the field null. */
export const optionalText = (field: string, value: unknown) =>
  value === null || (typeof value === 'string' && /^\s*(null|none|n\/a)?\.?\s*$/i.test(value)) ? null : sentence(field, value)

/** The evidence this item really has. An empty cell cannot be cited. */
export function evidenceRefs({ moveIn, moveOut }: Item): EvidenceRef[] {
  const cells: [EvidenceRef, unknown][] = [
    ['moveIn.age', moveIn.age], ['moveIn.rating', moveIn.rating], ['moveIn.note', moveIn.note],
    ['moveOut.rating', moveOut.rating], ['moveOut.note', moveOut.note], ['tenancy', true],
  ]
  return cells.filter(([, value]) => typeof value === 'string' ? value.trim() : value !== null).map(([ref]) => ref)
}

const WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']

/** Every number in a text, including small ones written as words. "One" is left out: it is usually a pronoun. */
const numbersIn = (value: string) =>
  (value.toLowerCase().match(new RegExp(`\\d+(\\.\\d+)?|\\b(${WORDS.join('|')})\\b`, 'g')) ?? [])
    .map(n => WORDS.includes(n) ? WORDS.indexOf(n) + 2 : Number(n))

/** Whole months between two calendar dates. */
export function monthsBetween({ from, to }: Tenancy): number {
  const [y1, m1, d1] = from.split('-').map(Number) as [number, number, number]
  const [y2, m2, d2] = to.split('-').map(Number) as [number, number, number]
  return (y2 - y1) * 12 + m2 - m1 - (d2 < d1 ? 1 : 0)
}

/** Age at move-in in months, when the workbook gives one as "9 years" or "6 months". */
export function ageInMonths(age: string | null): number | null {
  const match = /(\d+(?:\.\d+)?)\s*(year|month)/i.exec(age ?? '')
  return match ? Number(match[1]) * (match[2]!.toLowerCase() === 'year' ? 12 : 1) : null
}

const waysToSay = (months: number) =>
  [months, months % 12, Math.floor(months / 12), Math.round(months / 12), Number((months / 12).toFixed(1))]

/**
 * Rejects a number that is not in the item's own data and is not the tenancy length or the age at move-out.
 * shortcut: checks the number, not what it counts, so a rating of 2 also permits "2 holes". Match units if that shows up.
 */
export function checkNumbers(field: string, value: string, item: Item, tenancy: Tenancy | null) {
  const { moveIn, moveOut } = item
  const allowed = new Set(numbersIn([item.name, item.room, moveIn.age, moveIn.rating, moveIn.note, moveOut.rating, moveOut.note, tenancy?.from, tenancy?.to].join(' ')))
  if (tenancy) {
    const stay = monthsBetween(tenancy)
    const age = ageInMonths(moveIn.age)
    for (const n of [...waysToSay(stay), ...(age === null ? [] : waysToSay(age + stay))]) allowed.add(n)
  }
  const made = numbersIn(value).find(n => !allowed.has(n))
  if (made !== undefined) throw new BadReply(`${field} uses the number ${made}, which is not in this item's data`)
}

/** Label text comes from notes alone. "Picture" is fine when a note itself mentions one, such as picture hooks. */
export function checkNoPhotos(field: string, value: string, item: Item) {
  const own = [item.name, item.moveIn.note, item.moveOut.note].join(' ')
  if (/\bphoto|\bimages?\b/i.test(value) || (/\bpictures?\b/i.test(value) && !/\bpictures?\b/i.test(own))) {
    throw new BadReply(`${field} must not mention photos, because none were provided`)
  }
}

const UNITS = '(%|percent|mm|cm|centimet\\w+|millimet\\w+|met(er|re)s?|inch(es)?|ft|feet|foot)'
const MEASUREMENT = new RegExp(`(\\d|\\b(one|${WORDS.join('|')}))[\\s-]*${UNITS}|\\d\\s*["”]|\\bconfiden\\w*`, 'i')

/** A photo has no scale, so any size or confidence figure is made up. */
export function checkNoMeasurements(field: string, value: string) {
  if (MEASUREMENT.test(value)) throw new BadReply(`${field} must not give measurements, percentages or confidence`)
}
