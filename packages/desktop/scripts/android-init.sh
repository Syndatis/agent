#!/usr/bin/env bash
#
# Post-process `tauri android init` output with Syndatis-specific overrides.
#
# Tauri's Android generator owns `src-tauri/gen/android/` and produces a
# Gradle project each time it's run. That directory is gitignored (it
# contains absolute host paths and a Gradle wrapper jar). This script
# copies our committed overrides from `src-tauri/android-overrides/`
# into the generated tree and patches `AndroidManifest.xml` to reference
# the network security config.
#
# Typical workflow on a fresh clone:
#
#   export ANDROID_HOME=$HOME/Android/Sdk
#   export NDK_HOME=$HOME/Android/Sdk/ndk/26.3.11579264
#   rustup target add aarch64-linux-android armv7-linux-androideabi \
#                     i686-linux-android x86_64-linux-android
#   cd packages/desktop
#   pnpm tauri android init
#   ./scripts/android-init.sh           # apply overrides
#   pnpm android:build                  # build debug APK
#
# Idempotent: running it twice produces the same result.

set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
pkg_root="$(cd "$here/.." && pwd)"
gen_dir="$pkg_root/src-tauri/gen/android"
overrides_dir="$pkg_root/src-tauri/android-overrides"

if [ ! -d "$gen_dir" ]; then
    echo "error: $gen_dir does not exist" >&2
    echo "       Run 'pnpm tauri android init' first." >&2
    exit 1
fi

manifest="$gen_dir/app/src/main/AndroidManifest.xml"
if [ ! -f "$manifest" ]; then
    echo "error: $manifest not found (expected tauri android init to create it)" >&2
    exit 1
fi

# 1. Copy release-safe main config and the separate debug source-set override.
echo "[android-init] copying main and debug network_security_config.xml variants"
mkdir -p "$gen_dir/app/src/main/res/xml"
cp "$overrides_dir/app/src/main/res/xml/network_security_config.xml" \
   "$gen_dir/app/src/main/res/xml/network_security_config.xml"
mkdir -p "$gen_dir/app/src/debug/res/xml"
cp "$overrides_dir/app/src/debug/res/xml/network_security_config.xml" \
   "$gen_dir/app/src/debug/res/xml/network_security_config.xml"

# 2. Patch AndroidManifest.xml to reference the network security config.
#    We look for the <application ... > tag and inject the attribute if
#    it isn't already present. This keeps the rest of Tauri's manifest
#    (activities, intent-filters, `tools:replace` for theme) untouched.
if grep -q 'android:networkSecurityConfig' "$manifest"; then
    echo "[android-init] AndroidManifest.xml already references networkSecurityConfig, skipping"
else
    echo "[android-init] patching AndroidManifest.xml to reference network_security_config"
    # Insert `android:networkSecurityConfig="@xml/network_security_config"`
    # right after the opening of the <application ...> tag. The tauri
    # generator emits a multi-line <application ...> block, so match the
    # first `<application` we see and append the attribute on that line.
    python3 - "$manifest" <<'PY'
import re
import sys

path = sys.argv[1]
with open(path, 'r', encoding='utf-8') as f:
    src = f.read()

new = re.sub(
    r'(<application\b)',
    r'\1\n        android:networkSecurityConfig="@xml/network_security_config"',
    src,
    count=1,
)
if new == src:
    print('error: could not locate <application> tag in AndroidManifest.xml', file=sys.stderr)
    sys.exit(1)

with open(path, 'w', encoding='utf-8') as f:
    f.write(new)
PY
fi

# 2b. Resize the window for the keyboard rather than panning it, so the
#     composer stays above the keyboard and the system-bar insets the
#     android-shell plugin applies include the keyboard's height.
if grep -q 'android:windowSoftInputMode' "$manifest"; then
    echo "[android-init] AndroidManifest.xml already sets windowSoftInputMode, skipping"
else
    echo "[android-init] patching AndroidManifest.xml: windowSoftInputMode=adjustResize"
    python3 - "$manifest" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path, encoding='utf-8').read()
