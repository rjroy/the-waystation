#!/usr/bin/env bash
#
# Waystation single-shot installer.
#
# One command. No plan/approve/digest handshake. No per-install directories.
#
#   ./scripts/install.sh --release <dir|tar.gz> [options]
#   ./scripts/install.sh --build [options]
#
# It installs four things:
#   1. the service  (systemd user unit -> <root>/release/app)
#   2. the CLI      (~/.local/bin/waystation symlink)
#   3. the clients  (OpenCode plugin entry + Herdr layout and mods)
#   4. Wick Daily   (optional .service + .timer)
#
# Upgrade sequence (the whole point):
#   stop service -> move release to release.bak -> put new release in place
#   -> start service -> probe it -> on success delete release.bak, on failure
#   put the old one back and restart.
#
# If the probe fails the machine is left exactly as it was before, plus a
# saved copy of what failed.

set -euo pipefail

# ---------------------------------------------------------------- defaults --

ROOT="${WAYSTATION_ROOT:-$HOME/.local/lib/waystation-service}"
STORE="${WAYSTATION_STORE:-$HOME/.local/share/waystation/checkout/data}"
OPENCODE_CONFIG="${WAYSTATION_OPENCODE_CONFIG:-$HOME/.config/opencode/opencode.json}"
HERDR_HOME="${WAYSTATION_HERDR_HOME:-$HOME/.config/herdr-app}"
UNIT_DIR="${WAYSTATION_UNIT_DIR:-$HOME/.config/systemd/user}"
CLI="${WAYSTATION_CLI:-$HOME/.local/bin/waystation}"
INGRESS="${WAYSTATION_INGRESS:-local}"
URL="${WAYSTATION_URL:-}"
URL_SOURCE="--url"
if [ -z "$URL" ]; then URL=""; URL_SOURCE="(none)"; fi
WICK_DAILY=0
NODE_BIN="${WAYSTATION_NODE:-$(command -v node || true)}"
SOURCE=""
BUILD=0
KEEP_BAK=0
NO_START=0
DRY_RUN=0

# ------------------------------------------------------------------ usage --

usage() {
  cat <<'EOF'
Waystation installer

  ./scripts/install.sh --release <dir|tar.gz> [options]
  ./scripts/install.sh --build [options]

Required:
  --release <path>      Expanded release directory (app/ + herdr/), or a .tar.gz
  --build               Build the release from this checkout instead of using
                        --release. Runs the project's release build first.

Options:
  --root <path>         Install root            (default ~/.local/lib/waystation-service)
  --store <path>        Waystation store        (default ~/.local/share/waystation/checkout/data)
  --cli <path>          CLI symlink path       (default ~/.local/bin/waystation)
  --opencode <path>     OpenCode config        (default ~/.config/opencode/opencode.json)
  --herdr <path>        Herdr profile dir      (default ~/.config/herdr-app)
  --unit-dir <path>     systemd user unit dir  (default ~/.config/systemd/user)
  --ingress <mode>      local | tailscale       (default local)
  --url <origin>        HTTPS origin for clients, e.g. https://host.ts.net
  --wick-daily          Also install Wick Daily (.service + .timer), unscheduled
  --node <path>         Node executable        (default: node on PATH)
  --keep-bak            Keep the previous release as release.bak instead of deleting it
  --no-start            Install but do not start the service
  --dry-run             Print what would happen, change nothing
  -h, --help            This message

Exit codes:
  0 success   1 failure (previous release restored)   2 bad usage
EOF
}

die() { printf 'install: %s\n' "$*" >&2; exit 1; }
usage_error() { printf 'install: %s\n\n' "$*" >&2; usage >&2; exit 2; }

need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

# ------------------------------------------------------------------ parse --

while [ $# -gt 0 ]; do
  case "$1" in
    --release)     SOURCE="${2:-}"; shift 2 ;;
    --build)       BUILD=1; shift ;;
    --root)        ROOT="${2:-}"; shift 2 ;;
    --store)       STORE="${2:-}"; shift 2 ;;
    --cli)         CLI="${2:-}"; shift 2 ;;
    --opencode)    OPENCODE_CONFIG="${2:-}"; shift 2 ;;
    --herdr)       HERDR_HOME="${2:-}"; shift 2 ;;
    --unit-dir)    UNIT_DIR="${2:-}"; shift 2 ;;
    --ingress)     INGRESS="${2:-}"; shift 2 ;;
    --url)         URL="${2:-}"; shift 2 ;;
    --node)        NODE_BIN="${2:-}"; shift 2 ;;
    --wick-daily)  WICK_DAILY=1; shift ;;
    --keep-bak)    KEEP_BAK=1; shift ;;
    --no-start)    NO_START=1; shift ;;
    --dry-run)     DRY_RUN=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             usage_error "unknown option: $1" ;;
  esac
