# Architecture

How the system works and how the code is laid out. Routes and signatures are in [contract.md](contract.md).
Pictures are in [diagrams/InspectIQ.excalidraw](diagrams/InspectIQ.excalidraw) (open at excalidraw.com) and the PDF
beside it.

## 1. System design

```
Phone browser  ----HTTP save----+
                                v
                       one Node server ------> SQLite file and photo files (var/)
                                |     ^
Desktop browser <---"change"----+     +------> Ollama on the same computer (label, photo check)
                                |
                                +------------> report.html (one file, works offline)
```

- **One server, one inspection.** The phone and desktop are two views of the same saved record.
- **The server is the only writer.** Browsers never share data directly.
- **The change message carries no data.** It only says "something changed". Each browser then loads the full
  inspection. A missed message does no harm, because the next load is complete.

### Main flow

1. The phone sends `PUT /api/items/16/move-out`.
2. The server checks the input, saves it and an audit entry in one transaction, then answers. AI is not involved yet.
3. The server sends `change` to every open browser. The desktop reloads the inspection.
4. The desktop asks for suggestions, one item at a time. The server calls the model, checks the answer, and saves it
   only if the record has not changed since the request started.
5. The manager accepts or changes the label. That creates the decision.
6. The report reads decisions, never suggestions, for its labels.

### Life of an item

```
unentered --> recorded --+--> nothing to review ----------------------------+
                         +--> needs review --> decided --------------------+--> in the final report
                                  ^               |
                                  +-- any edit ---+   (AI result and decision are cleared)
```

`reviewReasons(item)` in `shared/compare.ts` is the only place that decides whether an item still needs review. The
desktop queue and the report both use it, so they cannot disagree.

## 2. Why these choices

| Choice | Instead of | Why | What we give up |
|---|---|---|---|
| One Node process | Separate services | One command to start. Easy to change live | Cannot scale out. Not needed for one inspection |
| SQLite file | Postgres | No setup, real transactions, survives restarts | One writer at a time, which is what we have |
| Server-sent events | WebSocket | Only the server needs to push. The browser reconnects by itself | No push from the browser. HTTP saves do that |
| Reload the full inspection | Send each small change | 26 items is small. No sync bugs | Some wasted bytes |
| Local model | Cloud model | Private, free, no key to leak | Weaker on small visual details, slower |
| Code for comparison, AI for meaning | AI for everything | Arithmetic is exact and testable | Two places to look |
| HTML report | PDF library | One self-contained file, prints to PDF from any browser | Print layout needs a check |

**Consistency:** if two people edit the same item, the last save wins and the audit log keeps both. That is acceptable for
one manager. For several managers, send the version you edited and refuse a save based on an old one.

**If this became a real product:** move the file to Postgres, photos to object storage, AI calls to a job queue with
workers, and add sign-in with an organisation ID on every row. The rules in `shared/` would not change.

## 3. Data

`shared/types.ts` is the model. Suggested tables:

| Table | Holds | Notes |
|---|---|---|
| `inspection` | One row: unit, dates, `fictional` | |
| `item` | ID, room, name, order, move-in and move-out fields, plus `suggestion`, `ai_failure`, `photo_check`, `decision` as JSON | Move-in columns are never updated after import |
| `photo` | ID, item, phase, source, `simulated`, file name | Bytes live in `var/photos/`, not in the table |
| `audit` | Time, item, action, before, after | Only ever added to, except on reset |

**What an edit clears** (R4)

| Change | Suggestion | Photo check | Decision |
|---|---|---|---|
| Rating, note or skip reason | clear | clear | clear |
| Photo added or removed | keep, it never used photos | clear | clear if it relied on the photo check |
| Manager changes only the label | keep | keep | replace |

## 4. Code structure

```
shared/            pure rules and types. No I/O, no imports from server/ or src/
  types.ts         exists
  compare.ts       exists
  related.ts       P2: groups items that may share a moisture problem
server/
  main.ts          exists: starts the server
  api.ts           routes: check input, call a module, shape the answer. No SQL, no prompts
  import.ts        workbook to items
  store.ts         all SQL and photo files, change events
  report.ts        inspection to one HTML string. No SQL, no AI
  ai/
    index.ts       suggestLabel, checkPhotos, aiStatus
    ollama.ts      the only file that talks to the model
    prompts.ts     prompt text and answer schemas, with a version number
    validate.ts    checks on every answer
    conflict.ts    compares photo findings with the written record
src/
  App.tsx          chooses the phone or desktop view
  api.ts           typed fetch calls and the change listener
  field/           RoomList, ItemForm, PhotoPicker
  review/          ChangeSummary, ReviewQueue, ItemReview
  styles.css
eval/
  cases.json       made-up test notes, without answers
  labels-a.csv     person A's answers
  labels-b.csv     person B's answers
  run.ts           runs the real AI code on the cases and prints the score
  results/         saved runs, committed as proof
tests/             unit tests, and e2e/ for the browser
```

**Dependency rule:** `src` and `server` may import `shared`. Nothing else crosses. `api.ts` is the only file that knows
both the store and the AI.

**Why this shape:** each file has one reason to change. A new model changes `ollama.ts`. A new prompt changes
`prompts.ts`. A new report layout changes `report.ts`. It also lets two people work without touching the same file.

### Patterns used

- **Adapter:** `ollama.ts` hides the model. Tests pass in a fake that returns fixed text.
- **Pure core:** the rules take data and return data, so tests need no server.
- **Validate at the edge:** API input and model output are both treated as untrusted.

## 5. When things fail

| Failure | What the user sees | What the code does |
|---|---|---|
| Phone loses Wi-Fi during a save | "Not saved. Retry", text kept on screen | Nothing is cleared until the server confirms |
| Ollama is not running | A banner with the fix, and a manual label picker | `aiStatus()` returns the problem in plain words |
| Model gives an invalid answer twice | "Choose a label by hand" and the reason | Save an `AiFailure`, never a made-up label |
| Record edited while the model is thinking | The new record, without an old suggestion | Result dropped (C1) |
| Photo cannot be read | "Use a JPEG or PNG" | 415, the old photo is kept |
| Report requested too early | List of unfinished items | 409, with a draft option |

## 6. Safety

- Listens only on this computer unless started with `npm run share`. That mode has no sign-in, so use a trusted network.
- Limit uploads to 15 MB, check the file by opening it, not by its name.
- Escape every note, cell and model answer in HTML.
- Text in notes can never give the AI instructions. It is passed as marked data, and the answer must match a fixed schema.
- Photos are re-encoded, which removes location and device details.
