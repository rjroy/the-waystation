import test from "node:test";
import { runFixture } from "./tui/fixture.mjs";

test("a pending work list cannot cross a native session-tab switch", { timeout: 120_000 }, (t) => {
  runFixture(t, "switch");
});
