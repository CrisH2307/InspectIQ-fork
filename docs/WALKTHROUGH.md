# Walkthrough

The idea in plain words. No technical background needed.

## 1. The problem, in one story

You stay in an apartment. When you leave, there is a mark on the floor. Was it there before? Is it normal use, or did
you cause it? If nobody can show what the place looked like at the start, it becomes one person's word against another's.

A property manager has this problem in every apartment. InspectIQ keeps both dates side by side, finds what changed, and
shows the evidence. It does not decide who pays.

## 2. Follow one item: the bathroom sink

| Step | Who | What happens |
|---|---|---|
| 1 | Code | Loads the move-in record. The sink was rated **4**, with no note |
| 2 | Manager, on a phone | Rates it **4** again, types "New chip on the edge of the sink, 1 cm", and adds a photo |
| 3 | Code | Compares 4 with 4. A simple tool would stop here and say "no change" |
| 4 | Code | Sees a new note on an unchanged rating, and flags the sink for review |
| 5 | AI | Looks at the two photos **without seeing the note**, and may report a mark on the rim |
| 6 | Manager, at a desk | Sees both photos and the note together, and makes the call |
| 7 | Code | Puts the manager's decision in the report |

**Three helpers, three jobs:** code counts, AI reads and looks, a person decides.

### And one where AI has to think: the carpet

The carpet went from 3 to 2, with the note "worn thin along the walkway". It was already nine years old at move-in. The AI
should notice the age and the walkway, suggest **normal wear**, and say which facts it used. If it gets that wrong, the
manager changes the label, and the report shows the manager's choice.

## 3. Demo script, about 2:30

Before recording, record or fill every room except the Entrance, decide every item outside it, and add both photos to the
sink. The workbook has no photos. The final report opens only when nothing is left to decide, so either decide the Entrance
items and the sink before showing it, or open the draft and say that it is one.

| Time | On screen | Say |
|---|---|---|
| 0:00 | Move-in record, by room | "A manager compares an apartment at two dates. Changes get missed, and wear gets mistaken for damage. This is the made-up apartment from the brief: 26 items, 7 rooms." |
| 0:20 | Phone: enter the whole Entrance (3 items), with a photo | "On the phone I rate the door, the walls and the smoke alarm, and add a photo. It saves as I go. The other rooms use the sample workbook's results, and are marked as sample data." |
| 0:55 | Desktop: change summary | "The desktop already has it. 18 got worse, 1 improved, 5 are the same, and 2 cannot be compared because a rating is missing. Code does this part, not AI." |
| 1:10 | A suggestion. Change one label | "AI suggests a label and shows the facts it used. I disagree with this one, so I change it. My choice is what counts." |
| 1:30 | Finished report | "Here is the report, with photos from both dates and my label." |
| 1:45 | The sink, then the photo check | "Now the tricky one. The sink is 4 both times, so the ratings hide this chip. The AI checks the photos without seeing my note. It asks me to look again, and I decide." |
| 2:10 | Test results | "We tested the AI on made-up cases. It got X of Y right. Here is one it got wrong." |
| 2:22 | Limits | "It can miss small marks in photos. The apartment data is made up, and these photos were staged. A person makes every final call." |

Only say what really happens in the recording. If the photo check misses the chip, show that as the limit instead.
Take X and Y from `evals/results.md`, and say who chose the expected labels and when. If you entered every room by hand, say
that instead of naming the sample data. Say which photos were staged, if any.

## 4. Words we use

| Word | Meaning |
|---|---|
| Suggestion | What the AI thinks. Never final |
| Decision | What the manager chose. Goes in the report |
| Needs review | A person has to look before the report is final |
| Cannot compare | One of the two ratings is missing |
| Blind check | The AI sees the photos but not the notes |
