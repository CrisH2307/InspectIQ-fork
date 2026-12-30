import sharp from 'sharp'
import { canLabel, compare, effectiveUrgency, hasEvidence, hasNewNoteAtSameRating, needsLabel, reviewReasons, summarise } from '../shared/compare.ts'
import type { Decision, EvidenceRef, Inspection, Item, Phase, Photo, PhotoCheck, Rating, Suggestion, Urgency } from '../shared/types.ts'
import { LABELS, URGENCIES } from '../shared/types.ts'

/** The photos that can really be shown, by id. Only loadPhotos makes one. */
type Photos = ReadonlyMap<string, Buffer>

const RATING_WORDS: Record<Rating, string> = { 5: 'Excellent', 4: 'Good', 3: 'Fair', 2: 'Poor', 1: 'Unsafe' }
const RATINGS: readonly Rating[] = [1, 2, 3, 4, 5]
const EVIDENCE_WORDS: Record<EvidenceRef, string> = {
  'moveIn.age': 'age at move-in', 'moveIn.rating': 'move-in rating', 'moveIn.note': 'move-in note',
  'moveOut.rating': 'move-out rating', 'moveOut.note': 'move-out note', tenancy: 'length of the tenancy',
}
const PHASE_WORDS: Record<Phase, string> = { moveIn: 'Move-in', moveOut: 'Move-out' }
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const esc = (text: string) => text.replace(/[&<>"']/g, c => ENTITIES[c]!)
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const paragraph = (html: string) => `<p>${html}</p>`

function date(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return esc(value)
  // A plain calendar date is parsed as UTC, so it must be printed as UTC or it can move by a day.
  const timeZone = /^\d{4}-\d{2}-\d{2}$/.test(value) ? 'UTC' : undefined
  return parsed.toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric', timeZone })
}

/** Leaves out the AI's urgency, which nobody has confirmed. */
const confirmedUrgency = (item: Item): Urgency | null => effectiveUrgency({ ...item, suggestion: null })

/** Types are not checked at run time, and these values came from a file and a model. */
const isReadable = ({ label, urgency, reason, suggestion, photoCheckId, decidedAt }: Decision) =>
  (label === null || LABELS.includes(label)) && (urgency === null || URGENCIES.includes(urgency))
  && (reason === null || typeof reason === 'string') && isTextOrNull(photoCheckId)
  && typeof suggestion === 'object' && isMoment(decidedAt)

const isTextOrNull = (value: unknown) => value === null || (typeof value === 'string' && !!value.trim())

const OUTCOMES: readonly PhotoCheck['outcome'][] = ['difference', 'no difference', 'cannot compare']
/** A check with a missing conflict must not pass for one that found none. */
const isWholeCheck = ({ outcome, observations, uncertainty, conflict, createdAt }: PhotoCheck) =>
  OUTCOMES.includes(outcome) && Array.isArray(observations) && observations.every(o => typeof o === 'string')
  && isTextOrNull(uncertainty) && isTextOrNull(conflict) && typeof createdAt === 'string'

const isFilled = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && !!value.trim())

/** A suggestion counts only if it has an id, a real label, and something in every field it cites. */
const isBacked = ({ id, label, evidence }: Suggestion, item: Item) => isFilled(id) && LABELS.includes(label) && hasEvidence(item, evidence)

const isDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value)

/** A saved moment, such as 2026-12-15T12:00:00Z. JavaScript would read February 31 as March 3. */
const isMoment = (value: unknown) => typeof value === 'string' && isDay(value.slice(0, 10)) && !Number.isNaN(Date.parse(value))

/** Lets a wide table scroll on a narrow screen, by touch and by keyboard. */
const scroller = (name: string, table: string) => `<div class="scroll" role="region" aria-label="${esc(name)}" tabindex="0">${table}</div>`

type Checked = Item & { problems: string[] }

