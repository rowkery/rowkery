import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AgentIcon, DownloadIcon, KeyboardIcon } from "./icons";
import { PageBack, usePageFocus } from "./Inspector";
import { KEYMAPS, KEYMAP_CHORDS, setKeymap, useKeymap } from "./keymaps";
import {
  holdAnyAppKey,
  keysRefused,
  recording as recorder,
  releaseAnyAppKey,
  setAnyAppKey,
  useAnyAppKey,
  useAnyAppKeyRefused,
} from "./anyAppKey";
import { chordOf, commandById, formatChord, keysFor } from "./commands";
import { Keys } from "./Keys";
import { useGlideHover } from "./motion";
import { isMacPlatform } from "./platform";
import { loadAppInfo } from "./report";
import { THEME_SETTINGS, setThemeSetting, useTheme } from "./theme";
import {
  UPDATE_PREFS,
  downloadUpdate,
  lookForUpdate,
  restartToUpdate,
  setUpdatePref,
  updateWaiting,
  useUpdatePref,
  useUpdateState,
  type UpdateState,
} from "./updates";
import "./SettingsPage.css";

export type SettingsSection = "updates" | "appearance" | "keyboard" | "agents";

/**
 * Settings (2026-10-17): a page in place of the window, as Agents is (the
 * schema column hides under it). Categories down the left, the picked one's
 * settings on the right. Each choice is a card; picking it applies at once
 * and saves to config.json. Agents (2026-10-17) holds sharing: the switches
 * and access a connection is set up with once. The head's first control
 * names the window it goes back to; Esc or ⌘W does the same.
 */
export function SettingsPage({
  section,
  onSection,
  onShortcuts,
  runningQueries,
  sharing,
  backTo,
  onClose,
}: {
  section: SettingsSection;
  onSection: (s: SettingsSection) => void;
  /** The shortcut sheet, over the page. */
  onShortcuts: () => void;
  /** Queries running in every window: Check now's Restart waits for them. */
  runningQueries: () => number;
  /** Settings › Agents: the sharing controls, from App. */
  sharing: ReactNode;
  /** The window the page returns to, named on the way out. */
  backTo: string;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  useGlideHover(navRef, ".st-nav-row");
  const update = useUpdateState();
  const pref = useUpdatePref();

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  usePageFocus(rootRef);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const sections: { id: SettingsSection; label: string; icon: ReactNode; dot?: boolean }[] = [
    { id: "updates", label: "Updates", icon: <DownloadIcon size={14} />, dot: updateWaiting(update, pref) },
    { id: "appearance", label: "Appearance", icon: <AutoIcon /> },
    { id: "keyboard", label: "Keyboard", icon: <KeyboardIcon size={14} /> },
    { id: "agents", label: "Agents", icon: <AgentIcon size={14} /> },
  ];

  return (
    <section
      ref={rootRef}
      className="settings-page"
      data-testid="settings-page"
      data-section={section}
      aria-label="Settings"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className="ag-head">
        <PageBack to={backTo} onBack={onClose} />
        <h1 className="ag-title">Settings</h1>
      </header>
      <div className="st-body">
        <nav ref={navRef} className="st-nav" aria-label="Settings">
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              className="st-nav-row"
              data-st-section={s.id}
              aria-current={section === s.id ? "page" : undefined}
              onClick={() => onSection(s.id)}
            >
              {s.icon}
              <span>{s.label}</span>
              {s.dot && <span className="st-dot" data-testid="st-update-dot" aria-label="An update waits" />}
            </button>
          ))}
        </nav>
        <div className="st-main">
          <div className="st-pane" key={section} data-wide={section === "agents" ? "" : undefined}>
            {section === "updates" && <UpdatesSection update={update} pref={pref} runningQueries={runningQueries} />}
            {section === "appearance" && <AppearanceSection />}
            {section === "keyboard" && <KeyboardSection onShortcuts={onShortcuts} />}
            {section === "agents" && sharing}
          </div>
        </div>
      </div>
    </section>
  );
}

