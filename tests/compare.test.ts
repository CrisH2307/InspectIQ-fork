import { readFileSync } from 'node:fs'
import readXlsx from 'read-excel-file/node'
import { describe, expect, it } from 'vitest'
import { compare, effectiveUrgency, hasNewNoteAtSameRating, canLabel, needsLabel, reviewReasons, summarise } from '../shared/compare.ts'
import type { Item, Rating } from '../shared/types.ts'

function item(from: Rating | null, to: Rating | null, inNote: string | null = null, outNote: string | null = null): Item {
  return {
    id: 1, room: 'Room', name: 'Thing',
    moveIn: { age: null, rating: from, note: inNote },
    moveOut: { status: to === null ? 'skipped' : 'inspected', rating: to, note: outNote, skipReason: to === null ? 'Blocked' : null, source: 'manual', updatedAt: null },
    revision: 'r', photos: [], suggestion: null, aiFailure: null, photoCheck: null, decision: null,
  }
}

async function workbookItems(): Promise<Item[]> {
  const sheets = await readXlsx(readFileSync('data/sample-data.xlsx'))
  const rows = (name: string) => sheets.find(s => s.sheet === name)!.data.slice(1)
  const after = new Map(rows('Move-out').map(r => [r[0], r]))
  return rows('Move-in').map(r => {
    const out = after.get(r[0])!
    return { ...item(r[4] as Rating | null, out[3] as Rating | null, r[5] as string | null, out[4] as string | null), id: r[0] as number }
  })
}

describe('the supplied workbook', () => {
  it('has 18 declines, 5 equal, 1 improvement and 2 that cannot be compared', async () => {
    expect(summarise(await workbookItems())).toEqual({ pending: 0, worse: 18, same: 5, better: 1, incomparable: 2 })
  })

  it('flags only the sink among the unchanged ratings', async () => {
    const flagged = (await workbookItems()).filter(hasNewNoteAtSameRating)
    expect(flagged.map(i => i.id)).toEqual([16])
  })
})

describe('compare', () => {
  it('names the side that is missing and never guesses a rating', () => {
    expect(compare(item(null, 3, 'Not checked'))).toEqual({ kind: 'incomparable', missing: 'moveIn', why: 'No move-in rating: Not checked' })
    expect(compare(item(4, null))).toMatchObject({ kind: 'incomparable', missing: 'moveOut' })
    expect(compare(item(null, null))).toMatchObject({ missing: 'both' })
  })

  it('keeps an item pending until someone records it', () => {
    const untouched = item(4, null)
    untouched.moveOut.status = 'unentered'
    expect(compare(untouched)).toEqual({ kind: 'pending' })
  })

  it('does not ask for a label when an item improved', () => {
    expect(needsLabel(item(2, 5))).toBe(false)
    expect(reviewReasons(item(2, 5))).toEqual([])
  })
})

describe('notes at an unchanged rating', () => {
  const flagged = (before: string | null, after: string | null) => hasNewNoteAtSameRating(item(4, 4, before, after))

  it('does not flag a repeat of what was written at move-in', () => {
    expect(flagged('Older, light scratches', 'Light scratches')).toBe(false)
    expect(flagged('Clean and working', null)).toBe(false)
  })

  it('flags part of a negated list', () => {
    expect(flagged('No dents, cracks, or chips', 'Cracks')).toBe(true)
    expect(flagged("Isn't stained, scratched", 'Scratched')).toBe(true)
    expect(flagged('Free of marks, chips', 'Chips')).toBe(true)
    expect(flagged('No dents, cracks, or chips', 'No dents,  cracks, or chips.')).toBe(false)
  })

  it('flags a repair that no longer holds', () => {
    expect(flagged('Leak under sink, repaired', 'Leak under sink')).toBe(true)
  })

  it('flags a changed symbol or number', () => {
    expect(flagged('Smoke alarm ✓', 'Smoke alarm ✗')).toBe(true)
    expect(flagged('Crack <1 mm', 'Crack >1 mm')).toBe(true)
    expect(flagged('2 marks', '3 marks')).toBe(true)
  })

  it('flags a dropped negation, a reordered meaning and a note in another language', () => {
    expect(flagged('No leaks', 'Leaks')).toBe(true)
    expect(flagged('Working, not loose', 'Loose, not working')).toBe(true)
    expect(flagged(null, '水槽有裂缝')).toBe(true)
    expect(flagged('Évier propre', 'Évier fêlé')).toBe(true)
  })
})

