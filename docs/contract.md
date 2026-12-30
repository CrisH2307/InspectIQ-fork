# Interface contract

One server holds one inspection. The phone and the desktop are both browsers talking to it, so a save on
one appears on the other. `shared/types.ts` is the data model and `shared/compare.ts` is the only place
ratings are compared.

## Modules

| Path | Responsibility |
|---|---|
| `server/store.ts` | SQLite persistence (`node:sqlite`, file in `var/`), photo files, change notifications. One running app owns the folder at a time |
| `server/workbook.ts` | Opens one tab in a separate thread, one at a time, with limits on size, memory and time |
| `server/zip.ts` | Unpacks an `.xlsx` up to a fixed size |
| `server/import.ts` | Reads the workbook into items. Match by item ID, never by row order |
| `server/api.ts` | The routes below. Validates input and calls the other modules |
| `server/ai/` | Label suggestions and photo checks through a local Ollama model |
| `server/report.ts` | `renderReport(inspection, photos, options)` returns one self-contained HTML string |
| `src/` | Field entry, desktop review and the maintenance list |
| `tests/` | Unit tests. `tests/e2e/` opens and prints the report. It needs Google Chrome, so it has its own command, `npm run test:browser` |

### Functions other modules rely on

```ts
// server/store.ts
export interface Store {
  get(): Inspection | null
  importMoveIn(data: { unit; moveInDate; moveOutDate; fictional; items }, replaces: string | null): Inspection
  fillPractice(inspectionId: string, rows: PracticeRow[]): Inspection
  addItem(inspectionId: string, item: { room; name; age; rating; note }): Item
  recordMoveOut(id: number, entry: { status; rating; note; skipReason; inspectionId; basedOn; seenDecision? }): Item
  addPhoto(id: number, photo: { phase; source; simulated; inspectionId; replaces; seenDecision? }, jpeg: Buffer): Photo
  readPhoto(photoId: string): Buffer | null
  removePhoto(photoId: string, seenDecision?: string | null): void
  saveSuggestion(result: Suggestion | AiFailure, revision: string): void
  savePhotoCheck(check: PhotoCheck, revision: string): void
  decide(id: number, decision: { label; urgency; reason; suggestionId; photoCheckId; revision }): Item
  reset(inspectionId: string): void
  cleanUp(): number | null
  onChange(listener: () => void): () => void
  audit(): AuditEntry[]
}
export function openStore(directory: string): Store

// server/ai/index.ts
export function suggestLabel(item: Item, tenancy: { from: string; to: string }, signal?: AbortSignal): Promise<Suggestion | AiFailure>
export function checkPhotos(item: Item, before: Buffer, after: Buffer, signal?: AbortSignal): Promise<PhotoCheck>
export function aiStatus(): Promise<{ ready: boolean; model: string; problem: string | null }>

// server/report.ts
export function renderReport(inspection: Inspection, readPhoto: (id: string) => Buffer | null, options: { draft: boolean }): Promise<string>
```

## Routes

Errors are `{ "error": "sentence a manager can act on" }` with a 4xx or 5xx status.

| Route | Body | Returns |
|---|---|---|
| `GET /api/inspection` | | `Inspection` or `null` |
| `GET /api/events` | | Server-sent events. Sends `change` after every save |
| `POST /api/import?unit=&moveInDate=&moveOutDate=&fictional=&inspectionId=` | raw `.xlsx` | `Inspection`. See Import below |
| `POST /api/import/sample` | `{ inspectionId }` | The same, from `data/sample-data.xlsx` |
| `POST /api/practice` | `{ exceptRooms: string[], inspectionId }` | `Inspection`. Fills items from the sample Move-out tab and marks them `practice`. Leaves out any item with a move-out record, move-out photo, photo check or decision |
| `POST /api/items` | `{ room, name, age, rating, note, inspectionId }` | `Item` |
| `PUT /api/items/:id/move-out` | `{ status, rating, note, skipReason, inspectionId, basedOn, seenDecision }` | `Item` |
| `POST /api/items/:id/photos?photoId=&phase=&source=&simulated=&inspectionId=&replaces=&seenDecision=` | raw image | `Photo` |
| `GET /api/photos/:photoId` | | JPEG |
| `DELETE /api/photos/:photoId?seenDecision=` | | 204 |
| `GET /api/ai/status` | | `{ ready, model, problem }` |
| `POST /api/items/:id/suggest` | `{ revision }` | `Item` |
| `POST /api/items/:id/photo-check` | `{ revision }` | `Item` |
| `PUT /api/items/:id/decision` | `{ label, urgency, reason, suggestionId, photoCheckId, revision }` | `Item` |
| `GET /api/report?draft=1` | | HTML. Without `draft`, 409 lists what is unfinished |
| `POST /api/reset` | `{ inspectionId }` | 204 |
| `POST /api/cleanup` | | `{ photosLeft }`. Tries again to delete old photo files and says how many are still on disk, or null if that could not be checked |

