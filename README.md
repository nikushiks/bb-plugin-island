# BB Island

A native macOS notch companion for BB 0.51. It shows threads that need attention, live work and unread completions, with a small pixel companion whose colour follows what the agent is doing. Permission requests, questions and plan reviews can be answered from the notch. On an external display it automatically moves to the connected monitor and sits flush with the menu bar as a compact mini-notch (`External (auto)` screen mode, returning to the MacBook notch when unplugged). Press **⌥Space** to open it.

## Installation

```sh
bb plugin install island
```

## Local installation

With BB running on this Mac and Xcode command-line tools installed, run these commands from the checkout.

```sh
bb plugin build
bb plugin install --yes .
bb island status --json
```

BB compiles the Swift 6 helper into its plugin data directory, ad-hoc signs the bundle and launches it as a menu bar accessory. Subsequent starts reuse the build when its source fingerprint matches. The plugin registers backend HTTP, lifecycle, settings and CLI surfaces. Its native UI uses AppKit, SwiftUI and AVFoundation.

## Harness Lock

Blocked threads get a Touch ID notch card. With `remoteApproval` set to `away` or `always`, the blocked thread also gets a password card in BB web for when you are away from the Mac; the password is encrypted in the browser and reaches only `sudo`'s stdin on the Mac. Both run the root helper from `agent-kit/root` once it is installed. Details, limits and settings: [the operator guide](skills/bb-island/SKILL.md).

## Development

```sh
npx tsc --noEmit
node --test --test-concurrency=2 tests/logic.test.mjs tests/interactions.test.mjs tests/http.test.mjs tests/harness-lock.test.mjs
node --test --test-concurrency=2 tests/remote-approve.test.mjs tests/sudo-runner.test.mjs tests/leak.test.mjs
native/build.sh
```

The standalone build defaults to `.build/native/BBIsland.app`. The program expects an authenticated stdin handshake from BB. Use `bb island restart` to run the installed helper or `bb island rebuild` to force recompilation.

See [the operator guide](skills/bb-island/SKILL.md) for shortcuts, controls and diagnostics. The wire contract is [lib/contract.ts](lib/contract.ts) with its Swift mirror in [Models.swift](native/Sources/BBIsland/Models.swift).
