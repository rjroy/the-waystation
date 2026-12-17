import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { checkStoreIntegrity } from "../src/doctor.mjs";
import { requireLocalCommandConfig } from "../src/service-client.mjs";
import { withStoreLock } from "../src/store-init.mjs";

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("GIT_") || ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_ALLOW_PROTOCOL"].includes(key)));
gitEnv.GIT_TERMINAL_PROMPT = "0";

class NightlyFailure extends Error {}

function during(diagnostic, operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof NightlyFailure) throw error;
    throw new NightlyFailure(diagnostic);
  }
}

const gitDiagnostics = {
  "rev-parse": "Cannot read the Git checkout or branch tip. Verify WAYSTATION_STORE and the checkout history.",
  "ls-files": "Cannot check Git eligibility for durable store records. Inspect the checkout's Git settings and ignore rules.",
  add: "Git could not stage data/. Check permissions, ignore rules, and the index in the store checkout.",
  diff: "Git could not inspect staged data/. Check the index in the store checkout.",
  commit: "Git could not commit data/. Check the local Git identity, hooks, and checkout state.",
  push: "Git push to origin/master failed. Verify the destination and credentials privately, then retry the nightly job.",
};

function git(checkout, args, allowed = [0]) {
  const result = spawnSync("git", args, { cwd: checkout, env: gitEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.signal || !allowed.includes(result.status)) {
    throw new NightlyFailure(gitDiagnostics[args[0]]);
  }
  return result;
}

function checkoutStore() {
  const configured = process.env.WAYSTATION_STORE;
  if (!configured || !isAbsolute(configured)) {
    throw new NightlyFailure("WAYSTATION_STORE must be an absolute path to the checkout's data directory.");
  }
  const requested = resolve(configured);
  const checkout = realpathSync(dirname(requested));
  const store = join(checkout, basename(requested));
  const top = git(checkout, ["rev-parse", "--show-toplevel"]).stdout.replace(/\n$/, "");
  if (realpathSync(top) !== checkout || basename(store) !== "data" || !lstatSync(store).isDirectory()) {
    throw new NightlyFailure("WAYSTATION_STORE must be the checkout's top-level data directory, not a symlink.");
  }
  return { checkout, store };
}

const durablePaths = [
  "data/epoch", "data/issued-ids.md", "data/workers.md",
  "data/creation-checkouts.json", "data/creation-checkouts-v2.json",
  "data/projects", "data/issues", "data/knowledge", "data/proposals",
];

function verifyGitEligibility(checkout) {
  // Tracked files remain eligible even if a later ignore rule matches them.
  // Use one read-only Git query for all ignored, untracked managed paths.
  const ignored = git(checkout, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...durablePaths]).stdout;
  const runtimeTemp = /(?:^|\/)\.waystation-[^/]*\.tmp$/;
  if (ignored.split("\0").some((path) => path && !runtimeTemp.test(path))) {
    throw new NightlyFailure("Git ignores durable store records. Privately inspect ignored files under data/, fix the ignore rules, and retry. Do not force-add records.");
  }
}

function verifyStore(checkout, store) {
  const guidance = "Run waystation doctor privately in the store checkout and resolve any failures or incomplete checks before retrying.";
  const checks = during(`Cannot validate store integrity. ${guidance}`, () => checkStoreIntegrity(store));
  // Doctor's check names are static labels. Its detailed diagnostics may contain private data.
  const failed = checks.find(({ status }) => status !== "PASS");
  if (failed) throw new NightlyFailure(`Store integrity check did not pass: ${failed.name}. ${guidance}`);
  verifyGitEligibility(checkout);
}

function commitData(checkout) {
  // Freeze the retired archive at HEAD, even if it has changes already staged.
  const paths = ["data", ":(top,exclude,literal)data/dashboard"];
  git(checkout, ["add", "--all", "--", ...paths]);
  const changed = git(checkout, ["diff", "--cached", "--quiet", "--", ...paths], [0, 1]).status === 1;
  if (changed) {
    git(checkout, ["commit", "--only", "-m", `waystation nightly ${new Date().toISOString()}`, "--", ...paths]);
  }
  const tip = git(checkout, ["rev-parse", "--verify", "HEAD^{commit}"]).stdout.trim();
  console.log(changed ? `Committed data at ${tip}` : `No data changes; publishing ${tip}`);
  return tip;
}

function snapshot(checkout, store) {
  // Do not read private Dashboard runtime state or recover a publication.
  return during("Cannot lock or recover the store. Check the store lock and run waystation doctor privately.", () =>
    withStoreLock(store, () => {
      verifyStore(checkout, store);
      return commitData(checkout);
    }));
}

try {
  if (process.argv.length !== 2) {
    throw new NightlyFailure("Usage: WAYSTATION_STORE=/absolute/checkout/data node scripts/waystation-nightly.mjs");
  }
  during("Nightly Git backups require local authority. Unset WAYSTATION_MODE and WAYSTATION_SOCKET and set an explicit WAYSTATION_STORE.",
    () => requireLocalCommandConfig("Nightly Git backups"));
  const { checkout, store } = during("Cannot access the store checkout. Verify the path and permissions in WAYSTATION_STORE.", checkoutStore);
  const tip = snapshot(checkout, store);
  // Push the captured commit, not a potentially newer HEAD, without holding
  // the store lock. Retry on the next run even if no data has changed.
  git(checkout, ["push", "origin", `${tip}:refs/heads/master`]);
  console.log(`Published ${tip} to origin/master`);
} catch (error) {
  console.error(`waystation-nightly: ${error instanceof NightlyFailure ? error.message : "Unexpected failure. Inspect the store checkout privately."}`);
  process.exitCode = 1;
}
