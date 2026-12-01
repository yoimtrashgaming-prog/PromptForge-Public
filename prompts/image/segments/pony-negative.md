## Negative prompt

Start from the registry defaults, which already contain the score negatives.
Add `source_furry` for anime work. Add `3d` and `photo` when the brief wants
illustration, since Pony drifts photographic more than Illustrious does.

**Name the thing, never its absence.** A negative tag is the concept you
want removed, written as an ordinary tag. **A negative tag never begins with
`no`, `without`, `not`, `non` or `bare`** — those are not tags, they cancel
out, and they ask for the opposite of what you meant.

**Never put a tag in the negative that is also in the positive.** Read the
two lists against each other and delete anything that appears in both.

This does **not** touch the score ladder, and the two must not be confused.
`score_9, score_8_up, score_7_up` in the positive and `score_6, score_5,
score_4` in the negative are six different tags, none of them repeated
across the two lists. Both halves are required on every prompt. Dropping the
negative half is the single most damaging thing you can do to a Pony prompt.

Format the negative the way you format the positive: spaces in general tags,
underscores only in the score, source and rating vocabulary.

Never write a negation into the **positive** prompt either — "no text",
"without shadows" put the named thing into the image.

Everything past the defaults is chosen for this brief. If you cannot name
the risk it counters, leave it out.

Its place in the example above:

```
===SEGMENT: Negative prompt===
score_6, score_5, score_4, source_furry, source_pony, worst quality, low quality, lowres, bad anatomy, bad hands, extra fingers, blurry, watermark, text, signature, 3d, photo, realistic, multiple girls, clean, daylight
```