/**
 * Leaves out saved records that do not fit the item, before anything is counted or printed, and says what was left out.
 * The store should never produce them, but a report must not show evidence or a label under the wrong item.
 */
function checkRecords(item: Item, files: Photos): Checked {
  const problems: string[] = []
  const photos = item.photos.filter(p => p.itemId === item.id)
  const misfiled = item.photos.length - photos.length
  if (misfiled) problems.push(`${plural(misfiled, 'photo')} ${misfiled === 1 ? 'was left out because it belongs' : 'were left out because they belong'} to another item.`)

  // One photo per side, so a decision is always about the photos that are printed.
  if (photos.length !== new Set(photos.map(p => p.phase)).size) problems.push('There is more than one photo for the same date. Keep one and review this item again.')
  const unreadable = photos.filter(p => !files.has(p.id)).length
  if (unreadable) problems.push(`${plural(unreadable, 'photo file')} ${unreadable === 1 ? 'is' : 'are'} missing or damaged. Replace or remove ${unreadable === 1 ? 'it' : 'them'}.`)

  if (photos.some(p => !isMoment(p.createdAt))) problems.push('A photo has no real date. Add it again.')

  let { photoCheck, decision, moveOut } = item
  const { status, rating, skipReason } = moveOut
  const isValid = status === 'inspected' ? rating !== null && !isFilled(skipReason)
    : status === 'skipped' ? rating === null && isFilled(skipReason)
      : status === 'unentered' && rating === null && !isFilled(skipReason)
  if (!isValid) {
    problems.push('The move-out record contradicts itself or is incomplete. Record this item again.')
    // Only an inspected item has a rating to compare.
    if (status !== 'inspected') moveOut = { ...moveOut, rating: null }
  }
  // Only null means there is none. An empty or missing value is a record that was lost.
  if (!photoCheck && photoCheck !== null) {
    problems.push('The saved photo check is damaged. Compare the photos again.')
    photoCheck = null
  }
  if (!decision && decision !== null) {
    problems.push('The saved decision is damaged. Review this item again.')
    decision = null
  }
  if (photoCheck) {
    const ids: unknown = photoCheck.photoIds
    const [before, after] = Array.isArray(ids) && ids.length === 2 ? ids.map(id => photos.find(p => p.id === id)) : []
    if (typeof photoCheck.id !== 'string' || !photoCheck.id.trim()) {
      problems.push('A photo check was left out because it has no id, so nobody can have reviewed it. Compare the photos again.')
      photoCheck = null
    } else if (!isWholeCheck(photoCheck)) {
      problems.push('A photo check was left out because it is damaged. Compare the photos again.')
      photoCheck = null
    } else if (photoCheck.itemId !== item.id) {
      problems.push('A photo check was left out because it belongs to another item.')
      photoCheck = null
    } else if (before?.phase !== 'moveIn' || after?.phase !== 'moveOut' || !files.has(before.id) || !files.has(after.id)) {
      problems.push('The photo check was left out because the photos it compared are missing or have changed. Compare the photos again.')
      photoCheck = null
    }
  }
  if (decision && !isReadable(decision)) {
    problems.push('A saved decision was left out because it is incomplete or has a value this app does not know. Review this item again.')
    decision = null
  }
  // Dropped before urgency is worked out, so it cannot take an unsafe item off the urgent list.
  if (decision && !decision.label && needsLabel({ ...item, moveOut })) {
    problems.push('A saved decision was left out because the rating dropped and it has no label.')
    decision = null
  }
  if (decision?.photoCheckId && !item.photoCheck) problems.push('The photo check behind the saved decision is missing. Review this item again.')
  if (decision && ((decision.label && !canLabel({ ...item, moveOut, photoCheck, decision })) || (decision.suggestion && !needsLabel({ ...item, moveOut })))) {
    problems.push('A saved label was left out because nothing on this item calls for one. Review this item again.')
    decision = null
  }
  if (decision?.suggestion && decision.suggestion.itemId !== item.id) {
    problems.push('An AI suggestion was left out because it belongs to another item.')
    decision = { ...decision, suggestion: null }
  }
  if (decision?.suggestion && !isBacked(decision.suggestion, item)) {
    problems.push('An AI suggestion was left out because it is damaged or cites evidence this item does not have. Review this item again.')
    decision = { ...decision, suggestion: null }
  }
  return { ...item, moveOut, photos, photoCheck, decision, problems }
}

