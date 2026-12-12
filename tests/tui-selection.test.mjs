import test from "node:test";
import { runFixture } from "./tui/fixture.mjs";

test("native TUI reports the selected session and terminal only over verified HTTPS", { timeout: 120_000 }, (t) => {
  runFixture(t, "selection");
});
