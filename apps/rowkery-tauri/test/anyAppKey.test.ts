import { describe, expect, it } from "vitest";
import { keysRefused } from "../src/anyAppKey";
import { acceleratorFor, chordOf } from "../src/commands";

const press = (code: string, held = "") => ({
  code,
  metaKey: held.includes("⌘"),
  ctrlKey: held.includes("⌃"),
  altKey: held.includes("⌥"),
  shiftKey: held.includes("⇧"),
});

describe("chordOf", () => {
  it.each([
    ["KeyK", "⌥⌘", "Alt+Mod+K"],
    ["Digit7", "⌃⇧", "Ctrl+Shift+7"],
    ["F13", "⌃⌘", "Ctrl+Mod+F13"],
    ["Space", "⌃⌥", "Ctrl+Alt+Space"],
    ["AltLeft", "⌥⌘", null],
    ["Quote", "⌥⌘", null],
    ["NumpadEnter", "⌥⌘", null],
  ])("%s with %s is %s on a Mac", (code, held, chord) => expect(chordOf(press(code, held), true)).toBe(chord));

  it("reads Ctrl as the main modifier elsewhere", () => {
    expect(chordOf(press("KeyK", "⌃⌥"), false)).toBe("Alt+Mod+K");
    expect(chordOf(press("KeyK", "⌘⌥"), false)).toBeNull();
  });

  it("goes to the shell as an accelerator", () => {
    expect(acceleratorFor({ mac: "Ctrl+Alt+Mod+K" })).toBe("CmdOrCtrl+Ctrl+Alt+K");
  });
});

describe("keysRefused", () => {
  it.each(["Alt+Mod+K", "Ctrl+Alt+Space", "Ctrl+Mod+F13"])("takes %s", (mac) => expect(keysRefused({ mac }, true)).toBeNull());
  it.each(["Mod+C", "K", "Shift+K", "Alt+Shift+K"])("%s would be gone from every app", (mac) =>
    expect(keysRefused({ mac }, true)).toMatch(/^Hold/),
  );
  it("names what has the keys already", () => {
    expect(keysRefused({ mac: "Shift+Mod+O" }, true)).toMatch(/^⇧⌘O is .* in Rowkery$/);
    expect(keysRefused({ mac: "Alt+Mod+H" }, true)).toBe("⌥⌘H is taken by macOS");
    expect(keysRefused({ mac: "Shift+Mod+4" }, true)).toBe("⇧⌘4 is taken by macOS");
    expect(keysRefused({ mac: "Alt+Mod+Z" }, true)).toBe("⌥⌘Z is Undo in Rowkery");
  });
});
