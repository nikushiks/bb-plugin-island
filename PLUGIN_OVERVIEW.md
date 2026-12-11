## What you get

- **Compact notch ears.** Two 32 pt wings sit on either side of the MacBook camera housing without covering neighboring menu bar items: a tiny animated pixel companion colored by agent state on the left (blue while writing or running commands, purple while reading or planning, orange for approvals, cyan for questions, red on errors, green when unread work finishes) and a single count badge on the right. On displays without a notch, it sits flush with the menu bar as a compact mini-notch (68 pt active, 44 pt idle) and automatically moves onto an external monitor when one is connected (`External (auto)` screen mode).
- **Hover overview with quick jump.** Hover or press `Option+Space` to open a 364 pt non-activating panel showing filters (`All`, `Needs`, `Live`, `Done`), a detail card for the top thread with inline quick reply, and compact rows for remaining sessions with optional subtasks and context percentage. Click any row to bring BB to the front on that exact thread, or rest briefly over a finished unread row to open it on hover (toggleable with `Open done on hover`).
- **Two-way request cards.** Handle pending permission requests (with line-numbered diffs and `Cmd+Y` / `Cmd+N`), question prompts (numbered options with `Cmd+1` to `Cmd+9`, custom answers, and skip), and Markdown plan reviews (reject, feedback note, or approve) straight from the notch.
- **Quiet completion logic.** Threads waiting on an active BB workflow run, background task, child thread, or queued message stay listed as running instead of triggering premature alerts. Completed chimes wait 2.5 seconds and fire only once for unread root threads with a reply; error alerts wait 1.5 seconds so automatic retries stay silent.
- **Soft synthesized sounds.** Ships with quiet sine-based chimes by default (`soft` mode at volume `0.18`), plus `8-bit`, macOS `system`, custom audio folders, and `off`. Suppresses alerts for 5 seconds after wake or unlock and holds notifications while the screen is locked.
- **Appearance and controls.** Switch between hardware-matched Black and macOS Liquid Glass inside the inline settings tabs (`Display`, `Behavior`, `Sounds`, `About`), toggle the menu bar accessory icon, or turn off the pixel companion for a plain status dot.

## How it works

BB compiles the bundled Swift 6 helper (`BBIsland.app`, AppKit, SwiftUI, and AVFoundation, with zero third-party Swift dependencies) inside the plugin's own data directory, ad-hoc signs it, and starts or stops it with the plugin lifecycle. Subsequent starts reuse the compiled bundle when its source SHA-256 fingerprint matches.

```sh
bb plugin install island
bb island status --json
bb island snapshot
```

## Requirements

- macOS 14 or later (Apple Silicon or Intel). Automatically moves to a connected external display flush with its menu bar and returns to the MacBook camera notch when unplugged.
- Xcode Command Line Tools (`xcrun swift` and `codesign`) for the one-time local build of the helper app.
- BB 0.51 or later. No Accessibility permission, external service, account, or API key is required.

## Privacy

The helper connects only to BB on `127.0.0.1` using BB's plugin HTTP token handed over `stdin` (never passed in command-line arguments or saved to disk). Neither the plugin nor the native helper makes external network requests.
