"""Build web/music-library.json for the YuE2 song builder's Style picker.

    python3 -I scripts/import-music-library.py <Music_Style_Explorer.html> [out.json]

The source is the PromptForge Music Style Explorer (EN): a self-contained page
whose data sits in <script id="library-data" type="application/json">. Its
families, styles and instruments are kept; its prose is turned into the short
descriptor terms a YuE2 Style line is made of (prompts/audio/yue2.md: language,
genre, voice, BPM, instruments, mood/groove/production).

The per-style terms are hand-written in scripts/music-library-terms.tsv, one
row per style id. This script fails if a style has no row, so a new Explorer
version cannot ship styles that would put prose into a Style line.

Nothing here reaches an LLM by itself: web/song-style.js builds the Style line
from these terms and writes it into the brief.
"""

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# Instrument names as Style terms. Most are the Explorer's own name with a
# lowercase first letter; these read badly that way.
INSTRUMENT_TERMS = {
    'saz_baglama': 'bağlama',
    '808_style_bass': '808 bass',
    'acoustic_drum_kit': 'acoustic drums',
    'polyphonic_synthesizer': 'polyphonic synth',
    'lead_synthesizer': 'lead synth',
    'fm_synthesizer': 'FM synth',
    'granular_synthesizer': 'granular synth',
    'drone_synthesizer': 'drone synth',
    'chiptune_synthesizer': 'chiptune synth',
    'synthesizer_brass': 'synth brass',
    'latin_timbales': 'timbales',
    'clap_sound': 'claps',
    'electronic_drum_kit': 'electronic drums',
}
KEEP_CAPS = {'Celtic', 'French', 'English', 'Cuban', 'Portuguese', 'Hardanger', 'Saraswati', 'FM'}

# The Explorer's vocabulary, as Style terms. label = the Explorer's name.
TEXTURES = {
    'Dry and close': 'dry close sound',
    'Warm and tape-textured': 'warm tape texture',
    'Bright and detailed': 'bright detailed production',
    'Airy and diffuse': 'airy diffuse texture',
    'Raw and gritty': 'raw gritty sound',
    'Metallic and cold': 'cold metallic tone',
    'Woody and organic': 'woody organic sound',
    'Dense and enveloping': 'dense enveloping layers',
    'Sparse and spacious': 'sparse spacious arrangement',
    'Mechanical and repetitive': 'mechanical repetitive patterns',
    'Unstable and wavering': 'wavering unstable pitch',
    'Intimate chamber acoustics': 'intimate chamber acoustics',
}
EFFECTS = {
    'Palm-muted playing': 'palm-muted guitar',
    'Pizzicato': 'pizzicato strings',
    'Instrumental tremolo': 'tremolo picking',
    'Harmonics': 'harmonics',
    'Glissando': 'glissando slides',
    'Ghost notes': 'ghost notes',
    'Brush playing': 'brushed drums',
    'Drone': 'drone',
    'Ostinato': 'ostinato',
    'Call and response': 'call and response',
    'Unison doubling': 'unison doubling',
    'Countermelody': 'countermelody',
    'Delay': 'echo delay',
    'Reverb': 'lush reverb',
    'Chorus effect': 'chorus effect',
    'Phaser': 'phaser',
    'Flanger': 'flanger',
    'Tremolo effect': 'tremolo effect',
    'Wah-wah': 'wah-wah guitar',
    'Soft saturation': 'soft saturation',
    'Fuzz distortion': 'fuzz distortion',
    'Filter movement': 'filter sweeps',
    'Sample chopping': 'chopped samples',
    'Sidechain-style pumping': 'sidechain pumping',
}
# Vocal directions split in two: a delivery word goes in front of the voice
# ("breathy female vocal"), a backing part is its own term.
DELIVERIES = {
    'Close intimate vocal': 'close intimate',
    'Clear direct vocal': 'clear',
    'Breathy vocal': 'breathy',
    'Raspy vocal': 'raspy',
    'Theatrical vocal delivery': 'theatrical',
    'Declamatory vocal': 'spoken-sung',
    'Ethereal vocal': 'ethereal',
    'Powerful projected vocal': 'powerful',
    'Melismatic vocal': 'melismatic',
    'Rhythmic percussive vocal': 'percussive',
    'Detached vocal delivery': 'detached',
    'Screamed vocal': 'screamed',
}
BACKINGS = {
    'Close vocal harmonies': 'close vocal harmonies',
    'Call-and-response choir': 'call-and-response choir',
    'Wordless choir': 'wordless choir',
    'Processed vocal fragments': 'chopped vocal fragments',
}
# Not in the Explorer. The guide's last slot is mood, groove and production;
# the styles carry groove and production, so mood is the one left to pick.
MOODS = ['uplifting', 'joyful', 'romantic', 'nostalgic', 'melancholic', 'bittersweet',
         'dreamy', 'peaceful', 'energetic', 'defiant', 'dark', 'tense', 'epic',
         'playful', 'sensual', 'haunting']


