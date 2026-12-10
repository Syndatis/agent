#!/bin/sh
# Syndatis Agent installer for Linux, for the current user (no root).
#
#   curl -fsSL https://syndatis.github.io/agent/install.sh | sh
#   curl -fsSL https://syndatis.github.io/agent/install.sh | sh -s -- --no-desktop
#
# It clones the repository, installs and builds it, runs the server as a
# systemd user service on http://127.0.0.1:4040, creates an API key, puts
# syndatis-cli (and syndatis-desktop, when it can build the desktop app) in
# ~/.local/bin, and prints what to do next. Running it again updates the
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
#   --uninstall      remove the service, the commands and the menu entry
# SYNDATIS_REPO sets the repository to clone; SYNDATIS_SERVICE_NAME the unit's
# name (syndatis-agent), so a second installation can run beside the first.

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
		# service and the commands need a path that lasts.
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
		say "  Debian/Ubuntu: sudo apt install git build-essential python3   (Node.js 22+: https://nodejs.org)"
		say "  Fedora:        sudo dnf install git gcc-c++ make python3 nodejs"
		say "  Arch:          sudo pacman -S git base-devel python nodejs npm"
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
	# An older corepack (Debian/Ubuntu's node-corepack) runs pnpm through v8-compile-cache,
	# which cannot run the dynamic import() in pnpm 11's entry file.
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
	# PATH goes into the service as it is now.
	if [ "$PNPM" != pnpm ]; then
		pnpm_dir="$DIR/.synagent/bin"
		mkdir -p "$pnpm_dir"
		printf '#!/bin/sh\nexport COREPACK_ENABLE_DOWNLOAD_PROMPT=0 DISABLE_V8_COMPILE_CACHE=1\nexec %s "$@"\n' "$runner" > "$pnpm_dir/pnpm"
		chmod 755 "$pnpm_dir/pnpm"
		PATH="$pnpm_dir:$PATH"
		export PATH
	fi
}

build() {
	choose_pnpm
	cd "$DIR"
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

systemd_ok() { have systemctl && systemctl --user show-environment >/dev/null 2>&1; }

# A value as systemd reads it in a unit file: % doubled, the rest unchanged.
unit_escape() { printf '%s' "$1" | sed 's/%/%%/g'; }

install_service() {
	if ! systemd_ok; then
		warn "no systemd user session here, so no service was installed."
		say "Start the server yourself with: cd \"$DIR/packages/server\" && node dist/src/server/main.js"
		say "(syndatis-cli also starts one when nothing answers on the port.)"
		SERVICE_STATE="no service: there is no systemd user session"
		return
	fi
	step "Installing the user service $SERVICE"
	unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
	mkdir -p "$unit_dir"
	cat > "$unit_dir/$SERVICE.service" <<EOF
[Unit]
Description=Syndatis Agent server on 127.0.0.1:$PORT
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$(unit_escape "$DIR/packages/server")
Environment="HOME=$(unit_escape "$HOME")"
Environment="PATH=$(unit_escape "$(dirname "$NODE"):$PATH")"
Environment=HOST=127.0.0.1
Environment=PORT=$PORT
Environment=NODE_ENV=production
ExecStart="$(unit_escape "$NODE")" "$(unit_escape "$DIR/packages/server/dist/src/server/main.js")"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
	systemctl --user daemon-reload
	systemctl --user enable --quiet "$SERVICE.service"
	if ! systemctl --user is-active --quiet "$SERVICE.service" && health; then
		warn "something else already answers on port $PORT, so the service was enabled but not started."
		say "Stop that server, or choose another --port, then: systemctl --user start $SERVICE"
		SERVICE_STATE="service enabled, not started: port $PORT is in use"
		return
	fi
	systemctl --user restart "$SERVICE.service"
	i=0
	until health; do
		i=$((i + 1))
		[ "$i" -le 90 ] || die "the server did not answer on port $PORT; see: journalctl --user -u $SERVICE -n 50"
		sleep 1
	done
	SERVICE_STATE="running as the systemd user service $SERVICE"
	if have loginctl && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = "no" ]; then
		say "The service runs while you are logged in. To keep it running after you log out: loginctl enable-linger"
	fi
}

desktop_ready() {
	[ -x "$HOME/.cargo/bin/cargo" ] && PATH="$HOME/.cargo/bin:$PATH" && export PATH
	have cargo || { desktop_reason="no Rust toolchain (install it from https://rustup.rs)"; return 1; }
	have pkg-config || { desktop_reason="pkg-config is missing"; return 1; }
	for lib in webkit2gtk-4.1 libsoup-3.0 javascriptcoregtk-4.1; do
		pkg-config --exists "$lib" || { desktop_reason="the $lib development package is missing"; return 1; }
	done
}

install_desktop() {
	DESKTOP_STATE="not built"
	[ "$DESKTOP" = no ] && { DESKTOP_STATE="skipped (--no-desktop)"; return; }
	if ! desktop_ready; then
		[ "$DESKTOP" = yes ] && die "cannot build the desktop app: $desktop_reason."
		DESKTOP_STATE="skipped: $desktop_reason"
		say ""
		say "The desktop app was not built: $desktop_reason."
		say "  Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev librsvg2-dev pkg-config"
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
	apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
	mkdir -p "$apps"
	cat > "$apps/$SERVICE.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Syndatis Agent
Comment=Self-hosted LLM agents
Exec="$BIN/syndatis-desktop"
Icon=$DIR/packages/desktop/src-tauri/icons/128x128.png
Terminal=false
Categories=Development;
EOF
	DESKTOP_STATE="syndatis-desktop, and Syndatis Agent in the applications menu"
}

uninstall() {
	step "Removing Syndatis Agent's service and commands"
	if systemd_ok; then
		systemctl --user disable --now "$SERVICE.service" 2>/dev/null || true
		rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$SERVICE.service"
		systemctl --user daemon-reload
	fi
	rm -f "$BIN/syndatis-cli" "$BIN/syndatis-desktop" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/$SERVICE.desktop"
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

The server:  systemctl --user status|restart|stop $SERVICE
Its log:     journalctl --user -u $SERVICE -f
Update:      run this installer again
Remove:      run it with --uninstall
EOF
	# shellcheck disable=SC2016 # a literal $PATH, for the user to paste
	case ":$PATH:" in
		*":$BIN:"*) ;;
		*) printf '\n%s is not on your PATH. Add it, for example in ~/.profile:\n  export PATH="%s:$PATH"\n' "$BIN" "$BIN" ;;
	esac
}

main() {
	[ "$(uname -s)" = Linux ] || die "this installer is for Linux; on macOS use install-macos.sh, on Windows install.ps1."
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
	# The checkout's path goes into require(), the service and the commands.
	case $DIR in /*) ;; *) DIR=$PWD/$DIR ;; esac
	case $BIN in /*) ;; *) BIN=$PWD/$BIN ;; esac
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
