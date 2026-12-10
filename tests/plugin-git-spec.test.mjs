import test from "node:test";
import { gitSpec, gitTag } from "./git-spec.mjs";
import { runIssueLifecycle } from "./host/issue-lifecycle.mjs";
import { runFixture } from "./tui/fixture.mjs";

// Install straight from a local git spec, honouring the package `files`
// allowlist, exactly as a consumer would. The tag may not exist yet, so skip
// instead of failing until it lands (override with PROJMAN_GIT_TAG).
const source = gitSpec();
const skip = source ? false : `git tag ${gitTag()} is not present in the checkout`;

test("git-spec install exposes a scoped issue lifecycle bound to real sessions", { timeout: 300_000, skip }, (t) =>
  runIssueLifecycle(t, { target: "installed", source: "git", tag: source?.tag }));

test("git-spec install renders the real TUI work view", { timeout: 240_000, skip }, (t) => {
  runFixture(t, "work", { target: "installed", source: "git", tag: source?.tag });
});
