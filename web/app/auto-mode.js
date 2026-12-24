// Which mode Auto detect picks, for the page to say before Generate.
//
// The server settles it (resolveAutoMode in server/references.mjs, after
// applyPictureLabels); this is the same rule read off what the page is about
// to send, and scripts/test-auto-mode.mjs holds the two together over every
// mix of files. Pure: no DOM.

/** @param {Array<{kind: string, kinds?: string[]}>} files what will be sent, in order */
export function autoModeOf(files = []) {
  if (!files.length) return 'T2VA';
  if (files.some((f) => f.kind !== 'image')) return 'REF2VA';
  // A picture is only a frame when it is nothing else: a character who is
  // also the first frame is a reference that opens the video.
  const ends = files.map((f) => {
    const kinds = f.kinds ?? [];
    if (!kinds.length || kinds.some((k) => k !== 'first-frame' && k !== 'last-frame')) return null;
    return kinds.includes('first-frame') ? 'first' : 'last';
  });
  if (ends.includes(null)) return 'REF2VA';
  if (ends.length === 1) return ends[0] === 'last' ? 'L2VA' : 'I2VA';
  return ends.length === 2 && ends.includes('first') && ends.includes('last') ? 'FL2VA' : 'REF2VA';
}

/**
 * What a picture nobody has labelled is taken for. The owner's rule (30 Sep
 * 2026): one picture is I2VA, two or more are REF2VA. It was lost when every
 * new picture began as Character 1, which reads as "not a frame".
 */
export const guessedKind = (files = []) =>
  (files.length === 1 && files[0].kind === 'image' ? 'first-frame' : 'character');

/** The mode in words, for the line under the mode buttons. */
export const AUTO_SAYS = {
  T2VA: 'no pictures, so it is written from your words alone.',
  I2VA: 'the video starts on your picture.',
  L2VA: 'the video ends on your picture.',
  FL2VA: 'the video goes from the first frame to the last.',
  REF2VA: 'your files are references for a new scene.',
};
