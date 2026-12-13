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

## Harness Lock: Touch ID at the Mac, password card away from it

A thread blocked by the Harness Lock shows an orange notch card; **Unlock 12h** asks for Touch ID. When `/usr/local/libexec/zinit-harness-lock` is installed (root:wheel, the whole path root-owned, sha256 equal to `HELPER_SHA256` in `lib/helper.ts`), the card runs that root helper with `--request <id> --via touch-id` from an empty environment. Without it, it runs `agent-kit/bin/harness-lock` exactly as before. Nika installs the helper once with `agent-kit/root/install-helper` (see `agent-kit/root/README.md`).

The setting `remoteApproval` (BB plugin configuration only; the notch helper cannot change it) adds a password card for when Nika is away:

- `off` (default): notch only. Keep it off until the Harness Lock also protects BB plugin code, `~/.bb/bb.db`, `/Applications/bb.app` and the `bb plugin config|token|install…` commands (B1 in the design).
- `away`: a card opens on the blocked root thread when the screen is locked, or when the notch card has waited 2 minutes.
- `always`: a card opens at once.

The card is a BB form in the thread's composer (web, desktop, the bb app). BB's own push for the form names the tool and target; a hidden thread, or one already read on another device, gets one explicit push unless it is muted. Nika types the Mac password, picks 2 h or 12 h and taps **Одобрить**; **Отклонить** drops the request like the notch's Deny; **Не сейчас** closes only the card.

The browser encrypts the password with a one-use RSA-OAEP key the plugin made for this card (label card|request|nonce); only ciphertext travels. The plugin decrypts it to bytes, refuses anything empty, over 256 bytes or with a newline, locks the screen if needed (`pmset displaysleepnow`, at most once a minute), and writes it once to the stdin of `/usr/bin/sudo -S -k -p "" -- <helper> unlock <root> --request <id> --hours <h> --via password` with a 60 s limit. The thread and request always come from the card, never from the caller. The password path never uses the CLI fallback (`helper_missing`).

Limits: one card per request id (at most one new card per root thread every 2 minutes), 30 minutes per request, 3 wrong passwords freeze a request for 10 minutes, 6 wrong in an hour pause every card and push one warning. Counters live in plugin kv and in memory (whichever is higher wins), so a reload or a kv edit does not reset them. Plugins may not call `harnessLock.*`.

Diagnostics: the plugin log has `remote_card opened <card>`, `remote_attempt <outcome> <card>` and `remote_deny <card>`, never input. The root helper audits each grant to `/var/log/zinit-harness-lock.log`.
