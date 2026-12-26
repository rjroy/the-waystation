# Waystation CI and releases

The release workflow publishes two GitHub Release assets: `the-waystation-<version>.tar.gz`
and `the-waystation-<version>.tar.gz.sha256`. The archive is the standalone
Waystation artifact: installer, daemon and CLI, OpenCode plugin, and Herdr
layout and mods. It also bundles optional Wick Daily; there is no second
Wick Daily artifact or installer.
The workflow does not publish to npm, deploy to any host, or change a live
service, store, OpenCode installation, Herdr profile, or Wick Daily timer.
Deployment is a separate operator decision.
After verifying and expanding a release, run `bash app/scripts/install.sh`
from its root with `--release .` and the intended options. No checkout is
required. The same [installer](waystation-installer.md) handles both the
service host and a Linux desktop connecting to it.

## Run the CI gates locally

Use Linux x64 with Node.js 26.14.0 and its npm, Git 2.31 or newer, tar,
gzip, util-linux `flock`, OpenSSL, and `/usr/bin/python3`. GitHub Actions builds and
smoke-tests the dependency payload on Ubuntu 24.04 Linux x64. Other operating
systems and architectures have not been verified. The scripts run from the
repository root without Actions.

```sh
set -e
npm ci --ignore-scripts --no-audit --no-fund
node scripts/waystation-test.mjs

output="$(mktemp -d)"
version="$(node -p 'require("./package.json").version')"
archive="$output/the-waystation-$version.tar.gz"
node scripts/waystation-release.mjs build --output "$output"
node scripts/waystation-release.mjs smoke --archive "$archive" --checksum "$archive.sha256"
```

The build uses the package's npm file selection and lockfile and bundles the
Herdr payload. The staged application includes [Wick Daily](../wick-daily/README.md) under
`app/wick-daily/`, with the editorial documents and production dependencies in
the same `app/`. No credentials, source approvals, or saved editions belong in
the artifact. Packaging does not run Wick Daily or activate a timer.
npm needs access to the locked dependencies for setup and the
artifact build. Use an empty output directory. The smoke gate verifies the
checksum, stages the artifact, and runs its packaged `app/scripts/install.sh`
in two scratch profiles. It checks OpenCode and Herdr paths and HTTPS
routing in both. The service profile checks the CLI link, service unit, and
optional Wick Daily files without scheduling the timer. The client-only
profile must make no service-manager calls or create service files, a CLI
link, or a store. Smoke probes the staged daemon over its private Unix
socket, not the configured HTTPS origin. It does not start Wick Daily or
exercise a live user manager. Keep the archive and checksum together.

The focused test runner uses disposable stores, private Unix sockets and
loopback HTTPS fixtures, doubles for host-management commands and GitHub
publication, and the Herdr mod fixture with `--experimental-vm-modules`.
Its explicit test list covers
installation and activation logic, artifact build and validation, release
publishing, service operations, Herdr, and Wick Daily fixtures. It creates `/tmp/opencode` with
private permissions if absent and leaves an existing safe directory
unchanged. The tests need no registry access after setup and do not need
GitHub credentials, a real OpenCode or Herdr process, or a running user
service.

The focused runner is not the full suite. Real OpenCode host tests are
separate because they need a compatible native `opencode` executable and
some install packages from the public npm registry. Set `OPENCODE_HOST_BIN`
if the executable is not on `PATH`. The full `node --test tests/*.test.mjs`
run also includes real TUI tests. The
latter require Linux `bwrap` with unprivileged user and network namespaces,
`tmux`, Python 3, and the native OpenCode executable; see the
[TUI fixture guide](../tests/tui/README.md). Create a private `/tmp/opencode`
first if you run those tests directly on a fresh machine.

## Publish a release

1. Verify the release commit on the default `master` branch passed CI and
   has the intended `package.json` version. As a separate operator action,
   create and push the corresponding tag, such as `v1.2.0` for version
   `1.2.0`. Leave the tag fixed. The workflow never creates or moves tags.
2. In GitHub Actions, select **Publish Waystation release**, choose the
   **master** branch in **Run workflow**, and enter the existing tag. The tag
   must be `v` followed by the manifest's exact SemVer version. Its Git
   commit must be the exact workflow commit, not just an ancestor. If
   `master` has advanced past the tag, do not move the tag to force a pass.
3. Inspect both jobs. The read-only validation job runs the same tests,
   build, and smoke gates as CI on pull requests and `master` pushes. It
   hands off only the archive and checksum from that run. The publish job
   rechecks the tag and commit, downloads those assets, and is the only job
   with repository write permission. Publications run one at a time.
4. The publisher validates both local files and refuses an existing release
   or draft for the tag. It creates a draft, downloads both assets back from
   GitHub, and compares each to its original local bytes before promoting
   the draft. The final release should list the exact two named assets.

If tests, build, smoke, tag verification, or the artifact handoff fails,
fix the reported failure before dispatching again. Do not bypass the gate
by uploading unverified files. A pushed tag remains visible even when
validation fails. The presence of a tag is not evidence that the standalone
release assets passed verification. Install clients from a verified archive
or build from a trusted checkout with the installer.

An error during draft creation, asset upload, or verification of the
downloaded assets can leave an incomplete draft. Retain the run logs and
inspect the draft using a GitHub account or token with contents write
access. The publisher neither repairs nor promotes a failed draft, and a
retry refuses it. After confirming that it is still a failed draft and that
no publication is in progress, delete only that draft and retry; keep the
tag. If the release is already public, inspect it rather than deleting or
replacing it automatically.
