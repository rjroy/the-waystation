import test from "node:test";
import { runIssueLifecycle } from "./host/issue-lifecycle.mjs";

test("installed host exposes a scoped issue lifecycle bound to real sessions", { timeout: 300_000 }, (t) =>
  runIssueLifecycle(t, { target: "installed", source: "pack" }));
