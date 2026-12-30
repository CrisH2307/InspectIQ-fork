import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import express, { Router } from 'express'
import type { NextFunction, Request, Response } from 'express'
import sharp from 'sharp'
import { compare, hasOpenConflict, needsLabel, reviewReasons } from '../shared/compare.ts'
import { LABELS, URGENCIES } from '../shared/types.ts'
import type { Inspection, Item, Phase, Rating } from '../shared/types.ts'
import { readMoveIn, readPractice, SAMPLE, SAMPLE_DETAILS } from './import.ts'
import { UserError } from './store.ts'
import type { Store } from './store.ts'
import { MAX_WORKBOOK_KB } from './workbook.ts'

export interface Services {
  store: Store
  ai: Pick<typeof import('./ai/index.ts'), 'suggestLabel' | 'checkPhotos' | 'aiStatus'>
  report: typeof import('./report.ts').renderReport
}

const PHASES: readonly Phase[] = ['moveIn', 'moveOut']
const STATUSES = ['unentered', 'inspected', 'skipped'] as const
const HEARTBEAT_MS = 25_000
/** A small file can unpack to an enormous picture. Phone cameras stay well under this. */
const MAX_PIXELS = 100_000_000

const invalid = (message: string) => new UserError(422, message)

/** An optional text field. Blank counts as not given. */
function text(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > 2000) throw invalid(`The ${name} must be text of up to 2,000 characters.`)
  return value.trim() || null
}

function required(value: unknown, name: string): string {
  const result = text(value, name)
  if (!result) throw invalid(`Enter the ${name}.`)
  return result
}

function rating(value: unknown): Rating | null {
  if (value === undefined || value === null) return null
  if (![1, 2, 3, 4, 5].includes(value as number)) throw invalid('A rating must be a whole number from 1 to 5.')
  return value as Rating
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (!allowed.includes(value as T)) throw invalid(`The ${name} must be one of: ${allowed.join(', ')}.`)
  return value as T
}

function flag(value: unknown, name: string): boolean {
  if (value === 'false' || value === '0') return false
  if (value === 'true' || value === '1') return true
  throw invalid(`${name} must be true or false.`)
}

function body(req: Request): Record<string, unknown> {
  if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) throw new UserError(400, 'The request must be a JSON object.')
  return req.body
}

function file(req: Request, what: string): Buffer {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new UserError(400, `Choose ${what} to upload.`)
  return req.body
}

/** There is no sign-in, so another website open in the same browser must not be able to use this server. */
function sameOrigin(req: Request, _res: Response, next: NextFunction) {
  const host = req.headers.host ?? ''
  const name = URL.parse(`http://${host}`)?.hostname.replace(/^\[|\]$/g, '') ?? ''
  // A website can point its own domain at this computer, which makes Origin and Host agree. Accept only localhost and plain addresses.
  if (name !== 'localhost' && !isIP(name)) throw new UserError(403, 'Open the app by its address, for example http://localhost.')
  const { origin } = req.headers
  if (!['GET', 'HEAD'].includes(req.method) && origin !== undefined && URL.parse(origin)?.host !== URL.parse(`http://${host}`)?.host) {
    throw new UserError(403, 'This change came from another website and was refused.')
  }
  next()
}

/** Upright JPEG of at most 1600 px. Sharp leaves out all metadata, including location, unless told to keep it. */
async function toJpeg(input: Buffer): Promise<Buffer> {
  try {
    const image = sharp(input, { failOn: 'error', limitInputPixels: MAX_PIXELS })
    const { format } = await image.metadata()
    if (['jpeg', 'png', 'webp', 'heif'].includes(format)) {
      return await image.autoOrient().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: 'white' }).jpeg({ quality: 82 }).toBuffer()
    }
  } catch { /* Unreadable. Explained below. */ }
  if (/^ftyp(?:he|mif|msf)/.test(input.toString('latin1', 4, 12))) {
    throw new UserError(415, 'This computer cannot read HEIC photos. Save the photo as JPEG and try again.')
  }
  throw new UserError(415, 'This photo could not be read. Use a JPEG, PNG or WebP file.')
}

function unfinished(items: Item[]): string[] {
  return items.flatMap(item => {
    const reasons = [...(compare(item).kind === 'pending' ? ['Not recorded yet.'] : []), ...reviewReasons(item)]
    return reasons.length ? [`${item.room}, ${item.name}: ${reasons.join(' ')}`] : []
  })
}