function unfinishedReasons(item: Checked): string[] {
  if (item.moveOut.status === 'unentered') return ['Move-out has not been recorded.', ...item.problems]
  return [...reviewReasons(item).map(reason => reason === item.photoCheck?.conflict ? 'The AI photo check may not match the written record.' : reason), ...item.problems]
}

function changeText(item: Item): string {
  const change = compare(item)
  switch (change.kind) {
    case 'pending': return 'Not recorded yet'
    case 'worse': return `Worse, ${change.from} to ${change.to}`
    case 'better': return `Better, ${change.from} to ${change.to}`
    case 'same': return `Unchanged at ${change.to}`
    case 'incomparable': {
      const { moveIn, moveOut } = item
      const noReason = (moveIn.rating === null && !moveIn.note) || (moveOut.rating === null && !moveOut.skipReason)
      return `Cannot compare. ${change.why}${noReason ? '. No reason was recorded' : ''}`
    }
  }
}

/** False once something has reopened the item, such as a new photo check. */
const isSettled = (item: Checked) => unfinishedReasons(item).length === 0

function labelText(item: Checked): string {
  if (item.decision?.label) return capital(item.decision.label) + (isSettled(item) ? '' : ', not final. Needs another review')
  if (item.moveOut.status === 'unentered') return 'Not recorded yet'
  if (needsLabel(item)) return 'Not chosen yet'
  if (reviewReasons(item).length > 0) return 'Waiting for review'
  if (item.decision) return 'No label, reviewed by the manager'
  return compare(item).kind === 'incomparable' ? 'No label, cannot compare' : 'No label needed'
}

const itemLink = (item: Item) => `<a href="#item-${item.id}">${esc(item.name)}</a>`

function actionTable(title: string, items: Checked[]): string {
  if (items.length === 0) return ''
  const rows = items.map(item => {
    const urgency = confirmedUrgency(item)
    const source = urgency && !item.decision?.urgency ? '<br><small>Because it is rated unsafe</small>' : ''
    const note = item.moveOut.note ? `<br><span class="note">${esc(item.moveOut.note)}</span>` : ''
    const sample = item.moveOut.source === 'practice' ? '<br><strong class="tag">Sample data</strong>' : ''
    return `<tr><th scope="row">${itemLink(item)}<br><small>Item ${item.id}, ${esc(item.room)}</small>${sample}</th>
<td>${esc(changeText(item))}${note}</td><td>${esc(labelText(item))}</td><td><strong>${urgency ? esc(capital(urgency)) : 'Not set'}</strong>${source}</td></tr>`
  })
  return `<h3>${title}</h3>
${scroller(title, `<table class="action"><thead><tr><th scope="col">Item and room</th><th scope="col">Evidence</th><th scope="col">Final label</th><th scope="col">Urgency</th></tr></thead>
<tbody>${rows.join('\n')}</tbody></table>`)}`
}

