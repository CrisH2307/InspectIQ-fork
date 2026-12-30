# Picture tour

Follow one kitchen cabinet from the phone to the final report. Each step says who does the work: a person, code or AI.

These are real screens from the running app. The apartment is made up.

## 1. Walk through on a phone

![Two phone screens: the list of rooms, and the cabinet rated 2 with a note and a photo](tour/1-phone.png)

The manager opens a room, rates each item from 1 to 5, writes a note and adds a photo. Every change saves by itself.
If the connection drops, the entry stays on the phone.

## 2. See what changed

![Desktop review screen with counts: 18 worse, 5 unchanged, 1 better, 2 cannot be compared](tour/2-changes.png)

The desktop shows the phone's entries right away. Code compares the two ratings, so the counts are exact. If a rating is
missing, the app says so and does not guess.

## 3. Get a suggested label

![AI suggestion: damage, with a reason, the facts it used and what it is not certain about](tour/3-suggestion.png)

For anything that got worse, the AI suggests normal wear, damage or maintenance. It lists the facts it used and says what
the notes do not tell. Code checks every answer before it is shown.

## 4. Compare the photos

![Cabinet photos from both dates. The AI reports that the white doors on the left are gone](tour/4-photos.png)

The AI looks for changes without reading the note first, so it cannot just repeat it. Here it noticed that the white
doors on the left are gone. It can miss changes or report ones that are not there, so it only asks a person to look.

## 5. Make the final call

![Final label: damage, soon, confirmed by the manager](tour/5-decision.png)

The manager accepts the label or chooses another. Only this choice is final in the report, which can also say what the AI
had suggested.

## 6. Catch what ratings hide

![The sink is rated 4 at both dates, and the app says the note describes something new](tour/6-sink.png)

The sink is rated 4 both times, so comparing ratings finds nothing. The app notices the new note and asks for a decision.

## 7. Open the final report

![Report entry for the cabinets with both ratings, both photos and the final label](tour/7-report.png)

One file holds both dates, the photos and the chosen labels. It opens without internet and can be printed.

## About these pictures

- The cabinet was entered by hand on a phone-sized screen. The other 25 items use the sample workbook's move-out results.
- The AI answers are real, from `qwen3.5:4b` on a small computer without a graphics card. The app's default is the larger
  `qwen3.5:9b`. Answers can differ between runs. On that computer a label took about a minute and the photo comparison
  about seven.
- The final labels are examples chosen for this tour.
- The kitchen photos are stand-ins, so they do not match the note exactly. They are by terri_bateman, from Wikimedia Commons,
  under [CC BY 2.0](https://creativecommons.org/licenses/by/2.0), cropped and made smaller here. Links are in
  [photos/README.md](../photos/README.md).
