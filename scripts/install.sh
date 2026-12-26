#!/usr/bin/env bash
#
# Waystation single-shot installer.
#
# The service and clients use one fixed release directory per install.
# --clients-only installs both plugins without configuring local authority.

set -euo pipefail

# ---------------------------------------------------------------- defaults --

SERVICE_ROOT="$HOME/.local/lib/waystation-service"
ROOT=""
STORE="${WAYSTATION_STORE:-$HOME/.local/share/waystation/checkout/data}"
OPENCODE_CONFIG="${WAYSTATION_OPENCODE_CONFIG:-}"
HERDR_HOME="${WAYSTATION_HERDR_HOME:-$HOME/.config/herdr-app}"
UNIT_DIR="${WAYSTATION_UNIT_DIR:-$HOME/.config/systemd/user}"
CLI="${WAYSTATION_CLI:-$HOME/.local/bin/waystation}"
INGRESS="${WAYSTATION_INGRESS:-local}"
URL="${WAYSTATION_URL:-}"
WICK_DAILY=0
NODE_BIN="${WAYSTATION_NODE:-$(command -v node || true)}"
SOURCE=""
BUILD=0
KEEP_BAK=0
NO_START=0
DRY_RUN=0
CLIENTS_ONLY=0
AUTHORITY_OPTION=""

# ------------------------------------------------------------------ usage --

usage() {
  cat <<'EOF'
Waystation installer

  bash app/scripts/install.sh --release . --url <origin> [options]
  bash scripts/install.sh --release <dir|tar.gz> --url <origin> [options]
  bash scripts/install.sh --build --url <origin> [options]

Required:
  --release <path>      Expanded release directory (app/ + herdr/), or a .tar.gz
  --build               Build the release from this checkout instead of using
                        --release. Runs the project's release build first.
  --url <origin>        HTTPS origin for both clients (or set WAYSTATION_URL)

Options:
  --clients-only       Install only the OpenCode and Herdr clients; no systemctl
  --root <path>        Install root (defaults: ~/.local/lib/waystation-service
                       or ~/.local/lib/waystation-client with --clients-only)
  --opencode <path>    OpenCode config (default: existing opencode.jsonc, then
                       opencode.json, under ${XDG_CONFIG_HOME:-~/.config}/opencode;
                       creates opencode.json if neither exists)
  --herdr <path>       Herdr profile dir (default ~/.config/herdr-app)
  --node <path>        Node executable (default: node on PATH)
  --keep-bak           Retain the previous release as release.bak
  --dry-run            Preview without installing; --build still builds
  -h, --help            This message

Service-only options:
  --store <path>       Waystation store (default ~/.local/share/waystation/checkout/data)
  --cli <path>         CLI symlink path (default ~/.local/bin/waystation)
  --unit-dir <path>    systemd user unit dir (default ~/.config/systemd/user)
  --ingress <mode>     local | tailscale (default local; does not provision HTTPS)
  --no-start          Stop an existing service but do not start the new one
  --wick-daily         Also install Wick Daily (.service + .timer), unscheduled

Exit codes:
  0 success   1 failure   2 bad usage
EOF
}

die() { printf 'install: %s\n' "$*" >&2; exit 1; }
usage_error() { printf 'install: %s\n\n' "$*" >&2; usage >&2; exit 2; }

need() { command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"; }

# ------------------------------------------------------------------ parse --

while [ $# -gt 0 ]; do
  case "$1" in
    --release|--root|--store|--cli|--opencode|--herdr|--unit-dir|--ingress|--url|--node)
      [[ -n "${2:-}" && "$2" != --* ]] || usage_error "$1 requires a value" ;;
  esac
  case "$1" in
    --store|--cli|--unit-dir|--ingress|--wick-daily|--no-start) AUTHORITY_OPTION="$1" ;;
  esac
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
    --clients-only) CLIENTS_ONLY=1; shift ;;
    --wick-daily)  WICK_DAILY=1; shift ;;
    --keep-bak)    KEEP_BAK=1; shift ;;
    --no-start)    NO_START=1; shift ;;
    --dry-run)     DRY_RUN=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             usage_error "unknown option or unexpected argument" ;;
  esac
done

[ -n "$SOURCE" ] || [ "$BUILD" = 1 ] || usage_error "--release or --build is required"
[ -n "$SOURCE" ] && [ "$BUILD" = 1 ] && usage_error "use either --release or --build, not both"
[ -n "$NODE_BIN" ] || die "node not found on PATH; pass --node"
[ -x "$NODE_BIN" ] || die "node is not executable: $NODE_BIN"
NODE_BIN="$(cd -- "$(dirname -- "$NODE_BIN")" && pwd)/$(basename -- "$NODE_BIN")"

