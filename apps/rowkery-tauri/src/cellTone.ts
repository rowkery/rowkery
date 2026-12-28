/**
 * Long IDs read by what sets them apart (2026-12-28): the start every ID in
 * view shares steps back, and against a selected one, every character they
 * have in common. An ID is never cut in the middle.
 */

/** The longest ID a column widens to show whole: a SHA-512 in hex. */
export const ID_MAX_CHARS = 128;
/** Shorter words read whole at a glance. */
const ID_MIN_CHARS = 12;
/** A shared start shorter than this is chance (two random UUIDs often begin alike). */
const SHARED_MIN_CHARS = 4;

/** One long word with a digit in it: a UUID, a hash, `pi_3Qx…`, `ORD-2026-00041`. Not a URL, a path or an email. */
export function isIdText(text: string): boolean {
  return text.length >= ID_MIN_CHARS && text.length <= ID_MAX_CHARS && /^[\w.:+=~-]*\d[\w.:+=~-]*$/.test(text);
}

/** How many characters all of `ids` begin with; 0 when it says nothing (too few, or all the same). */
export function sharedStart(ids: readonly string[]): number {
  const first = ids[0];
  if (first === undefined) return 0;
  let n = first.length;
  let differ = false;
  for (const id of ids) {
    if (id === first) continue;
    differ = true;
    let i = 0;
    while (i < n && id[i] === first[i]) i++;
    n = i;
  }
  return differ && n >= SHARED_MIN_CHARS ? n : 0;
}

/** `text` in runs, `dim` where a run has nothing to tell: `shared` characters at the start, or those `against` has in the same place. */
export function idParts(text: string, shared: number, against?: string): { text: string; dim: boolean }[] {
  const parts: { text: string; dim: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const dim = against === undefined ? i < shared : text[i] === against[i];
    const last = parts[parts.length - 1];
    if (last?.dim === dim) last.text += text[i];
    else parts.push({ text: text[i]!, dim });
  }
  return parts;
}