function figure(item: Item, phase: Phase, photo: Photo | undefined, files: Photos): string {
  const side = PHASE_WORDS[phase]
  if (!photo) return `<div class="photo"><p class="missing">No matching ${side.toLowerCase()} photo.</p></div>`
  const jpeg = files.get(photo.id)
  const image = jpeg
    ? `<img src="data:image/jpeg;base64,${jpeg.toString('base64')}" alt="${esc(`${photo.simulated ? 'Simulated photo. ' : ''}${side} photo of ${item.name}, ${item.room}`)}">`
    : '<p class="missing">This photo file is missing or damaged.</p>'
  return `<figure class="photo">${image}<figcaption>${photo.simulated ? '<strong class="tag">Simulated photo</strong> ' : ''}<strong>${photoName(photo, item)}. ${side}: ${esc(item.name)}</strong><br>${isMoment(photo.createdAt) ? `Added ${date(photo.createdAt)}` : 'Date added is unknown'}. Source: ${esc(photo.source)}</figcaption></figure>`
}

/** Printed under each photo and wherever the text refers to it. */
function photoName(photo: Photo, item: Item): string {
  const index = item.photos.filter(p => p.phase === photo.phase).indexOf(photo)
  return `Photo ${item.id}${photo.phase === 'moveIn' ? 'A' : 'B'}${index ? index + 1 : ''}`
}

function photoPairs(item: Item, files: Photos): string {
  const before = item.photos.filter(p => p.phase === 'moveIn')
  const after = item.photos.filter(p => p.phase === 'moveOut')
  return Array.from({ length: Math.max(before.length, after.length) }, (_, i) =>
    `<div class="pair">${figure(item, 'moveIn', before[i], files)}${figure(item, 'moveOut', after[i], files)}</div>`).join('')
}

function reviewNotes(item: Checked): string {
  const { decision, photoCheck } = item
  const notes: string[] = []
  if (hasNewNoteAtSameRating(item)) {
    const outcome = !decision ? 'The manager has not reviewed it yet.'
      : decision.label ? `The manager reviewed it and chose ${esc(decision.label)}.`
        : 'The manager reviewed it and decided no label is needed.'
    notes.push(`<strong>Manager's review:</strong> The rating is unchanged, but the move-out note is new. ${outcome}`)
  }
  // The copy inside the decision, not item.suggestion, which may be newer than what the manager saw.
  // Only the AI's label is printed. Nothing here can prove its reasoning true, so that stays on the review screen.
  const seen = decision?.suggestion
  if (decision?.label && seen) {
    const cited = `It cited: ${seen.evidence.map(ref => EVIDENCE_WORDS[ref]).join(', ')}.`
    notes.push(seen.label === decision.label ? `The AI suggested the same label. ${cited}`
      : `<strong>Label changed by the manager:</strong> The AI suggested ${esc(seen.label)}. ${cited} The manager chose ${esc(decision.label)}.${decision.reason ? '' : ' No reason was given.'}`)
  }
  if (decision?.reason) notes.push(`<strong>Manager's reason:</strong> <span class="note">${esc(decision.reason)}</span>`)
  if (photoCheck?.conflict) {
    const names = item.photos.filter(p => photoCheck.photoIds.includes(p.id)).map(p => photoName(p, item)).sort().join(' and ')
    // Like its reasoning about labels, the AI's own words stay on the review screen.
    notes.push(`<strong>AI photo check:</strong> The AI flagged a possible mismatch between ${names} and the written record. ${decision?.photoCheckId === photoCheck.id ? 'The manager had this on screen when deciding.' : 'The manager has not reviewed this yet.'}`)
  }
  notes.push(...item.problems)
  if (item.moveOut.source === 'practice') notes.push('<strong>Sample data:</strong> Some or all of this move-out record comes from the sample workbook, not a walkthrough.')
  return notes.map(paragraph).join('')
}

function ratingCell(item: Item, phase: Phase): string {
  const { rating, note } = item[phase]
  const { status, skipReason } = item.moveOut
  const words = rating ? `<strong>${rating} ${RATING_WORDS[rating]}</strong>`
    : phase === 'moveOut' && status !== 'inspected' ? `<strong>${status === 'skipped' ? 'Not inspected' : 'Not recorded yet'}</strong>`
      : '<strong>Not rated</strong>'
  // The skip reason is already in the Change column.
  const text = note && !(phase === 'moveOut' && status === 'skipped' && note === skipReason) ? `<span class="note">${esc(note)}</span>` : phase === 'moveOut' && status !== 'inspected' ? '' : '<small>No note</small>'
  return `<td>${words}<br>${text}</td>`
}