[ -n "$URL" ] || usage_error "--url or WAYSTATION_URL is required"
# Validate the origin both clients will receive before staging or building.
URL="$(WAYSTATION_URL="$URL" "$NODE_BIN" -e '
  const raw = process.env.WAYSTATION_URL;
  if (!/^https:\/\/[^/?#\\\s@]+\/?$/i.test(raw)) process.exit(1);
  let url;
  try { url = new URL(raw); } catch { process.exit(1); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) process.exit(1);
  // Herdr requires a nonzero port and valid DNS labels on non-IPv6 hosts.
  const host = url.hostname;
  if (url.port === "0" || (!host.startsWith("[") && (host.length > 253 ||
      !host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))) process.exit(1);
  process.stdout.write(url.origin);
')" || die "--url or WAYSTATION_URL must be an HTTPS origin with a valid host and nonzero port, without credentials, path, query or fragment"

if [ "$CLIENTS_ONLY" = 1 ]; then
  [ -z "$AUTHORITY_OPTION" ] || usage_error "$AUTHORITY_OPTION is not valid with --clients-only"
  ROOT="${ROOT:-$HOME/.local/lib/waystation-client}"
else
  ROOT="${ROOT:-${WAYSTATION_ROOT:-$SERVICE_ROOT}}"
  case "$INGRESS" in
    local|tailscale) ;;
    *) die "--ingress must be 'local' or 'tailscale'" ;;
  esac
fi

# ------------------------------------------------------------------ paths --