/** It becomes part of a file name, so nothing but a plain UUID will do. */
function uuid(value: unknown): string {
  // Only a page that was open since before an update leaves it out. Without it, a repeat could bring back a removed photo.
  if (value === undefined) throw new UserError(422, 'This page is older than the app. Load it again, then add the photo again.')
  if (typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) return value
  throw new UserError(422, 'The photo id is not valid.')
}

/** Every route the app serves. docs/contract.md describes the full set. */
export function createApi({ store, ai, report }: Services) {
  const api = Router()
  api.use(sameOrigin)
  // Erasing an inspection must not leave its notes or photos in a browser's cache.
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  api.use(express.json())
  const workbook = express.raw({ type: () => true, limit: `${MAX_WORKBOOK_KB}kb` })
  const image = express.raw({ type: () => true, limit: '15mb' })

  function inspection(): Inspection {
    const found = store.get()
    if (!found) throw new UserError(404, 'There is no inspection yet. Import a workbook first.')
    return found
  }

  function locate(req: Request) {
    const current = inspection()
    const item = current.items.find(i => String(i.id) === req.params.id)
    if (!item) throw new UserError(404, 'That item is not in this inspection.')
    return { current, item }
  }

  /** Runs a model and saves its result only if the item is still the one the model saw. Null when the browser went away. */
  async function runModel<T>(req: Request, res: Response, run: (item: Item, current: Inspection, signal: AbortSignal) => Promise<T>, save: (result: T, revision: string) => void) {
    const { current, item } = locate(req)
    // The apartment may have been replaced before this arrived, and another one can use the same item number.
    if (item.revision !== required(body(req).revision, 'item revision')) throw new UserError(409, 'This item changed in the meantime, so the AI was not asked. Look at it again.')
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    let result: T
    try {
      result = await run(item, current, abort.signal)
    } catch (error) {
      if (abort.signal.aborted || error instanceof UserError) throw error
      console.error(error)
      throw new UserError(502, `The AI step failed. ${error instanceof Error ? error.message : ''}`.trim())
    }
    if (abort.signal.aborted) return
    save(result, item.revision)
    res.json(locate(req).item)
  }

  api.get('/health', (_req, res) => {
    res.json({ ok: true })
  })

  api.get('/inspection', (_req, res) => {
    res.json(store.get())
  })

  api.get('/events', (_req, res) => {
    res.set({ 'Content-Type': 'text/event-stream' })
    res.write('retry: 2000\n\n')
    const stop = store.onChange(() => res.write('event: change\ndata: change\n\n'))
    // Keeps phones and routers from closing a quiet connection.
    const heartbeat = setInterval(() => res.write(': still here\n\n'), HEARTBEAT_MS)
    res.on('close', () => {
      stop()
      clearInterval(heartbeat)
    })
  })

  api.post('/import', workbook, async (req, res) => {
    const { unit, moveInDate, moveOutDate, fictional, inspectionId } = req.query
    res.json(store.importMoveIn(await readMoveIn(file(req, 'an .xlsx workbook'), {
      unit: text(unit, 'unit') ?? '', moveInDate: text(moveInDate, 'move-in date') ?? '', moveOutDate: text(moveOutDate, 'move-out date') ?? '',
      fictional: text(fictional, 'answer') ?? '',
    }), text(inspectionId, 'inspection id')))
  })

  api.post('/import/sample', async (req, res) => {
    res.json(store.importMoveIn(await readMoveIn(await readFile(SAMPLE), SAMPLE_DETAILS), text(body(req).inspectionId, 'inspection id')))
  })

  api.post('/practice', async (req, res) => {
    const { exceptRooms, inspectionId } = body(req)
    const id = required(inspectionId, 'inspection id')
    if (!Array.isArray(exceptRooms) || !exceptRooms.every(room => typeof room === 'string')) throw invalid('exceptRooms must be a list of room names.')
    const rows = await readPractice(await readFile(SAMPLE))
    res.json(store.fillPractice(id, rows.filter(row => !exceptRooms.includes(row.room))))
  })

  api.post('/items', (req, res) => {
    const input = body(req)
    res.status(201).json(store.addItem(required(input.inspectionId, 'inspection id'), {
      room: required(input.room, 'room'), name: required(input.name, 'item name'), age: text(input.age, 'age'), rating: rating(input.rating), note: text(input.note, 'note'),
    }))
  })

  api.put('/items/:id/move-out', (req, res) => {
    const { item } = locate(req)
    const input = body(req)
    res.json(store.recordMoveOut(item.id, {
      inspectionId: required(input.inspectionId, 'inspection id'), basedOn: text(input.basedOn, 'time of the last change'),
      status: oneOf(input.status, STATUSES, 'status'), rating: rating(input.rating), note: text(input.note, 'note'), skipReason: text(input.skipReason, 'skip reason'),
      seenDecision: text(input.seenDecision, 'decision on screen'),
    }))
  })

  api.post('/items/:id/photos', image, async (req, res) => {
    const { item } = locate(req)
    const photo = {
      inspectionId: required(req.query.inspectionId, 'inspection id'), replaces: text(req.query.replaces, 'photo id'), phase: oneOf(req.query.phase, PHASES, 'phase'), source: required(req.query.source, 'photo source'), simulated: flag(req.query.simulated, 'simulated'),
      seenDecision: text(req.query.seenDecision, 'decision on screen'), photoId: uuid(req.query.photoId),
    }
    res.status(201).json(store.addPhoto(item.id, photo, await toJpeg(file(req, 'a photo'))))
  })

  api.get('/photos/:photoId', (req, res) => {
    const jpeg = store.readPhoto(req.params.photoId)
    if (!jpeg) throw new UserError(404, 'That photo is no longer here.')
    res.type('jpeg').send(jpeg)
  })

  api.delete('/photos/:photoId', (req, res) => {
    store.removePhoto(req.params.photoId, text(req.query.seenDecision, 'decision on screen'))
    res.status(204).end()
  })

  api.get('/ai/status', async (_req, res) => {
    res.json(await ai.aiStatus())
  })

  api.post('/items/:id/suggest', (req, res) => runModel(req, res, (item, current, signal) => {
    if (!needsLabel(item)) throw new UserError(409, 'Only an item whose rating dropped gets a label.')
    return ai.suggestLabel(item, { from: current.moveInDate, to: current.moveOutDate }, signal)
  }, store.saveSuggestion))

  api.post('/items/:id/photo-check', (req, res) => runModel(req, res, (item, _current, signal) => {
    const [before, after] = PHASES.map(phase => {
      const photo = item.photos.find(p => p.phase === phase)
      return photo ? store.readPhoto(photo.id) : null
    })
    if (!before || !after) throw new UserError(409, 'Add a move-in photo and a move-out photo first.')
    if (hasOpenConflict(item)) throw new UserError(409, 'The last photo check found something to look at. Decide on that first, then compare again.')
    return ai.checkPhotos(item, before, after, signal)
  }, store.savePhotoCheck))

  api.put('/items/:id/decision', (req, res) => {
    const { item } = locate(req)
    const input = body(req)
    res.json(store.decide(item.id, {
      label: input.label == null ? null : oneOf(input.label, LABELS, 'label'),
      urgency: input.urgency == null ? null : oneOf(input.urgency, URGENCIES, 'urgency'),
      reason: text(input.reason, 'reason'),
      suggestionId: text(input.suggestionId, 'suggestion id'),
      revision: required(input.revision, 'item revision'),
      photoCheckId: text(input.photoCheckId, 'photo check id'),
    }))
  })

  api.get('/report', async (req, res) => {
    const current = inspection()
    const draft = req.query.draft === '1'
    const open = draft ? [] : unfinished(current.items)
    if (open.length) throw new UserError(409, `The report is not final yet. ${open.join(' ')}`)
    let changed = false
    const stop = store.onChange(() => { changed = true })
    try {
      const page = await report(current, store.readPhoto, { draft })
      if (changed && !draft) throw new UserError(409, 'Something changed while the report was being made. Open it again.')
      res.type('html').send(page)
    } finally {
      stop()
    }
  })

  api.post('/reset', (req, res) => {
    store.reset(required(body(req).inspectionId, 'inspection id'))
    res.status(204).end()
  })

  api.post('/cleanup', (_req, res) => {
    res.json({ photosLeft: store.cleanUp() })
  })

  api.use(() => {
    throw new UserError(404, 'There is nothing at this address.')
  })

  // Express recognises an error handler by its four parameters.
  api.use((error: Error & { status?: number; type?: string }, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error)
    if (res.destroyed) return
    if (error instanceof UserError) return void res.status(error.status).json({ error: error.message, missing: error.missing })
    if (error.type === 'entity.too.large') {
      const limit = req.path.endsWith('/photos') ? 'Photos can be up to 15 MB.' : req.path === '/import' ? `Workbooks can be up to ${MAX_WORKBOOK_KB} KB.` : ''
      return void res.status(413).json({ error: `That is too large. ${limit}`.trim() })
    }
    if (error.status && error.status < 500) return void res.status(error.status).json({ error: 'The request could not be read.' })
    console.error(error)
    res.status(500).json({ error: 'Something went wrong and the change may not be saved. Reload and try again.' })
  })

  return api
}
