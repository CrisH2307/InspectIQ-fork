import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canLabel, hasEvidence, hasOpenConflict, needsLabel } from '../shared/compare.ts'
import type { AiFailure, Decision, Inspection, Item, MoveIn, MoveOut, Photo, PhotoCheck, Suggestion } from '../shared/types.ts'

/** A problem the manager can act on. The message is shown on screen as it is. */
export class UserError extends Error {
  status: number
  missing: string[] | undefined
  constructor(status: number, message: string, missing?: string[]) {
    super(message)
    this.status = status
    this.missing = missing
  }
}

export type ImportedItem = Pick<Item, 'id' | 'room' | 'name'> & MoveIn
export type ImportData = Omit<Inspection, 'id' | 'items'> & { items: ImportedItem[] }
/** A row of the workbook's Move-out tab. */
export type PracticeRow = Pick<Item, 'id' | 'room' | 'name'> & Pick<MoveOut, 'rating' | 'note'>
export type MoveOutEntry = Pick<MoveOut, 'status' | 'rating' | 'note' | 'skipReason'>

/** The record as it was at that moment. Photo files are not kept once replaced, only their details. */
export type Evidence = Pick<Item, 'room' | 'name' | 'moveIn' | 'moveOut' | 'photos'> & Pick<Inspection, 'moveInDate' | 'moveOutDate'>
export type AuditEntry = { itemId: number; at: string; evidence: Evidence } & (
  | { kind: 'suggestion'; data: Suggestion }
  | { kind: 'aiFailure'; data: AiFailure }
  | { kind: 'photoCheck'; data: PhotoCheck }
  | { kind: 'decision'; data: Decision }
)

/**
 * The `decidedAt` of the decision on screen, or nothing if it showed none. A change to the record or a photo removes the decision,
 * so the store refuses with 409 when there is one the person never saw.
 */
interface SeenDecision { seenDecision?: string | null }

export interface Store {
  get(): Inspection | null
  /** `replaces` is the id of the inspection the screen showed, or null if it showed none. Only that one is erased. */
  importMoveIn(data: ImportData, replaces: string | null): Inspection
  // The inspection id says which apartment the screen shows. If it was replaced since, the store refuses with 409.
  fillPractice(inspectionId: string, rows: PracticeRow[]): Inspection
  addItem(inspectionId: string, item: Omit<ImportedItem, 'id'>): Item
  /** `basedOn` is the `moveOut.updatedAt` the screen started from. A record changed since then is not overwritten. */
  recordMoveOut(id: number, entry: MoveOutEntry & { inspectionId: string; basedOn: string | null } & SeenDecision): Item
  /** `replaces` is the id of the photo the screen showed for that phase, or null. Any other current photo is kept. */
  /** With a `photoId`, sending the same photo again changes nothing and returns the stored one. */
  addPhoto(id: number, photo: Pick<Photo, 'phase' | 'source' | 'simulated'> & { photoId?: string | null; inspectionId: string; replaces: string | null } & SeenDecision, jpeg: Buffer): Photo
  readPhoto(photoId: string): Buffer | null
  removePhoto(photoId: string, seenDecision?: string | null): void
  /** `revision` is the item's when the model or the manager looked. If the item changed since, the store refuses with 409. */
  saveSuggestion(result: Suggestion | AiFailure, revision: string): void
  savePhotoCheck(check: PhotoCheck, revision: string): void
  decide(id: number, decision: Pick<Decision, 'label' | 'urgency' | 'reason' | 'photoCheckId'> & { suggestionId: string | null; revision: string }): Item
  /** Erases the inspection, its photos and its audit. Importing another workbook does the same to the old one. */
  reset(inspectionId: string): void
  /** Tries again to delete old photo files. Returns how many are still on disk, or null if the folder could not be read. */
  cleanUp(): number | null
  onChange(listener: () => void): () => void
  /** Everything the AI and the manager concluded for the current inspection, oldest first. */
  audit(): AuditEntry[]
}

const SCHEMA_VERSION = 1

// Added to version 1 without changing the rest of it. A late repeat of an upload must not bring back a photo that was removed since.
const USED_PHOTOS = 'CREATE TABLE IF NOT EXISTS used_photos (id TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items ON DELETE CASCADE)'