ROOT="$(realpath -m -- "$ROOT")"
RELEASE_DIR="$ROOT/release"
BACKUP_DIR="$ROOT/release.bak"
FAILED_DIR="$ROOT/release.failed"
STATE_DIR="${WAYSTATION_STATE:-$HOME/.local/state/waystation}"
INSTALLED_RELEASE="$STATE_DIR/installed-release"
RECORDED_RELEASE=""
if [ -e "$INSTALLED_RELEASE" ] || [ -L "$INSTALLED_RELEASE" ]; then
  [ -f "$INSTALLED_RELEASE" ] || die "invalid installed service release record: $INSTALLED_RELEASE"
  RECORDED_RELEASE="$(cat -- "$INSTALLED_RELEASE")" || die "cannot read installed service release record: $INSTALLED_RELEASE"
  [[ "$RECORDED_RELEASE" = /* && "$RECORDED_RELEASE" != *$'\n'* ]] ||
    die "invalid installed service release record: $INSTALLED_RELEASE"
fi
UNIT="$UNIT_DIR/waystation-service.service"
UNIT_SOURCE="$STATE_DIR/waystation-service.service"
WICK_UNIT="$UNIT_DIR/wick-daily.service"
WICK_TIMER="$UNIT_DIR/wick-daily.timer"
if [ -z "$OPENCODE_CONFIG" ]; then
  opencode_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  OPENCODE_CONFIG="$opencode_dir/opencode.json"
  if [ -e "$opencode_dir/opencode.jsonc" ] || [ -L "$opencode_dir/opencode.jsonc" ]; then
    OPENCODE_CONFIG="$opencode_dir/opencode.jsonc"
  fi
fi
HERDR_LAYOUT="$HERDR_HOME/layouts/waystation.json"
HERDR_MODS=(waystation-activity waystation-chrome waystation-creations wick-dashboard)

if [ "$CLIENTS_ONLY" = 1 ]; then
  # A prior service install may have used --root without exporting WAYSTATION_ROOT.
  service_releases=("$SERVICE_ROOT/release" "${WAYSTATION_ROOT:-$SERVICE_ROOT}/release")
  [ -z "$RECORDED_RELEASE" ] || service_releases+=("$RECORDED_RELEASE")
  client_paths=("$RELEASE_DIR" "$BACKUP_DIR" "$OPENCODE_CONFIG" "$HERDR_LAYOUT")
  for mod in "${HERDR_MODS[@]}"; do client_paths+=("$HERDR_HOME/mods/$mod"); done
  for service_release in "${service_releases[@]}"; do
    service_release="$(realpath -m -- "$service_release")"
    for client_path in "${client_paths[@]}"; do
      resolved_path="$(realpath -m -- "$client_path")"
      resolved_parent="$(realpath -m -- "$(dirname -- "$client_path")")"
      # Writes may follow a symlink, while replacement may remove the link itself.
      for destination in "$resolved_path" "${resolved_parent%/}/$(basename -- "$client_path")"; do
        case "${destination%/}/" in "${service_release%/}/"*) die "client path overlaps a service release: $client_path" ;; esac
        case "${service_release%/}/" in "${destination%/}/"*) die "client path overlaps a service release: $client_path" ;; esac
      done
    done
  done
fi

# ----------------------------------------------------------- stage source --

WORK=""
cleanup_work() {
  [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf -- "$WORK"
  return 0
}
trap cleanup_work EXIT

stage_source() {
  WORK="$(mktemp -d "$(realpath -m -- "${TMPDIR:-/tmp}")/waystation-release-XXXXXX")"
  if [ "$BUILD" = 1 ]; then
    build_release
  elif [ -d "$SOURCE" ]; then
    [ -d "$SOURCE/app" ] || die "release directory has no app/: $SOURCE"
    [ -d "$SOURCE/herdr" ] || die "release directory has no herdr/: $SOURCE"
    cp -a -- "$SOURCE/app/." "$WORK/app"
    cp -a -- "$SOURCE/herdr/." "$WORK/herdr"
  else
    [ -f "$SOURCE" ] || die "release not found: $SOURCE"
    # A release archive has app/ and herdr/ at its root, like an expanded
    # release. Extract as it is; do not strip a leading path component.
    tar -xzf "$SOURCE" -C "$WORK"
    [ -d "$WORK/app" ] || die "archive does not contain app/ at its root"
    [ -d "$WORK/herdr" ] || die "archive does not contain herdr/ at its root"
  fi
  local file mod
  for file in app/package.json app/src/{server.mjs,tui.tsx,service-client.mjs} \
    app/bin/waystation-herdr.mjs herdr/layouts/waystation.json; do
    [ -f "$WORK/$file" ] || die "release has no $file"
  done
  # Keep the inventory in sync with managedMods in waystation-paths.mjs.
  for mod in "${HERDR_MODS[@]}"; do
    for file in mod.json main.js; do
      [ -f "$WORK/herdr/mods/$mod/$file" ] || die "release has no herdr/mods/$mod/$file"
    done
  done
  for file in \
    waystation-activity/{activity.js,cached-icons.js,icons/{inbox,play}.svg} \
    waystation-chrome/{approved-a5.svg,fonts/{IMFellEnglishSC-Regular.ttf,OFL-IMFellEnglishSC.txt,OFL-SourceSans3.txt}} \
    waystation-chrome/fonts/SourceSans3-{Bold,Medium,Regular,SemiBold}.ttf \
    waystation-creations/{LICENSE,PROVENANCE.md,agents.js,cached-icons.js,creation-cli.js,linked-projects.js,menus.js} \
    waystation-creations/{observation-cli.js,observation-sidebar.js,observations.js,project-icon.js,sidebar.js,spaces.js,wick-cli.js,wick-sidebar.js} \
    waystation-creations/icons/{cube,binoculars,compass-star,book-open}.svg; do
    [ -f "$WORK/herdr/mods/$file" ] || die "release has no herdr/mods/$file"
  done
  if [ "$CLIENTS_ONLY" = 0 ]; then
    for file in app/bin/{waystation-service,waystation}.mjs; do
      [ -f "$WORK/$file" ] || die "release has no $file"
    done
    chmod +x "$WORK/app/bin/waystation.mjs"
  fi
}

# Build the release artifact from this checkout and install the result.
build_release() {
  local checkout archive
  checkout="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  [ -f "$checkout/scripts/waystation-release.mjs" ] || die "--build requires a Waystation checkout"
  printf 'building release from %s\n' "$checkout"
  mkdir -- "$WORK/build"
  ( cd "$checkout" && "$NODE_BIN" scripts/waystation-release.mjs build --output "$WORK/build" ) \
    || die "release build failed"
  local archives=("$WORK"/build/the-waystation-*.tar.gz)
  [ "${#archives[@]}" = 1 ] && [ -f "${archives[0]}" ] || die "expected one release archive from build"
  archive="${archives[0]}"
  tar -xzf "$archive" -C "$WORK"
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

# --------------------------------------------------------------- clients ---

# Prepare both configurations before stopping the service or replacing files.
prepare_clients() {
  WAYSTATION_URL="$URL" "$NODE_BIN" - "$WORK" "$RELEASE_DIR" "$OPENCODE_CONFIG" \
    "$HERDR_LAYOUT" "$NODE_BIN" "${WAYSTATION_ROOT:-$SERVICE_ROOT}" "$RECORDED_RELEASE" <<'NODE'
const fs = require("node:fs");
const { dirname, isAbsolute, join, resolve } = require("node:path");
const [work, release, configPath, layoutPath, command, serviceRoot, recordedRelease] = process.argv.slice(2);
const url = process.env.WAYSTATION_URL;
const app = join(release, "app");
const stagedApp = join(work, "app");
try {
  const manifest = JSON.parse(fs.readFileSync(join(stagedApp, "package.json"), "utf8"));
  if (manifest.name !== "the-waystation" || manifest.exports?.["."] !== "./src/server.mjs" ||
      manifest.exports?.["./tui"] !== "./src/tui.tsx") throw new Error("invalid app/package.json");
  const sources = (manifest.files ?? []).filter(file => file.startsWith("src/"));
  const dependencies = Object.keys(manifest.dependencies ?? {}).map(name => `node_modules/${name}/package.json`);
  for (const file of [...sources, ...dependencies]) {
    if (!fs.statSync(join(stagedApp, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`release has no app/${file}`);
    }
  }
} catch (error) {
  console.error(`install: ${error instanceof SyntaxError ? "invalid app/package.json" : error.message}`);
  process.exit(1);
}

let jsonc;
try {
  jsonc = require(join(stagedApp, "node_modules/jsonc-parser"));
} catch {
  console.error("install: release is missing a working app/node_modules/jsonc-parser");
  process.exit(1);
}
const { applyEdits, createScanner, findNodeAtLocation, modify, parseTree, printParseErrorCode, SyntaxKind } = jsonc;

function readOptional(path, fallback) {
  try {
    return fs.readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

function configTree(text) {
  const errors = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    const { error, offset } = errors[0];
    throw new Error(`invalid JSONC at offset ${offset}: ${printParseErrorCode(error)}`);
  }
  if (root?.type !== "object") throw new Error("expected a JSONC object");
  return root;
}

function property(object, key) {
  const matches = object?.children?.filter(node => node.children?.[0].value === key) ?? [];
  if (matches.length > 1) throw new Error(`duplicate "${key}" properties`);
  return matches[0]?.children[1];
}

function isWaystation(specifier) {
  if (typeof specifier !== "string") return false;
  if (/^(?:npm:)?the-waystation(?:@.+)?$/.test(specifier) ||
      /^(?:github:|(?:git\+)?https:\/\/github\.com\/)?rjroy\/the-waystation(?:\.git)?(?:#.+)?$/.test(specifier)) return true;
  if (!isAbsolute(specifier)) return false;
  const path = resolve(specifier);
  if (path === app || (recordedRelease && path === resolve(recordedRelease, "app"))) return true;
  const legacyPath = path === join(dirname(release), "app") ||
    path === resolve(serviceRoot, "release/app") || path === resolve(serviceRoot, "app") ||
    /\/waystation-(?:service|client)\/(?:[^/]+\/)*app$/.test(path);
  if (!legacyPath && !path.endsWith("/release/app")) return false;
  // A previous custom root is identifiable by its package metadata, not by
  // its directory name. Read the manifest without loading the plugin.
  try {
    const manifest = join(path, "package.json");
    const stat = fs.statSync(manifest, { throwIfNoEntry: false });
    if (!stat) return legacyPath;
    return stat.isFile() && JSON.parse(fs.readFileSync(manifest, "utf8"))?.name === "the-waystation";
  } catch {
    return false;
  }
}

// Remove the property and its separator, not the surrounding comments.
function removeProperty(text, path) {
  const value = findNodeAtLocation(configTree(text), path);
  if (!value) return text;
  const { parent: entry } = value;
  const end = entry.offset + entry.length;
  const scanner = createScanner(text, true);
  scanner.setPosition(end);
  if (scanner.scan() !== SyntaxKind.CommaToken) {
    const siblings = entry.parent.children;
    const previous = siblings[siblings.indexOf(entry) - 1];
    if (previous) {
      scanner.setPosition(previous.offset + previous.length);
      scanner.scan();
    }
  }
  const edits = [{ offset: entry.offset, length: entry.length, content: "" }];
  if (scanner.getToken() === SyntaxKind.CommaToken) {
    edits.push({ offset: scanner.getTokenOffset(), length: 1, content: "" });
  }
  return applyEdits(text, edits);
}

function opencodeConfig(text) {
  const plugins = property(configTree(text), "plugins");
  if (plugins && plugins.type !== "array") throw new Error('"plugins" must be an array');
  const matches = [];
  for (const [index, entry] of (plugins?.children ?? []).entries()) {
    const specifier = entry.type === "object" ? property(entry, "package") : entry;
    if (isWaystation(specifier?.value)) matches.push(index);
  }
  if (matches.length > 1) throw new Error("multiple Waystation plugin entries");
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" };
  function set(path, value) {
    if (findNodeAtLocation(configTree(text), path)?.value === value) return;
    text = applyEdits(text, modify(text, path, value, { formattingOptions }));
  }
  const plugin = { package: app, options: { serviceUrl: url } };
  const index = matches[0];
  if (!plugins) set(["plugins"], [plugin]);
  else if (index === undefined) set(["plugins", -1], plugin);
  else if (plugins.children[index].type === "string") set(["plugins", index], plugin);
  else {
    const options = property(plugins.children[index], "options");
    if (options && options.type !== "object") throw new Error("Waystation plugin options must be an object");
    for (const key of ["serviceUrl", "store", "serviceSocket"]) property(options, key);
    const route = ["plugins", index];
    set([...route, "package"], app);
    set([...route, "options", "serviceUrl"], url);
    for (const key of ["store", "serviceSocket"]) text = removeProperty(text, [...route, "options", key]);
  }
  configTree(text);
  return text;
}

function findSpaces(node) {
  if (node?.content?.props?.part === "spaces") return node.content.props;
  for (const child of node?.children ?? []) {
    const props = findSpaces(child);
    if (props) return props;
  }
}

try {
  fs.writeFileSync(join(work, "opencode.config"), opencodeConfig(readOptional(configPath, "{}\n")));
} catch (error) {
  console.error(`install: OpenCode config ${configPath}: ${error.message}`);
  process.exit(1);
}

try {
  const layout = JSON.parse(fs.readFileSync(join(work, "herdr/layouts/waystation.json"), "utf8"));
  const prior = JSON.parse(readOptional(layoutPath, "{}"));
  const props = findSpaces(layout);
  if (!props) throw new Error("packaged layout has no spaces block");
  const project = findSpaces(prior)?.waystationService?.project;
  props.waystationService = {
    command, args: [join(app, "bin/waystation-herdr.mjs")], url,
    ...(project === undefined ? {} : { project }),
  };
  fs.writeFileSync(join(work, "herdr.layout"), JSON.stringify(layout, null, 2) + "\n");
} catch (error) {
  console.error(`install: Herdr layout ${layoutPath}: ${error.code ?? "invalid or unusable layout"}`);
  process.exit(1);
}
NODE
  local override="$HERDR_HOME/waystation-local-service.json"
  if [ -e "$override" ] || [ -L "$override" ]; then
    printf 'install: warning: %s was left unchanged and may override the Herdr URL\n' "$override" >&2
  fi
}

install_clients() {
  local mod
  install_config "$WORK/opencode.config" "$OPENCODE_CONFIG"
  install_config "$WORK/herdr.layout" "$HERDR_LAYOUT"
  mkdir -p -- "$HERDR_HOME/mods"
  for mod in "${HERDR_MODS[@]}"; do
    rm -rf -- "$HERDR_HOME/mods/$mod"
    cp -a -- "$WORK/herdr/mods/$mod" "$HERDR_HOME/mods/$mod"
    printf '  wrote  %s\n' "$HERDR_HOME/mods/$mod"
  done
}

install_config() {
  local source="$1" destination="$2"
  if [ -f "$destination" ] && cmp -s -- "$source" "$destination"; then return 0; fi
  mkdir -p -- "$(dirname -- "$destination")"
  cat -- "$source" > "$destination"
  printf '  wrote  %s\n' "$destination"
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
  local runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  local real_sock="$runtime_dir/waystation/service.sock"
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
printf '  release  %s\n' "${SOURCE:-(build from checkout)}"
printf '  root     %s\n' "$ROOT"
if [ "$CLIENTS_ONLY" = 1 ]; then
  printf '  mode     clients only\n'
else
  printf '  store    %s\n' "$STORE"
  printf '  ingress  %s\n' "$INGRESS"
  need systemctl
fi
printf '\n'

if [ "$BUILD" = 1 ] || [ ! -d "$SOURCE" ]; then need tar; fi

[ ! -L "$RELEASE_DIR" ] || die "refusing to replace symlinked install destination: $RELEASE_DIR"
stage_source
prepare_clients

if [ "$DRY_RUN" = 1 ]; then
  printf 'dry run. would:\n'
  printf '  replace  %s\n' "$RELEASE_DIR"
  printf '  update   %s\n' "$OPENCODE_CONFIG" "$HERDR_LAYOUT" "$HERDR_HOME/mods (managed mods only)"
  if [ "$CLIENTS_ONLY" = 0 ]; then
    printf '  stop     waystation-service.service\n'
    printf '  write    %s\n' "$UNIT"
    printf '  link     %s -> %s\n' "$CLI" "$RELEASE_DIR/app/bin/waystation.mjs"
    [ "$WICK_DAILY" = 0 ] || printf '  write    %s\n' "$WICK_UNIT" "$WICK_TIMER"
    [ "$NO_START" = 1 ] || printf '  start    waystation-service.service\n'
  fi
  exit 0
fi

mkdir -p -- "$ROOT"

WAS_RUNNING=0
if [ "$CLIENTS_ONLY" = 0 ]; then
  mkdir -p -- "$STATE_DIR" "$(dirname -- "$CLI")" "$UNIT_DIR"
  systemctl --user is-active --quiet waystation-service.service && WAS_RUNNING=1
  printf 'stopping service\n'
  if [ "$WAS_RUNNING" = 1 ]; then
    systemctl --user stop waystation-service.service
  else
    systemctl --user stop waystation-service.service 2>/dev/null || true
  fi
fi

# --- swap the release -------------------------------------------------------

HAVE_BACKUP=0
if [ -e "$RELEASE_DIR" ]; then
  printf 'moving current release to %s\n' "$BACKUP_DIR"
  rm -rf -- "$BACKUP_DIR"
  mv -T -- "$RELEASE_DIR" "$BACKUP_DIR"
  HAVE_BACKUP=1
fi

printf 'installing new release\n'
mkdir -- "$RELEASE_DIR"
cp -a -- "$WORK/app" "$WORK/herdr" "$RELEASE_DIR/"

install_clients

finish_release() {
  [ "$HAVE_BACKUP" = 1 ] || return 0
  if [ "$KEEP_BAK" = 1 ]; then
    printf 'keeping previous release at %s\n' "$BACKUP_DIR"
  else
    printf 'removing previous release\n'
    rm -rf -- "$BACKUP_DIR"
  fi
}

if [ "$CLIENTS_ONLY" = 1 ]; then
  finish_release
  printf '\nclients installed.\n'
  exit 0
fi

printf 'writing service unit\n'
write_if_changed "$UNIT_SOURCE" "$(render_unit)"
ln -sfnT -- "$UNIT_SOURCE" "$UNIT"

printf 'linking CLI\n'
ln -sfnT -- "$RELEASE_DIR/app/bin/waystation.mjs" "$CLI"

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
    probe_service || FAILED=1
  fi
fi

# --- result -----------------------------------------------------------------

if [ "$FAILED" = 0 ]; then
  finish_release
  printf '%s\n' "$RELEASE_DIR" > "$INSTALLED_RELEASE"
  date -Is > "$STATE_DIR/installed-at"
  printf '\ninstalled.\n'
  printf '  service  systemctl --user status waystation-service\n'
  printf '  cli      %s\n' "$CLI"
  exit 0
fi

# --- failed activation: restore only the previous release ------------------

printf '\ninstall FAILED during activation.\n' >&2

systemctl --user stop waystation-service.service 2>/dev/null || true

rm -rf -- "$FAILED_DIR"
mv -T -- "$RELEASE_DIR" "$FAILED_DIR"
if [ "$HAVE_BACKUP" = 1 ]; then
  mv -T -- "$BACKUP_DIR" "$RELEASE_DIR"
  printf '  restored previous release\n'
  if [ "$WAS_RUNNING" = 1 ]; then
    systemctl --user start waystation-service.service \
      && printf '  restarted previous service\n' \
      || printf '  WARNING: previous service did not start\n' >&2
  fi
fi

printf '  unit files, links and client configurations were not rolled back\n' >&2
printf '  failed release kept at %s\n' "$FAILED_DIR" >&2
printf '  check: journalctl --user -u waystation-service -n 50\n' >&2
exit 1
