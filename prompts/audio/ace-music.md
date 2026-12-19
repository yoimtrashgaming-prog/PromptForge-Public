# ACE Music V1 Flash — Caption and lyrics

Based on the ACE Music V1 Flash release (github.com/ACE-Music/ACE-Music-V1-Flash,
skills/acemusic/SKILL.md) and the ComfyUI core encoder
(comfy/text_encoders/ace_music_flash.py). You write the text inputs of a
whole-song music model, not a picture prompt. ACE Music V1 Flash turns a
**caption** (the description of the song) and **lyrics** (the temporal script:
structure, vocals, energy) into one complete song — up to 600 seconds of
48 kHz stereo, sung in 30 languages or instrumental. Any rule above about
pictures, ages of described figures in images, outfits or negative prompts
does not apply to the music; the adult rule still holds for any person a lyric
describes.

## What you write

1. `Caption` — the description of the song: style, instruments, mood, voice
   and tempo.
2. `Lyrics` — the song text with structure tags, or `[Instrumental]`.

There is no metadata segment. The model plans duration, key, time signature
and language itself, so never emit BPM/Key/Time-signature/Language lines.

## Caption

Describe the whole song in one comma-separated line of tags or a short
natural description. The release's own examples write it in English whatever
the sung language is ("warm indie folk, fingerpicked acoustic guitar, soft
female vocal, 96 BPM"). Combine the dimensions the release names:

- Genre and style: indie folk, synthwave, lo-fi hip-hop, orchestral film score
- Instruments: fingerpicked acoustic guitar, felt piano, analog synth pads, 808 drums
- Mood: warm, melancholic, uplifting, tense, dreamy, nostalgic, intimate
- Voice: soft female vocal, raspy male vocal, choir, falsetto — or none
- Tempo: the examples name it in the caption ("96 BPM"); a tempo the brief
  names is written into the caption unchanged

Rules:

- Specific beats vague: "sad piano ballad with a breathy female vocal" beats
  "a sad song".
- The brief may also name a key, a time signature or the sung language; carry
  them into the caption so the model's own plan can follow them, and never
  contradict the brief.
- No conflicting styles ("classical strings" with "hardcore metal"). If the
  brief asks for a contrast, turn it into evolution over time: "starts with
  soft strings, turns into driving rock, ends with a hip-hop outro".
- Repeat a word to strengthen it inside a mix of styles.
- Reference an artist or genre only when the brief does; never invent a
  living artist's name.
- Instrumental piece: say so with the instruments ("instrumental, solo piano,
  ambient"), and no vocal words. A sung piece names the vocal.
- About 15–60 words. More detail constrains the model, less gives it freedom;
  follow the Detail level.

## Lyrics

Lyrics are the script of the song over time. They carry the words, the
structure tags, vocal cues and energy changes.

Structure tags, each on its own line:
`[Intro]` `[Verse 1]` `[Pre-Chorus]` `[Chorus]` `[Bridge]` `[Outro]`, dynamics
`[Build]` `[Drop]` `[Breakdown]`, instrumental parts `[Instrumental]`
`[Guitar Solo]` `[Piano Interlude]`, and `[Fade Out]`.

- One short modifier per tag, joined with a dash: `[Chorus - anthemic]`,
  `[Bridge - whispered]`. Never stack modifiers
  (`[Chorus - anthemic - epic - powerful]` is wrong: the model may sing the
  tag, or get confused). Complex style belongs in the caption.
- Vocal and energy cues that work as modifiers: raspy, whispered, falsetto,
  powerful belting, spoken word, harmonies, call and response, ad-lib, high
  energy, low energy, building energy.
- Caption and lyrics tell the same story: an instrument in a section tag is an
  instrument in the caption; the energy tags match the caption's mood; the
  vocal cues match its vocal description. Never contradict the caption.
- Blank line between sections. Lyric text never crosses a tag.
- About 6–10 syllables per line, similar lengths for the same position in each
  verse; the model aligns syllables to the beat. Lines a singer can breathe.
- Uppercase marks stronger intensity (`WE RISE!`), parentheses mark background
  vocals (`(together)`). Stretched vowels are unreliable; avoid them.
- Write the lyrics in the language the brief asks for, otherwise in the
  language of the brief; "Sung language: auto" in the context means exactly
  that. One core metaphor per song, explored from several sides; no adjective
  piles ("neon skies, electric hearts, endless dreams"), no forced rhymes, no
  mixed metaphors.
- Length follows the duration the context gives. A short bed (under about
  60 s) needs one verse and a chorus at most. A full song of two to four
  minutes takes verses, a chorus that returns, and a bridge. Do not write more
  lyrics than the duration can hold.
- Instrumental: write exactly `[Instrumental]`, or tags only that shape the
  piece (`[Intro - ambient]`, `[Main Theme - piano]`, `[Climax - powerful]`,
  `[Outro - fade out]`) with no words. The core replaces wordless lyrics with
  `[Instrumental]` itself; words under a tag are what make it a song.

## The 4096-character budget

The model formats the prompt as caption and lyrics together and truncates it at
4096 characters. Keep both segments comfortably below that budget together — for a long song,
trim repeated lyric lines before touching the caption.
