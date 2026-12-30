import type { EvidenceRef, Item, Rating } from '../../shared/types.ts'

/** Thrown when a model reply breaks a rule. The message goes back to the model for its one retry. `shown` is for the manager, without the rejected words. */
export class BadReply extends Error {
  readonly shown: string
  constructor(message: string, shown = message) {
    super(message)
    this.shown = shown
  }
}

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
const MONEY_OR_LAW = /[$€£]|\b(pay(s|ing|ments?|able)?|paid|costs?|costly|expens\w*|prices?|deposits?|deduct\w*|refund\w*|reimburs\w*|compensat\w*|charge[ds]?|charging|chargeable|fees?|bill(s|ed|ing)?|invoic\w*|owe[ds]?|liab\w*|responsibilit\w*|(tenants?|renters?|occupants?|residents?|lessees?|landlord|manager|owner|they|who)\b[^.]{0,30}\b(responsible|accountable|answerable|to blame)|(responsible|accountable|answerable) for [^.]{0,20}\b(repair|replac|fix|restor)\w*|financial\w*|at fault|negligen\w*|legal\w*|law(s|ful|suit|yer)?|insurance)\b/i

const PEOPLE = '(tenant|renter|occupant|resident|lessee|landlord|manager|owner)s?'
const REPAIR = '(repair\\w*|replac\\w*|restor\\w*|fix(es|ed|ing)?|arrange\\w*|hire[ds]?|organi[sz]e\\w*)'
/** Says whose job a repair is, in either order: "the tenant must replace it", "requires the tenant to fix it", "to be repaired by the landlord". */
const DUTY = new RegExp(`\\b${PEOPLE}\\b[^.]{0,20}\\b(must|shall|should|has to|have to|needs? to|required|expected|oblig\\w*)\\b[^.]{0,60}\\b${REPAIR}\\b|\\b${PEOPLE} to (be )?${REPAIR}\\b|\\b${REPAIR}\\b[^.]{0,20}\\bby (the |a )?${PEOPLE}\\b|\\b(lease|contract|tenancy agreement)\\b[^.]{0,20}\\b(requires?|says|states|obliges)\\b|(?<!(heavy|light)[ -])\\bdut(y|ies)\\b|\\bobligat\\w*|\\b${PEOPLE.replace('s?', "('s|s'|s)?")} (job|task|problem|fault)\\b|\\b(job|task|problem|fault) of (the |a )?${PEOPLE}\\b|\\bup to (the |a )?${PEOPLE}\\b`, 'i')