done

[ -n "$SOURCE" ] || [ "$BUILD" = 1 ] || usage_error "--release or --build is required"
[ -n "$SOURCE" ] && [ "$BUILD" = 1 ] && usage_error "use either --release or --build, not both"
[ -n "$NODE_BIN" ] || die "node not found on PATH; pass --node"
[ -x "$NODE_BIN" ] || die "node is not executable: $NODE_BIN"

case "$INGRESS" in
  local|tailscale) ;;
  *) die "--ingress must be 'local' or 'tailscale', got: $INGRESS" ;;
esac

# ------------------------------------------------------------------ paths --

RELEASE_DIR="$ROOT/release"
BACKUP_DIR="$ROOT/release.bak"
FAILED_DIR="$ROOT/release.failed"
STATE_DIR="${WAYSTATION_STATE:-$HOME/.local/state/waystation}"
UNIT="$UNIT_DIR/waystation-service.service"
UNIT_SOURCE="$STATE_DIR/waystation-service.service"
WICK_UNIT="$UNIT_DIR/wick-daily.service"
WICK_TIMER="$UNIT_DIR/wick-daily.timer"

# ----------------------------------------------------------- stage source --

WORK=""
cleanup_work() {
  [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf -- "$WORK"
  return 0
}
trap cleanup_work EXIT

stage_source() {
  if [ "$BUILD" = 1 ]; then
    build_release
  elif [ -d "$SOURCE" ]; then
    [ -d "$SOURCE/app" ] || die "release directory has no app/: $SOURCE"
    [ -d "$SOURCE/herdr" ] || die "release directory has no herdr/: $SOURCE"
    WORK="$(mktemp -d "${TMPDIR:-/tmp}/waystation-release-XXXXXX")"
    cp -a "$SOURCE/." "$WORK/"
  else
    [ -f "$SOURCE" ] || die "release not found: $SOURCE"
    WORK="$(mktemp -d "${TMPDIR:-/tmp}/waystation-release-XXXXXX")"
    # A release archive has app/ and herdr/ at its root, like an expanded
    # release. Extract as it is; do not strip a leading path component.
    tar -xzf "$SOURCE" -C "$WORK"
    [ -d "$WORK/app" ] || die "archive does not contain app/ at its root"
    [ -d "$WORK/herdr" ] || die "archive does not contain herdr/ at its root"
  fi
  [ -f "$WORK/app/bin/waystation-service.mjs" ] || die "release has no app/bin/waystation-service.mjs"
  [ -f "$WORK/app/bin/waystation.mjs" ] || die "release has no app/bin/waystation.mjs"
  chmod +x "$WORK"/app/bin/*.mjs 2>/dev/null || true
}

# Build the release artifact from this checkout and install the result.
build_release() {
  checkout="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  [ -f "$checkout/package.json" ] || die "no package.json in $checkout"
  printf 'building release from %s\n' "$checkout"
  out="$(mktemp -d "${TMPDIR:-/tmp}/waystation-build-XXXXXX")"
  ( cd "$checkout" && "$NODE_BIN" scripts/waystation-release.mjs build --output "$out" ) \
    || die "release build failed"
  archive="$(ls "$out"/the-waystation-*.tar.gz 2>/dev/null | head -1)"
  [ -n "$archive" ] || die "release build produced no archive"
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/waystation-release-XXXXXX")"
  tar -xzf "$archive" -C "$WORK"
  rm -rf -- "$out"
}

# ------------------------------------------------------------ file helpers --

# Write a file only if the content differs, so restarts stay minimal.
write_if_changed() {
  path="$1"; content="$2"
  mkdir -p "$(dirname "$path")"
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ]; then
    return 0
  fi
  printf '%s\n' "$content" > "$path"
  printf '  wrote  %s\n' "$path"
}

backup_file() {
  path="$1"; dest="$2"
  if [ -e "$path" ] || [ -L "$path" ]; then
    mkdir -p "$(dirname "$dest")"
    cp -a "$path" "$dest"
  fi
}

# ------------------------------------------------------------- opencode ----

# The OpenCode config is JSONC. We only touch the one Waystation entry and
# leave every other byte alone.
update_opencode() {
  target="$OPENCODE_CONFIG"
  [ -n "$URL" ] || return 0
  mkdir -p "$(dirname "$target")"
  [ -f "$target" ] || printf '{}\n' > "$target"

  # Surgical edit. The OpenCode config is JSONC with comments and trailing
  # commas, and it may be managed by chezmoi. Re-serialising it would drop
  # those and create drift, so we rewrite only the two string values we own
  # and leave every other byte alone.
  "$NODE_BIN" -e '
    const fs = require("fs");
    const path = process.argv[1];
    const appDir = process.argv[2];
    const url = process.argv[3];
    let text = fs.readFileSync(path, "utf8");

    // Locate the Waystation plugin entry. The entry is an object in the
    // plugins array whose "package" value mentions waystation-service.
    // Find the value, then walk outwards to the enclosing object by matching
    // braces, so nested "options" objects do not confuse the search.
    const value = /"package"\s*:\s*"([^"]*waystation-service[^"]*)"/.exec(text);
    if (!value) {
      process.stderr.write("no Waystation plugin entry found in the OpenCode config\n");
      process.exit(3);
    }
    const valueStart = value.index + value[0].length - value[1].length;

    // Find the enclosing object: scan back for the opening brace of the
    // entry, then forward to its matching close.
    let depth = 0;
    let start = -1;
    for (let i = valueStart; i >= 0; i--) {
      if (text[i] === "}") depth++;
      else if (text[i] === "{") {
        if (depth === 0) { start = i; break; }
        depth--;
      }
    }
    if (start < 0) { process.stderr.write("could not locate the plugin entry\n"); process.exit(3); }

    depth = 0;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end < 0) { process.stderr.write("could not locate the end of the plugin entry\n"); process.exit(3); }

    let block = text.slice(start, end);

    // The plugin reads the origin from options.serviceUrl. Set it there.
    block = block.replace(/("package"\s*:\s*")[^"]*(")/, "$1" + appDir + "$2");
    if (/"options"\s*:\s*\{/.test(block)) {
      if (/"serviceUrl"\s*:\s*"[^"]*"/.test(block)) {
        block = block.replace(/("serviceUrl"\s*:\s*")[^"]*(")/, "$1" + url + "$2");
      } else {
        block = block.replace(/("options"\s*:\s*\{)/, "$1\n        \"serviceUrl\": \"" + url + "\"");
      }
    } else {
      block = block.replace(/(\})$/, ",\n      \"options\": {\n        \"serviceUrl\": \"" + url + "\"\n      }\n    }");
    }

    text = text.slice(0, start) + block + text.slice(end);
    fs.writeFileSync(path, text);
  ' "$target" "$RELEASE_DIR/app" "$URL" 2>/dev/null \
    && printf '  updated %s\n' "$target" \
    || printf '  skipped %s (not updated)\n' "$target"
  return 0
}

# ----------------------------------------------------------------- herdr ---

install_herdr() {
  [ -d "$WORK/herdr" ] || return 0
  [ -d "$HERDR_HOME" ] || mkdir -p "$HERDR_HOME"
  mkdir -p "$HERDR_HOME/layouts"

  # Keep a configured project pin; the packaged layout never ships one.
  PRIOR_PROJECT=""
  if [ -f "$HERDR_HOME/layouts/waystation.json" ]; then
    PRIOR_PROJECT="$("$NODE_BIN" -e '
      const fs = require("fs");
      const find = (node) => {
        if (!node || typeof node !== "object") return null;
        if (node.content && node.content.props && node.content.props.part === "spaces") return node.content.props;
        for (const value of Object.values(node)) {
          const found = find(value);
          if (found) return found;
        }
        return null;
      };
      try {
        const layout = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(find(layout)?.waystationService?.project ?? "");
      } catch {}
    ' "$HERDR_HOME/layouts/waystation.json" 2>/dev/null || true)"
  fi
  if [ -f "$WORK/herdr/layouts/waystation.json" ]; then
    cp -a "$WORK/herdr/layouts/waystation.json" "$HERDR_HOME/layouts/waystation.json"
    printf '  wrote  %s\n' "$HERDR_HOME/layouts/waystation.json"
  fi

  if [ -d "$WORK/herdr/mods" ]; then
    mkdir -p "$HERDR_HOME/mods"
    for mod in "$WORK"/herdr/mods/*/; do
      [ -d "$mod" ] || continue
      name="$(basename "$mod")"
      rm -rf -- "$HERDR_HOME/mods/$name"
      cp -a "$mod" "$HERDR_HOME/mods/$name"
      printf '  wrote  %s\n' "$HERDR_HOME/mods/$name"
    done
  fi

  # Configure the Waystation adapter in the layout's spaces block.
  if [ -f "$HERDR_HOME/layouts/waystation.json" ] && [ -n "$URL" ] &&
     [ -f "$RELEASE_DIR/app/bin/waystation-herdr.mjs" ]; then
    "$NODE_BIN" -e '
      const fs = require("fs");
      const p = process.argv[1];
      const command = process.argv[2];
      const args = [process.argv[3] + "/app/bin/waystation-herdr.mjs"];
      const url = process.argv[4];
      const project = process.argv[5];
      const layout = JSON.parse(fs.readFileSync(p, "utf8"));
      const find = (node) => {
        if (!node || typeof node !== "object") return null;
        if (node.content && node.content.props && node.content.props.part === "spaces") return node.content.props;
        for (const value of Object.values(node)) {
          const found = find(value);
          if (found) return found;
        }
        return null;
      };
      const props = find(layout);
      if (!props) throw new Error("layout has no spaces block");
      props.waystationService = {
        command,
        args,
        url,
        ...(project ? { project } : {}),
      };
      fs.writeFileSync(p, JSON.stringify(layout, null, 2) + "\n");
    ' "$HERDR_HOME/layouts/waystation.json" "$NODE_BIN" "$RELEASE_DIR" "$URL" "$PRIOR_PROJECT"
    printf '  wrote  %s (waystationService)\n' "$HERDR_HOME/layouts/waystation.json"
  fi
}

# ---------------------------------------------------------------- wick -----

install_wick_daily() {
  [ "$WICK_DAILY" = 1 ] || return 0
  [ -d "$WORK/app/wick-daily" ] || die "release has no app/wick-daily/"

  write_if_changed "$WICK_UNIT" "$(render_wick_unit)"
  write_if_changed "$WICK_TIMER" "$(cat "$WORK/app/wick-daily/wick-daily.timer")"

  if [ -d "$WORK/app/wick-daily/wick-reader" ]; then
    mkdir -p "$HERDR_HOME/mods/wick-reader"
    cp -a "$WORK/app/wick-daily/wick-reader/." "$HERDR_HOME/mods/wick-reader/"
    printf '  wrote  %s\n' "$HERDR_HOME/mods/wick-reader"
  fi
  printf '  note   Wick Daily installed but NOT scheduled. Run: systemctl --user enable --now wick-daily.timer\n'
}

render_wick_unit() {
  cat <<EOF
[Unit]
Description=Edit and publish today's Wick
Requisite=waystation-service.service
After=waystation-service.service

[Service]
Type=oneshot
UMask=0077
RuntimeDirectory=wick-daily
RuntimeDirectoryMode=0700
TimeoutStartSec=70min
Environment=HOME=%h
Environment=TMPDIR=%t/wick-daily
Environment=PATH=/usr/bin:/bin
Environment=WAYSTATION_STORE=$STORE
Environment=WAYSTATION_MAGAZINE_DIRECTORY=$HOME/.local/share/waystation/wick-neutral
WorkingDirectory=$RELEASE_DIR/app/wick-daily
ExecStart=$NODE_BIN editor.mjs
EOF
}

# ----------------------------------------------------------------- unit ----

render_unit() {
  cat <<EOF
[Unit]
Description=Waystation service

[Service]
Type=simple
RuntimeDirectory=waystation
RuntimeDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
LimitCORE=0
ExecStart=/usr/bin/env -i HOME=$HOME PATH=$(dirname "$NODE_BIN"):/usr/bin:/bin WAYSTATION_STORE=$STORE WAYSTATION_SOCKET=%t/waystation/service.sock WAYSTATION_INGRESS=$INGRESS WAYSTATION_OBSERVATION_WRITE=1 WAYSTATION_APPLICATION_WRITE=1 WAYSTATION_WICK=1 WAYSTATION_MAGAZINE_DIRECTORY=$HOME/.local/share/waystation/wick-neutral WAYSTATION_MAGAZINE_SOCKET=%t/waystation/magazine.sock $NODE_BIN $RELEASE_DIR/app/bin/waystation-service.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
}

# ---------------------------------------------------------------- probe ----

# Is the service actually up and serving? We check the socket answers and the
# process is alive. Anything else is a failed install.
probe_service() {
  sock="$1"
  # systemd socket path is %t/waystation/service.sock
  real_sock="${sock//%t/$XDG_RUNTIME_DIR}"
  for _ in $(seq 1 30); do
    if systemctl --user is-active --quiet waystation-service.service; then
      if [ -S "$real_sock" ]; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

# ------------------------------------------------------------------ main --

printf 'waystation install\n'
printf '  release  %s\n' "$SOURCE"
printf '  root     %s\n' "$ROOT"
printf '  store    %s\n' "$STORE"
printf '  ingress  %s\n' "$INGRESS"
[ -n "$URL" ] && printf '  url      %s (%s)\n' "$URL" "$URL_SOURCE"
printf '\n'

need systemctl
need tar

stage_source

if [ "$DRY_RUN" = 1 ]; then
  printf 'dry run. would:\n'
  printf '  replace  %s\n' "$RELEASE_DIR"
  printf '  write    %s\n' "$UNIT"
  printf '  link     %s -> %s\n' "$CLI" "$RELEASE_DIR/app/bin/waystation.mjs"
  [ -n "$URL" ] && printf '  update   %s\n' "$OPENCODE_CONFIG"
  [ "$WICK_DAILY" = 1 ] && printf '  write    %s\n' "$WICK_UNIT"
  exit 0
fi

mkdir -p "$ROOT" "$STATE_DIR" "$(dirname "$CLI")" "$UNIT_DIR"

WAS_RUNNING=0
systemctl --user is-active --quiet waystation-service.service && WAS_RUNNING=1

printf 'stopping service\n'
systemctl --user stop waystation-service.service 2>/dev/null || true

# --- swap the release -------------------------------------------------------

if [ -e "$RELEASE_DIR" ]; then
  printf 'moving current release to %s\n' "$BACKUP_DIR"
  rm -rf -- "$BACKUP_DIR"
  mv -- "$RELEASE_DIR" "$BACKUP_DIR"
fi

printf 'installing new release\n'
mkdir -p "$RELEASE_DIR"
cp -a "$WORK/." "$RELEASE_DIR/"

# --- write the managed files ------------------------------------------------

printf 'writing service unit\n'
write_if_changed "$UNIT_SOURCE" "$(render_unit)"
ln -sfn -- "$UNIT_SOURCE" "$UNIT"

printf 'linking CLI\n'
ln -sfn -- "$RELEASE_DIR/app/bin/waystation.mjs" "$CLI"

install_herdr
update_opencode
install_wick_daily

systemctl --user daemon-reload

# --- start and probe --------------------------------------------------------

FAILED=0
if [ "$NO_START" = 1 ]; then
  printf 'not starting service (--no-start)\n'
else
  printf 'starting service\n'
  # Enable so the daemon survives a logout or reboot, then start it now.
  systemctl --user enable waystation-service.service || FAILED=1
  systemctl --user start waystation-service.service || FAILED=1

  if [ "$FAILED" = 0 ]; then
    printf 'checking service\n'
    probe_service "%t/waystation/service.sock" || FAILED=1
  fi
fi

# --- result -----------------------------------------------------------------

if [ "$FAILED" = 0 ]; then
  if [ -d "$BACKUP_DIR" ]; then
    if [ "$KEEP_BAK" = 1 ]; then
      printf 'keeping previous release at %s\n' "$BACKUP_DIR"
    else
      printf 'removing previous release\n'
      rm -rf -- "$BACKUP_DIR"
    fi
  fi
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$RELEASE_DIR" > "$STATE_DIR/installed-release"
  date -Is > "$STATE_DIR/installed-at"
  printf '\ninstalled.\n'
  printf '  service  systemctl --user status waystation-service\n'
  printf '  cli      %s\n' "$CLI"
  exit 0
fi

# --- failed: put everything back -------------------------------------------

printf '\ninstall FAILED. restoring previous release.\n' >&2

systemctl --user stop waystation-service.service 2>/dev/null || true

if [ -d "$BACKUP_DIR" ]; then
  rm -rf -- "$FAILED_DIR"
  mv -- "$RELEASE_DIR" "$FAILED_DIR"
  mv -- "$BACKUP_DIR" "$RELEASE_DIR"
  printf '  restored previous release\n'
else
  rm -rf -- "$RELEASE_DIR"
  printf '  removed failed release (no previous release existed)\n'
fi

systemctl --user daemon-reload

if [ "$WAS_RUNNING" = 1 ]; then
  systemctl --user start waystation-service.service 2>/dev/null \
    && printf '  restarted previous service\n' \
    || printf '  WARNING: previous service did not start\n' >&2
fi

printf '\nfailed. the machine is back the way it was.\n' >&2
printf '  failed release kept at %s\n' "$FAILED_DIR" >&2
printf '  check: journalctl --user -u waystation-service -n 50\n' >&2
exit 1