// `items` keeps what was imported and is never updated. Everything recorded later goes in `edits`.
const SCHEMA = `
  CREATE TABLE inspection (
    id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL, unit TEXT NOT NULL, move_in_date TEXT NOT NULL,
    move_out_date TEXT NOT NULL, fictional INTEGER NOT NULL
  );
  CREATE TABLE items (
    id INTEGER PRIMARY KEY, position INTEGER NOT NULL, room TEXT NOT NULL, name TEXT NOT NULL,
    age TEXT, rating INTEGER CHECK (rating BETWEEN 1 AND 5), note TEXT
  );
  CREATE TABLE edits (
    item_id INTEGER PRIMARY KEY REFERENCES items ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'unentered', rating INTEGER CHECK (rating BETWEEN 1 AND 5), note TEXT,
    skip_reason TEXT, practice_fields TEXT NOT NULL DEFAULT '[]', updated_at TEXT,
    suggestion TEXT, ai_failure TEXT, photo_check TEXT, decision TEXT, revision TEXT NOT NULL
  );
  CREATE TABLE photos (
    id TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items ON DELETE CASCADE, phase TEXT NOT NULL,
    source TEXT NOT NULL, simulated INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE (item_id, phase)
  );
  CREATE TABLE audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, inspection_id INTEGER NOT NULL, item_id INTEGER NOT NULL,
    kind TEXT NOT NULL, data TEXT NOT NULL, evidence TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit WHEN EXISTS (SELECT 1 FROM inspection WHERE id = OLD.inspection_id) BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  PRAGMA user_version = ${SCHEMA_VERSION};
`

interface InspectionRow { id: number; public_id: string; unit: string; move_in_date: string; move_out_date: string; fictional: number }
interface PhotoRow { id: string; item_id: number; phase: Photo['phase']; source: string; simulated: number; created_at: string }
interface ItemRow {
  id: number; room: string; name: string; age: string | null; in_rating: MoveIn['rating']; in_note: string | null
  status: MoveOut['status']; rating: MoveOut['rating']; note: string | null; skip_reason: string | null
  practice_fields: string; updated_at: string | null
  suggestion: string | null; ai_failure: string | null; photo_check: string | null; decision: string | null; revision: string
}

const parse = <T>(json: string | null) => (json === null ? null : (JSON.parse(json) as T))
const blankToNull = (value: string | null) => value?.trim() || null
/** The names this store gives its own files. Anything else in the folder is left alone. */
const photoName = (id: string) => `inspectiq-photo-${id}.jpg`
const PHOTO_FILE = /^inspectiq-photo-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jpg$/
const SQLITE_BUSY = 5
const PRACTICE_FIELDS = ['rating', 'note', 'skipReason'] as const
type PracticeField = (typeof PRACTICE_FIELDS)[number]
const now = () => new Date().toISOString()