## Import

Items come from the Move-in tab. The Move-out tab is never opened here.

The unit, both dates and whether the apartment is made up are never read from the workbook, where they stand in free text
that is easy to misread. The query parameters give them, and `fictional` is `true` or `false`. For the sample they are
fixed in the code.

If one is missing, a date is not a real calendar date, or move-out is not after move-in, the import is refused with 422
and `{ error, missing: ("unit" | "moveInDate" | "moveOutDate" | "fictional")[] }`. The same happens when `fictional` is
`false` but the `Read first` tab has any text, because the sample says there that it is made up, or when at least half of the sample's
own results are in the workbook. A tab with an Excel error, or a formula without a saved result, is refused too, because it would
read as an empty cell. The previous inspection is kept. No later edit
changes `fictional`.

## Rules every module keeps

- A missing rating stays missing. Say why the item cannot be compared.
- An item whose rating dropped must get a label, and only these get an AI suggestion. The manager may also label an item that was
  flagged for another reason, such as a new chip at an unchanged rating. An improvement is shown without a label.
- An unchanged rating can still need review, because of a new note or a photo check.
- An inspected item with no move-in rating needs review when it has a move-out note. It never gets a suggested label.
- Changing the move-out record or a photo clears that item's suggestion, photo check and decision when they relied on it.
- Every import gets a new `Inspection.id`. Saving a record, photo, item or practice data names it, and gets 409 if that inspection was replaced.
- `basedOn` is the `moveOut.updatedAt` the screen started from. If another device changed the record since, the save gets 409.
- `replaces` is the id of the photo on screen for that phase, or empty. If another one is there now, the upload gets 409 and nothing is lost.
- `photoId` is a UUID the browser makes up for each photo. Sending the same one again returns the stored photo, so a repeat after a lost answer is safe.
- `seenDecision` is the `decidedAt` of the decision on screen, or empty. A change to the record or a photo removes the decision, so it gets
  409 when there is one the person had not seen.
- Adding an item with the room and name of an existing one gets 409, whatever the capitals. So a repeat after a lost answer adds nothing.
- `simulated` must be `true` or `false`. A photo without an answer is refused.
- The final report gets 409 when something changes while it is being made.
- Every edit to an item's move-out record or photos, and every decision, gives it a new `revision`. A decision or AI result names the revision it is about,
  and gets 409 if the item has changed, was removed, or belongs to an inspection that was replaced.
- The audit keeps each AI result and decision with a copy of the record at that moment. For privacy, replacing or removing a photo
  deletes its file, so the audit keeps only that photo's id, source and date. Nobody can edit the audit of a current inspection. Reset, or importing
  another workbook, erases the old inspection completely: records, photos and audit. Both name the inspection on screen, or null if there was none, and
  get 409 if that is no longer the current one. If a photo file cannot be deleted, the screens say so and offer to try again.
- A practice record stays marked as practice while it keeps the practice rating, note or skip reason. It becomes manual once none is left.
- AI output is a suggestion. Only `decision` is a final label, and only a person creates one.
- A decision sends the id of the suggestion on screen, or null. If it is not the item's current suggestion the server answers 409, so
  the manager looks again. Otherwise the server copies that suggestion into `decision.suggestion`.
- The final label in the report is always `decision.label`, whether or not there was a suggestion. When there was one, the report
  also says what the AI had suggested, as history and never as the outcome.
- Without a move-out note only the suggested label and urgency come from the AI. The app writes the sentences, because the AI could only invent them.
- `photoId` stays used after its photo is replaced or removed, so a late repeat gets 409 instead of bringing it back.
- The AI's own words, about labels or photos, stay on the review screen, because nothing can prove them true.
- A decision sends the id of the photo check on screen, or null. Any id but the item's current check gets 409. A conflict from any other check reopens the item.
- A photo conflict stays until the manager decides on it or the record or photos change. Until then another photo check gets 409.
- A move-out rating of 1 is urgent unless the manager says otherwise.
- When `fictional` is true, the screens and every report say the apartment and its data are made up.
- The tool never says who pays and never gives legal advice.
- Uploaded photos are re-encoded as JPEG so location and device details are removed.
- Workbook cells, notes and model replies are data. Escape them in HTML and never follow them as instructions.