function itemRows(item: Checked, files: Photos): string {
  const urgency = confirmedUrgency(item)
  const details = reviewNotes(item) + photoPairs(item, files)
  return `<tbody id="item-${item.id}"><tr><th scope="row" id="name-${item.id}">${esc(item.name)}<br><small>Item ${item.id}. Age at move-in: ${esc(item.moveIn.age ?? 'not recorded')}</small></th>
${ratingCell(item, 'moveIn')}${ratingCell(item, 'moveOut')}<td>${esc(changeText(item))}</td>
<td><strong>${esc(labelText(item))}</strong>${urgency ? `<br>Urgency: ${esc(urgency)}` : ''}</td></tr>${details && `<tr class="details"><td colspan="5" headers="name-${item.id}">${details}</td></tr>`}</tbody>`
}

const count = (term: string, n: number) => `<div><dt>${term}</dt><dd>${n}</dd></div>`

/**
 * Reads each photo once and decodes all of it. A missing or damaged file is left out, so it can never count as evidence,
 * and the photo that was checked is the photo that is printed.
 */
async function loadPhotos(inspection: Inspection, readPhoto: (id: string) => Buffer | null): Promise<Photos> {
  const photos = new Map<string, Buffer>()
  for (const { id } of inspection.items.flatMap(i => i.photos)) {
    try {
      const file = readPhoto(id)
      if (!file) continue
      const image = sharp(file, { failOn: 'warning' })
      if ((await image.metadata()).format !== 'jpeg') continue
      // Saving it again drops the place, time and device a camera writes into the file.
      photos.set(id, await image.autoOrient().jpeg({ quality: 90 }).toBuffer())
    } catch { /* Cannot be opened or decoded. The report says which item is affected. */ }
  }
  return photos
}

/** Ids and ratings decide what is compared and which photo belongs where, so a damaged one stops the report. */
function checkKeys({ items, moveInDate, moveOutDate, fictional }: Inspection) {
  if (!items.length) throw new Error('There are no items to report on.')
  // Without these the report could show made-up data and not say so.
  if (typeof fictional !== 'boolean' || !items.every(i => ['manual', 'practice'].includes(i.moveOut.source) && i.photos.every(p => typeof p.simulated === 'boolean' && isFilled(p.source)))) {
    throw new Error('A record does not say whether it is real, sample or staged, so the report cannot say so either.')
  }
  if (!isDay(moveInDate) || !isDay(moveOutDate) || moveInDate >= moveOutDate) throw new Error('The report needs two real dates, with the move-out after the move-in.')
  if (!items.every(({ room, name, moveIn, moveOut }) => [room, name].every(isFilled) && [moveIn.age, moveIn.note, moveOut.note, moveOut.skipReason].every(text => text === null || typeof text === 'string'))) {
    throw new Error('An item has no room or name, or a note that is not text.')
  }
  const ids = new Set(items.map(i => i.id))
  if (ids.size !== items.length || ![...ids].every(id => Number.isSafeInteger(id))) throw new Error('The report needs a different whole number for every item.')
  const bad = items.find(i => [i.moveIn.rating, i.moveOut.rating].some(rating => rating !== null && !RATINGS.includes(rating)))
  if (bad) throw new Error(`Item ${bad.id} has a rating that is not 1 to 5.`)
  const photos = items.flatMap(i => i.photos)
  if (!photos.every(p => typeof p.id === 'string' && p.id.trim() && (p.phase === 'moveIn' || p.phase === 'moveOut'))) throw new Error('A photo has no id, or is not marked as move-in or move-out.')
  const photoIds = photos.map(p => p.id)
  if (new Set(photoIds).size !== photoIds.length) throw new Error('Two photos have the same id, so the report cannot tell which item each belongs to.')
}

