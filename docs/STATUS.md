# Status

One page for both builders. Last checked: December 29, 4:15 pm ET, commit `c4f2f02`.

## Works today

| Check | Result |
|---|---|
| Unit tests, type check, lint, build | All pass (16 tests) |
| Server starts, `/api/health` answers | Yes |
| `data/sample-data.xlsx` | Same cell values as the file in the brief, all three tabs |
| Change counts | 18 worse, 5 same, 1 better, 2 cannot be compared. Correct |
| Tricky items 3, 8, 12, 16, 25, 26 | Handled correctly by `shared/compare.ts` |

## Not in the repo yet

Import, storage, all other routes, both screens, AI, report, photos, video. The video needs all four steps, so these come
before any extra.

## Found while checking

| | What | Where to read more |
|---|---|---|
| 1 | A slow AI answer can be saved onto a note that was edited meanwhile | SPEC section 6, C1 |
| 2 | Item 22 has dents in its note, but nothing asks the manager to look | Fix and tests are ready in branch `fix/review-uncomparable-notes` |
| 3 | iPhone photos may arrive as HEIC, which the image library may not read. Not tested yet | SPEC section 6, C4 |

This branch changes no existing file. Points 1 and 3 are for both to agree on first.

## Added in this branch

Documents and diagrams only. No app code.

| File | What it is for |
|---|---|
| [`SPEC.md`](../SPEC.md) | Problem, rules, requirements, data traps |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | System design and code structure |
| [`AI_PLAN.md`](AI_PLAN.md) | Prompts, checks on every answer, model choice, how we measure |
| [`PLAN.md`](PLAN.md) | Task cards with owners and times |
| [`WALKTHROUGH.md`](WALKTHROUGH.md) | The idea in plain words, and the demo script |
| [`diagrams/`](diagrams/) | Eight pictures. Start with the PDF |
| `eval/` | 28 made-up cases and two labelling sheets. In its own branch, `eval/test-cases` |

## Who does what next (proposal)

| Track 1: AI and design | Track 2: app |
|---|---|
| T2 label suggestion and validator | T1 import, store and routes |
| T5 test score and model choice | T4 phone screen |
| T6 report | T7 desktop review |
| T8 blind photo check | T9 photo pairs and entering 26 items |

**Both, now:** agree on C1 to C6, start the model download, and fill in one labelling sheet each before the AI runs.

**Please confirm:** has either track already started on a file in the other column? If so, swap that task here instead of
building it twice.
