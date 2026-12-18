import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Only disposable fixtures: no native OpenCode or Herdr host, real service manager, or external network.
const tests = [
  "tests/installer.test.mjs",
  "tests/installer-activation.test.mjs",
  "tests/installer-fresh-plan.test.mjs",
  "tests/installer-fresh.test.mjs",
  "tests/installer-herdr.test.mjs",
  "tests/herdr-remote.test.mjs",
  "tests/installer-runtime.test.mjs",
  "tests/herdr-identity.test.mjs",
  "tests/release-artifact.test.mjs",
  "tests/release-publish.test.mjs",
  "tests/waystation-nightly.test.mjs",
  "tests/allocator-continuity.test.mjs",
  "tests/doctor.test.mjs",
  "tests/service-client.test.mjs",
  "tests/service-client-https.test.mjs",
  "tests/service-inventory.test.mjs",
  "tests/service-issue-operations.test.mjs",
  "tests/service-socket.test.mjs",
  "tests/service-plugin-issues.test.mjs",
  "tests/service-plugin-knowledge-dispatch.test.mjs",
  "tests/service-plugin-knowledge-host.test.mjs",
  "tests/service-plugin-knowledge-read.test.mjs",
  "tests/wick-opencode.test.mjs",
  "tests/wick-worker.test.mjs",
  "tests/wick-daily-editor.test.mjs",
  "tests/wick-daily-install.test.mjs",
  "tests/wick-daily-preview.test.mjs",
  "tests/wick-daily-publish.test.mjs",
  "tests/wick-magazine-binding.test.mjs",
  "tests/wick-magazine-checkout.test.mjs",
  "tests/wick-daemon.test.mjs",
  "tests/wick-packaging.test.mjs",
  "tests/wick-retirement.test.mjs",
  "tests/wick-magazine-document.test.mjs",
  "tests/wick-magazine-editorial.test.mjs",
  "tests/wick-magazine-editorial-adapter.test.mjs",
  "tests/wick-magazine-guard-lifecycle.test.mjs",
  "tests/wick-magazine-manual.test.mjs",
  "tests/wick-magazine-press.test.mjs",
  "tests/wick-magazine-windows.test.mjs",
  "tests/wick-publication-assets.test.mjs",
  "tests/wick-publication-reader.test.mjs",
  "tests/waystation-cli-help.test.mjs",
  "tests/issue-cli.test.mjs",
  "tests/observation-cli.test.mjs",
  "tests/observation-cli-service.test.mjs",
  "tests/https-application-cli.test.mjs",
  "tests/creation-service.test.mjs",
  "tests/herdr-adapter.test.mjs",
  "herdr/tests/waystation-sidebar.test.mjs",
  "herdr/tests/wick-magazine.test.mjs",
];

function run() {
  if (process.platform !== "linux") throw new Error("The Waystation CI suite requires Linux.");
  // Several fixtures use short, fixed prefixes so their Unix socket paths fit.
  const fixtureParent = "/tmp/opencode";
  mkdirSync(fixtureParent, { recursive: true, mode: 0o700 });
  const parent = lstatSync(fixtureParent);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o022) !== 0) {
    throw new Error(`${fixtureParent} must be a directory owned by the test user and not writable by others.`);
  }
  const directory = mkdtempSync(join(fixtureParent, "ws-test-"));
  try {
    const home = join(directory, "home");
    const temp = join(directory, "tmp");
    const runtime = join(directory, "run");
    for (const path of [home, temp, runtime]) mkdirSync(path, { mode: 0o700 });

    const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--test", ...tests], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: {
        PATH: `${dirname(process.execPath)}:${process.env.PATH || "/usr/bin:/bin"}`,
        HOME: home,
        TMPDIR: temp,
        XDG_RUNTIME_DIR: runtime,
        LANG: "C.UTF-8",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Test process stopped by ${result.signal}.`);
    return result.status ?? 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

process.exitCode = run();
