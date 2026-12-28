//! The shortcut that brings Rowkery forward with ⌘K open from any app. The
//! page keeps the keys (`anyAppKey.ts`) and hands them over at launch and when
//! they change. Off until the user records some; until then the plugin isn't
//! even loaded. The clipboard is never read here: the user pastes.

use std::str::FromStr;

use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{
    Builder, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
};

/// Takes `keys` (an accelerator, `CmdOrCtrl+Alt+K`) system-wide in place of
/// the ones before, or none. Not `async`: macOS wants the plugin made on the
/// main thread, where Tauri runs such a command.
#[tauri::command]
pub fn set_any_app_key(app: AppHandle, keys: Option<String>) -> Result<(), String> {
    use tauri::Manager;
    let loaded = app
        .try_state::<tauri_plugin_global_shortcut::GlobalShortcut<tauri::Wry>>()
        .is_some();
    if loaded {
        app.global_shortcut()
            .unregister_all()
            .map_err(|e| e.to_string())?;
    }
    let Some(keys) = keys else { return Ok(()) };
    let shortcut = parse(&keys)?;
    if !loaded {
        let plugin = Builder::new().with_handler(|app, _, event| {
            if event.state() == ShortcutState::Pressed {
                crate::come_forward(app);
                let _ = app.emit("any-app-key", ());
            }
        });
        app.plugin(plugin.build()).map_err(|e| e.to_string())?;
    }
    app.global_shortcut()
        .register(shortcut)
        .map_err(|e| e.to_string())
}

/// The keys, unless every app needs them: ⌘ or ⌃ and one more modifier, as
/// `keysRefused` (anyAppKey.ts) asks for.
fn parse(keys: &str) -> Result<Shortcut, String> {
    let shortcut = Shortcut::from_str(keys).map_err(|e| e.to_string())?;
    let main = Modifiers::SUPER | Modifiers::CONTROL;
    if !shortcut.mods.intersects(main) || shortcut.mods.iter().count() < 2 {
        return Err("Needs ⌘ or ⌃ and one more modifier".into());
    }
    Ok(shortcut)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every key name `chordOf` (commands.ts) can hand over.
    #[test]
    fn the_pages_key_names_parse() {
        let named = [
            "Enter",
            "Backspace",
            "Space",
            ".",
            ",",
            "/",
            "[",
            "]",
            "Left",
            "Right",
            "Up",
            "Down",
        ];
        let named = named.into_iter().map(String::from);
        let letters = ('A'..='Z').chain('0'..='9').map(String::from);
        for key in named
            .chain(letters)
            .chain((1..=20).map(|n| format!("F{n}")))
        {
            let keys = format!("CmdOrCtrl+Ctrl+Alt+Shift+{key}");
            assert!(parse(&keys).is_ok(), "{keys}");
        }
        for keys in ["K", "CmdOrCtrl+V", "Alt+Shift+K"] {
            assert!(parse(keys).is_err(), "{keys}");
        }
    }
}