function UpdatesSection({
  update,
  pref,
  runningQueries,
}: {
  update: UpdateState;
  pref: ReturnType<typeof useUpdatePref>;
  runningQueries: () => number;
}) {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void loadAppInfo().then((info) => live && setVersion(!info?.version || info.version === "unknown" ? null : info.version));
    return () => {
      live = false;
    };
  }, []);
  const mine = version ? `Rowkery ${version}` : "Rowkery";
  const check = (
    <button type="button" className="mcp-btn" data-st-check onClick={() => void lookForUpdate(true, runningQueries)}>
      Check now
    </button>
  );
  let status: ReactNode;
  switch (update.phase) {
    case "available":
      status = (
        <>
          <b key="available">Rowkery {update.version} is out</b>
          {version && <span className="st-sub">you have {version}</span>}
          <span className="mcp-grow" />
          <button type="button" className="mcp-btn ink" data-st-download onClick={() => void downloadUpdate()}>
            Download
          </button>
        </>
      );
      break;
    case "downloading":
      status = (
        <>
          <b key="downloading">Downloading Rowkery {update.version}…</b>
          <span className="mcp-grow" />
        </>
      );
      break;
    case "ready":
      status = (
        <>
          <b key="ready">Rowkery {update.version} is ready</b>
          <span className="st-sub">or it installs when you quit</span>
          <span className="mcp-grow" />
          <button type="button" className="mcp-btn ink" data-st-restart onClick={restartToUpdate}>
            Restart
          </button>
        </>
      );
      break;
    default:
      status = (
        <>
          <b>{mine}</b>
          <span className="st-sub" key={update.phase}>
            {update.phase === "checking"
              ? "checking…"
              : update.phase === "up-to-date"
                ? "up to date"
                : update.phase === "off"
                  ? "this build doesn't update itself"
                  : update.phase === "error"
                    ? "couldn't check"
                    : ""}
          </span>
          <span className="mcp-grow" />
          {check}
        </>
      );
  }
  const notes = (update.phase === "available" || update.phase === "downloading" || update.phase === "ready") && update.notes;
  return (
    <>
      <h2 className="st-h2">Updates</h2>
      <div className="st-status" data-testid="st-update-status" data-phase={update.phase}>
        {status}
      </div>
      {notes && <pre className="st-notes" data-testid="st-notes">{notes}</pre>}
      <Cards
        label="When a new version is out"
        name="update-pref"
        value={pref}
        options={UPDATE_PREFS.map((p) => ({ value: p.value, label: p.label, detail: p.detail }))}
        onPick={setUpdatePref}
      />
    </>
  );
}

function AppearanceSection() {
  const { setting } = useTheme();
  const mac = isMacPlatform();
  return (
    <>
      <h2 className="st-h2">Appearance</h2>
      <Cards
        label="Theme"
        name="theme"
        value={setting}
        options={THEME_SETTINGS.map((t) => ({
          value: t.value,
          label: t.value === "auto" ? "Auto" : t.label,
          detail: t.value === "auto" ? (mac ? "Follows macOS" : "Follows the system") : undefined,
        }))}
        onPick={setThemeSetting}
      />
    </>
  );
}

function KeyboardSection({ onShortcuts }: { onShortcuts: () => void }) {
  const keymap = useKeymap();
  return (
    <>
      <h2 className="st-h2">Keyboard</h2>
      <Cards
        label="Keys"
        name="keymap"
        value={keymap}
        options={KEYMAPS.map((k) => ({
          value: k.id,
          label: k.label,
          detail: k.id === "rowkery" ? undefined : `${Object.keys(KEYMAP_CHORDS[k.id]).length} keys as in ${k.label}`,
        }))}
        onPick={setKeymap}
      />
      <AnyAppKey />
      <div className="st-row">
        <button type="button" className="mcp-btn quiet" data-st-shortcuts onClick={onShortcuts}>
          All keyboard shortcuts
        </button>
      </div>
    </>
  );
}

/**
 * The keys that open ⌘K from any app: off until recorded. Recording lets go
 * of the current ones, so pressing them again reaches the page.
 */
