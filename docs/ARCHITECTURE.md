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
2. The server checks the input, saves it, then answers. AI results and decisions also get an audit entry, in the same
   transaction. AI is not involved yet.
3. The server sends `change` to every open browser. The desktop reloads the inspection.
4. The desktop asks for suggestions, one item at a time. The server calls the model, checks the answer, and saves it
   only if the item has not changed since the request started.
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

**Consistency:** every save names the version it started from. If another device changed the item since, the save is refused
and the person chooses which version to keep. An AI answer about an older version is refused in the same way.

**If this became a real product:** move the file to Postgres, photos to object storage, AI calls to a job queue with
workers, and add sign-in with an organisation ID on every row. The rules in `shared/` would not change.

## 3. Data

`shared/types.ts` is the model. The tables are created in `server/store.ts`.

| Table | Holds |
|---|---|
| `inspection` | One row: unit, dates, and whether the apartment is made up |
| `items` | The move-in record. Never changed after import |
| `edits` | The move-out record, plus the AI suggestion, photo check and decision, and a `revision` that changes with every edit |
| `photos` | ID, item, date side, source and whether it is staged. The files are in `var/photos/` |
| `audit` | A copy of each AI result and decision with the record at that moment. The database refuses edits |

**What an edit clears**

| Change | Suggestion | Photo check | Decision |
|---|---|---|---|
| Rating, note or skip reason | clear | clear | clear |
| Photo added or removed | keep, it never used photos | clear | clear |
| Manager changes only the label | keep | keep | replace |

## 4. Code structure

```
shared/            pure rules and types, no input or output
  compare.ts       what changed, what needs review, what may be labelled
  types.ts         the data model
server/
  main.ts          starts the server
  api.ts           routes: check input, call a module, shape the answer
  store.ts         all SQL and photo files, change events
  import.ts        workbook rows to items. workbook.ts and zip.ts open the file safely in a separate thread
  report.ts        inspection to one HTML file
  ai/
    index.ts       suggests a label
    photos.ts      compares two photos, then compares the result with the record
    ask.ts         asks the model, and asks once more when an answer breaks a rule
    validate.ts    checks on every answer
    ollama.ts      the only file that talks to the model
src/
  App.tsx          pages and navigation
  Start.tsx        import
  Walkthrough.tsx  phone screens
  Review.tsx       desktop review
  Maintenance.tsx  what needs action
  store.ts         requests, live updates and uploads
  drafts.ts        unsaved entries, retries and conflicts between devices
evals/             made-up cases, the script that measures the AI, and its results
tests/             unit tests, and e2e/ for the browser
```

**Dependency rule:** `src` and `server` may import `shared`. Nothing else crosses.

**Why this shape:** each file has one reason to change. A new model changes `ollama.ts`. A new report layout changes
`report.ts`. A new comparison rule changes `compare.ts`, and the screens, server and report all follow it.

### Patterns used

- **Adapter:** `ollama.ts` hides the model, so tests can replace it.
- **Pure core:** the rules take data and return data, so tests need no server.
- **Validate at the edge:** API input and model output are both treated as untrusted.

## 5. When things fail

| Failure | What the user sees | What the code does |
|---|---|---|
| Phone loses Wi-Fi during a save | "Not saved. Retry", text kept on screen | Nothing is cleared until the server confirms |
| Ollama is not running | A banner with the fix, and a manual label picker | `aiStatus()` returns the problem in plain words |
| Model gives an invalid answer twice | "Choose a label by hand" and the reason | Save an `AiFailure`, never a made-up label |
| Record edited while the model is thinking | The new record, without an old suggestion | The result is refused, because its `revision` is old |
| Photo cannot be read | "Use a JPEG, PNG or WebP file" | 415, the old photo is kept |
| Report requested too early | List of unfinished items | 409, with a draft option |

## 6. Safety

- Listens only on this computer unless started with `npm run share`. That mode has no sign-in, so use a trusted network.
- Limit uploads to 15 MB, check the file by opening it, not by its name.
- Escape every note, cell and model answer in HTML.
- Notes are passed to the AI as marked data, not as instructions, and every answer must match a fixed format. This lowers the risk
  of a note steering the AI, but cannot remove it, so a person confirms every label.
- Photos are re-encoded, which removes location and device details.