export async function renderReport(inspection: Inspection, readPhoto: (id: string) => Buffer | null, options: { draft: boolean }): Promise<string> {
  checkKeys(inspection)
  const photos = await loadPhotos(inspection, readPhoto)
  const items = inspection.items.map(item => checkRecords(item, photos))
  const unfinished = items.map(item => ({ item, reasons: unfinishedReasons(item) })).filter(u => u.reasons.length > 0)
  // Unfinished work can never be printed as final, whatever the caller asked for.
  const draft = options.draft || unfinished.length > 0
  const counts = summarise(items)
  const practice = items.filter(i => i.moveOut.source === 'practice').length

  const urgent = items.filter(i => confirmedUrgency(i) === 'urgent')
  const rank = (item: Item) => (URGENCIES.indexOf(confirmedUrgency(item)!) + URGENCIES.length + 1) % (URGENCIES.length + 1)
  const maintenance = items.filter(i => i.decision?.label === 'maintenance' && !urgent.includes(i)).sort((a, b) => rank(a) - rank(b))
  const title = `Move-out inspection: ${esc(inspection.unit)}`

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${title}${draft ? ' (draft)' : ''}</title>
<style>${CSS}${draft ? '@page { @top-right { content: "Draft, not final"; font: bold 9pt system-ui, sans-serif } }' : ''}</style>
</head>
<body>
<header>
<h1>${title}</h1>
<p>Moved in ${date(inspection.moveInDate)}. Moved out ${date(inspection.moveOutDate)}. Status: <strong>${draft ? 'Draft' : 'Final'}</strong>.</p>
${inspection.fictional ? '<p><strong>The apartment, the tenant and the data in this report are made up.</strong></p>' : ''}
${practice ? `<p><strong>Sample data:</strong> ${practice} of ${plural(items.length, 'move-out record')} ${practice === 1 ? 'uses' : 'use'} data from the sample workbook instead of a walkthrough. Each one is marked below.</p>` : ''}
</header>
<main>
${draft ? `<section class="draft" aria-labelledby="draft"><h2 id="draft">Draft, not final</h2>
${unfinished.length ? `<p>${plural(unfinished.length, 'item')} still ${unfinished.length === 1 ? 'needs' : 'need'} work:</p>
<ul>${unfinished.map(({ item, reasons }) => `<li>${esc(item.room)}, ${itemLink(item)} (item ${item.id}): ${esc(reasons.join(' '))}</li>`).join('')}</ul>` : '<p>Every item is finished. Create the final report when you are ready.</p>'}</section>` : ''}
<section aria-labelledby="summary"><h2 id="summary">Summary</h2>
<dl>${count('Worse', counts.worse)}${count('Unchanged', counts.same)}${count('Better', counts.better)}${count('Cannot compare', counts.incomparable)}${counts.pending ? count('Not recorded yet', counts.pending) : ''}</dl>
<h3>Labels chosen</h3>
<dl>${LABELS.map(label => count(capital(label), items.filter(i => i.decision?.label === label && isSettled(i)).length)).join('')}</dl>
<p>Every final label was chosen by a person. AI only makes suggestions, and its reasoning is not printed here. This report does not decide who pays and is not legal advice.</p>
</section>
<section aria-labelledby="action"><h2 id="action">What needs action</h2>
${actionTable('Urgent', urgent)}${actionTable(urgent.length ? 'Other maintenance' : 'Maintenance', maintenance)}
${urgent.length + maintenance.length ? '' : '<p>No urgent items or maintenance work.</p>'}
${unfinished.length ? '<p>This list can grow when the unfinished items are done.</p>' : ''}
</section>
<section aria-labelledby="rooms"><h2 id="rooms">Every room and item</h2>
<p>Ratings: 5 excellent, 4 good, 3 fair, 2 poor, 1 unsafe. Items shown without photos have none.</p>
${[...Map.groupBy(items, i => i.room)].map(([room, list]) => `<h3>${esc(room)}</h3>
${scroller(room, `<table class="items"><thead><tr><th scope="col">Item</th><th scope="col">Move-in</th><th scope="col">Move-out</th><th scope="col">Change</th><th scope="col">Final label</th></tr></thead>
${list.map(item => itemRows(item, photos)).join('\n')}</table>`)}`).join('\n')}
</section>
</main>
</body>
</html>`
}

const CSS = `
:root { --teal: #0f766e; --line: #b8c4c2; color-scheme: light }
* { box-sizing: border-box }
body { margin: 0 auto; padding: 2.5rem 2rem 4rem; max-width: 60rem; background: #fff; color: #1c2524; font: 1rem/1.5 system-ui, "Segoe UI", sans-serif; overflow-wrap: anywhere }
h1, h2, h3 { line-height: 1.25; text-wrap: balance; break-after: avoid }
h1 { margin: 0 0 .5rem; font-size: 1.9rem }
h2 { margin: 2.5rem 0 .5rem; font-size: 1.35rem; color: var(--teal) }
h3 { margin: 1.5rem 0 .4rem; font-size: 1.05rem }
p { margin: .4rem 0; max-width: 72ch; orphans: 3; widows: 3 }
a { color: var(--teal); text-underline-offset: .15em }
a:focus-visible, .scroll:focus-visible { outline: 2px solid var(--teal); outline-offset: 2px }
small { font-size: .85em; font-weight: 400; color: #4a5856 }
.note { white-space: pre-line }
header { border-bottom: 2px solid var(--teal); padding-bottom: 1rem }
.draft { margin-top: 1.5rem; border: 2px solid #1c2524; padding: 1rem 1.25rem }
.draft h2 { margin-top: 0; color: inherit }
.draft ul { margin: .5rem 0 0; padding-left: 1.25rem }
.draft li { break-inside: avoid }
dl { display: flex; flex-wrap: wrap; gap: .25rem 2rem; margin: .5rem 0; break-inside: avoid }
dl div { display: flex; gap: .5rem }
dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums }
table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: .92rem }
th, td { padding: .5rem .75rem .5rem 0; text-align: left; vertical-align: top }
thead th { border-bottom: 2px solid var(--teal); vertical-align: bottom }
thead, tr, .pair { break-inside: avoid }
/* An item with many photos may run over a page, but only between pairs. */
.items .details { break-inside: auto }
#rooms + p { break-inside: avoid; break-after: avoid }
.items tbody { break-inside: avoid; border-bottom: 1px solid var(--line) }
.action tbody tr { border-bottom: 1px solid var(--line) }
.items th:first-child { width: 21% } .items th:nth-child(4) { width: 19% } .items th:nth-child(5) { width: 16% }
.action th:first-child { width: 25% } .action th:nth-child(3), .action th:nth-child(4) { width: 18% }
.details td { padding: 0 0 .5rem }
.details p { max-width: 90ch }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; padding: .5rem 0 }
.photo { margin: 0; font-size: .92em }
.photo img { display: block; max-width: 100%; max-height: 17rem }
.photo figcaption { margin-top: .35rem }
.missing { margin: 0; border: 1px dashed #4a5856; padding: 1rem }
.tag { border: 1px solid #1c2524; padding: 0 .35em }
@media screen and (max-width: 44rem) {
  body { padding: 1.25rem 1rem 3rem }
  .scroll { overflow-x: auto }
  table { min-width: 40rem }
}
@page { size: letter; margin: .7in .65in; @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9pt system-ui, sans-serif } }
@media print {
  body { max-width: none; padding: 0; font-size: 10pt }
  .photo img { max-height: 2.6in }
  a { color: inherit; text-decoration: none }
}
`