def lower_first(name):
    first, _, rest = name.partition(' ')
    if first in KEEP_CAPS or first.isupper():
        return name
    return (first[:1].lower() + first[1:]) + (' ' + rest if rest else '')


def instrument_term(inst):
    if inst['id'] in INSTRUMENT_TERMS:
        return INSTRUMENT_TERMS[inst['id']]
    name = inst['name']
    if ', ' in name:  # "Harmonica, diatonic"
        a, b = name.split(', ', 1)
        name = f'{b} {a.lower()}'
    name = name.split(' / ')[0]
    return lower_first(name)


def vocab(src, mapping, what):
    out = []
    for entry in src:
        if entry['name'] not in mapping:
            sys.exit(f'{what}: no term for "{entry["name"]}"')
        out.append({'label': entry['name'], 'term': mapping[entry['name']], 'hint': entry['description']})
    return out


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = sys.argv[1]
    out_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, '..', 'web', 'music-library.json')
    html = open(src, encoding='utf-8').read()
    m = re.search(r'<script id="library-data" type="application/json">(.*?)</script>', html, re.S)
    if not m:
        sys.exit('no library-data block in ' + src)
    lib = json.loads(m.group(1))

    terms = {}
    for line in open(os.path.join(HERE, 'music-library-terms.tsv'), encoding='utf-8'):
        if not line.strip() or line.startswith('#'):
            continue
        cols = line.rstrip('\n').split('\t')
        if len(cols) != 7:
            sys.exit(f'terms row has {len(cols)} columns, want 7: {line!r}')
        sid, genre, delivery, noun, backing, sound, default = cols
        if default not in ('vocal', 'instrumental'):
            sys.exit(f'{sid}: default must be vocal or instrumental')
        terms[sid] = {
            'genre': genre, 'delivery': delivery, 'noun': noun, 'backing': backing,
            'sound': [s.strip() for s in sound.split(';') if s.strip()],
            'default': default,
        }

    instruments = {i['id']: i for i in lib['instruments']}
    styles, missing = [], []
    for fam in lib['families']:
        for b in fam['branches']:
            t = terms.get(b['id'])
            if not t:
                missing.append(b['id'])
                continue
            unknown = [i for i in b['instruments'] if i not in instruments]
            if unknown:
                sys.exit(f'{b["id"]}: unknown instruments {unknown}')
            styles.append({'id': b['id'], 'family': fam['id'], 'name': b['name'],
                           'instruments': b['instruments'], **t})
    if missing:
        sys.exit('no terms row for: ' + ', '.join(missing))
    extra = sorted(set(terms) - {s['id'] for s in styles})
    if extra:
        print('warning: terms rows with no style: ' + ', '.join(extra), file=sys.stderr)

    out = {
        '_comment': [
            'GENERATED - do not hand-edit. Regenerate with:',
            '  python3 -I scripts/import-music-library.py <PromptForge_Music_Style_Explorer_EN.html>',
            'Style terms per style come from scripts/music-library-terms.tsv.',
            'Read by web/song-style.js, which builds a YuE2 Style line and puts it in the brief.',
        ],
        'source': {'title': lib.get('title'), 'version': lib.get('version')},
        'sources': lib.get('sources', []),
        'families': [{'id': f['id'], 'name': f['name'], 'overview': f['overview'], 'palette': f['palette']}
                     for f in lib['families']],
        'styles': styles,
        'instruments': [{'id': i['id'], 'term': instrument_term(i), 'label': i['name'],
                         'group': i['family'], 'hint': i['timbre']} for i in lib['instruments']],
        'genders': [
            {'id': 'female', 'label': 'Female', 'term': 'female'},
            {'id': 'male', 'label': 'Male', 'term': 'male'},
            {'id': 'duet', 'label': 'Duet', 'term': 'male and female duet'},
            {'id': 'choir', 'label': 'Choir', 'term': 'choir'},
            {'id': 'instrumental', 'label': 'Instrumental', 'term': ''},
        ],
        'deliveries': vocab([v for v in lib['vocabulary']['directions_vocales'] if v['name'] in DELIVERIES],
                            DELIVERIES, 'delivery'),
        'backings': vocab([v for v in lib['vocabulary']['directions_vocales'] if v['name'] in BACKINGS],
                          BACKINGS, 'backing'),
        'moods': MOODS,
        'textures': vocab(lib['vocabulary']['textures'], TEXTURES, 'texture'),
        'effects': vocab(lib['vocabulary']['techniques_et_effets'], EFFECTS, 'effect'),
    }
    left = [v['name'] for v in lib['vocabulary']['directions_vocales']
            if v['name'] not in DELIVERIES and v['name'] not in BACKINGS]
    if left:
        sys.exit('vocal directions with no term: ' + ', '.join(left))
    with open(out_path, 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
        fh.write('\n')
    print(f'{len(styles)} styles, {len(out["instruments"])} instruments -> {out_path}')


if __name__ == '__main__':
    main()