/** Makes a new file name survive a power cut. Windows does not let Node flush a folder. */
function flushFolder(folder: string) {
  if (process.platform === 'win32') return
  const handle = openSync(folder, 'r')
  try {
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
}

export function openStore(directory: string): Store & { close(): void } {
  // Photos have their own folder, because files in it that no record names are deleted.
  const photoFolder = join(directory, 'photos')
  mkdirSync(photoFolder, { recursive: true })
  // Owner only, also for folders made earlier. Windows ignores this and uses the permissions of the parent folder.
  for (const folder of [directory, photoFolder]) chmodSync(folder, 0o700)
  const databaseFile = join(directory, 'inspection.db')
  const db = new DatabaseSync(databaseFile)
  const listeners = new Set<() => void>()
  const photoFile = (id: string) => join(photoFolder, photoName(id))

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  try {
    chmodSync(databaseFile, 0o600)
    // One running app owns the folder until it closes or crashes, so nothing else can change records or clean up photos meanwhile.
    // TRUNCATE empties the undo file after each change. This lock would otherwise leave old notes in it.
    // secure_delete overwrites deleted text in the file, so erased notes cannot be read back.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = TRUNCATE; PRAGMA secure_delete = ON; BEGIN EXCLUSIVE; COMMIT')
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (version === 0) {
      // A new database knows no photos, so cleaning up would delete the only ones left.
      if (readdirSync(photoFolder).some(name => PHOTO_FILE.test(name))) {
        throw new Error(`The saved records are missing, but their photos are still in ${photoFolder}. Nothing was deleted. Put inspection.db back, or move the photos somewhere else to start over.`)
      }
      transaction(() => db.exec(SCHEMA))
    }
    if (version !== 0 && version !== SCHEMA_VERSION) {
      throw new Error(`The saved inspection uses data version ${version}, but this app reads version ${SCHEMA_VERSION}. Update the app.`)
    }
    db.exec(USED_PHOTOS)
  } catch (error) {
    // Releases the lock, so the next start is not refused because of this one.
    db.close()
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) throw new Error('InspectIQ is already running with this data. Close the other one first.', { cause: error })
    throw error
  }

  function save<T>(work: () => T): T {
    const result = transaction(work)
    // The change is already saved, so a listener that fails must not look like a failed save.
    for (const listener of listeners) {
      try {
        listener()
      } catch (error) {
        console.error(error)
      }
    }
    return result
  }

  const inspectionRow = () => db.prepare('SELECT * FROM inspection').get() as unknown as InspectionRow | undefined

  function get(): Inspection | null {
    const head = inspectionRow()
    if (!head) return null
    const photos = db.prepare('SELECT * FROM photos ORDER BY phase').all() as unknown as PhotoRow[]
    const rows = db.prepare(`
      SELECT items.id, room, name, age, items.rating AS in_rating, items.note AS in_note, edits.*
      FROM items JOIN edits ON item_id = items.id ORDER BY position`).all() as unknown as ItemRow[]
    return {
      id: head.public_id,
      fictional: head.fictional === 1,
      unit: head.unit,
      moveInDate: head.move_in_date,
      moveOutDate: head.move_out_date,
      items: rows.map(row => ({
        id: row.id,
        room: row.room,
        name: row.name,
        moveIn: { age: row.age, rating: row.in_rating, note: row.in_note },
        moveOut: { status: row.status, rating: row.rating, note: row.note, skipReason: row.skip_reason, source: row.practice_fields === '[]' ? 'manual' : 'practice', updatedAt: row.updated_at },
        revision: row.revision,
        photos: photos.filter(p => p.item_id === row.id).map(p => ({
          id: p.id, itemId: p.item_id, phase: p.phase, source: p.source, simulated: p.simulated === 1, createdAt: p.created_at,
        })),
        suggestion: parse<Suggestion>(row.suggestion),
        aiFailure: parse<AiFailure>(row.ai_failure),
        photoCheck: parse<PhotoCheck>(row.photo_check),
        decision: parse<Decision>(row.decision),
      })),
    }
  }

  function current(): Inspection {
    const inspection = get()
    if (!inspection) throw new UserError(404, 'There is no inspection yet. Import a workbook first.')
    return inspection
  }

  function find(id: number): Item {
    const item = current().items.find(i => i.id === id)
    if (!item) throw new UserError(404, `Item ${id} is not in this inspection.`)
    return item
  }

  function requireSame(inspectionId: string) {
    if (get()?.id !== inspectionId) throw new UserError(409, 'This apartment was replaced or removed on another screen, so nothing was saved.')
  }

  function requireSeen({ decision }: Item, seen: string | null | undefined) {
    if (decision && decision.decidedAt !== seen) throw new UserError(409, 'The manager decided on this item in the meantime, so nothing was changed. Look at it again.')
  }

  function findUnchanged(id: number, revision: string): Item {
    const item = get()?.items.find(i => i.id === id)
    if (item?.revision !== revision) throw new UserError(409, 'This item changed in the meantime, so nothing was saved. Look at it again.')
    return item
  }

  /** Runs inside a transaction, so a refused item also undoes the import it came with. */
  function insertItem(item: ImportedItem, position: number) {
    // SQLite would store a larger number, but it could not be read back exactly.
    if (!Number.isSafeInteger(item.id) || item.id < 1) throw new UserError(422, `"${item.id}" cannot be used as an item number.`)
    db.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?)').run(item.id, position, item.room, item.name, item.age, item.rating, item.note)
    db.prepare('INSERT INTO edits (item_id, revision) VALUES (?, ?)').run(item.id, randomUUID())
  }

  /**
   * Clears everything that was concluded from the old record. The photo check goes too: its conflict came from that rating and note.
   * `practiceFields` are the parts that still hold the sample's own value. The record is practice data until none is left.
   */
  function writeMoveOut(id: number, entry: MoveOutEntry, practiceFields: PracticeField[]) {
    // Later than the last one even within a millisecond or after a clock change, because saves are matched on it.
    const last = Date.parse(find(id).moveOut.updatedAt ?? '') || 0
    const updatedAt = new Date(Math.max(Date.now(), last + 1)).toISOString()
    db.prepare(`UPDATE edits SET status = ?, rating = ?, note = ?, skip_reason = ?, practice_fields = ?, updated_at = ?,
      suggestion = NULL, ai_failure = NULL, photo_check = NULL, decision = NULL, revision = ? WHERE item_id = ?`)
      .run(entry.status, entry.rating, entry.note, entry.skipReason, JSON.stringify(practiceFields), updatedAt, randomUUID(), id)
  }

  function log(itemId: number, kind: AuditEntry['kind'], data: AuditEntry['data']) {
    const { moveInDate, moveOutDate } = current()
    const { room, name, moveIn, moveOut, photos } = find(itemId)
    const evidence: Evidence = { moveInDate, moveOutDate, room, name, moveIn, moveOut, photos }
    db.prepare('INSERT INTO audit (inspection_id, item_id, kind, data, evidence, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(inspectionRow()!.id, itemId, kind, JSON.stringify(data), JSON.stringify(evidence), now())
  }

  const clear = () => db.exec('DELETE FROM items; DELETE FROM inspection; DELETE FROM audit')

  /**
   * Deletes every photo file the database does not know. It runs after a change is saved and at each start,
   * so a file that was locked goes next time, and a failed delete never looks like a failed save.
   */
  function sweepPhotos(): number | null {
    try {
      const known = new Set((db.prepare('SELECT id FROM photos').all() as unknown as PhotoRow[]).map(p => photoName(p.id)))
      let left = 0
      for (const name of readdirSync(photoFolder)) {
        if (!PHOTO_FILE.test(name) || known.has(name)) continue
        try {
          rmSync(join(photoFolder, name), { force: true })
        } catch (error) {
          left++
          console.error('Could not delete an old photo file. It will be tried again.', error)
        }
      }
      return left
    } catch (error) {
      console.error('Could not look for old photo files. It will be tried again.', error)
      return null
    }
  }
  sweepPhotos()

  const clearPhotoWork = (itemId: number) =>
    db.prepare('UPDATE edits SET photo_check = NULL, decision = NULL, revision = ? WHERE item_id = ?').run(randomUUID(), itemId)

  return {
    get,

    importMoveIn({ unit, moveInDate, moveOutDate, fictional, items }, replaces) {
      if ((get()?.id ?? null) !== replaces) throw new UserError(409, 'Another apartment was loaded on another screen, so this one was not. Look at it first.')
      save(() => {
        clear()
        db.prepare('INSERT INTO inspection (public_id, unit, move_in_date, move_out_date, fictional) VALUES (?, ?, ?, ?, ?)')
          .run(randomUUID(), unit, moveInDate, moveOutDate, fictional ? 1 : 0)
        items.forEach(insertItem)
        // The old inspection is gone for good after this, so prove the new one can be read first.
        current()
      })
      sweepPhotos()
      return current()
    },

    fillPractice(inspectionId, rows) {
      requireSame(inspectionId)
      const byId = new Map(rows.map(row => [row.id, row]))
      if (!current().items.some(i => byId.has(i.id) && i.moveOut.status === 'unentered')) return current()
      save(() => {
        for (const item of current().items) {
          const row = byId.get(item.id)
          if (!row || item.moveOut.status !== 'unentered') continue
          // Someone already started on this item, and filling it would erase their photo check or decision.
          if (item.photoCheck || item.decision || item.photos.some(p => p.phase === 'moveOut')) continue
          // Another workbook can reuse an id for a different thing. Never give that item the sample's result.
          if (row.room !== item.room || row.name !== item.name) continue
          const note = blankToNull(row.note)
          const entry: MoveOutEntry = row.rating === null
            ? { status: 'skipped', rating: null, note: null, skipReason: note ?? 'No rating in the practice data' }
            : { status: 'inspected', rating: row.rating, note, skipReason: null }
          writeMoveOut(item.id, entry, PRACTICE_FIELDS.filter(field => entry[field] !== null))
        }
      })
      return current()
    },

    addItem(inspectionId, item) {
      requireSame(inspectionId)
      const id = save(() => {
        const { items } = current()
        const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
        // Also what keeps a repeat of a request whose answer was lost from listing one thing twice.
        if (items.some(i => same(i.room, item.room) && same(i.name, item.name))) throw new UserError(409, `${item.room} already has "${item.name}". Open it from the walkthrough, or give this one another name.`)
        const next = Math.max(0, ...items.map(i => i.id)) + 1
        insertItem({ ...item, id: next }, items.length)
        return next
      })
      return find(id)
    },

    recordMoveOut(id, { inspectionId, basedOn, seenDecision, ...input }) {
      requireSame(inspectionId)
      const entry = { ...input, note: blankToNull(input.note), skipReason: blankToNull(input.skipReason) }
      if (entry.status === 'inspected') {
        if (entry.rating === null) throw new UserError(422, 'Choose a rating from 1 to 5, or mark the item as skipped.')
        if (entry.skipReason) throw new UserError(422, 'An inspected item has no skip reason. Put the text in the note.')
      } else if (entry.status === 'skipped') {
        if (!entry.skipReason) throw new UserError(422, 'Say why this item was skipped.')
        if (entry.rating !== null) throw new UserError(422, 'A skipped item has no rating. Clear the rating or mark the item as inspected.')
      } else throw new UserError(422, 'Mark the item as inspected or skipped.')

      const { moveOut } = find(id)
      const same = moveOut.status === entry.status && moveOut.rating === entry.rating && moveOut.note === entry.note && moveOut.skipReason === entry.skipReason
      if (same) return find(id)
      if (moveOut.updatedAt !== basedOn) throw new UserError(409, 'Another device changed this item first, so nothing was saved. Look at it again.')
      requireSeen(find(id), seenDecision)
      const { practice_fields } = db.prepare('SELECT practice_fields FROM edits WHERE item_id = ?').get(id) as { practice_fields: string }
      const kept = (JSON.parse(practice_fields) as PracticeField[]).filter(field => entry[field] === moveOut[field])
      save(() => writeMoveOut(id, entry, kept))
      return find(id)
    },

    addPhoto(id, { photoId, inspectionId, replaces, seenDecision, phase, source, simulated }, jpeg) {
      requireSame(inspectionId)
      const stored = photoId && current().items.flatMap(i => i.photos).find(p => p.id === photoId)
      if (stored) {
        if (stored.itemId === id && stored.phase === phase) return stored
        throw new UserError(409, 'This photo was already added somewhere else.')
      }
      if (photoId && db.prepare('SELECT 1 FROM used_photos WHERE id = ?').get(photoId)) {
        throw new UserError(409, 'This photo was added before, and has been replaced or removed since.')
      }
      if ((find(id).photos.find(p => p.phase === phase)?.id ?? null) !== replaces) {
        throw new UserError(409, 'Another device changed this photo first, so yours was not added. Look at the current one, then choose again.')
      }
      requireSeen(find(id), seenDecision)
      const photo: Photo = { id: photoId ?? randomUUID(), itemId: id, phase, source, simulated, createdAt: now() }
      try {
        // File first, so a saved photo always has its file.
        // Flushed to the disk, because a power cut must not leave a saved photo without its picture.
        writeFileSync(photoFile(photo.id), jpeg, { mode: 0o600, flush: true })
        flushFolder(photoFolder)
        save(() => {
          db.prepare('DELETE FROM photos WHERE item_id = ? AND phase = ?').run(id, phase)
          db.prepare('INSERT INTO photos VALUES (?, ?, ?, ?, ?, ?)').run(photo.id, id, phase, source, simulated ? 1 : 0, photo.createdAt)
          db.prepare('INSERT INTO used_photos VALUES (?, ?)').run(photo.id, id)
          clearPhotoWork(id)
        })
      } finally {
        sweepPhotos()
      }
      return photo
    },

    readPhoto(photoId) {
      if (!db.prepare('SELECT 1 FROM photos WHERE id = ?').get(photoId)) return null
      try {
        return readFileSync(photoFile(photoId))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },

    removePhoto(photoId, seenDecision) {
      const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(photoId) as unknown as PhotoRow | undefined
      if (!photo) throw new UserError(404, 'That photo was already removed.')
      requireSeen(find(photo.item_id), seenDecision)
      save(() => {
        db.prepare('DELETE FROM photos WHERE id = ?').run(photoId)
        clearPhotoWork(photo.item_id)
      })
      sweepPhotos()
    },

    saveSuggestion(result, revision) {
      const item = findUnchanged(result.itemId, revision)
      if (!needsLabel(item)) throw new UserError(409, 'Only an item whose rating dropped gets a label.')
      const worked = 'label' in result
      if (worked && !hasEvidence(item, result.evidence)) throw new UserError(422, 'The AI cited evidence this item does not have, so its label was dropped. Try again or choose a label.')
      const json = JSON.stringify(result)
      save(() => {
        db.prepare('UPDATE edits SET suggestion = ?, ai_failure = ? WHERE item_id = ?').run(worked ? json : null, worked ? null : json, result.itemId)
        log(result.itemId, worked ? 'suggestion' : 'aiFailure', result)
      })
    },

    savePhotoCheck(check, revision) {
      const item = findUnchanged(check.itemId, revision)
      // Another run can miss what this one saw, so it must not take the warning away.
      if (hasOpenConflict(item)) throw new UserError(409, 'The last photo check found something to look at. Decide on that first, then compare again.')
      const { photos } = item
      const pair = (['moveIn', 'moveOut'] as const).map(phase => photos.find(p => p.phase === phase)?.id)
      if (check.photoIds.length !== 2 || !pair.every((id, i) => id && id === check.photoIds[i])) throw new UserError(409, 'The photo check is not about the photos on this item. Run it again.')
      save(() => {
        db.prepare('UPDATE edits SET photo_check = ? WHERE item_id = ?').run(JSON.stringify(check), check.itemId)
        log(check.itemId, 'photoCheck', check)
      })
    },

    decide(id, { label, urgency, reason, suggestionId, photoCheckId, revision }) {
      const item = findUnchanged(id, revision)
      if ((item.suggestion?.id ?? null) !== suggestionId) {
        throw new UserError(409, 'The AI suggestion changed since this was opened. Look at it again, then decide.')
      }
      if (photoCheckId !== null && photoCheckId !== item.photoCheck?.id) {
        throw new UserError(409, 'The photo check changed since this was opened. Look at it again, then decide.')
      }
      if (needsLabel(item) && !label) throw new UserError(422, 'This item got worse. Choose normal wear, damage or maintenance.')
      if (label && !canLabel(item)) throw new UserError(422, 'Nothing was flagged on this item, so there is nothing to label.')
      const decision: Decision = {
        label, urgency, reason: blankToNull(reason), suggestion: item.suggestion, photoCheckId,
        // Later than the last one even within a millisecond, because changes are matched on it.
        decidedAt: new Date(Math.max(Date.now(), (Date.parse(item.decision?.decidedAt ?? '') || 0) + 1)).toISOString(),
      }
      save(() => {
        db.prepare('UPDATE edits SET decision = ?, revision = ? WHERE item_id = ?').run(JSON.stringify(decision), randomUUID(), id)
        log(id, 'decision', decision)
      })
      return find(id)
    },

    reset(inspectionId) {
      requireSame(inspectionId)
      save(clear)
      sweepPhotos()
    },

    cleanUp: sweepPhotos,

    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    audit() {
      const rows = db.prepare('SELECT item_id, kind, data, evidence, at FROM audit WHERE inspection_id = ? ORDER BY seq').all(inspectionRow()?.id ?? 0)
      return rows.map(r => ({ itemId: r.item_id, kind: r.kind, data: JSON.parse(r.data as string), evidence: JSON.parse(r.evidence as string), at: r.at }) as AuditEntry)
    },

    close: () => db.close(),
  }
}
