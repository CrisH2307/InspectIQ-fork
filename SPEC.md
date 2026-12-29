# InspectIQ: Specification v1.1

Status: draft for both builders to agree on. Submission closes 12:00 pm ET, December 30, 2026.

**New here? Start with [docs/STATUS.md](docs/STATUS.md).** It says what works today and who does what next. Then:

| You want | Read |
|---|---|
| The idea in plain words, and the demo script | [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) |
| System design and code structure | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| How AI is used, checked and measured | [docs/AI_PLAN.md](docs/AI_PLAN.md) |
| Who builds what, and when | [docs/PLAN.md](docs/PLAN.md) |
| Exact routes and function signatures | [docs/contract.md](docs/contract.md) |

If two files disagree: the brief wins, then `shared/types.ts` and `docs/contract.md`, then this file.

## 1. Problem

A property manager checks an apartment at move-in and again at move-out. Two things go wrong:

1. **Changes get missed.** Comparing two lists by hand is slow. Some changes do not show in the ratings at all.
2. **Wear gets mistaken for damage.** "Worn carpet" means one thing on a nine year old carpet and another on a new one.

**One sentence:** InspectIQ records the move-out on a phone, finds every change with plain code, uses AI to suggest why
an item got worse, and leaves the final call to the manager.

**User:** one property manager, first walking through with a phone, then finishing at a desk.

**What makes it different**

- It catches defects the ratings hide. The sink is rated 4 both times, but it has a new chip.
- AI looks at the photos without seeing the notes, so it can disagree with the person who wrote them.
- Every suggestion shows the evidence it used and says what it is unsure about.
- We measure how often the AI is right and show the result, mistakes included.

## 2. Goals and non-goals

- **G1.** Every change in the workbook is found.
- **G2.** All four video steps work for real, on saved data.
- **G3.** Every AI answer is checked by code before a person sees it, and by a person before it reaches the report.
- **G4.** Someone new can follow the tool in under three minutes.

**Not building:** sign-in, several apartments, repair costs, contractor booking, legal or payment advice, whole-home
3D scanning, detecting wiring faults from photos, a phone app from an app store.

## 3. Rules that must never break

- **R1.** Code compares ratings. AI never does.
- **R2.** A missing rating stays missing. The tool says which side is missing and why.
- **R3.** AI output is a suggestion. Only a person creates a decision, and only decisions appear as labels in the report.
- **R4.** If the record or a photo changes, any AI result or decision based on the old version is cleared.
- **R5.** An AI result that arrives after the record changed is thrown away.
- **R6.** Move-out rating 1 is urgent unless the manager says otherwise. AI cannot lower it.
- **R7.** The tool never says who pays, who is legally responsible, or that a cause is certain.
- **R8.** No result is faked. If AI is unavailable, the item says "choose a label by hand".
- **R9.** The AI's own words stay on the review screen. The report shows the manager's label, and may add which label the AI had
  suggested, as history only.
- **R10.** Made-up data and staged photos are marked wherever they appear.

## 4. Requirements

P0 is needed for the four video steps. P1 is needed for top marks. P2 only starts when P0 and P1 are done.

| ID | Pri | Requirement | Done when |
|---|---|---|---|
| F1 | P0 | Import the Move-in tab by room | 26 items in 7 rooms, matched by ID, blank rating kept blank |
| F2 | P0 | Record move-out on a phone: rating, note, or "could not inspect" with a reason | Works at 360 px wide with no sideways scroll |
| F3 | P0 | Add a photo from the camera or gallery | A real iPhone photo and a real Android or desktop photo both upload |
| F4 | P0 | Save on every change and survive a refresh | Refresh in the middle of a room loses nothing |
| F5 | P0 | Desktop shows phone saves without a reload | Visible within 2 seconds |
| F6 | P0 | Show what changed | Counts match section 5 |
| F7 | P0 | AI suggests one label and a reason for each item that got worse | Each of the 18 has a valid suggestion or a clear "choose by hand" |
| F8 | P0 | Manager accepts or changes each label | The changed label survives a restart and appears in the report |
| F9 | P0 | Export one self-contained report with photos from both dates | Opens with the network off, at least 3 photo pairs |
| F10 | P1 | Flag an unchanged rating with a new note | Item 16 is flagged, item 8 is not |
| F11 | P1 | Blind photo check | See AI_PLAN section 4 |
| F12 | P1 | Measure the AI on a test set that people labelled first | One command prints the score and lists every miss |
| F13 | P1 | Explain unclear cases | A suggestion can say what else it might be and what to check |
| F14 | P2 | Maintenance list, most urgent first | Built only from decided items |
| F15 | P2 | Group items that may share a moisture problem | Says "check together", never names a cause |

