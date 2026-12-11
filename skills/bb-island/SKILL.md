---
name: bb-island
description: Inspect or manage the BB Island native macOS notch companion, its connection, settings, and sounds.
---

# BB Island

Run `bb island status --json` to inspect the helper PID, source fingerprint, last applied snapshot revision, last contact, thread counts and last service error. `bb island snapshot` shows up to 30 visible threads by priority with their provider. Add `--json` for IDs, totals and activity kind.

Use `bb island start` or `stop` to persist the helper preference, `restart` to relaunch and `rebuild` to compile and sign the current native source before launch. Menu → Quit Helper exits the current helper. The plugin keeps serving snapshots.

## Using the island

The collapsed island sits in the camera notch: the pixel companion on the left, one count badge on the right. Companion colours follow state: blue working, purple exploring or plan review, orange permission, cyan question, green done, red failed, grey idle.

Hover over the notch or press Option-Space. Escape closes the panel or a reply field. Pin holds it open. The list promotes one session to a detail card; the arrow keys or the row chevron change which. Click a row to jump into BB, or into its waiting request. Request layers have a stepper when several wait. Command-Y and Command-N allow or deny, Command-1 through Command-9 pick answer options, Command-Return submits. Plan feedback queues a reply and leaves the review open. Provider-defined requests with custom renderers open in BB.

## Settings

Open the gear, the menu bar Settings item, or BB's plugin configuration. Display covers the panel look (Black or Liquid Glass with a darkness slider), target screen, pixel companion, idle hiding, menu bar icon, subtasks and context size. Behavior covers attention expansion, hover dwell, open done on hover, toast duration and recent idle threads. Sounds offers Soft (default), 8-bit, System, Custom and Off, with volume, focus muting and per-event previews. For custom cues, name each file approval, question, plan, completed or error with a supported audio extension. Native Enabled is the persistent helper switch.

## Local connection

BB's SDK supplies the plugin token in memory. The service passes it through the child's stdin. The accessory app uses a loopback HTTP session with the token in a header, accepts revision updates through SSE and uses long polling during recovery. The global hotkey uses Carbon. Read diagnostics without retrieving or printing the token. Actions affecting a BB thread require a user gesture in the panel or a deliberately authenticated API call.
