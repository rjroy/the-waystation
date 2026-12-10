import test from "node:test";
import { runFixture } from "./tui/fixture.mjs";

test("OpenCode TUI/RPC contract renders a real session panel and narrow fallback", { timeout: 120_000 }, (t) => {
  runFixture(t, "probe");
});

test("Waystation shows only the selected project's work and details do not change issues", { timeout: 120_000 }, (t) => {
  runFixture(t, "work");
});
