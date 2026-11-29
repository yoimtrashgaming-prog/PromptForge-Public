// User reference choices are context, not a second prompt-writing contract.
// Picture numbering must match the attachment lane in references.mjs.
import { labelsFor } from './references.mjs';

const ROLES = {
  character: 'Character', place: 'Place', style: 'Style',
  'first-frame': 'First frame', 'last-frame': 'Last frame', pose: 'Pose',
};
const text = (value) => String(value ?? '').trim();

export const PICTURE_CONTEXT_READER = 'Provide a factual visual description of the attached image for another model, using the user brief and reference notes as context. Describe visible people, objects, composition, rendering and lighting. If the image is unreadable, answer UNAVAILABLE.';

export function pictureHintUnits(references = [], pictureOffset = 0) {
  let picture = pictureOffset;
  return references.flatMap((ref) => {
    if (labelsFor(ref)[0] !== 'Picture') return [];
    const tag = `<Picture ${++picture}>`;
    return [{ tag, role: 'picture-context-v1', labels: [tag], refs: [ref] }];
  });
}

/** No Subject labels, retention values, inferred roles or output instructions. */
export function pictureHintLines(references = [], { readings = new Map(), cards = new Map(), pictureOffset = 0 } = {}) {
  const lines = ['', 'Reference information supplied by the user:'];
  for (const unit of pictureHintUnits(references, pictureOffset)) {
    const ref = unit.refs[0];
    const kinds = Array.isArray(ref.picture_kinds) ? ref.picture_kinds : [];
    const general = kinds.includes('general');
    lines.push(`- ${unit.tag}`);
    const roles = general ? [] : kinds.map((kind) => ROLES[kind]).filter(Boolean);
    if (roles.length) lines.push(`  User-selected role: ${roles.join(', ')}`);
    const people = !general && kinds.some((kind) => kind === 'character' || kind === 'pose' || kind.endsWith('-frame'))
      ? [...new Set((ref.who ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
    if (people.length) {
      const label = kinds.includes('pose') ? 'User-selected characters for this pose' : 'User-identified characters';
      lines.push(`  ${label}: ${people.map((n) => `Character ${n}`).join(', ')}`);
      if (ref.who_axis) lines.push(`  User-selected order: ${{ x: 'left to right', y: 'top to bottom', z: 'front to back' }[ref.who_axis] ?? ref.who_axis}`);
      for (const n of people) {
        if (text(ref.who_hints?.[n])) lines.push(`  User identification of Character ${n}: ${text(ref.who_hints[n])}`);
        if (text(cards.get(n))) lines.push(`  User description of Character ${n}: ${text(cards.get(n))}`);
      }
      for (const box of ref.boxes ?? []) {
        if (people.includes(box.n) && Array.isArray(box.box)) lines.push(`  User box for Character ${box.n} (normalized x1, y1, x2, y2): ${box.box.join(', ')}`);
      }
    }
    // Preserve notes verbatim: their meaning is decided by the writer and skill.
    if (text(ref.keep)) lines.push(`  User indication: ${text(ref.keep)}`);
    if (text(ref.drop)) lines.push(`  User exclusions: ${text(ref.drop)}`);
    const picture = Number(unit.tag.match(/\d+/)[0]);
    for (const kind of general ? ['general'] : kinds) {
      const key = ['general', 'pose'].includes(kind) ? `${kind}@${picture}` : kind;
      if (text(cards.get(key))) lines.push(`  User description: ${text(cards.get(key))}`);
    }
    if (text(readings.get(unit.tag))) lines.push(`  Image-reader observation: ${text(readings.get(unit.tag))}`);
  }
  return lines;
}

export function pictureObservationMessage(unit, brief = '') {
  const pictureOffset = Number(unit.tag.match(/\d+/)[0]) - 1;
  return [`User brief: ${text(brief)}`, ...pictureHintLines(unit.refs, { pictureOffset })].join('\n');
}
