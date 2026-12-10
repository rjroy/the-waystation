import test from "node:test";
import { runFixture } from "./tui/fixture.mjs";

// A server-only assertion cannot catch the upstream failure mode where the TUI
// half is silently skipped for local-directory plugins, so drive the real TUI.
test("checkout directory plugin renders the real TUI work view", { timeout: 120_000 }, (t) => {
  runFixture(t, "work", { target: "checkout" });
});
