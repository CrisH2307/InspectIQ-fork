# Build plan

Times updated Tue 4:15 pm. All times are Eastern. Build window closes **12:00 pm, December 30**. No commit after that.

## 1. How we work

**Research, plan, implement.** Research and planning are done in this spec. Each task below is small enough for one work
session. Start each task in a **fresh chat or terminal**, so old context does not pile up. Give it only the files listed in
its card. End each task with the short handoff in section 5, and paste that into the next one.

- One task, one branch, small commits.
- Run `npm test`, `npm run typecheck` and `npm run lint` before every merge.
- Update the status column in section 3 when a task ends. Keep [STATUS.md](STATUS.md) to one page.

## 2. Who owns which files

Only the owner edits a file. To change `shared/` or `contract.md`, both agree first.

| | Track 1: AI and design | Track 2: app |
|---|---|---|
| Files | `server/ai/`, `eval/`, `server/report.ts`, `SPEC.md`, `docs/` | `server/store.ts`, `server/import.ts`, `server/api.ts`, `src/`, `package.json`, `data/` |
| Works without the other by | Building `Item` objects in tests | Returning a fixed test `Suggestion` in tests only, never in the app |

## 3. Tasks

| ID | Track | Task | Needs | Target | Status |
|---|---|---|---|---|---|
| T0 | both | Agree on contract changes C1 to C6. Start the model download | | Tue 4:45 pm | todo |
| T1 | 2 | Import, store and routes | T0 | Tue 6:30 pm | todo |
| T2 | 1 | Label suggestion and validator | T0 | Tue 6:45 pm | todo |
| T3 | both | Fill in the labelling worksheets, separately | | Tue 7:00 pm | todo |
| T4 | 2 | Phone screen | T1 | Tue 8:15 pm | todo |
| T5 | 1 | Evaluation script and model choice | T2, T3 | Tue 8:15 pm | todo |
| T6 | 1 | Report | T0 | Tue 9:15 pm | todo |
| T7 | 2 | Desktop review screen | T1, T2 | Tue 10:00 pm | todo |
| **G1** | both | **Gate: all four video steps work on real data** | T1 to T7 | **Tue 10:30 pm** | |
| T8 | 1 | Blind photo check and conflict step | T2 | Wed 12:00 am | todo |
| T9 | 2 | Take photo pairs. Enter all 26 items by hand | T4 | Wed 12:00 am | todo |
| T10 | 2 | P2: maintenance list | G1 | only if early | todo |
| **G2** | both | **Gate: features frozen. Only fixes after this** | | **Wed 12:30 am** | |
| T11 | 1 | README, form note, known limits | G2 | Wed 9:00 am | todo |
| T12 | 2 | Clean install and full run on a second computer | G2 | Wed 9:00 am | todo |
| T13 | both | Record the video | T11, T12 | Wed 10:15 am | todo |
| T14 | both | Final checks and submit | T13 | Wed 11:15 am | todo |

**If G1 is missed:** cut T10, then T8. Never cut T5, T6 or the sink case.

## 4. Task cards

Start each session with: *"Read SPEC.md sections 3 and 6, docs/contract.md, and task card T_ in docs/PLAN.md. Do only this
task. Edit only its files. Stop and report if the contract does not fit."*

### T0. Agree on the contract
- **Do:** go through SPEC section 6. Update `shared/types.ts` and `contract.md`. Run `ollama pull qwen3-vl:8b-instruct`.
- **Done when:** both can say what C1 prevents, item 22 asks for a look (C6), and the tests still pass.

### T1. Import, store and routes
- **Files:** `server/import.ts`, `server/store.ts`, `server/api.ts`, `tests/import.test.ts`, `tests/store.test.ts`
- **Read:** ARCHITECTURE sections 1, 3 and 5
- **Done when:** tests prove that 26 items import, blanks stay blank, shuffled rows still match by ID, data survives a
  restart, an edit clears what the table in ARCHITECTURE section 3 says, and a late AI result is dropped.

### T2. Label suggestion and validator
- **Files:** `server/ai/index.ts`, `ollama.ts`, `prompts.ts`, `validate.ts`, `tests/ai.test.ts`
- **Read:** AI_PLAN sections 2, 3 and 7
- **Done when:** the tests in AI_PLAN section 7 pass with a fake model, and one real call works for items 4, 11 and 19.

### T3. Labelling worksheets
- **Do:** follow `eval/README.md`. Ten minutes each. Do this **before** anyone runs the AI on the cases.
- **Done when:** both CSV files are complete and committed.

### T4. Phone screen
- **Files:** `src/App.tsx`, `src/api.ts`, `src/field/`, `src/styles.css`
- **Done when:** F2 to F4 pass at 360, 390 and 430 px. Buttons are at least 44 px. "Could not inspect" needs a reason.
  A failed save keeps the text on screen. A real phone photo uploads.
- **Note:** use a normal file input with `capture="environment"`. Live camera access needs HTTPS, a file input does not.

### T5. Evaluation and model choice
- **Files:** `eval/run.ts`, `eval/results/`
- **Read:** AI_PLAN sections 5 and 6
- **Done when:** `npm run eval` prints all six numbers and every miss. The model choice is written down with numbers.

### T6. Report
- **Files:** `server/report.ts`, `tests/report.test.ts`
- **Shows, in order:** unit and dates, counts, urgent items, items that got worse, other changes, cannot compare, all items
  by room, then notes on made-up data and staged photos.
- **Done when:** it opens with the network off, shows a changed label and not the AI's, escapes `<script>` in a note, and
  prints without splitting a photo pair.

### T7. Desktop review screen
- **Files:** `src/review/`
- **Done when:** each item shows both ratings, both notes, both photos, the suggestion with its evidence, and Accept and
  Change in one view. Changing a label saves and stays after a restart. Phone saves appear within 2 seconds.

### T8. Blind photo check
- **Files:** `server/ai/index.ts`, `server/ai/conflict.ts`, `prompts.ts`, `tests/conflict.test.ts`
- **Read:** AI_PLAN section 4
- **Done when:** a test proves that no note, rating or file name is sent. All nine control runs are recorded.

### T9. Photos and data entry
- **Pairs:** at least 3, no people, no addresses, mail or reflections. Easy ones: the sink, wall marks or nail holes, a
  cabinet or door. Do not damage anything. A washable mark or a sticker is fine if it is marked `simulated`.
- **Tip for the sink:** fill the frame with the rim, use the same angle and light, and take it close up.
- **Then:** enter the whole Move-out tab by hand on the phone. Copy the `var/` folder as a backup.

### T10. Maintenance list (only after G1)
- **Done when:** it lists decided items labelled maintenance, plus anything urgent, most urgent first. The heater, fan and
  window may also appear as "possible shared moisture problem, check together" when their notes mention water or damp and
  the fan is weak. This is a simple rule in `shared/related.ts`, not AI, and we say so.

### T11 to T14. Finish
- **README:** problem, how to run, how AI is used and checked, test score, what does not work, what is made up, tools used.
- **Clean run:** new folder, `git clone`, `npm install`, `npm start`, full walkthrough.
- **Video:** script in WALKTHROUGH section 3. Aim for 2:30. Watch it once while signed out.
- **Final checks:** repo is public, no names or keys anywhere, the report is in `reports/`, no open-source licence, links open
  in a private window.

**Prepare for the finalist call:** each person adds a new item to a room once, using the app, and exports the report.

## 5. Handoff note

End every task with this, and paste it into the next session:

```
Task:            T2
Works:           what was tested, and the command
Does not work:   known problems
Changed files:   list
Decisions:       anything the next task must know
Next:            task ID
```
