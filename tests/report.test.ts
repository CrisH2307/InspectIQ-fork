import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { renderReport } from '../server/report.ts'
import type { Decision, Inspection, Item, Label, Photo, PhotoCheck, Rating, Suggestion } from '../shared/types.ts'

function item(id: number, from: Rating | null, to: Rating | null, more: Partial<Item> = {}): Item {
  return {
    id, room: 'Kitchen', name: `Thing ${id}`,
    moveIn: { age: '2 years', rating: from, note: null },
    moveOut: { status: to === null ? 'skipped' : 'inspected', rating: to, note: null, skipReason: to === null ? 'Covered in snow' : null, source: 'manual', updatedAt: null },
    revision: 'r', photos: [], suggestion: null, aiFailure: null, photoCheck: null, decision: null, ...more,
  }
}
const decided = (label: Label | null, more: Partial<Decision> = {}): Decision =>
  ({ label, urgency: null, reason: null, suggestion: null, photoCheckId: null, decidedAt: '2026-12-15T12:00:00Z', ...more })
const suggested = (itemId: number, label: Label, reason: string): Suggestion =>
  ({ id: `s${reason}`, itemId, label, reason, evidence: ['moveOut.rating'], urgency: 'soon', urgencyReason: '', uncertainty: null, model: 'test', createdAt: '' })
const photo = (itemId: number, id: string, phase: Photo['phase'], simulated = false): Photo =>
  ({ id, itemId, phase, source: 'Taken by the inspector', simulated, createdAt: '2026-12-15T12:00:00Z' })

const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).jpeg().toBuffer()
const inspection = (items: Item[]): Inspection => ({ id: 'i', fictional: false, unit: 'Maple Court 210', moveInDate: '2024-09-01', moveOutDate: '2026-12-15', items })
function render(items: Item[], draft = false, more: Partial<Inspection> = {}, readPhoto: (id: string) => Buffer | null = () => jpeg) {
  return renderReport({ ...inspection(items), ...more }, readPhoto, { draft })
}
/** The part of the report about one item. */
const row = (html: string, id: number) => html.split(`<tbody id="item-${id}">`)[1]!.split('</tbody>')[0]!
const action = (html: string) => html.split('id="action"')[1]!.split('</section>')[0]!

describe('items', () => {
  it('lists every item in workbook order, with an added item in its own room', async () => {
    const html = await render([item(7, 5, 5), item(2, 4, 4, { room: 'Bathroom' }), item(9, 3, 3), item(30, 5, 5, { room: 'Shed', name: 'Added shelf' })])
    expect([...html.matchAll(/<tbody id="item-(\d+)">/g)].map(m => m[1])).toEqual(['7', '9', '2', '30'])
    expect(row(html, 30)).toContain('Added shelf')
    expect(row(html, 30)).toContain('5 Excellent')
    expect(row(html, 30)).toContain('Age at move-in: 2 years')
  })

  it('says which rating is missing and why', async () => {
    const before = item(1, null, 3)
    before.moveIn.note = 'Boxes in the way'
    const unexplained = item(3, null, 3)
    const html = await render([before, item(2, 4, null), unexplained])
    expect(row(html, 1)).toContain('Cannot compare. No move-in rating: Boxes in the way')
    expect(row(html, 2)).toContain('Cannot compare. No move-out rating: Covered in snow')
    expect(row(html, 3)).toContain('No move-in rating. No reason was recorded')
  })

  it('shows an improvement without a label', async () => {
    const html = await render([item(1, 2, 5)])
    expect(row(html, 1)).toContain('Better, 2 to 5')
    expect(row(html, 1)).toContain('No label needed')
    expect(html).toContain('Status: <strong>Final</strong>')
  })

  it("shows the manager's review of a new note at the same rating", async () => {
    const sink = item(1, 4, 4)
    sink.moveOut.note = 'New chip'
    expect(row(await render([sink], true), 1)).toContain('has not reviewed it yet')
    expect(row(await render([{ ...sink, decision: decided(null) }]), 1)).toContain('decided no label is needed')
    const labelled = await render([{ ...sink, decision: decided('damage') }])
    expect(labelled).toContain('Status: <strong>Final</strong>')
    expect(labelled).toContain('<dt>Damage</dt><dd>1</dd>')
    expect(row(labelled, 1)).toContain('reviewed it and chose damage')
  })
})

