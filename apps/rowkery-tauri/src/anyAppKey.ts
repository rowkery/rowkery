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

/** Whether the system refused the saved keys when Rowkery last asked for them. */
let refused = false;
export function useAnyAppKeyRefused(): boolean {
  return useSyncExternalStore(subscribe, () => refused);
}

/** One call at a time, each reading what the one before it saved. */
let last: Promise<unknown> = Promise.resolve();
function inTurn(run: () => Promise<void>): Promise<void> {
  const ran = last.then(run);
  last = ran.catch(() => {});
  return ran;
}

const hold = (chord: string | null) => invoke<void>("set_any_app_key", { keys: chord && acceleratorFor({ mac: chord }) });

/** Takes the keys system-wide and saves them (null: off). Rejects, saving nothing, when the system refuses them. */
export const setAnyAppKey = (chord: string | null) =>
  inTurn(async () => {
    await hold(chord);
    writeKey(KEY, chord ?? undefined);
    refused = false;
    for (const l of listeners) l();
  });

/** Lets go of the saved keys while others are recorded. */
export const releaseAnyAppKey = () => inTurn(() => hold(null));

/** Takes the saved keys, if any: at launch, and once recording ends. */
export const holdAnyAppKey = () =>
  inTurn(async () => {
    const chord = anyAppKey();
    if (!chord) return;
    try {
      await hold(chord);
      refused = false;
    } catch (e) {
      refused = true;
      throw e;
    } finally {
      for (const l of listeners) l();
    }
  });

/** While keys are recorded, a menu item's accelerator is refused like any other of Rowkery's keys, not run (main.tsx). */
export const recording: { menuPick: ((id: string) => void) | null } = { menuPick: null };

/** Keys Rowkery answers outside the registry: a toast's Undo, the sidebar's second chord. */
const OWN: Record<string, string> = { "Alt+Mod+Z": "Undo", "Ctrl+Mod+S": "Toggle sidebar" };
/** What macOS does with them anywhere: lock, log out, screenshots, emoji. */
const SYSTEM = ["⌃⌘Q", "⇧⌘Q", "⇧⌘3", "⇧⌘4", "⇧⌘5", "⌃⌘Space", ...PREDEFINED_MAC_CHORDS];

/** Why these keys can't be the ones, or null when they can. */
export function keysRefused(chord: Chord, mac: boolean): string | null {
  const keys = formatChord(chord, mac);
  const mods = chord.mac.split("+").slice(0, -1);
  // ⌘C or ⇧K would be gone from every app (any_app_key.rs refuses them too).
  if (mods.length < 2 || !(mods.includes("Mod") || mods.includes("Ctrl")))
    return mac ? "Hold ⌘ or ⌃ and one more of ⌃ ⌥ ⇧ ⌘" : "Hold Ctrl and Alt or Shift";
  const command = COMMANDS.find((c) => {
    const at = chordFor(c);
    return at && formatChord(at, mac) === keys;
  });
  const own = command ? (typeof command.title === "string" ? command.title.replace("…", "") : "taken") : OWN[chord.mac];
  if (own) return `${keys} is ${own} in Rowkery`;
  return mac && SYSTEM.includes(keys) ? `${keys} is taken by macOS` : null;
}
