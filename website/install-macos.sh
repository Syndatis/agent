#!/bin/sh
# Syndatis Agent installer for macOS, for the current user (no root).
# The same steps and options as install.sh (Linux), with a launchd user agent
# in place of the systemd user service.
#
#   curl -fsSL https://syndatis.github.io/agent/install-macos.sh | sh
#   curl -fsSL https://syndatis.github.io/agent/install-macos.sh | sh -s -- --no-desktop
#
# It clones the repository, installs and builds it, runs the server as a
# launchd user agent on http://127.0.0.1:4040, creates an API key, puts
# syndatis-cli (and syndatis-desktop, when it can build the desktop app) in
# ~/.local/bin, with Syndatis Agent in ~/Applications, and prints what to do next. Running it again updates the
# installation. --uninstall removes the service and the commands, and keeps
# the checkout and your data.
#
# Options (each also as an environment variable):
#   --dir DIR        where the checkout goes   SYNDATIS_DIR   (~/.local/share/syndatis-agent)
#   --bin-dir DIR    where the commands go     SYNDATIS_BIN_DIR (~/.local/bin)
#   --port PORT      the server's port         SYNDATIS_PORT  (4040)
#   --ref BRANCH     the branch to install     SYNDATIS_REF   (main)
#   --no-service     do not install or start the user service
#   --no-desktop     do not build the desktop app
#   --desktop        build the desktop app, and fail if it cannot be built
#   --uninstall      remove the service, the commands and the application
# SYNDATIS_REPO sets the repository to clone; SYNDATIS_SERVICE_NAME the agent's
# name (syndatis-agent; its launchd label is com.syndatis.<name>), so a second
# installation can run beside the first. The server log goes to
# ~/Library/Logs/<name>.log.

set -eu

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# The newer of two dotted versions is at least the first: ver_ge 2.53.0 2.29
ver_ge() {
	[ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$2" ]
}

random_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }

# A word as it goes into a generated sh script.
sh_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

health() {
	"$NODE" -e "fetch('http://127.0.0.1:$PORT/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null
}