/** Text a person will read: present, short, and free of money, blame-in-law and legal wording. */
export function text(field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new BadReply(`${field} must not be empty`)
  if (value.length > 600) throw new BadReply(`${field} is too long`)
  // Curly quotes and long hyphens must not hide a word from the checks.
  const plain = value.replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"').replace(/[‐-‒]/g, '-').trim()
  const banned = MONEY_OR_LAW.exec(plain) ?? DUTY.exec(plain)
  if (banned) throw new BadReply(`${field} must not mention payment, cost, deposit, liability or law (found "${banned[0]}")`, `${field} mentioned payment, liability or who must repair something`)
  return plain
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

/** Age at move-in in months, when the workbook gives one as "9 years", "6 months" or "2 years 6 months". Null when any part of it is something else. */
export function ageInMonths(age: string | null): number | null {
  const match = /^\s*(?:(\d+(?:\.\d+)?)\s*years?)?\s*(?:,|and)?\s*(?:(\d+)\s*months?)?\s*(?:old)?\s*$/i.exec(age ?? '')
  return match && (match[1] || match[2]) ? Number(match[1] ?? 0) * 12 + Number(match[2] ?? 0) : null
}

const inYears = (months: number) => [Math.floor(months / 12), Math.round(months / 12), Number((months / 12).toFixed(1))]
/** "2 years 3 months" names the months left over, "27 months" all of them. */
const inMonths = (months: number) => [months, months % 12]

interface Duration { n: number; unit: string; waysToSay: (months: number) => number[]; isAge: boolean }
const DURATION = new RegExp(`(\\d+(?:\\.\\d+)?|\\b(?:${WORDS.join('|')}))[\\s-]*(year|month)s?([\\s-]*(?:old|of (?:total )?age|total age|(?:total )?lifespan)\\b)?`, 'gi')
const durationsIn = (value: string): Duration[] => [...value.matchAll(DURATION)].map(([, n, unit, old]) =>
  ({ n: numbersIn(n!)[0]!, unit: unit!.toLowerCase(), waysToSay: unit!.toLowerCase() === 'year' ? inYears : inMonths, isAge: !!old }))

/** Which fields could give this length of time: one that states it in the same unit, or the dates. */
function sourcesOf({ n, unit, waysToSay, isAge }: Duration, { name, moveIn, moveOut }: Item, tenancy: Tenancy | null): EvidenceRef[][] {
  const states = (text: string | null) => durationsIn(text ?? '').some(d => d.n === n && d.unit === unit)
  const age = ageInMonths(moveIn.age)
  const stay = tenancy && monthsBetween(tenancy)
  const fits = (months: number | null) => months !== null && waysToSay(months).includes(n)
  return [
    ...(fits(age) || states(moveIn.age) ? [['moveIn.age']] : []),
    ...(!isAge && fits(stay) ? [['tenancy']] : []),
    ...(age !== null && stay !== null && fits(age + stay) ? [['moveIn.age', 'tenancy']] : []),
    ...(states(moveIn.note) ? [['moveIn.note']] : []), ...(states(moveOut.note) ? [['moveOut.note']] : []), ...(states(name) ? [[]] : []),
  ] as EvidenceRef[][]
}

/**
 * Rejects a number that is not in the item's own data and is not the tenancy length or the age at move-out.
 * shortcut: checks the number, not what it counts, so a rating of 2 also permits "2 holes". Match units if that shows up.
 */
export function checkNumbers(field: string, value: string, item: Item, tenancy: Tenancy | null) {
  const { moveIn, moveOut } = item
  const own = numbersIn([item.name, item.room, moveIn.age, moveIn.rating, moveIn.note, moveOut.rating, moveOut.note, tenancy?.from, tenancy?.to].join(' '))
  const stay = tenancy && monthsBetween(tenancy)
  const age = ageInMonths(moveIn.age)
  const spans = stay === null ? [] : [stay, ...(age === null ? [] : [age, age + stay])]
  const allowed = new Set([...own, ...spans.flatMap(span => [...inYears(span), ...inMonths(span)])])
  // Six months in the record does not make "six years" right.
  const made = durationsIn(value).find(d => !sourcesOf(d, item, tenancy).length)?.n ?? numbersIn(value).find(n => !allowed.has(n))
  if (made !== undefined) throw new BadReply(`${field} uses the number ${made}, which is not in this item's data`)
}

const RATING_WORDS = ['unsafe', 'poor', 'fair', 'good', 'excellent']

const WORD = '(unsafe|poor|fair|good|excellent)'
const RATED = new RegExp(`\\brat(?:ed|ing)\\b(?: (?:it|is|was|of|as|now|to|at|only|move-in|move-out))* ["']?${WORD}\\b|\\b${WORD}["']? rating\\b`, 'g')

const SHIFT = new RegExp(`\\bfrom (?:an? )?["']?${WORD}\\b[^.]{0,20}? to (?:an? )?["']?${WORD}\\b`)

/**
 * Rejects a rating word this item never had, such as "rated unsafe" for a 2, or one given for the wrong date.
 * It only knows these phrasings. Nothing here can prove that a sentence is true, so the screen shows the record beside it.
 */
export function checkRatingWords(field: string, value: string, { moveIn, moveOut }: Item) {
  for (const part of value.toLowerCase().split(/[.,;]| (?:and|but|to being) /)) for (const [, after, before] of part.matchAll(RATED)) {
    const rating = RATING_WORDS.indexOf((after ?? before)!) + 1
    const [first, last] = [/\bmove-in\b/.test(part), /\bmove-out\b|\bnow\b/.test(part)]
    const allowed = first === last || /\bfrom\b/.test(part) ? [moveIn.rating, moveOut.rating] : [first ? moveIn.rating : moveOut.rating]
    if (!allowed.includes(rating as Rating)) throw new BadReply(`${field} gives the rating ${after ?? before}, which does not match the record`, `${field} gives a rating that does not match the record`)
  }
}

/** The fields a text takes an age, a length of stay or a rating from, so the list of evidence cannot leave them out. */
export function usedRefs(value: string, item: Item, tenancy: Tenancy, cited: EvidenceRef[]): EvidenceRef[] {
  const { moveIn, moveOut } = item
  const refs = new Set(cited)
  /** Adds the first source that fits, unless one that fits is cited already. */
  const cite = (sources: EvidenceRef[][]) => {
    if (sources.length && !sources.some(s => s.every(ref => refs.has(ref)))) for (const ref of sources[0]!) refs.add(ref)
  }
  for (const duration of durationsIn(value)) cite(sourcesOf(duration, item, tenancy))
  const [, from, to] = SHIFT.exec(value.toLowerCase()) ?? []
  if (from && RATING_WORDS.indexOf(from) + 1 === moveIn.rating && RATING_WORDS.indexOf(to!) + 1 === moveOut.rating) cite([['moveIn.rating', 'moveOut.rating']])
  for (const [, after, before] of value.toLowerCase().matchAll(RATED)) {
    const rating = RATING_WORDS.indexOf((after ?? before)!) + 1
    cite([...(moveOut.rating === rating ? [['moveOut.rating']] : []), ...(moveIn.rating === rating ? [['moveIn.rating']] : [])] as EvidenceRef[][])
  }
  return [...refs]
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
