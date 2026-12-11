#!/bin/bash
set -euo pipefail
umask 077
src="$(cd "$(dirname "$0")" && pwd)"
dest="${1:-$src/../.build/native}"
mkdir -p "$dest"
dest="$(cd "$dest" && pwd)"
scratch="$dest/.swift-build"
mkdir -p "$scratch/tmp"
export TMPDIR="$scratch/tmp/"
export CLANG_MODULE_CACHE_PATH="$scratch/clang-modules"
export SWIFT_MODULECACHE_PATH="$scratch/swift-modules"
swift_args=(--package-path "$src" --scratch-path "$scratch" --cache-path "$scratch/cache" --config-path "$scratch/configuration" --security-path "$scratch/security" --disable-sandbox --disable-dependency-cache --manifest-cache none --configuration release)
xcrun swift build "${swift_args[@]}"
bin="$(xcrun swift build "${swift_args[@]}" --show-bin-path)/BBIsland"
stage="$(mktemp -d "$dest/.stage.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
bundle="$stage/BBIsland.app"
mkdir -p "$bundle/Contents/MacOS"
install -m 755 "$bin" "$bundle/Contents/MacOS/BBIsland"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>BBIsland</string>
<key>CFBundleIdentifier</key><string>com.nikushiks.bb-island</string>
<key>CFBundleName</key><string>BB Island</string>
<key>CFBundleDisplayName</key><string>BB Island</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
if [ -e "$dest/BBIsland.app" ]; then mv "$dest/BBIsland.app" "$stage/previous.app"; fi
if ! mv "$bundle" "$dest/BBIsland.app"; then
    if [ -d "$stage/previous.app" ]; then mv "$stage/previous.app" "$dest/BBIsland.app"; fi
    exit 1
fi
