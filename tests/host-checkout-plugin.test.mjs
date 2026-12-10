import test from "node:test";
import { runIssueLifecycle } from "./host/issue-lifecycle.mjs";

// OpenCode's `plugins` config entry points at the checkout directory itself,
// rather than an installed package directory.
test("checkout directory plugin exposes a scoped issue lifecycle bound to real sessions", { timeout: 300_000 }, (t) =>
  runIssueLifecycle(t, { target: "checkout", source: "pack" }));