**Quality needs**

| Need | Target | Why |
|---|---|---|
| Save time | Under 300 ms on the same Wi-Fi, without waiting for AI | The manager is standing in a hallway |
| AI time | Shown as "working", stops after 60 seconds | A slow model must not block the walkthrough |
| Privacy | Photos and notes stay on this computer. Location data is removed from photos | They show the inside of someone's home |
| Setup | `npm install`, `npm start`, one model download | Finalists must run it live |

## 5. The workbook and its traps

Expected totals: **18 worse, 5 same, 1 better, 2 cannot be compared.** These are tests only. Never write them into the
app.

| Item | What happens | Correct behaviour |
|---|---|---|
| 3 Smoke alarm | 5 to 1, alarm is gone | Label it, and mark it urgent whatever the label is |
| 5 Living room walls | Six small nail holes | Unclear. Show the suggestion and the doubt |
| 8 Countertop | 3 to 3, scratches at both dates | Not a change |
| 12 Dishwasher | 2 to 5, replaced by the landlord | Show as better, no label |
| 15 Bathroom ceiling | Leak reported in the unit above | The note points away from the tenant |
| 16 Sink | 4 to 4, new chip | Flag it, although the rating did not move |
| 19 Carpet | Nine years old at move-in | Age matters in the reason |
| 22 Bedroom walls | No move-in rating | Cannot compare, but ask the manager to look at the noted dents (C6) |
| 25 Railing | 4 to 1, loose | Urgent |
| 26 Balcony floor | Snow, no move-out rating | Cannot compare |

## 6. Changes this spec asks for in the contract

Checked against the contract at commit `c4f2f02`. These are requests, not edits: nothing in `shared/` or the contract has been
changed. Agree on them before building in parallel.

| ID | Change | Why |
|---|---|---|
| C1 | `saveSuggestion(result, basedOn)` where `basedOn` is `moveOut.updatedAt` when the request started. The store ignores the result if it no longer matches. The route then returns the current item. `savePhotoCheck` does the same with `photoIds` | `suggestionId` protects the decision, but not the save. If the manager edits a note while the model is thinking, the old answer can still be saved onto the new note. It then becomes the current suggestion with a valid ID, so the 409 check does not catch it. This breaks R5 |
| C2 | Add `alternative: Label \| null` to `Suggestion` | F13. The screen can then show "could also be damage" without reading free text |
| C3 | The manager may choose a label on a flagged item whose rating did not drop | The sink chip is a real change. `Decision` already allows it, but the rules text says only a dropped rating gets a label. AI still suggests labels only for dropped ratings |
| C4 | Photo picker uses `accept="image/jpeg,image/png"` | iPhones often store HEIC, and the prebuilt `sharp` library may not read it. Asking for JPEG usually makes the phone convert it. Test on a real iPhone |
| C5 | Add scripts `eval`, `test:e2e` and `export` | Every documented command must exist |
| C6 | `reviewReasons` also asks for a look when an item cannot be compared, was inspected at move-out, and has a move-out note | Item 22 says "Three dents and a long scratch", but today nothing asks the manager to look. Item 26 stays quiet, because it was skipped. No label is suggested, since there is no starting point. Ready in branch `fix/review-uncomparable-notes` |

## 7. How this maps to the judging rubric

| Criterion | What earns the top score | Covered by |
|---|---|---|
| Usefulness | The manager can use the result as shown | F1 to F9 |
| Working demo | All four steps, plus one difficult case | F6 to F10. Difficult case: the sink |
| Quality of AI use | AI does a needed job, is checked, and we show how well it performs | F7, F11, F12 and the validator |
| Clarity | Every step is clear, and we say what does not work and what is made up | WALKTHROUGH and README |

## 8. Risks

| Risk | Sign | Response |
|---|---|---|
| The local model is slow or weak | Over 20 seconds a label, or under 70% on the development cases | Try the next model in AI_PLAN section 6 |
| Photo check misses small defects | Misses the sink chip in 2 of 3 tries | Take a closer photo. If it still misses, show it honestly as the limitation |
| Phone cannot reach the laptop | Page does not load on campus or hotel Wi-Fi | Use a phone hotspot. Backup: phone-sized browser window, which the brief allows |
| Two people edit the same file | Merge conflicts | File ownership in PLAN section 2 |
| Out of time | A gate in PLAN is missed | Cut P2, then F11, never F12 or the report |
