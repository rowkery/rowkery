import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { COMMANDS, PREDEFINED_MAC_CHORDS, acceleratorFor, chordFor, formatChord, type Chord } from "./commands";
import { readKey, writeKey } from "./persist";

/**
 * The keys that bring Rowkery forward with ⌘K open from any app
 * (any_app_key.rs). Off until recorded in Settings › Keyboard, because while
 * they're on no other app gets them.
 */
const KEY = "rowkery.anyAppKey";
const listeners = new Set<() => void>();

/** The recorded chord, in `Chord.mac` form (`Alt+Mod+K`), or null while off. */
export function anyAppKey(): string | null {
  const v = readKey(KEY);
  return typeof v === "string" && v ? v : null;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useAnyAppKey(): string | null {
  return useSyncExternalStore(subscribe, anyAppKey, anyAppKey);
}

/** Takes `chord` system-wide without saving it, or lets go of any with null. */
export function holdAnyAppKey(chord: string | null): Promise<void> {
  return invoke("set_any_app_key", { keys: chord && acceleratorFor({ mac: chord }) });
}

/** Takes the keys and saves them. Rejects, saving nothing, when the system refuses them. */
export async function setAnyAppKey(chord: string | null): Promise<void> {
  await holdAnyAppKey(chord);
  writeKey(KEY, chord ?? undefined);
  for (const l of listeners) l();
}

/** Why these keys can't be the ones, or null when they can. */
export function keysRefused(chord: Chord, mac: boolean): string | null {
  const keys = formatChord(chord, mac);
  const mods = chord.mac.split("+").slice(0, -1);
  // ⌘C or ⇧K would be gone from every app.
  if (mods.length < 2 || !(mods.includes("Mod") || mods.includes("Ctrl")))
    return mac ? "Hold ⌘ or ⌃ and one more of ⌃ ⌥ ⇧ ⌘" : "Hold Ctrl and Alt or Shift";
  const own = COMMANDS.find((c) => {
    const at = chordFor(c);
    return at && formatChord(at, mac) === keys;
  });
  if (own) return `${keys} is ${typeof own.title === "string" ? own.title.replace("…", "") : "taken"} in Rowkery`;
  return mac && PREDEFINED_MAC_CHORDS.includes(keys) ? `${keys} is taken by macOS` : null;
}