new = re.sub(r'(<activity\b)', r'\1\n            android:windowSoftInputMode="adjustResize"', src, count=1)
if new == src:
    print('error: could not locate <activity> tag in AndroidManifest.xml', file=sys.stderr)
    sys.exit(1)
open(path, 'w', encoding='utf-8').write(new)
PY
fi

# 2b'. No Android backup: the webview's storage holds the saved servers' API
#      keys, which would otherwise be copied to the user's cloud account.
if grep -q 'android:allowBackup' "$manifest"; then
    echo "[android-init] AndroidManifest.xml already sets allowBackup, skipping"
else
    echo "[android-init] patching AndroidManifest.xml: allowBackup=false"
    python3 - "$manifest" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path, encoding='utf-8').read()
new = re.sub(r'(<application\b)', r'\1\n        android:allowBackup="false"', src, count=1)
if new == src:
    print('error: could not locate <application> tag in AndroidManifest.xml', file=sys.stderr)
    sys.exit(1)
open(path, 'w', encoding='utf-8').write(new)
PY
fi

# 2c. Tauri 2.11.0 regression: PluginManager.onActivityCreate is never called
#     (tauri#14484), which leaves the activity-result launchers it registers
#     uninitialized — so every plugin permission request, the dictation
#     microphone included, dies with "lateinit property
#     requestPermissionsLauncher has not been initialized". tauri 2.11.1 emits
#     the override below (tauri#15336). While the pinned tauri is older, add it;
#     a newer tauri already has it and this step then does nothing.
activity_kt="$(find "$gen_dir/app/src/main/java" -name TauriActivity.kt -print -quit 2>/dev/null || true)"
if [ -n "$activity_kt" ] && ! grep -q 'PluginManager.onActivityCreate' "$activity_kt"; then
    echo "[android-init] patching TauriActivity.kt: PluginManager.onActivityCreate() in onCreate (tauri < 2.11.1)"
    python3 - "$activity_kt" <<'PY'
import sys

path = sys.argv[1]
src = open(path, encoding='utf-8').read()

if 'import android.os.Bundle' not in src:
    src = src.replace(
        'import android.content.res.Configuration\n',
        'import android.content.res.Configuration\nimport android.os.Bundle\n',
        1,
    )

anchor = 'override val handleBackNavigation: Boolean = false\n'
if anchor not in src:
    print('error: could not locate handleBackNavigation in TauriActivity.kt', file=sys.stderr)
    sys.exit(1)

src = src.replace(anchor, anchor + (
    '\n'
    '  // tauri 2.11.0 never calls this (tauri#14484), leaving the permission\n'
    '  // launchers uninitialized. Fixed in tauri 2.11.1 (tauri#15336).\n'
    '  override fun onCreate(savedInstanceState: Bundle?) {\n'
    '    super.onCreate(savedInstanceState)\n'
    '    PluginManager.onActivityCreate(this)\n'
    '  }\n'
), 1)

open(path, 'w', encoding='utf-8').write(src)
PY
else
    echo "[android-init] TauriActivity.kt already initializes PluginManager, skipping"
fi

# 2d. Launcher icon. `tauri android init` writes Tauri's own logo into the
#     mipmaps; generate the Syndatis ones from src-tauri/icon-source and copy
#     them over (adaptive foreground + white background, plus legacy icons).
#     Generated inside gen/ so the committed desktop icons are not rewritten.
echo "[android-init] generating the Syndatis launcher icons"
icons_out="$gen_dir/build/syndatis-icons"
rm -rf "$icons_out"
(cd "$pkg_root" && pnpm exec tauri icon src-tauri/icon-source/icon-manifest.json -o "$icons_out" >/dev/null)
cp -r "$icons_out/android/." "$gen_dir/app/src/main/res/"
rm -rf "$icons_out"

# 3. Double-check that INTERNET permission is declared. Tauri includes it
#    by default, but warn if it's ever missing.
if ! grep -q 'android.permission.INTERNET' "$manifest"; then
    echo "[android-init] WARNING: AndroidManifest.xml is missing android.permission.INTERNET" >&2
    echo "               The WebView will not be able to reach the Syndatis server." >&2
fi

echo "[android-init] done. Next: pnpm android:build"