check_prerequisites() {
	step "Checking prerequisites"
	# /usr/bin/git, make, c++ and python3 exist without the Command Line Tools,
	# but only open a dialog offering to install them.
	if ! xcode-select -p >/dev/null 2>&1; then
		say "The Xcode Command Line Tools (git, make, clang, python3) are missing."
		say "Install them with: xcode-select --install"
		die "then run the installer again."
	fi
	missing=""
	if have git; then
		gv=$(git --version | sed -n 's/^git version \([0-9][0-9.]*\).*/\1/p')
		ver_ge "${gv:-0}" 2.29 || die "git $gv is too old: the repository uses SHA-256 object ids, which need git 2.29 or newer."
	else
		missing="$missing git"
	fi
	if have node; then
		NODE=$(command -v node)
		# fnm's node is in a per-shell directory that is deleted later, and the
		# agent and the commands need a path that lasts.
		case $NODE in */fnm_multishells/*) NODE=$("$NODE" -p 'process.execPath') ;; esac
		nv=$("$NODE" -p 'process.versions.node')
		major=${nv%%.*}
		{ [ "$major" -ge 22 ] && [ "$major" -le 26 ]; } || die "Node.js $nv found; Syndatis Agent needs Node.js 22 to 26 (https://nodejs.org)."
	else
		missing="$missing node"
	fi
	# Native modules (sqlite3, tree-sitter) build with node-gyp.
	have make || missing="$missing make"
	{ have c++ || have g++ || have clang++; } || missing="$missing c++-compiler"
	have python3 || missing="$missing python3"
	if [ -n "$missing" ]; then
		say "Missing:$missing"
		say "Install them, for example:"
		say "  Node.js 22 to 26: https://nodejs.org, or: brew install node@24"
		say "  (Homebrew does not link node@24; put it on PATH: export PATH=\"\$(brew --prefix node@24)/bin:\$PATH\")"
		die "then run the installer again."
	fi
	say "git $gv, Node.js $nv, build tools: ok"
}

fetch_code() {
	if [ -d "$DIR/.git" ]; then
		step "Updating $DIR"
		git -C "$DIR" fetch --quiet origin "$REF"
		git -C "$DIR" checkout --quiet "$REF"
		git -C "$DIR" merge --ff-only --quiet FETCH_HEAD || die "$DIR has local commits or changes that block a fast-forward; resolve them and run the installer again."
	elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
		die "$DIR exists and is not a Syndatis Agent checkout; choose another --dir."
	else
		step "Cloning $REPO into $DIR"
		mkdir -p "$(dirname "$DIR")"
		git clone --quiet --branch "$REF" "$REPO" "$DIR"
	fi
}

choose_pnpm() {
	pnpm_version=$("$NODE" -p "(require('$DIR/package.json').packageManager || '').split('@')[1].split('+')[0]")
	export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
	# An older corepack runs pnpm through v8-compile-cache, which cannot run the
	# dynamic import() in pnpm 11's entry file.
	export DISABLE_V8_COMPILE_CACHE=1
	if have corepack; then
		PNPM="corepack pnpm@$pnpm_version"
		runner="$(sh_quote "$(command -v corepack)") pnpm@$pnpm_version"
	elif have pnpm && [ "$(pnpm --version 2>/dev/null)" = "$pnpm_version" ]; then
		PNPM="pnpm"
	else
		PNPM="npx --yes pnpm@$pnpm_version"
		runner="$(sh_quote "$(command -v npx)") --yes pnpm@$pnpm_version"
	fi
	# Package scripts (e.g. "build": "pnpm turbo build") and the server's own
	# restart and update steps call a bare `pnpm`: keep one beside the checkout.
	PNPM_DIR=""
	if [ "$PNPM" != pnpm ]; then
		PNPM_DIR="$DIR/.synagent/bin"
		mkdir -p "$PNPM_DIR"
		printf '#!/bin/sh\nexport COREPACK_ENABLE_DOWNLOAD_PROMPT=0 DISABLE_V8_COMPILE_CACHE=1\nexec %s "$@"\n' "$runner" > "$PNPM_DIR/pnpm"
		chmod 755 "$PNPM_DIR/pnpm"
		PATH="$PNPM_DIR:$PATH"
		export PATH
	fi
}

build() {
	choose_pnpm
	cd "$DIR"
	# Node.js 24+ headers need C++20, but some native modules (tree-sitter 0.25)
	# pin c++17 in their macOS xcode_settings and ship no darwin prebuilds.
	# CXXFLAGS comes last on clang's command line, so this -std wins. The agent
	# gets it too, for the pnpm install of an in-app update.
	CXXFLAGS="${CXXFLAGS:+$CXXFLAGS }-std=c++20"
	export CXXFLAGS
	step "Installing dependencies (pnpm $pnpm_version)"
	$PNPM install --frozen-lockfile
	step "Building"
	$PNPM build
	$PNPM desktop:web:build
}

configure_server() {
	step "Configuring the server"
	server_env="$DIR/packages/server/.env"
	touch "$server_env"
	chmod 600 "$server_env"
	if ! grep -q '^SESSION_SECRET=' "$server_env"; then
		printf 'SESSION_SECRET=%s\n' "$(random_hex 32)" >> "$server_env"
		say "Session secret written to $server_env"
	fi
	mkdir -p "$HOME/.synagent"
	chmod 700 "$HOME/.synagent"
	user_env="$HOME/.synagent/.env"
	touch "$user_env"
	chmod 600 "$user_env"
	API_KEY=$(sed -n 's/^SYNDATIS_API_KEY=//p' "$user_env" | tail -n 1)
	if [ -z "$API_KEY" ]; then
		API_KEY=$(cd "$DIR" && $PNPM --filter @syndatis-agent/server exec tsx scripts/generate_api_key.ts "syndatis installer" | sed -n 's/^Generated API Key: //p')
		[ -n "$API_KEY" ] || die "could not create an API key."
		printf 'SYNDATIS_API_KEY=%s\n' "$API_KEY" >> "$user_env"
		say "API key created and saved in $user_env"
	fi
}

install_cli() {
	step "Installing syndatis-cli into $BIN"
	mkdir -p "$BIN"
	cat > "$BIN/syndatis-cli" <<EOF
#!/bin/sh
export SYNDATIS_SERVER_URL="\${SYNDATIS_SERVER_URL:-http://127.0.0.1:$PORT}"
exec "$NODE" "$DIR/packages/cli/dist/index.js" "\$@"
EOF
	chmod 755 "$BIN/syndatis-cli"
}

# A value as it goes inside a plist <string>.
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

launchd_paths() {
	LABEL="com.syndatis.$SERVICE"
	PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
	LOG="$HOME/Library/Logs/$SERVICE.log"
	DOMAIN="gui/$(id -u)"
}

install_service() {
	launchd_paths
	step "Installing the launchd user agent $LABEL"
	mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
	cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$(xml_escape "$NODE")</string>
		<string>$(xml_escape "$DIR/packages/server/dist/src/server/main.js")</string>
	</array>
	<key>WorkingDirectory</key><string>$(xml_escape "$DIR/packages/server")</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key><string>$(xml_escape "$HOME")</string>
		<key>PATH</key><string>$(xml_escape "${PNPM_DIR:+$PNPM_DIR:}$(dirname "$NODE"):$ORIG_PATH")</string>
		<key>HOST</key><string>127.0.0.1</string>
		<key>PORT</key><string>$PORT</string>
		<key>NODE_ENV</key><string>production</string>
		<key>CXXFLAGS</key><string>$(xml_escape "$CXXFLAGS")</string>
	</dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>5</integer>
	<key>StandardOutPath</key><string>$(xml_escape "$LOG")</string>
	<key>StandardErrorPath</key><string>$(xml_escape "$LOG")</string>
</dict>
</plist>
EOF
	plutil -lint -s "$PLIST" || die "the generated $PLIST is not a valid plist."
	if ! launchctl print "$DOMAIN" >/dev/null 2>&1; then
		warn "no login session here (over SSH, for example), so the agent was written but not started."
		say "It starts when you next log in. To start the server now: cd \"$DIR/packages/server\" && node dist/src/server/main.js"
		SERVICE_STATE="agent written, starts at your next login"
		return
	fi
	loaded=no
	running=no
	if job=$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null); then
		loaded=yes
		printf '%s\n' "$job" | grep -q '^[[:space:]]*state = running$' && running=yes
	fi
	# Reload, so a changed plist (a new Node.js, port or path) takes effect.
	if [ "$loaded" = yes ]; then
		launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
		# bootout returns at once, while the server may take 15 s to shut down and
		# launchd 20 s more to kill it; bootstrap fails until the job is gone.
		i=0
		while [ "$i" -lt 40 ] && { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || { [ "$running" = yes ] && health; }; }; do
			i=$((i + 1))
			sleep 1
		done
	fi
	# This agent is unloaded now, so whatever still answers is something else.
	if health; then
		warn "something else already answers on port $PORT, so the agent was written but not started."
		say "Stop that server, or choose another --port, then: launchctl bootstrap $DOMAIN \"$PLIST\""
		SERVICE_STATE="agent written, not started: port $PORT is in use"
		return
	fi
	# A label once turned off with `launchctl disable` stays off until enabled.
	launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
	i=0
	until err=$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1); do
		i=$((i + 1))
		[ "$i" -le 10 ] || die "launchctl could not load $PLIST: $err"
		sleep 1
	done
	i=0
	until health; do
		i=$((i + 1))
		[ "$i" -le 90 ] || die "the server did not answer on port $PORT; see: tail -n 50 \"$LOG\""
		sleep 1
	done
	SERVICE_STATE="running as the launchd user agent $LABEL (starts at login)"
}

desktop_ready() {
	[ -x "$HOME/.cargo/bin/cargo" ] && PATH="$HOME/.cargo/bin:$PATH" && export PATH
	have cargo || { desktop_reason="no Rust toolchain (install it from https://rustup.rs)"; return 1; }
}

install_desktop() {
	DESKTOP_STATE="not built"
	[ "$DESKTOP" = no ] && { DESKTOP_STATE="skipped (--no-desktop)"; return; }
	if ! desktop_ready; then
		[ "$DESKTOP" = yes ] && die "cannot build the desktop app: $desktop_reason."
		DESKTOP_STATE="skipped: $desktop_reason"
		say ""
		say "The desktop app was not built: $desktop_reason."
		say "  Rust: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
		say "  Then run the installer again with --desktop. The web app at http://127.0.0.1:$PORT works without it."
		return
	fi
	step "Building the desktop app (the first build takes several minutes)"
	# The frontend was built above, and the hook would call a pnpm that may not be on PATH.
	if ! (cd "$DIR/packages/desktop" && $PNPM exec tauri build --no-bundle --config '{"build":{"beforeBuildCommand":""}}'); then
		[ "$DESKTOP" = yes ] && die "the desktop build failed."
		warn "the desktop build failed; the web app at http://127.0.0.1:$PORT works without it."
		DESKTOP_STATE="build failed"
		return
	fi
	# CARGO_TARGET_DIR or a build.target-dir in cargo's config moves the binary.
	target_dir=$(cd "$DIR/packages/desktop/src-tauri" && cargo metadata --format-version 1 --no-deps 2>/dev/null |
		"$NODE" -e "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { try { process.stdout.write(JSON.parse(s).target_directory); } catch {} })") || true
	binary="${target_dir:-$DIR/packages/desktop/src-tauri/target}/release/syndatis-desktop-spike"
	if [ ! -x "$binary" ]; then
		[ "$DESKTOP" = yes ] && die "the desktop build finished without $binary."
		warn "the desktop build finished without $binary; the web app at http://127.0.0.1:$PORT works without it."
		DESKTOP_STATE="built, but $binary is missing"
		return
	fi
	cat > "$BIN/syndatis-desktop" <<EOF
#!/bin/sh
# Joins the server the installer set up, signed in with the installer's API key.
key=\$(sed -n 's/^SYNDATIS_API_KEY=//p' "\$HOME/.synagent/.env" 2>/dev/null | tail -n 1)
export SYNDATIS_SERVER_URL="\${SYNDATIS_SERVER_URL:-http://127.0.0.1:$PORT}"
export SYNDATIS_SERVER_TOKEN="\${SYNDATIS_SERVER_TOKEN:-\$key}"
exec "$binary" "\$@"
EOF
	chmod 755 "$BIN/syndatis-desktop"
	install_app
	DESKTOP_STATE="syndatis-desktop, and $APP_NAME in ~/Applications"
}

app_paths() {
	APP_NAME="Syndatis Agent"
	[ "$SERVICE" = syndatis-agent ] || APP_NAME="Syndatis Agent ($SERVICE)"
	APP="$HOME/Applications/$APP_NAME.app"
}

# A small bundle whose executable runs syndatis-desktop, so the app opens from
# Finder, Launchpad and Spotlight with the installer's server and key.
install_app() {
	app_paths
	rm -rf "$APP"
	mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
	cp "$DIR/packages/desktop/src-tauri/icons/icon.icns" "$APP/Contents/Resources/icon.icns"
	cat > "$APP/Contents/MacOS/syndatis-desktop" <<EOF
#!/bin/sh
exec "$BIN/syndatis-desktop" "\$@"
EOF
	chmod 755 "$APP/Contents/MacOS/syndatis-desktop"
	cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleName</key><string>$(xml_escape "$APP_NAME")</string>
	<key>CFBundleDisplayName</key><string>$(xml_escape "$APP_NAME")</string>
	<key>CFBundleIdentifier</key><string>com.syndatis.$(printf '%s' "$SERVICE" | tr _ -).desktop</string>
	<key>CFBundleExecutable</key><string>syndatis-desktop</string>
	<key>CFBundleIconFile</key><string>icon</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
	<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
	<key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
	plutil -lint -s "$APP/Contents/Info.plist" || die "the generated $APP/Contents/Info.plist is not a valid plist."
}

uninstall() {
	step "Removing Syndatis Agent's service, commands and application"
	launchd_paths
	launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
	rm -f "$PLIST"
	rm -f "$BIN/syndatis-cli" "$BIN/syndatis-desktop"
	app_paths
	rm -rf "$APP"
	say "Removed. Left in place: the checkout ($DIR) and your data (~/.synagent). Delete them to remove everything."
}

summary() {
	cat <<EOF

Syndatis Agent is installed.

  Server    http://127.0.0.1:$PORT, $SERVICE_STATE
  API key   $API_KEY
            (saved in ~/.synagent/.env; the web app asks for it once)
  CLI       syndatis-cli
  Desktop   $DESKTOP_STATE

Next:
  1. Open http://127.0.0.1:$PORT and enter the API key (or run syndatis-desktop).
  2. Add a model: Connection Editor in the app, or: syndatis-cli connections add
  3. Start a chat: New Chat in the app, or: syndatis-cli session

The server:  launchctl print gui/$(id -u)/com.syndatis.$SERVICE
Restart:     launchctl kickstart -k gui/$(id -u)/com.syndatis.$SERVICE
Stop:        launchctl bootout gui/$(id -u)/com.syndatis.$SERVICE
Its log:     tail -f ~/Library/Logs/$SERVICE.log
Update:      run this installer again
Remove:      run it with --uninstall
EOF
	# shellcheck disable=SC2016 # a literal $PATH, for the user to paste
	case ":$PATH:" in
		*":$BIN:"*) ;;
		*) printf '\n%s is not on your PATH. Add it, for example in ~/.zprofile:\n  export PATH="%s:$PATH"\n' "$BIN" "$BIN" ;;
	esac
}

main() {
	ORIG_PATH=$PATH
	[ "$(uname -s)" = Darwin ] || die "this installer is for macOS; on Linux use install.sh, on Windows install.ps1."
	[ "$(id -u)" -ne 0 ] || die "run the installer as your own user, not as root: it installs for you alone."
	REPO=${SYNDATIS_REPO:-https://github.com/Syndatis/agent.git}
	REF=${SYNDATIS_REF:-main}
	DIR=${SYNDATIS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/syndatis-agent}
	BIN=${SYNDATIS_BIN_DIR:-$HOME/.local/bin}
	PORT=${SYNDATIS_PORT:-4040}
	SERVICE=${SYNDATIS_SERVICE_NAME:-syndatis-agent}
	SERVICE_ON=yes
	DESKTOP=auto
	UNINSTALL=no
	while [ $# -gt 0 ]; do
		case "$1" in
			--dir) DIR=$2; shift ;;
			--bin-dir) BIN=$2; shift ;;
			--port) PORT=$2; shift ;;
			--ref) REF=$2; shift ;;
			--no-service) SERVICE_ON=no ;;
			--no-desktop) DESKTOP=no ;;
			--desktop) DESKTOP=yes ;;
			--uninstall) UNINSTALL=yes ;;
			-h|--help) sed -n '2,/^$/s/^# \{0,1\}//p' "$0" 2>/dev/null || say "See https://syndatis.github.io/agent/install.html"; exit 0 ;;
			*) die "unknown option: $1 (see --help)" ;;
		esac
		shift
	done
	case "$PORT" in *[!0-9]*|'') die "--port takes a number." ;; esac
	# The checkout's path goes into require(), the agent and the commands.
	case $DIR in /*) ;; *) DIR=$PWD/$DIR ;; esac
	case $BIN in /*) ;; *) BIN=$PWD/$BIN ;; esac
	# It names the launchd label, the log and the application.
	case "$SERVICE" in *[!A-Za-z0-9._-]*|'') die "SYNDATIS_SERVICE_NAME takes letters, digits, '.', '_' and '-'." ;; esac
	if [ "$UNINSTALL" = yes ]; then uninstall; return; fi

	check_prerequisites
	fetch_code
	build
	configure_server
	install_cli
	if [ "$SERVICE_ON" = yes ]; then install_service; else SERVICE_STATE="no service (--no-service)"; fi
	install_desktop
	summary
}

main "$@"