function AnyAppKey() {
  const saved = useAnyAppKey();
  const mac = isMacPlatform();
  const notHeld = useAnyAppKeyRefused();
  useKeymap(); // Another keymap may use the saved keys.
  const [recording, setRecording] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // However recording ends (keys, Esc, a click elsewhere, the page closing),
  // the saved ones, new or old, work again.
  useEffect(() => {
    if (!recording) return;
    recorder.menuPick = (id) => {
      const chord = commandById(id)?.chord;
      if (chord) setProblem(keysRefused(chord, mac));
    };
    void releaseAnyAppKey().catch(() => {});
    return () => {
      recorder.menuPick = null;
      void holdAnyAppKey().catch(() => {});
    };
  }, [recording, mac]);
  const set = (chord: string | null) =>
    setAnyAppKey(chord)
      .then(
        () => setProblem(null),
        () => setProblem(chord ? `${formatChord({ mac: chord }, mac)} can't be used` : "Couldn't turn it off"),
      )
      .finally(() => setRecording(false));
  const start = () => {
    setProblem(null);
    setRecording(true);
  };
  const stop = () => {
    setProblem(null);
    setRecording(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!recording || (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat || /^(Shift|Control|Alt|Meta|OS)/.test(e.code) || e.key === "CapsLock") return;
    if (e.key === "Escape") return stop();
    const chord = chordOf(e, mac);
    const refused = chord ? keysRefused({ mac: chord }, mac) : "Use a letter, a digit, an arrow or an F key";
    if (refused) setProblem(refused);
    else void set(chord);
  };
  const wrong =
    problem ?? (saved && !recording ? (notHeld ? "The system wouldn't take these keys" : keysRefused({ mac: saved }, mac)) : null);
  return (
    <div className="st-group" role="group" aria-label="Open Rowkery from any app" data-st-any-app>
      <h3 className="st-h3">From any app</h3>
      <div className="st-any-app">
        <span className="st-card-label">Open {keysFor("command-palette", mac)}</span>
        <span className="st-card-detail" role="status" data-st-problem={wrong ? "" : undefined}>
          {wrong ?? "ready to paste an ID"}
        </span>
        <span className="mcp-grow" />
        {saved && !recording && (
          <button type="button" className="mcp-btn quiet" data-st-any-app-off onClick={() => void set(null).then(() => buttonRef.current?.focus())}>
            Turn off
          </button>
        )}
        <button
          ref={buttonRef}
          type="button"
          className="mcp-btn"
          data-st-record={recording ? "recording" : "idle"}
          aria-label={saved && !recording ? `${formatChord({ mac: saved }, mac)}, record other keys` : undefined}
          // Pressed again it stops recording, not through a blur the click would undo.
          onMouseDown={(e) => recording && e.preventDefault()}
          onClick={(e) => {
            // WebKit doesn't focus a clicked button, and the keys go to the focus.
            e.currentTarget.focus();
            if (recording) stop();
            else start();
          }}
          onKeyDown={onKeyDown}
          onBlur={() => recording && stop()}
        >
          {recording ? "Press the keys…" : saved ? <Keys text={formatChord({ mac: saved }, mac)} /> : "Record keys"}
        </button>
      </div>
    </div>
  );
}

/** One choice of several: radio cards, the picked one orange-ringed. */
function Cards<T extends string>({
  label,
  name,
  value,
  options,
  onPick,
}: {
  label: string;
  name: string;
  value: T;
  options: { value: T; label: string; detail?: string }[];
  onPick: (v: T) => void;
}) {
  return (
    <div className="st-group" role="radiogroup" aria-label={label} data-st-group={name}>
      <h3 className="st-h3">{label}</h3>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          className="st-card"
          data-st-option={o.value}
          aria-checked={o.value === value}
          onClick={() => onPick(o.value)}
        >
          <span className="st-radio" aria-hidden />
          <span className="st-card-label">{o.label}</span>
          {o.detail && <span className="st-card-detail">{o.detail}</span>}
        </button>
      ))}
    </div>
  );
}

/** Appearance's mark: the half disc the foot shows for Auto. */
function AutoIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none" />
    </svg>
  );
}