describe('labels', () => {
  it('shows a corrected label, the AI label and the reason', async () => {
    const html = row(await render([item(1, 5, 2, {
      decision: decided('normal wear', { suggestion: suggested(1, 'damage', 'Looks broken'), reason: 'Old part' }),
    })]), 1)
    expect(html).toContain('<strong>Normal wear</strong>')
    expect(html).toContain('The AI suggested damage. It cited: move-out rating. The manager chose normal wear.')
    expect(html).not.toContain('Looks broken')
    expect(html).toMatch(/Manager's reason:<\/strong> <span class="note">Old part/)
  })

  it('never prints an unconfirmed suggestion, and never calls unfinished work final', async () => {
    for (const draft of [true, false]) {
      const html = await render([item(1, 5, 2, { suggestion: suggested(1, 'damage', 'Tenant broke it') })], draft)
      expect(row(html, 1)).toContain('Not chosen yet')
      expect(row(html, 1)).not.toMatch(/damage|Tenant broke it|soon/i)
      expect(html).toContain('Draft, not final')
      expect(html).not.toContain('<strong>Final</strong>')
    }
  })

  it('puts urgent items first, then maintenance by urgency', async () => {
    const html = action(await render([
      item(1, 5, 2, { decision: decided('maintenance') }),
      item(2, 5, 2, { decision: decided('maintenance', { urgency: 'routine' }) }),
      item(3, 5, 2, { decision: decided('maintenance', { urgency: 'soon' }) }),
      item(4, 5, 2, { decision: decided('damage', { urgency: 'urgent' }) }),
      item(5, 5, 2, { decision: decided('damage', { urgency: 'soon' }) }),
      item(6, 5, 1, { decision: decided('damage') }),
    ]))
    expect([...html.matchAll(/#item-(\d)/g)].map(m => m[1])).toEqual(['4', '6', '3', '2', '1'])
  })
})

it('lists unfinished items in a draft', async () => {
  const untouched = item(1, 4, null)
  untouched.moveOut.status = 'unentered'
  const html = await render([untouched, item(2, 5, 2), item(3, 4, 4)], true)
  const banner = html.split('class="draft"')[1]!.split('</section>')[0]!
  expect(banner).toContain('2 items still need work')
  expect(banner).toContain('Thing 1</a> (item 1): Move-out has not been recorded.')
  expect(banner).toContain('Thing 2</a> (item 2): Rating dropped. Choose a label.')
  expect(banner).not.toContain('Thing 3')
})

it('prints the AI label the manager saw, never its reasoning or a newer suggestion', async () => {
  const report = async (suggestion: Suggestion, label: Label | null = 'normal wear') => row(await render([item(1, 5, 2, {
    suggestion: suggested(1, 'maintenance', 'Newer words'), decision: decided(label, { suggestion }),
  })]), 1)
  const claim = { ...suggested(1, 'damage', 'The tenant broke it and must pay.'), uncertainty: 'Unsure words', urgencyReason: 'Urgent words' }
  const html = await report(claim)
  expect(html).toContain('The AI suggested damage. It cited: move-out rating. The manager chose normal wear.')
  expect(html).not.toMatch(/must pay|Unsure words|Urgent words|Newer words|maintenance/)
  const invalid = [{ id: '' }, { id: undefined }, { evidence: [] }, { evidence: undefined }, { evidence: ['moveOut.note'] }, { evidence: ['toString'] }] as unknown as Partial<Suggestion>[]
  for (const damaged of [{ itemId: 2 }, ...invalid]) {
    const text = await report({ ...claim, ...damaged })
    expect(text).not.toContain('The AI suggested')
    expect(text).toContain('An AI suggestion was left out')
  }
})

it('does not call an unfinished decision the manager\'s choice', async () => {
  const html = await render([item(1, 5, 2, { decision: decided(null, { suggestion: suggested(1, 'damage', 'r') }) })])
  expect(html).not.toMatch(/The manager chose|The AI suggested/)
  expect(html).toContain('Status: <strong>Draft</strong>')
})

it('refuses records with a damaged id or rating', async () => {
  const attack = '<img src=x>'
  await expect(render([item(attack as unknown as number, 5, 2)])).rejects.toThrow('whole number')
  await expect(render([item(1, 5, 2), item(1, 4, 4)])).rejects.toThrow('whole number')
  await expect(render([item(1, attack as unknown as Rating, 2)])).rejects.toThrow('not 1 to 5')
  for (const rating of [6, 1.5, '1', [1]]) await expect(render([item(1, 5, rating as Rating)])).rejects.toThrow('not 1 to 5')
})

it('names the photos behind a photo conflict without quoting the AI', async () => {
  const photoCheck: PhotoCheck = { id: 'x', itemId: 1, outcome: 'difference', observations: ['The tenant is liable.'], uncertainty: 'They must pay.', conflict: 'The tenant owes for a chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]
  const open = await render([item(1, 4, 4, { photoCheck, photos })])
  const reviewed = await render([item(1, 4, 4, { photoCheck, photos, decision: decided(null, { photoCheckId: 'x' }) })])
  expect(open).toContain('Status: <strong>Draft</strong>')
  expect(row(open, 1)).toContain('has not reviewed this yet')
  expect(reviewed).toContain('Status: <strong>Final</strong>')
  expect(row(reviewed, 1)).toContain('The manager had this on screen')
  for (const html of [open, reviewed]) {
    expect(html).not.toMatch(/liable|must pay|owes/)
    expect(row(html, 1)).toContain('between Photo 1A and Photo 1B and the written record')
    expect(row(html, 1)).toContain('<strong>Photo 1A. Move-in: Thing 1</strong>')
    expect(row(html, 1)).toContain('<strong>Photo 1B. Move-out: Thing 1</strong>')
  }
})

it('does not accept an empty or damaged photo file as evidence', async () => {
  const photoCheck: PhotoCheck = { id: 'x', itemId: 1, outcome: 'difference', observations: ['Chip.'], uncertainty: null, conflict: 'Chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const record = inspection([item(1, 4, 4, { photoCheck, photos: [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')], decision: decided(null, { photoCheckId: 'x' }) })])
  const report = async (after: Buffer | null) => renderReport(record, id => id === 'b' ? after : jpeg, { draft: false })
  expect(await report(jpeg)).toContain('Status: <strong>Final</strong>')
  const png = await sharp(jpeg).png().toBuffer()
  const hollow = Buffer.concat([jpeg.subarray(0, jpeg.length >> 1), Buffer.from([0xff, 0xd9])])
  for (const damaged of [null, Buffer.alloc(0), Buffer.from('not a picture'), jpeg.subarray(0, -20), Buffer.from([0xff, 0xd8, 0, 0xff, 0xd9]), hollow, png]) {
    const html = await report(damaged)
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(html).not.toContain('AI flagged')
    expect(row(html, 1)).toContain('1 photo file is missing or damaged')
  }
})