describe('review reasons', () => {
  const decided = (label: 'damage' | null) => ({ label, urgency: null, reason: null, suggestion: null, photoCheckId: null, decidedAt: '' })

  it('keeps a decline open until a label is chosen', () => {
    expect(reviewReasons({ ...item(5, 2), decision: decided(null) })).toHaveLength(1)
    expect(reviewReasons({ ...item(5, 2), decision: decided('damage') })).toEqual([])
  })

  it('asks for a look when an item cannot be compared but its move-out note says something', () => {
    const walls = item(null, 3, 'Not checked, boxes in the way', 'Three dents and a long scratch')
    expect(reviewReasons(walls)).toEqual(['No move-in rating to compare with. Check what the move-out note describes.'])
    expect(needsLabel(walls)).toBe(false)
    expect(reviewReasons({ ...walls, decision: decided(null) })).toEqual([])
  })

  it('allows a label on a decline or a flagged item, and on nothing else', () => {
    const chipped = item(4, 4, null, 'New chip')
    expect(canLabel(item(5, 2))).toBe(true)
    expect(canLabel(chipped)).toBe(true)
    expect(canLabel({ ...chipped, decision: decided(null) })).toBe(true)
    expect(canLabel(item(null, 3, 'Not checked', 'Three dents'))).toBe(true)
    expect(canLabel(item(3, 3, 'Light scratches', 'Light scratches'))).toBe(false)
    expect(canLabel(item(4, null, null, 'Locked'))).toBe(false)
    expect(canLabel(item(2, 5, null, 'Replaced'))).toBe(false)
  })

  it('keeps a label chosen for a photo conflict after a later check sees nothing', () => {
    const photoCheck = { id: 'new', itemId: 1, outcome: 'no difference' as const, observations: [], uncertainty: null, conflict: null, model: 'test', photoIds: ['a', 'b'] as [string, string], createdAt: '' }
    expect(canLabel({ ...item(4, 4), photoCheck, decision: { ...decided('damage'), photoCheckId: 'old' } })).toBe(true)
    expect(canLabel({ ...item(4, 4), photoCheck })).toBe(false)
  })

  it('stays quiet when an item was skipped or has no note', () => {
    expect(reviewReasons(item(4, null, 'Small crack by the door', 'Covered in snow, not checked'))).toEqual([])
    expect(reviewReasons(item(null, 3, 'Not checked'))).toEqual([])
  })

  it('lets the manager confirm a flagged item that did not get worse', () => {
    const sink = item(4, 4, null, 'New chip')
    expect(reviewReasons(sink)).toHaveLength(1)
    expect(reviewReasons({ ...sink, decision: decided(null) })).toEqual([])
  })
})

describe('photo conflicts', () => {
  const check = (id: string) => ({ id, itemId: 1, outcome: 'difference' as const, observations: ['Chip on rim'], uncertainty: null, conflict: 'The photos show a chip that the note does not mention.', model: 'test', photoIds: ['a', 'b'] as [string, string], createdAt: '' })
  const decision = { label: 'damage' as const, urgency: null, reason: null, suggestion: null, photoCheckId: 'seen', decidedAt: '' }

  it('are settled by a decision made with the check on screen', () => {
    expect(reviewReasons({ ...item(5, 2), decision, photoCheck: check('seen') })).toEqual([])
  })

  it('reopen an item when a different check arrives', () => {
    expect(reviewReasons({ ...item(5, 2), decision, photoCheck: check('newer') })).toHaveLength(1)
  })
})

describe('urgency', () => {
  const suggestion = { id: 's', itemId: 1, label: 'damage' as const, reason: '', evidence: [], urgency: 'routine' as const, urgencyReason: '', uncertainty: null, model: 'test', createdAt: '' }

  it('treats a rating of 1 as urgent even when the AI says routine', () => {
    expect(effectiveUrgency({ ...item(5, 1), suggestion })).toBe('urgent')
    expect(effectiveUrgency({ ...item(5, 2), suggestion })).toBe('routine')
  })

  it('lets the manager overrule both', () => {
    const decision = { label: 'damage' as const, urgency: 'soon' as const, reason: null, suggestion: null, photoCheckId: null, decidedAt: '' }
    expect(effectiveUrgency({ ...item(5, 1), suggestion, decision })).toBe('soon')
  })
})
