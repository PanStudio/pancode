---
name: keys
description: "Teaches PanCode TUI keyboard shortcuts from the live effective keymap, including the operator's overrides and terminal-specific host hints. Use when asked how to do something from the keyboard or which key triggers an action."
metadata:
  pancode-triggers: "how do I switch models from the keyboard; keyboard shortcut; keybinding; what key opens; show keymap; shortcut for"
---

# Keys

Never quote a keybinding, chord, or menu letter from memory. Every shortcut you name must come from the live keymap read made in this turn.

## Live read

Call `context(scope="keys")` (optionally with `query` to narrow to an action, or omit `query` to inspect the full keymap).

## Teaching from the live keymap

- Report the effective binding (`keys` / `actionLabel`) returned for the action, noting when `source` is `"user"` (an operator override) or when `disabled` is `true` (unbound).
- Mention `leader` and `hostHint` when relevant (for example when a terminal intercepts Alt chords).
- Surface any `conflicts`, `invalidBindings`, or `platformWarnings` reported by the keymap read if they affect the action the operator asked about.
- When the operator just performed an action by hand (for example with a slash command) and a shortcut exists in the live keymap, show the exact key from the read.
- If `context(scope="keys")` reports unavailable, direct the operator to `/help` or `?` on an empty composer instead of guessing a key.
