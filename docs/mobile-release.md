# Releasing the Android app

The Android app is released by hand: CI (`.github/workflows/ci.yml`) has one
`verify` job and no release step. A release is a version bump, a pushed tag
`mobile-vX.Y.Z`, a locally built arm64 debug APK, and a GitHub **pre-release**
carrying that APK. These are the steps 0.0.12 and 0.0.13 went through.

Pushing, tagging and creating the release are public actions. An agent takes
them only when the user has confirmed that specific release.

## 1. Bump the version

Three files, one string each. `packages/desktop/package.json` stays at
`0.0.1`: that is the npm package, not the app.

- `packages/desktop/src-tauri/tauri.conf.json`: `"version"`
- `packages/desktop/src-tauri/Cargo.toml`: `version`
- `packages/desktop/src-tauri/Cargo.lock`: the `syndatis-desktop-spike` entry

Tauri derives the Android `versionCode` from the version (0.0.13 → 13) and
writes both into the generated `src-tauri/gen/android/app/tauri.properties`
(under `app/`, not `gen/android/`) at build time.

Commit it (`chore(desktop): Android app X.Y.Z`, as `65a5325`), or with the
release's other work (as `1b685b6`).

## 2. Push and tag the commit the APK is built from

```bash
git fetch origin
git push origin main                      # a fast-forward; integrate first if origin moved
git tag mobile-vX.Y.Z <commit>
git push origin mobile-vX.Y.Z
git ls-remote origin mobile-vX.Y.Z        # the tag on the remote, at <commit>
```

The tag goes on the **last** commit that changes what ships, which need not
be the bump. 0.0.12 gained the launcher icon in `1a03939`, after its bump
commit `65a5325`, and was tagged on `1a03939`.

## 3. Build the APK

The toolchain lives under `$HOME` (see the Android notes in `CLAUDE.md`):

```bash
export ANDROID_HOME=$HOME/Android/Sdk
export NDK_HOME=$HOME/Android/Sdk/ndk/26.3.11579264
export JAVA_HOME=$HOME/opt/jdk17                      # wherever the JDK lives
export PATH=$HOME/.cargo/bin:$JAVA_HOME/bin:$PATH
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_STRIP=debuginfo   # ~48 MB, not ~370

cd packages/desktop
rm -rf src-tauri/gen/android/app/build/outputs/apk
pnpm android:build:debug --target aarch64
```

- Delete the old output first: Gradle rewrites an existing APK in place and
  leaves the old library's bytes in it.
- No `--` before `--target`: pnpm 11 would forward it, and cargo then fails
  with "could not find specification for target aarch64".
- The APK lands at
  `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`
  (arm64-v8a only, despite the name). 0.0.12 and 0.0.13 built in 11–35 s
  once the Rust side was cached, at about 48.8 MB. The arm64 APK also runs on
  an x86_64 emulator image through ARM translation, enough for a smoke test.

Keep it, and its checksum, under the release's artifacts folder:

```bash
cd ../..  # back to the repository root after the build above
dst=.synagent/artifacts/mobile-release-X.Y.Z
mkdir -p $dst
cp packages/desktop/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk \
   $dst/syndatis-agent-android-debug-X.Y.Z.apk
(cd $dst && sha256sum syndatis-agent-android-debug-X.Y.Z.apk > SHA256SUMS)   # bare file name, as earlier releases
```

## 4. Release notes

`$dst/release-notes.md`, shaped like the previous release's:

- "Android debug build X.Y.Z." and **Since X.Y.(Z-1)**: what changed, one
  bullet each, in terms of what the user sees.
- **What this is**: a debug-signed build for arm64 phones (uninstall an
  earlier build if the install is refused); the oldest server it needs, if a
  feature depends on a server change; how to reach a loopback-only server.
- **Install**: download the APK from the release, accept the install prompt,
  enter the server URL and API key on first launch.
- `SHA-256: <hash>` and `Built from <short commit>`.

## 5. Publish

```bash
gh release create mobile-vX.Y.Z $dst/syndatis-agent-android-debug-X.Y.Z.apk \
  --title "Android debug build X.Y.Z" \
  --notes-file $dst/release-notes.md \
  --prerelease --verify-tag
gh release view mobile-vX.Y.Z --json isDraft,isPrerelease,assets,url
```

Every `mobile-v` release so far is a pre-release, not a draft.
`--verify-tag` refuses to create the release when the tag is not on GitHub
(otherwise `gh` would tag the default branch's tip). Upload only the one
APK.

## After the release

The microphone permission dialog has not been seen on a real device since
0.0.11 fixed the plugin's initialisation; check it on the phone with each
release.