it('drops the place and device details a camera writes into a photo', async () => {
  const tagged = await sharp(jpeg).withExif({ IFD0: { Make: 'PhoneMaker', Artist: 'Jane Doe' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '43/1 39/1 0/1' } }).jpeg().toBuffer()
  expect(tagged.toString('latin1')).toContain('Jane Doe')
  const html = await render([item(1, 4, 4, { photos: [photo(1, 'a', 'moveIn')] })], false, {}, () => tagged)
  const printed = Buffer.from(/base64,([^"]+)/.exec(html)![1]!, 'base64')
  expect(printed.toString('latin1')).not.toMatch(/Jane Doe|PhoneMaker|Exif/)
  expect((await sharp(printed).metadata()).exif).toBeUndefined()
})

it('does not treat a photo check without an id as reviewed', async () => {
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]
  for (const id of [null, undefined, '', ' ']) {
    const photoCheck = { id, itemId: 1, outcome: 'difference', observations: ['Chip.'], uncertainty: null, conflict: 'Chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' } as unknown as PhotoCheck
    const html = await render([item(1, 4, 4, { photoCheck, photos, decision: decided(null, { photoCheckId: id as string | null }) })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(html).not.toContain('had this on screen')
  }
})

it('keeps a move-out record that contradicts itself out of a final report', async () => {
  const base = item(1, 5, 5).moveOut
  for (const moveOut of [
    { ...base, status: 'skipped', rating: 2, skipReason: 'Locked' }, { ...base, status: 'inspected', rating: null },
    { ...base, status: 'skipped', rating: null, skipReason: ' ' }, { ...base, status: 'unentered', rating: 2 },
    { ...base, status: 'lost', rating: null }, { ...base, status: undefined, rating: null },
  ] as Item['moveOut'][]) {
    const html = await render([item(1, 5, 5, { moveOut, decision: decided('damage') })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('contradicts itself or is incomplete')
    expect(html).toContain('<dt>Worse</dt><dd>0</dd>')
    expect(html).toContain('<dt>Damage</dt><dd>0</dd>')
  }
})

it('prints an inspected note even when an old skip reason says the same', async () => {
  const moveOut = { ...item(1, 4, 4).moveOut, note: 'New crack', skipReason: 'New crack' }
  expect(row(await render([item(1, 4, 4, { moveOut })]), 1)).toContain('<span class="note">New crack</span>')
})

it('needs two real dates in order', async () => {
  const decision = decided('damage', { suggestion: { ...suggested(1, 'damage', 'r'), evidence: ['tenancy'] } })
  expect(await render([item(1, 5, 2, { decision })])).toContain('It cited: length of the tenancy.')
  for (const dates of [{ moveInDate: '' }, { moveOutDate: 'soon' }, { moveOutDate: '2026-02-31' }, { moveInDate: '2027-01-01' }, { moveInDate: '2026-12-15' }]) {
    await expect(render([item(1, 4, 4)], true, dates)).rejects.toThrow('two real dates')
  }
})

it('refuses a photo with no id or an unknown side', async () => {
  for (const damaged of [{ phase: 'later' }, { phase: undefined }, { id: '' }, { id: null }] as unknown as Partial<Photo>[]) {
    await expect(render([item(1, 4, 4, { photos: [{ ...photo(1, 'a', 'moveIn'), ...damaged }] })])).rejects.toThrow('A photo has no id')
  }
})

it('leaves out a photo check that does not name exactly two photos', async () => {
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]
  for (const photoIds of [undefined, null, [], ['a'], ['a', 'b', 'c']] as unknown as [string, string][]) {
    const photoCheck: PhotoCheck = { id: 'x', itemId: 1, outcome: 'difference', observations: ['Chip.'], uncertainty: null, conflict: 'Chip.', model: 'test', photoIds, createdAt: '' }
    const html = await render([item(1, 4, 4, { photoCheck, photos, decision: decided(null, { photoCheckId: 'x' }) })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(html).not.toContain('AI flagged')
  }
})

it('stays a draft while an item has two photos for the same date', async () => {
  const photoCheck: PhotoCheck = { id: 'x', itemId: 1, outcome: 'difference', observations: ['Chip.'], uncertainty: null, conflict: 'Chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut'), photo(1, 'newer', 'moveOut')]
  const html = await render([item(1, 5, 2, { photoCheck, photos, decision: decided('damage', { photoCheckId: 'x' }) })])
  expect(html).toContain('Status: <strong>Draft</strong>')
  expect(row(html, 1)).toContain('more than one photo for the same date')
})

it('keeps the manager\'s decision when only the saved suggestion is damaged', async () => {
  const decision = decided('maintenance', { urgency: 'soon', reason: 'Old part', suggestion: suggested(1, '<b>x</b>' as Label, 'r') })
  const html = await render([item(1, 5, 2, { decision })])
  expect(html).toContain('Status: <strong>Draft</strong>')
  expect(row(html, 1)).toContain('Maintenance, not final. Needs another review')
  expect(row(html, 1)).toContain('Old part')
  expect(action(html)).toContain('Soon')
  expect(html).not.toMatch(/<b>x|The AI suggested/)
})

it('refuses an empty inspection or one that hides where its data came from', async () => {
  await expect(render([])).rejects.toThrow('no items')
  const unsure = 'does not say whether it is real'
  await expect(render([item(1, 4, 4)], true, { fictional: undefined })).rejects.toThrow(unsure)
  for (const source of [undefined, 'other']) {
    await expect(render([item(1, 4, 4, { moveOut: { ...item(1, 4, 4).moveOut, source } as Item['moveOut'] })])).rejects.toThrow(unsure)
  }
  for (const damaged of [{ simulated: undefined }, { simulated: 'no' }, { source: '' }] as unknown as Partial<Photo>[]) {
    await expect(render([item(1, 4, 4, { photos: [{ ...photo(1, 'a', 'moveIn'), ...damaged }] })])).rejects.toThrow(unsure)
  }
})

it('tells apart two unfinished items with the same name', async () => {
  const html = await render([item(1, 5, 2, { name: 'Window' }), item(2, 5, 2, { name: 'Window' })], true)
  const banner = html.split('class="draft"')[1]!.split('</section>')[0]!
  for (const id of [1, 2]) expect(banner).toContain(`Kitchen, <a href="#item-${id}">Window</a> (item ${id}):`)
})

it('stays a draft when an inspected item also has a skip reason, and keeps its note', async () => {
  const html = await render([item(1, 4, 4, { moveOut: { ...item(1, 4, 4).moveOut, note: 'Small scratch', skipReason: 'Locked' }, decision: decided(null) })])
  expect(html).toContain('Draft, not final')
  expect(row(html, 1)).toContain('contradicts itself')
  expect(row(html, 1)).toContain('Small scratch')
})

it('never takes an incomplete decision, or an AI suggestion in its place, for a person\'s choice', async () => {
  const whole = decided('damage', { reason: 'Tenant broke it' })
  const damaged: unknown[] = [suggested(1, 'damage', 'Tenant broke it'), { ...suggested(1, 'damage', 'Tenant broke it'), decidedAt: '' }]
  for (const field of ['reason', 'suggestion', 'photoCheckId', 'decidedAt']) damaged.push({ ...whole, [field]: undefined }, { ...whole, [field]: 7 })
  for (const decision of damaged as Decision[]) {
    const html = await render([item(1, 5, 2, { decision })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('Not chosen yet')
    expect(html).not.toContain('Tenant broke it')
  }
  expect(await render([item(1, 5, 2, { decision: whole })])).toContain('Status: <strong>Final</strong>')
})

it('stays a draft when a photo check is damaged, so a lost conflict never reads as none', async () => {
  const whole: PhotoCheck = { id: 'c', itemId: 1, outcome: 'no difference', observations: ['Same.'], uncertainty: null, conflict: null, model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const withCheck = (photoCheck: PhotoCheck) => render([item(1, 4, 4, { photoCheck, photos: [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')] })])
  expect(await withCheck(whole)).toContain('Status: <strong>Final</strong>')
  for (const damage of [
    ...[undefined, '', ' ', false, 0, ['Chip.']].map(conflict => ({ conflict })),
    { outcome: 'fine' }, { outcome: ['difference'] }, { observations: null }, { observations: [1] }, { uncertainty: undefined },
  ]) {
    const html = await withCheck({ ...whole, ...damage } as PhotoCheck)
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('photo check was left out')
  }
})

it('stays a draft when a photo check or a decision was lost, and only null means there was none', async () => {
  for (const field of ['photoCheck', 'decision'] as const) {
    for (const lost of [undefined, false, 0, '', true, 'x', []]) {
      const html = await render([item(1, 4, 4, { [field]: lost })])
      expect(html).toContain('Status: <strong>Draft</strong>')
      expect(row(html, 1)).toMatch(/is damaged|was left out/)
    }
  }
  expect(await render([item(1, 4, 4)])).toContain('Status: <strong>Final</strong>')
})

it('never prints an impossible date as the day a photo was added', async () => {
  for (const createdAt of ['2026-02-31T10:00:00Z', '2026-12-15T25:00:00Z', 'soon', '', undefined, 0] as string[]) {
    const html = await render([item(1, 4, 4, { photos: [{ ...photo(1, 'a', 'moveIn'), createdAt }] })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('Date added is unknown')
    expect(row(html, 1)).toContain('A photo has no real date')
    expect(row(html, 1)).not.toContain('March')
  }
  expect(row(await render([item(1, 5, 2, { decision: decided('damage', { decidedAt: '2026-02-31T10:00:00Z' }) })]), 1)).toContain('Not chosen yet')
})

it('stops at a photo without a real date side, or an item without real text', async () => {
  for (const phase of [['moveIn'], 'movein', undefined] as unknown as Photo['phase'][]) {
    await expect(render([item(1, 4, 4, { photos: [photo(1, 'a', phase)] })])).rejects.toThrow('not marked as move-in or move-out')
  }
  for (const broken of [{ name: ' ' }, { room: undefined }, { moveIn: { age: null, rating: 4, note: 5 } }, { moveIn: { age: null, rating: 4, note: undefined } }] as unknown as Partial<Item>[]) {
    await expect(render([item(1, 4, 4, broken)])).rejects.toThrow('not text')
  }
})

it('ties the notes and photos under an item to its name for screen readers', async () => {
  const html = await render([1, 2].map(id => item(id, 5, 2, { decision: decided('maintenance', { reason: 'Old' }) })))
  for (const id of [1, 2]) {
    expect(row(html, id)).toContain(`<th scope="row" id="name-${id}">Thing ${id}`)
    expect(row(html, id)).toContain(`<td colspan="5" headers="name-${id}">`)
  }
})

it('keeps an unsafe item urgent when its saved decision has no label', async () => {
  const html = await render([item(1, 5, 1, { decision: decided(null, { urgency: 'routine', reason: 'Can wait' }) })])
  expect(html).toContain('Status: <strong>Draft</strong>')
  expect(action(html)).toContain('<h3>Urgent</h3>')
  expect(row(html, 1)).toContain('Urgency: urgent')
  expect(html).not.toContain('Can wait')
})

it('stays a draft when the photo check behind a decision is gone', async () => {
  for (const photos of [[], [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]]) {
    const html = await render([item(1, 5, 2, { photos, decision: decided('damage', { photoCheckId: 'gone' }) })])
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('photo check behind the saved decision is missing')
  }
})

it('still makes a draft when a photo file cannot be opened', async () => {
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]
  const html = await render([item(1, 4, 4, { photos })], false, {}, id => {
    if (id === 'b') throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return jpeg
  })
  expect(html).toContain('Status: <strong>Draft</strong>')
  expect(row(html, 1)).toContain('1 photo file is missing or damaged')
  expect(row(html, 1)).toContain('data:image/jpeg')
})

it('tells apart two items with the same name', async () => {
  const html = await render([1, 2].map(id => item(id, 5, 2, { name: 'Window', decision: decided('maintenance') })))
  for (const id of [1, 2]) {
    expect(row(html, id)).toContain(`Item ${id}.`)
    expect(action(html)).toContain(`Item ${id}, Kitchen`)
  }
})

it('marks a label as not final once a new photo check reopens it', async () => {
  const photoCheck: PhotoCheck = { id: 'new', itemId: 1, outcome: 'difference', observations: ['Chip.'], uncertainty: null, conflict: 'Chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const reopened = (photoCheckId: string) => render([item(1, 5, 2, {
    photoCheck, photos: [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')], decision: decided('maintenance', { photoCheckId }),
  })])
  const html = await reopened('old')
  expect(action(html)).toContain('Maintenance, not final. Needs another review')
  expect(row(html, 1)).toContain('Maintenance, not final. Needs another review')
  expect(html).toContain('<dt>Maintenance</dt><dd>0</dd>')
  expect(await reopened('new')).not.toContain('not final')
  expect(await reopened('new')).toContain('<dt>Maintenance</dt><dd>1</dd>')
})

it('refuses two photos with the same id', async () => {
  const twice = [photo(1, 'a', 'moveIn'), photo(1, 'a', 'moveOut')]
  await expect(render([item(1, 4, 4, { photos: twice })])).rejects.toThrow('same id')
  await expect(render([item(1, 4, 4, { photos: [photo(1, 'a', 'moveIn')] }), item(2, 4, 4, { photos: [photo(2, 'a', 'moveIn')] })])).rejects.toThrow('same id')
})

it('leaves out a photo check it cannot stand behind, says so, and stays a draft', async () => {
  const photoCheck: PhotoCheck = { id: 'x', itemId: 1, outcome: 'difference', observations: ['Chip on the rim.'], uncertainty: null, conflict: 'The note does not mention a chip.', model: 'test', photoIds: ['a', 'b'], createdAt: '' }
  const photos = [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')]
  const report = (check: Partial<PhotoCheck>, readPhoto?: (id: string) => Buffer | null, kept = photos) =>
    render([item(1, 4, 4, { photoCheck: { ...photoCheck, ...check }, photos: kept })], false, {}, readPhoto)
  const cases = {
    'belongs to another item': await report({ itemId: 2 }),
    'are missing or have changed': await report({ photoIds: ['b', 'a'] }),
  }
  const gone = [await report({}, id => id === 'b' ? null : jpeg), await report({}, undefined, photos.slice(1)), await report({ photoIds: ['a', 'replaced'] })]
  for (const [reason, html] of [...Object.entries(cases), ...gone.map(html => ['are missing or have changed', html] as const)]) {
    expect(html).not.toMatch(/Chip on the rim|does not mention a chip/)
    expect(row(html, 1)).toContain(reason)
    expect(html).toContain('Status: <strong>Draft</strong>')
  }
})

it('never prints or counts a label on an item that did not get worse', async () => {
  const decision = decided('maintenance', { urgency: 'soon', suggestion: suggested(1, 'maintenance', 'Stray words') })
  for (const stray of [item(1, 2, 5, { decision }), item(1, 4, 4, { decision }), item(1, null, 3, { decision })]) {
    const html = await render([stray])
    expect(action(html)).not.toContain('Thing 1')
    expect(html).toContain('<dt>Maintenance</dt><dd>0</dd>')
    expect(html).not.toContain('Stray words')
    expect(html).toContain('Status: <strong>Draft</strong>')
    expect(row(html, 1)).toContain('left out because nothing on this item calls for one')
  }
})

it('leaves out a photo filed under another item and says so', async () => {
  const html = row(await render([item(1, 4, 4, { photos: [photo(2, 'a', 'moveIn')] })]), 1)
  expect(html).not.toContain('<img')
  expect(html).toContain('1 photo was left out because it belongs to another item.')
})

it('leaves out a stray suggestion even when no label was chosen', async () => {
  const decision = decided(null, { suggestion: suggested(1, 'damage', 'Stray words') })
  for (const stray of [item(1, 2, 5, { decision }), item(1, 4, 4, { decision }), item(1, null, 3, { decision })]) {
    const html = await render([stray])
    expect(html).not.toMatch(/Stray words|The AI suggested/)
    expect(html).toContain('Status: <strong>Draft</strong>')
  }
})

it('leaves out a decision with values it does not know', async () => {
  const attack = '<img src=x>'
  for (const decision of [
    decided(attack as Label), decided('damage', { urgency: attack as Decision['urgency'] }),
  ]) {
    const html = await render([item(1, 5, 2, { decision })])
    expect(html).not.toContain(attack)
    expect(html).toContain('Status: <strong>Draft</strong>')
  }
})

it('reads each photo file once, so the checked photo is the printed one', async () => {
  const record = inspection([item(1, 4, 4, { photos: [photo(1, 'a', 'moveIn'), photo(1, 'b', 'moveOut')] })])
  const reads: string[] = []
  expect(await renderReport(record, id => { reads.push(id); return jpeg }, { draft: false })).not.toContain('missing or damaged')
  expect(reads).toEqual(['a', 'b'])
})

it('marks sample rows in the action list', async () => {
  const decision = decided('maintenance', { urgency: 'soon' })
  const sample = item(2, 5, 2, { decision })
  sample.moveOut.source = 'practice'
  const [real, practice] = action(await render([item(1, 5, 2, { decision }), sample])).split('Thing 2')
  expect(real).not.toContain('Sample data')
  expect(practice).toContain('Sample data')
})

it('embeds photos, tags simulated ones and names a missing side or file', async () => {
  const html = await render([
    item(1, 4, 4, { photos: [photo(1, 'a', 'moveIn', true), photo(1, 'b', 'moveOut')] }),
    item(2, 4, 4, { photos: [photo(2, 'c', 'moveOut')] }),
    item(3, 4, 4, { photos: [photo(3, 'gone', 'moveIn'), photo(3, 'd', 'moveOut')] }),
  ], false, {}, id => id === 'gone' ? null : jpeg)
  expect([...row(html, 1).matchAll(/src="data:image\/jpeg;base64,[A-Za-z0-9+/=]+"/g)]).toHaveLength(2)
  expect(row(html, 1).split('<strong class="tag">Simulated photo</strong>')).toHaveLength(2)
  expect(row(html, 1)).toContain('Source: Taken by the inspector')
  expect(row(html, 2)).toContain('No matching move-in photo.')
  expect(row(html, 3)).toContain('This photo file is missing or damaged.')
})

it('escapes user text and has no scripts or outside URLs', async () => {
  const attack = '<script>alert(1)</script><img src=x onerror="go()">'
  const nasty = item(1, 5, 2, {
    room: attack, name: attack, photos: [{ ...photo(1, 'a', 'moveIn'), source: attack }, photo(1, 'b', 'moveOut')],
    decision: decided('damage', { suggestion: { ...suggested(1, 'damage', attack), uncertainty: attack }, reason: attack }),
    photoCheck: { id: 'p', itemId: 1, outcome: 'difference', observations: [attack], uncertainty: attack, conflict: attack, model: 'test', photoIds: ['a', 'b'], createdAt: '' },
  })
  nasty.moveIn = { age: attack, rating: 5, note: attack }
  nasty.moveOut.note = attack
  const html = await render([nasty, item(2, 4, null, { moveOut: { ...item(2, 4, null).moveOut, skipReason: attack } })], true, { unit: attack })
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toMatch(/<script|<img src=x|https?:/i)
})

it('discloses made-up apartments and rows filled from sample data', async () => {
  const filled = item(1, 4, 4)
  filled.moveOut.source = 'practice'
  const html = await render([filled, item(2, 4, 4)], false, { fictional: true })
  expect(html).toContain('are made up')
  expect(html).toContain('1 of 2 move-out records uses data')
  expect(row(html, 1)).toContain('Sample data:')
  expect(row(html, 2)).not.toContain('Sample data:')
  expect(await render([item(1, 4, 4)])).not.toMatch(/made up|Sample data/)
})
