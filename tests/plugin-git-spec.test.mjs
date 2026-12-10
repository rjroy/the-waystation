import test from "node:test";
import { gitSpec, gitTag } from "./git-spec.mjs";
import { runIssueLifecycle } from "./host/issue-lifecycle.mjs";
import { runFixture } from "./tui/fixture.mjs";

// Install straight from a local git spec, honouring the package `files`
// allowlist, exactly as a consumer would. A tag that predates the current
// package layout (or does not exist yet) is skipped instead of failing until a
// matching release lands (override with WAYSTATION_GIT_TAG).
const source = gitSpec();
const skip = source ? false : `no release tag with the current package layout is present (newest ${gitTag()}); tag the rename or set WAYSTATION_GIT_TAG`;

test("git-spec install exposes a scoped issue lifecycle bound to real sessions", { timeout: 300_000, skip }, (t) =>
  runIssueLifecycle(t, { target: "installed", source: "git", tag: source?.tag }));

test("git-spec install renders the real TUI work view", { timeout: 240_000, skip }, (t) => {
  runFixture(t, "work", { target: "installed", source: "git", tag: source?.tag });
});
