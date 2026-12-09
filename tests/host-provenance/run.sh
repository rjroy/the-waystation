#!/bin/bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: bash run.sh /absolute/path/to/native/opencode VERSION" >&2
  exit 2
fi
bin=$1
version=$2
case "$bin" in /*) ;; *) echo "Binary path must be absolute" >&2; exit 2 ;; esac
[ -f "$bin" ] && [ -x "$bin" ] || { echo "Binary must be an executable file" >&2; exit 2; }
case "$version" in *[0-9]*.[0-9]*.[0-9]*) ;; *) echo "VERSION must be the X.Y.Z the host binary reports (opencode --version)" >&2; exit 2 ;; esac
script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
umask 077
parent=${PROOF_TMPDIR:-${TMPDIR:-/tmp}}
[ -d "$parent" ] || { echo "Temporary parent does not exist: $parent" >&2; exit 2; }
run=$(mktemp -d -- "$parent/host-provenance.XXXXXXXX")
cleanup() {
  rm -rf -- "$run"
}
trap cleanup EXIT
mkdir -p -- "$run"/{home,config,data,state,cache,runtime,tmp,etc,fixtures/A,'fixtures/B with space',evidence}
chmod 700 -- "$run/runtime"
printf '{}\n' >"$run/config/opencode.json"
printf 'fixture:x:%s:%s:Fixture:/work/home:/bin/sh\n' "$(id -u)" "$(id -g)" >"$run/etc/passwd"
printf 'fixture:x:%s:\n' "$(id -g)" >"$run/etc/group"
printf '127.0.0.1 localhost\n' >"$run/etc/hosts"

bwrap --unshare-all --new-session --die-with-parent \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --proc /proc --dev /dev --dir /tmp --dir /run --dir /var --dir /fixture-bin \
  --ro-bind "$run/etc" /etc --bind "$run" /work --ro-bind "$bin" /fixture-bin/opencode \
  --ro-bind "$script_dir/proof.py" /probe.py \
  --clearenv --setenv PATH /usr/bin:/bin --setenv LC_ALL C.UTF-8 --setenv SHELL /bin/sh \
  --setenv HOME /work/home --setenv XDG_CONFIG_HOME /work/config \
  --setenv XDG_DATA_HOME /work/data --setenv XDG_STATE_HOME /work/state \
  --setenv XDG_CACHE_HOME /work/cache --setenv XDG_RUNTIME_DIR /work/runtime \
  --setenv XDG_CONFIG_DIRS /work/config --setenv XDG_DATA_DIRS /work/data \
  --setenv TMPDIR /work/tmp --setenv TMP /work/tmp --setenv TEMP /work/tmp \
  --setenv OPENCODE_CONFIG /work/config/opencode.json --setenv OPENCODE_DB /work/data/fixture.db \
  --setenv OPENCODE_DISABLE_MODELS_FETCH 1 --setenv OPENCODE_DISABLE_CLAUDE_CODE 1 \
  --setenv GIT_CONFIG_NOSYSTEM 1 --setenv GIT_CONFIG_GLOBAL /dev/null \
  --chdir /work/fixtures/A \
  /usr/bin/python3 -u /probe.py /fixture-bin/opencode "$version" 48420 /work
