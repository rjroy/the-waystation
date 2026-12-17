// Test subprocess only. The listener, operator protocol and press are real;
// replace only provider/guard I/O and controlled fault/time boundaries.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startService } from "../src/service-socket.mjs";
import { pressClock, pressControls, pressReservation, pressRunner } from "./wick-magazine-press-runner.mjs";

const [dir, socket, operatorSocket, enabled] = process.argv.slice(2);
const clock = pressClock(dir);
const runner = pressRunner(dir);
const { controlled, record, wait } = pressControls(dir);
const server = await startService({
  store: process.env.WAYSTATION_STORE,
  socket,
  ingress: { mode: "local" },
  applicationWrite: true,
  wickModel: process.env.WAYSTATION_WICK_MODEL,
  dashboard: { runner, clock, cancel: runner.cancelDashboard },
  magazine: enabled === "off" ? undefined : {
    operatorSocket,
    dashboardDirectory: process.cwd(),
    runner,
    reserveInference: pressReservation(dir),
    clock,
    async beforeHeadSwitch({ editionId }) {
      record("before-head", { editionId });
      if (controlled("measure-commit")) writeFileSync(join(dir, "trace-issue-verification"), "");
      if (controlled("measure-knowledge-commit")) writeFileSync(join(dir, "trace-knowledge-verification"), "");
      if (controlled("arm-commit-gate")) writeFileSync(join(dir, "verification-gate"), "");
      await wait("hold-head");
      if (controlled("enospc-before-head")) throw Object.assign(new Error("Fixture disk filled before commit"), { code: "ENOSPC" });
      if (controlled("kill-before-head")) process.kill(process.pid, "SIGKILL");
    },
    async afterHeadSwitch({ editionId }) {
      record("after-head", { editionId });
      if (controlled("kill-after-head")) process.kill(process.pid, "SIGKILL");
      await wait("hold-after-head");
    },
  },
});
process.once("SIGTERM", () => {
  record("shutdown-request");
  server.stopWorkers();
  server.close();
});
