# InspectIQ: Specification

What the app has to do, and the rules it must never break. To run it, see the [README](README.md).

| You want | Read |
|---|---|
| The idea in plain words, and the demo script | [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) |
| System design and code structure | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Exact routes and rules between modules | [docs/contract.md](docs/contract.md) |

If two files disagree, `shared/types.ts` and `docs/contract.md` win.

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
- The AI is measured on made-up cases, and the results include its mistakes.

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

| ID | Requirement | Where it is checked |
|---|---|---|
| F1 | Import the Move-in tab by room, matched by item ID. Blank ratings stay blank | `tests/import.test.ts` |
| F2 | Record move-out on a phone: a rating and note, or "could not inspect" with a reason | `tests/e2e/app.test.ts` |
| F3 | Add a photo from the camera or a file. Location and device details are removed | `tests/api.test.ts` |
| F4 | Save on every change, and keep unsaved entries through a refresh or a lost connection | `tests/ui-drafts.test.ts` |
| F5 | Show phone saves on the desktop without a reload | `tests/api.test.ts` |
| F6 | Show what got worse, got better, stayed the same or cannot be compared | `tests/compare.test.ts` |
| F7 | Suggest a label and a reason for each item whose rating dropped | `tests/ai.test.ts` |
| F8 | The manager accepts or changes every label | `tests/store.test.ts` |
| F9 | Export one report file with photos from both dates that opens offline | `tests/report.test.ts` |
| F10 | Flag an unchanged rating with a new note, and let the manager label it | `tests/compare.test.ts` |
| F11 | Compare two photos without showing the AI the written record first | `tests/ai.test.ts` |
| F12 | Measure the AI on made-up cases | [evals/results.md](evals/results.md) |
| F13 | List what needs maintenance, most urgent first | `src/Maintenance.tsx` |

## 5. The workbook and its traps

Expected totals: **18 worse, 5 same, 1 better, 2 cannot be compared.** These are tests only. Never write them into the
app.

| Item | What happens | Correct behaviour |
|---|---|---|
| 3 Smoke alarm | 5 to 1, alarm is gone | Label it, and mark it urgent whatever the label is |
| 5 Living room walls | Six small nail holes | Unclear. The suggestion says what is not known |
| 8 Countertop | 3 to 3, scratches at both dates | Not a change |
| 12 Dishwasher | 2 to 5, replaced by the landlord | Show as better, no label |
| 15 Bathroom ceiling | Leak reported in the unit above | The note points away from the tenant |
| 16 Sink | 4 to 4, new chip | Flag it, although the rating did not move |
| 19 Carpet | Nine years old at move-in | Age matters in the reason |
| 22 Bedroom walls | No move-in rating | Cannot compare, but the manager is asked to look at the noted dents |
| 25 Railing | 4 to 1, loose | Urgent |
| 26 Balcony floor | Snow, no move-out rating | Cannot compare |

## 6. Known limits

- One inspection at a time, with no sign-in. Use `npm run share` only on a network you trust.
- The AI runs on one computer and handles one request at a time. A photo comparison takes several requests, so it is slow.
- The AI can miss small marks in photos, and can report changes that are not there. It only asks a person to look again.
- Photos are shrunk before the AI sees them. A small defect needs a close-up photo.
- The report shows when a photo was added, not when it was taken.
- Two tabs of one browser that edit the same item at the same time can overwrite each other's unsaved text.
- About six tabs of the app in one browser is the most that will load. The browser allows only a few open connections.
- Suggesting labels for every item stops when that page is closed or refreshed. Finished suggestions are kept.
