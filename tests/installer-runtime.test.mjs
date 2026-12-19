import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";

const runtimeModule = new URL("../scripts/waystation-runtime.mjs", import.meta.url);
const { createUserServiceRuntime } = await import(runtimeModule).catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== runtimeModule.href) throw error;
  // Keep each contract test runnable before the adapter exists, without touching the host.
  const missing = async () => { throw new Error("Waystation runtime adapter is not implemented"); };
  return {
    createUserServiceRuntime: () => ({
      inspectUserUnit: missing,
      inspectWickDaily: missing,
      scheduleWickDaily: missing,
      activateUserUnit: missing,
      verifyUserUnit: missing,
    }),
  };
});

const unitName = "waystation-service.service";
const wickService = "wick-daily.service";
const wickTimer = "wick-daily.timer";
const wickNextRun = "Thu 2099-01-01 05:00:00 PST";
const scheduledWickTimer = {
  ActiveState: "active", SubState: "waiting", UnitFileState: "enabled", WantedBy: "timers.target",
  NextElapseUSecRealtime: wickNextRun,
};
const wickShowFields = ["Id", "Names", "LoadState", "FragmentPath", "DropInPaths", "ActiveState", "SubState",
  "Job", "UnitFileState", "NeedDaemonReload"];
const wickIncomingActivation = ["WantedBy", "RequiredBy", "BoundBy", "UpheldBy", "OnFailureOf", "OnSuccessOf"];
const mainPid = 4242;
const show = [
  "systemctl", "--user", "show", "--all",
  "--property=Id,LoadState,FragmentPath,DropInPaths,ActiveState,SubState,MainPID", "--", unitName,
];
const freshShow = show.map((arg) => arg.startsWith("--property=") ? `${arg},Names,Job` : arg);
const reload = ["systemctl", "--user", "daemon-reload"];
const restart = ["systemctl", "--user", "restart", "--", unitName];
const start = ["systemctl", "--user", "start", "--", unitName];
const stop = ["systemctl", "--user", "stop", "--", unitName];
const stopped = { ActiveState: "inactive", SubState: "dead", MainPID: 0 };
const absent = { ...stopped, LoadState: "not-found", FragmentPath: "" };
const readArgs = ["readProcessArgs", mainPid];
const readProof = ["readSocketProof", mainPid];
const retryWait = ["waitForReadinessRetry"];
const listeningInode = "42420";

function listenerRecord(inode, path, flags = "00010000") {
  return `0000000000000000: 00000002 00000000 ${flags} 0001 01 ${inode} ${path}`;
}

function unixTable(...records) {
  return ["Num       RefCount Protocol Flags    Type St Inode Path", ...records, ""].join("\n");
}

function typeSimpleArgv(node, entrypoint, socket) {
  return [
    ["/usr/lib/systemd/systemd-executor", "--deserialize", "3"],
    ["/usr/bin/env", "-i", `WAYSTATION_SOCKET=${socket}`, node, entrypoint],
    [node, entrypoint],
  ];
}

function fixture(t, { registered = true } = {}) {
  const directory = mkdtempSync("/tmp/opencode/ws-runtime-");
  const unit = join(directory, "config/systemd/user", unitName);
  const unitSource = join(directory, "dotfiles/systemd/user", unitName);
  const node = process.execPath;
  const entrypoint = join(directory, "releases/next/app/bin/waystation-service.mjs");
  const oldEntrypoint = join(directory, "releases/old/app/bin/waystation-service.mjs");
  const socket = join(directory, "run/waystation/service.sock");
  const servers = [];
  t.after(async () => {
    try {
      await Promise.all(servers.filter((server) => server.listening)
        .map((server) => new Promise((resolve) => server.close(resolve))));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const file of [unit, unitSource, entrypoint, oldEntrypoint, socket]) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  if (registered) {
    writeFileSync(unitSource, `[Service]\nExecStart=${node} ${entrypoint}\n`, { mode: 0o600 });
    symlinkSync(unitSource, unit);
  }
  for (const file of [entrypoint, oldEntrypoint]) writeFileSync(file, "", { mode: 0o600 });

  async function listen(path = socket, mode = 0o600) {
    const server = createServer((client) => client.end());
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    chmodSync(path, mode);
  }

  function managerRecord(fields, fresh, requested) {
    const properties = {
      Id: unitName,
      LoadState: "loaded",
      FragmentPath: unit,
      DropInPaths: "",
      ActiveState: "active",
      SubState: "running",
      MainPID: mainPid,
      ...(fresh ? { Names: unitName, Job: "" } : {}),
      ...fields,
    };
    return `${Object.entries(properties).filter(([key, value]) =>
      value !== undefined && (!requested || requested.includes(key)))
      .map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
  }

  function fakeRuntime(records, args = [node, entrypoint], {
    readinessAttempts = 1,
    onRetry,
    dependencyAfterReload,
    wickUnits,
    wickTriggeredBy = {},
    socketProof = {
      unixTable: unixTable(listenerRecord(listeningInode, socket)),
      processSocketInodes: [listeningInode],
    },
    socketPeer = { pid: mainPid, uid: process.getuid(), gid: process.getgid() },
  } = {}) {
    const pendingRecords = [...records];
    const calls = [];
    const runtime = createUserServiceRuntime({
      async runFile(executable, argv) {
        const call = [executable, ...argv];
        calls.push(call);
        if (call[2] === "show") {
          const name = call.at(-1);
          if (wickUnits?.has(name)) {
            assertReadOnlyShow(call, name);
            const required = [...wickShowFields, ...wickIncomingActivation,
              ...(name === wickService ? ["MainPID"] : [])];
            const record = wickManagerRecord(name, wickUnits.get(name), {
              ...Object.fromEntries(wickIncomingActivation.map((field) => [field, ""])),
              Triggers: name === wickTimer ? wickService : "",
              TriggeredBy: wickTriggeredBy[name] ?? (name === wickService ? wickTimer : ""),
            });
            const requested = new Set(call[4].slice("--property=".length).split(","));
            for (const field of required) assert.ok(requested.has(field), `missing ${field} for ${name}`);
            for (const field of requested) assert.ok(Object.hasOwn(record, field), `unexpected ${field} for ${name}`);
            return showProperties(call, record);
          }
          if (dependencyAfterReload) {
            assertReadOnlyShow(call, unitName);
            const reloaded = calls.some(([, , verb]) => verb === "daemon-reload");
            const started = calls.some(([, , verb]) => ["start", "restart"].includes(verb));
            const fields = { Wants: "", Requires: "", ...(reloaded && !started ? dependencyAfterReload : {}) };
            return { stdout: managerRecord(fields, true, call[4].slice("--property=".length).split(",")), stderr: "" };
          }
          const fresh = call[4] === freshShow[4];
          assert.deepEqual(call, fresh ? freshShow : show);
          assert.ok(pendingRecords.length, "unexpected systemctl show");
          const record = pendingRecords.shift();
          if (record instanceof Error) throw record;
          return { stdout: managerRecord(record, fresh), stderr: "" };
        }
        assert.deepEqual(call, [reload, restart, start, stop].find((command) => command[2] === call[2]));
        return { stdout: "", stderr: "" };
      },
      async readProcessArgs(pid) {
        calls.push(["readProcessArgs", pid]);
        return typeof args === "function" ? args(pid) : args;
      },
      async readSocketProof(pid) {
        calls.push(["readSocketProof", pid]);
        return socketProof;
      },
      async readSocketPeer(path) {
        calls.push(["readSocketPeer", path]);
        return socketPeer;
      },
      readinessAttempts,
      async waitForReadinessRetry() {
        calls.push(retryWait);
        await onRetry?.();
      },
    });
    function assertCalls(expected) {
      assert.deepEqual(calls, expected);
      assert.equal(pendingRecords.length, 0, "unconsumed systemctl show records");
    }
    return { runtime, assertCalls, calls };
  }

  return { directory, unit, unitSource, node, entrypoint, oldEntrypoint, socket, listen, fakeRuntime };
}

function wickManagerRecord(unit, path, fields = {}) {
  return {
    Id: unit,
    Names: unit,
    LoadState: path ? "loaded" : "not-found",
    ActiveState: "inactive",
    SubState: "dead",
    UnitFileState: path ? (unit === wickTimer ? "disabled" : "static") : "",
    FragmentPath: path ?? "",
    DropInPaths: "",
    Job: "",
    NeedDaemonReload: "no",
    TriggeredBy: "",
    ...(unit === wickService ? {
      MainPID: 0,
      Wants: "",
      Requires: path ? "app.slice basic.target" : "",
      Requisite: path ? unitName : "",
      BindsTo: "",
      Upholds: "",
      OnFailure: "",
      OnSuccess: "",
    } : {}),
    ...fields,
  };
}

function installDormantWickUnits(unit) {
  const wickUnits = new Map([
    [wickService, join(dirname(unit), wickService)],
    [wickTimer, join(dirname(unit), wickTimer)],
  ]);
  writeFileSync(wickUnits.get(wickService), "[Service]\nType=oneshot\nExecStart=/usr/bin/true\n", { mode: 0o600 });
  writeFileSync(wickUnits.get(wickTimer),
    `[Timer]\nOnCalendar=daily\nUnit=${wickService}\n\n[Install]\nWantedBy=timers.target\n`, { mode: 0o600 });
  return wickUnits;
}

function assertReadOnlyShow(call, unit) {
  assert.deepEqual(call.slice(0, 4), ["systemctl", "--user", "show", "--all"]);
  assert.match(call[4], /^--property=[A-Za-z,]+$/);
  assert.deepEqual(call.slice(5), ["--", unit]);
}

function showProperties(call, record) {
  const fields = call[4].slice("--property=".length).split(",");
  const lines = fields.filter((field) => record[field] !== undefined)
    .map((field) => `${field}=${record[field]}`);
  return { stdout: `${lines.join("\n")}\n`, stderr: "" };
}

function createUnitEnableLink(link, destination) {
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  symlinkSync(destination, link);
}

function wickDailyFixture(t, {
  installed = true, serviceInstalled = installed, timerInstalled = installed, serviceFields, timerFields,
  onSchedule,
} = {}) {
  const { directory, node } = fixture(t, { registered: false });
  const config = join(directory, "config/systemd/user");
  const servicePath = join(config, wickService);
  const timerPath = join(config, wickTimer);
  const runtimeDir = join(directory, "run");
  const enableLink = join(config, "timers.target.wants", wickTimer);
  const runtimeEnableLink = join(runtimeDir, "systemd/user/timers.target.wants", wickTimer);
  const cwd = join(directory, "releases/old/app/wick-daily");
  const serviceText = `[Service]\nType=oneshot\nWorkingDirectory=${cwd}\nExecStart=${node} editor.mjs\n`;
  const timerText = `[Timer]\nOnCalendar=daily\nPersistent=true\nUnit=${wickService}\n\n[Install]\nWantedBy=timers.target\n`;
  const files = [[servicePath, serviceText, serviceInstalled], [timerPath, timerText, timerInstalled]];
  for (const [path, text, present] of files) {
    if (present) writeFileSync(path, text, { mode: 0o600 });
  }

  const records = new Map([
    [wickService, wickManagerRecord(wickService, serviceInstalled ? servicePath : undefined, {
      WorkingDirectory: serviceInstalled ? cwd : "",
      ExecStart: serviceInstalled ? systemdExecStart(node, "editor.mjs") : undefined,
      TriggeredBy: serviceInstalled && timerInstalled ? wickTimer : "",
      ...serviceFields,
    })],
    [wickTimer, wickManagerRecord(wickTimer, timerInstalled ? timerPath : undefined, {
      Triggers: timerInstalled ? wickService : "",
      NextElapseUSecRealtime: "",
      WantedBy: "",
      Wants: "",
      Requires: "",
      BindsTo: "",
      Upholds: "",
      OnFailure: "",
      OnSuccess: "",
      // Default timer ordering is not an outgoing activation dependency.
      Before: timerInstalled ? `${wickService} timers.target shutdown.target` : "",
      After: timerInstalled ? "time-set.target time-sync.target" : "",
      Conflicts: timerInstalled ? "shutdown.target" : "",
      ...timerFields,
    })],
  ]);
  const calls = [];
  const runtime = createUserServiceRuntime({
    async runFile(executable, argv) {
      const call = [executable, ...argv];
      calls.push(call);
      const unit = call.at(-1);
      if (onSchedule && !argv.includes("show")) {
        assert.deepEqual(call.slice(0, 2), ["systemctl", "--user"]);
        assert.deepEqual(call.slice(2, -2).sort(), ["--now", "enable"]);
        assert.deepEqual(call.slice(-2), ["--", wickTimer]);
        createUnitEnableLink(enableLink, timerPath);
        onSchedule(records);
        return { stdout: "", stderr: "" };
      }
      assert.ok(records.has(unit), "unexpected systemctl unit");
      assertReadOnlyShow(call, unit);
      return showProperties(call, records.get(unit));
    },
  });
  function assertReadOnly(...inspectedUnits) {
    for (const call of calls) {
      assert.ok(records.has(call.at(-1)), "unexpected systemctl unit");
      assertReadOnlyShow(call, call.at(-1));
    }
    const queried = calls.map((call) => call.at(-1));
    for (const unit of inspectedUnits) assert.ok(queried.includes(unit), `expected to inspect ${unit}`);
    for (const [path, text, present] of files) {
      if (present) assert.equal(readFileSync(path, "utf8"), text);
      else assert.equal(existsSync(path), false);
    }
  }
  return {
    runtime, target: { servicePath, timerPath }, assertReadOnly, directory,
    runtimeDir, enableLink, runtimeEnableLink, calls,
  };
}

function systemdExecStart(node, script) {
  return `{ path=${node} ; argv[]=${node} ${script} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
}

function deploymentPinFixture(t, {
  procArgs, inaccessibleLinks = false, nightlyLoaded = true, hook, workingDirectory = "", wickLoaded = false,
  wickWorkingDirectoryBang = false, wickTimerPinsOldRelease = false,
} = {}) {
  const { directory, node } = fixture(t, { registered: false });
  const procRoot = join(directory, "proc");
  const proc = join(procRoot, String(mainPid));
  const oldRelease = join(directory, "releases", "old");
  const nightly = join(directory, "releases/nightly/app/scripts/waystation-nightly.mjs");
  const backup = "waystation-backup.service";
  const hookFields = ["ExecCondition", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost"];
  const fields = ["LoadState", "NeedDaemonReload", "WorkingDirectory", "ExecStart", ...hookFields];
  const expected = ["systemctl", "--user", "show", "--all", `--property=${fields.join(",")}`, "--", backup];
  const wickPath = join(directory, "config/systemd/user", wickService);
  const timerFragment = wickTimerPinsOldRelease ? join(oldRelease, "app/systemd/user", wickTimer) : undefined;
  const wickCwd = join(oldRelease, "app/wick-daily");
  const wickWorkingDirectory = wickWorkingDirectoryBang ? `!${wickCwd}` : wickCwd;
  const calls = [];
  const cwd = typeof workingDirectory === "function" ? workingDirectory(oldRelease) : workingDirectory;
  mkdirSync(procRoot, { mode: 0o700 });
  if (procArgs) {
    const args = typeof procArgs === "function" ? procArgs(oldRelease, directory) : procArgs;
    const fd = join(proc, "fd");
    mkdirSync(fd, { recursive: true, mode: 0o700 });
    writeFileSync(join(proc, "cmdline"), Buffer.isBuffer(args) ? args : `${args.join("\0")}\0`);
    writeFileSync(join(proc, "environ"), "");
    writeFileSync(join(proc, "maps"), "");
    symlinkSync(directory, join(proc, "cwd"));
    symlinkSync(node, join(proc, "exe"));
  }
  mkdirSync(dirname(nightly), { recursive: true, mode: 0o700 });
  writeFileSync(nightly, "", { mode: 0o600, flag: "wx" });
  if (wickLoaded) {
    mkdirSync(wickCwd, { recursive: true, mode: 0o700 });
    writeFileSync(join(wickCwd, "editor.mjs"), "", { mode: 0o600 });
    writeFileSync(wickPath, `[Service]\nType=oneshot\nWorkingDirectory=${wickWorkingDirectory}\nExecStart=${node} editor.mjs\n`,
      { mode: 0o600 });
  }
  if (timerFragment) {
    mkdirSync(dirname(timerFragment), { recursive: true, mode: 0o700 });
    writeFileSync(timerFragment, "[Timer]\nOnCalendar=daily\n", { mode: 0o600 });
  }
  const runtime = createUserServiceRuntime({
    procRoot,
    async readProcLink(path, options) {
      assert.ok(path.startsWith(`${procRoot}/`), "process inspection must stay in the fixture");
      if (inaccessibleLinks && [join(proc, "cwd"), join(proc, "exe")].includes(path)) {
        throw Object.assign(new Error("fixture: permission denied reading process link"), { code: "EACCES" });
      }
      return readlink(path, options);
    },
    async runFile(executable, argv) {
      const call = [executable, ...argv];
      calls.push(call);
      if (call.at(-1) === wickTimer) {
        assertReadOnlyShow(call, wickTimer);
        return showProperties(call, wickManagerRecord(wickTimer, timerFragment));
      }
      if (call.at(-1) === wickService) {
        assertReadOnlyShow(call, wickService);
        return showProperties(call, wickManagerRecord(wickService, wickLoaded ? wickPath : undefined, {
          WorkingDirectory: wickLoaded ? wickWorkingDirectory : "",
          ExecStart: wickLoaded ? systemdExecStart(node, "editor.mjs") : undefined,
        }));
      }
      assert.deepEqual(call, expected);
      // systemctl show --all does not print empty Exec* arrays for a loaded unit.
      const lines = nightlyLoaded ? [
        "LoadState=loaded",
        `ExecStart=${systemdExecStart(node, nightly)}`,
        `WorkingDirectory=${cwd}`,
        "NeedDaemonReload=no",
        ...(hook ? [`${hook}={ path=/usr/bin/true ; argv[]=/usr/bin/true ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`] : []),
      ] : ["LoadState=not-found"];
      return { stdout: `${lines.join("\n")}\n`, stderr: "" };
    },
  });
  function assertShow() {
    const wickCalls = calls.filter((call) => [wickService, wickTimer].includes(call.at(-1)));
    assert.deepEqual(calls.filter((call) => !wickCalls.includes(call)), [expected]);
    for (const call of wickCalls) assertReadOnlyShow(call, call.at(-1));
    if (wickLoaded) assert.equal(wickCalls.filter((call) => call.at(-1) === wickService).length, 1);
    if (timerFragment) assert.equal(wickCalls.filter((call) => call.at(-1) === wickTimer).length, 1);
  }
  return { runtime, oldRelease, node, nightly, timerFragment, assertShow };
}

test("runtime deployment pins accept omitted empty nightly hooks in real systemctl output", async (t) => {
  const { runtime, oldRelease, node, nightly, assertShow } = deploymentPinFixture(t);
  assert.deepEqual(await runtime.deploymentPins([oldRelease]), [node, nightly]);
  assertShow();
});

test("runtime deployment pins retain an app used by the dormant Wick Daily service", async (t) => {
  for (const [name, wickWorkingDirectoryBang] of [["absolute WorkingDirectory", false], ["! prefix", true]]) {
    await t.test(name, async (subtest) => {
      const { runtime, oldRelease, assertShow } = deploymentPinFixture(subtest, {
        nightlyLoaded: false, wickLoaded: true, wickWorkingDirectoryBang,
      });
      const pins = await runtime.deploymentPins([oldRelease]);
      assert.ok(pins.some((pin) => pin === oldRelease || pin.startsWith(`${oldRelease}/`)));
      assertShow();
    });
  }
});

test("runtime deployment pins keep the effective Wick Daily timer fragment from another unit root", async (t) => {
  const { runtime, oldRelease, timerFragment, assertShow } = deploymentPinFixture(t, {
    nightlyLoaded: false, wickTimerPinsOldRelease: true,
  });
  assert.ok((await runtime.deploymentPins([oldRelease])).includes(timerFragment));
  assertShow();
});

test("runtime deployment pins normalize a single systemd WorkingDirectory bang", async (t) => {
  const home = deploymentPinFixture(t, { workingDirectory: "!/home/operator" });
  assert.deepEqual(await home.runtime.deploymentPins([home.oldRelease]), [home.node, home.nightly, "/home/operator"]);
  home.assertShow();

  const inside = deploymentPinFixture(t, { workingDirectory: (release) => `!${join(release, "app")}` });
  assert.deepEqual(await inside.runtime.deploymentPins([inside.oldRelease]),
    [inside.node, inside.nightly, join(inside.oldRelease, "app")]);
  inside.assertShow();

  const malformed = deploymentPinFixture(t, { workingDirectory: "!!/home/operator" });
  await assert.rejects(malformed.runtime.deploymentPins([malformed.oldRelease]), { code: "runtime_pin_unavailable" });
  malformed.assertShow();
});

for (const hook of ["ExecCondition", "ExecStartPre"]) {
  test(`runtime deployment pins reject a populated nightly ${hook}`, async (t) => {
    const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, { hook });
    await assert.rejects(runtime.deploymentPins([oldRelease]), { code: "runtime_pin_unavailable" });
    assertShow();
  });
}

test("runtime deployment pins do not block on an unrelated absolute command with inaccessible proc links", async (t) => {
  const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, {
    nightlyLoaded: false, procArgs: ["/usr/lib/systemd/systemd", "--user"], inaccessibleLinks: true,
  });
  assert.deepEqual(await runtime.deploymentPins([oldRelease]), []);
  assertShow();
});

test("runtime deployment pins retain a visible absolute release argument despite inaccessible proc links", async (t) => {
  const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, {
    nightlyLoaded: false, procArgs: (release) => ["/usr/bin/node", `${release}/app/bin/waystation-service.mjs`],
    inaccessibleLinks: true,
  });
  const pins = await runtime.deploymentPins([oldRelease]);
  assert.ok(pins.some((pin) => pin === oldRelease || pin.startsWith(`${oldRelease}/`)),
    "a directly visible argument remains a pin even when cwd/exe cannot be read");
  assertShow();
});

test("runtime deployment pins retain a release referenced only by a symlinked process argument", async (t) => {
  const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, {
    nightlyLoaded: false,
    procArgs(release) {
      const script = join(release, "app/bin/waystation-service.mjs");
      const link = join(dirname(release), "service-alias.mjs");
      mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
      writeFileSync(script, "", { mode: 0o600 });
      symlinkSync(script, link);
      return ["/usr/bin/node", link];
    },
  });
  const pins = await runtime.deploymentPins([oldRelease]);
  assert.ok(pins.some((pin) => pin === oldRelease || pin.startsWith(`${oldRelease}/`)));
  assertShow();
});

test("runtime deployment pins resolve a bare extensionless Node script from the process working directory", async (t) => {
  const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, {
    nightlyLoaded: false,
    procArgs(release, cwd) {
      symlinkSync(join(release, "app/bin/waystation-service.mjs"), join(cwd, "service"));
      return [process.execPath, "service"];
    },
  });
  const pins = await runtime.deploymentPins([oldRelease]);
  assert.ok(pins.some((pin) => pin === oldRelease || pin.startsWith(`${oldRelease}/`)));
  assertShow();
});

for (const [description, procArgs, diagnostic] of [
  ["an undecodable command line", Buffer.from([0xff, 0]), /command line/i],
  ["a relative Waystation launch with inaccessible proc links",
    ["/usr/bin/node", "./app/bin/waystation-service.mjs"], /relative|working directory|cwd/i],
]) {
  test(`runtime deployment pins fail closed for ${description}`, async (t) => {
    const { runtime, oldRelease, assertShow } = deploymentPinFixture(t, {
      nightlyLoaded: false, procArgs, inaccessibleLinks: true,
    });
    await assert.rejects(runtime.deploymentPins([oldRelease]), { code: "runtime_pin_unavailable", message: diagnostic });
    assertShow();
  });
}

test("runtime inspects absent or dormant Wick Daily units without mutating them", async (t) => {
  for (const [name, installed] of [["both absent", false], ["static service and disabled timer", true]]) {
    await t.test(name, async (subtest) => {
      const { runtime, target, assertReadOnly } = wickDailyFixture(subtest, { installed });
      assert.equal(await runtime.inspectWickDaily(target), undefined);
      assertReadOnly(wickService, wickTimer);
    });
  }
});

test("runtime Wick Daily scheduled inspection distinguishes dormant and verified scheduled units", async (t) => {
  const dormant = wickDailyFixture(t);
  assert.deepEqual(await dormant.runtime.inspectWickDaily(dormant.target, {
    runtimeDir: dormant.runtimeDir, allowScheduled: true,
  }), { scheduled: false });
  dormant.assertReadOnly(wickService, wickTimer);

  for (const relative of [false, true]) {
    await t.test(relative ? "canonical relative enable link" : "exact absolute enable link", async (subtest) => {
      const enabled = wickDailyFixture(subtest, { timerFields: scheduledWickTimer });
      createUnitEnableLink(enabled.enableLink, relative ? "../wick-daily.timer" : enabled.target.timerPath);
      await assert.rejects(() => enabled.runtime.inspectWickDaily(enabled.target, { runtimeDir: enabled.runtimeDir }),
        { code: "runtime_unit_drift" });
      assert.deepEqual(await enabled.runtime.inspectWickDaily(enabled.target, {
        runtimeDir: enabled.runtimeDir, allowScheduled: true,
      }), { scheduled: true, nextRun: wickNextRun });
      enabled.assertReadOnly(wickService, wickTimer);
    });
  }
});

test("runtime Wick Daily scheduled inspection rejects unsafe or unverifiable schedules", async (t) => {
  for (const [name, timerFields, link] of [
    ["foreign effective timer fragment", { FragmentPath: "/fixture/foreign/wick-daily.timer" }],
    ["wrong persistent enable link", {}, "wrong"],
    ["noncanonical relative enable link that resolves to the timer", {}, "noncanonical"],
    ["runtime enable link", {}, "runtime"],
    ["failed timer", { ActiveState: "failed", SubState: "failed" }],
    ["no next run", { NextElapseUSecRealtime: "" }],
    ["next run in the past", { NextElapseUSecRealtime: "Sat 2000-01-01 05:00:00 PST" }],
  ]) {
    await t.test(name, async (subtest) => {
      const { runtime, target, runtimeDir, enableLink, runtimeEnableLink, assertReadOnly } = wickDailyFixture(subtest, {
        timerFields: { ...scheduledWickTimer, ...timerFields },
      });
      const destination = { wrong: target.servicePath, noncanonical: ".././wick-daily.timer" }[link] ?? target.timerPath;
      createUnitEnableLink(enableLink, destination);
      if (link === "runtime") createUnitEnableLink(runtimeEnableLink, target.timerPath);

      await assert.rejects(() => runtime.inspectWickDaily(target, { runtimeDir, allowScheduled: true }));
      assertReadOnly();
    });
  }
});

test("runtime schedules only the managed Wick Daily timer and does not retrigger a verified schedule", async (t) => {
  const { runtime, target, runtimeDir, enableLink, calls } = wickDailyFixture(t, {
    onSchedule(records) {
      Object.assign(records.get(wickTimer), scheduledWickTimer);
    },
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await runtime.scheduleWickDaily(target, { runtimeDir }), {
      scheduled: true, nextRun: wickNextRun,
    });
  }

  assert.equal(await readlink(enableLink), target.timerPath);
  const mutation = calls.findIndex((call) => call.includes("enable"));
  assert.notEqual(mutation, -1);
  assert.deepEqual(calls.filter((call) => !call.includes("show")), [calls[mutation]]);
  assert.ok(calls.slice(mutation + 1).some((call) =>
    call.at(-1) === wickTimer && call[4].slice("--property=".length).split(",").includes("NextElapseUSecRealtime")));
});

test("runtime Wick Daily scheduling rejects unexpected outgoing dependencies before enable", async (t) => {
  for (const [unit, field, value] of [
    [wickTimer, "Wants", "unexpected.service"],
    [wickService, "Wants", "unexpected.service"],
    [wickService, "Requires", "app.slice basic.target unexpected.service"],
  ]) {
    await t.test(`${unit} ${field}=${value}`, async (subtest) => {
      const fields = { [field]: value };
      const { runtime, target, runtimeDir, enableLink, calls, assertReadOnly } = wickDailyFixture(subtest, {
        ...(unit === wickTimer ? { timerFields: fields } : { serviceFields: fields }),
        onSchedule(records) {
          Object.assign(records.get(wickTimer), scheduledWickTimer);
        },
      });

      await assert.rejects(() => runtime.scheduleWickDaily(target, { runtimeDir }), { code: "runtime_unit_drift" });

      assertReadOnly(unit);
      assert.ok(calls.some((call) =>
        call.at(-1) === unit && call[4].slice("--property=".length).split(",").includes(field)));
      assert.equal(existsSync(enableLink), false);
    });
  }
});

test("runtime Wick Daily scheduling does not reset or retry a catch-up already in progress", async (t) => {
  const { runtime, target, runtimeDir, enableLink, calls } = wickDailyFixture(t, {
    onSchedule(records) {
      Object.assign(records.get(wickTimer), scheduledWickTimer, { SubState: "running" });
      Object.assign(records.get(wickService), { ActiveState: "activating", SubState: "start", MainPID: mainPid });
    },
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(() => runtime.scheduleWickDaily(target, { runtimeDir }),
      /(?:verify|check).*(?:later|again|after)|(?:later|again|after).*(?:verify|check)/i);
  }

  assert.equal(await readlink(enableLink), target.timerPath);
  const mutations = calls.filter((call) => !call.includes("show"));
  assert.equal(mutations.length, 1);
  assert.ok(mutations[0].includes("enable"));
});

test("runtime Wick Daily preflight rejects a dangling runtime timer enable link", async (t) => {
  const { runtime, target, directory, assertReadOnly } = wickDailyFixture(t, { installed: false });
  const runtimeDir = join(directory, "run");
  const wants = join(runtimeDir, "systemd/user/timers.target.wants");
  const link = join(wants, wickTimer);
  mkdirSync(wants, { recursive: true, mode: 0o700 });
  assert.equal(await runtime.inspectWickDaily(target, { runtimeDir }), undefined);

  symlinkSync(target.timerPath, link);
  await assert.rejects(() => runtime.inspectWickDaily(target, { runtimeDir }), { code: "runtime_unit_drift" });
  assert.equal(await readlink(link), target.timerPath);
  assertReadOnly(wickService, wickTimer);
});

const allowPendingReload = { allowPendingReload: true };

test("runtime Wick Daily inspection can resume interrupted unit writes without reloading", async (t) => {
  for (const [name, options] of [
    ["loaded static service with a pending reload", { serviceFields: { NeedDaemonReload: "yes" } }],
    ["static service installed before the timer", { timerInstalled: false }],
  ]) {
    await t.test(name, async (subtest) => {
      const { runtime, target, assertReadOnly } = wickDailyFixture(subtest, options);
      assert.equal(await runtime.inspectWickDaily(target, allowPendingReload), undefined);
      assertReadOnly(wickService, wickTimer);
    });
  }
});

test("runtime Wick Daily inspection rejects unsafe manager state without mutating units", async (t) => {
  for (const [name, unit, fields, options] of [
    ["active service", wickService, { ActiveState: "active", SubState: "running", MainPID: mainPid },
      allowPendingReload],
    ["active timer", wickTimer, { ActiveState: "active", SubState: "waiting" }],
    ["enabled timer", wickTimer, { UnitFileState: "enabled" }, allowPendingReload],
    ["queued service job", wickService, { Job: "57" }, allowPendingReload],
    ["effective timer drop-in", wickTimer, { DropInPaths: "/fixture/foreign/wick-daily.timer.d/override.conf" }],
    ["foreign service fragment", wickService, { FragmentPath: "/fixture/foreign/wick-daily.service" },
      allowPendingReload],
    ["aliased service identity", wickService, { Names: `${wickService} other.service` }],
    ["incomplete timer record", wickTimer, { UnitFileState: undefined }],
    ["manager needs a reload", wickService, { NeedDaemonReload: "yes" }],
  ]) {
    await t.test(options ? `${name} during interrupted writes` : name, async (subtest) => {
      const record = options ? { NeedDaemonReload: "yes", ...fields } : fields;
      const { runtime, target, assertReadOnly } = wickDailyFixture(subtest,
        unit === wickService ? { serviceFields: record } : { timerFields: record });
      await assert.rejects(() => options ? runtime.inspectWickDaily(target, options) : runtime.inspectWickDaily(target));
      assertReadOnly(unit);
    });
  }
});

test("runtime inspects the effective unit without mutating the user manager", async (t) => {
  const { unit, unitSource, fakeRuntime } = fixture(t);
  const { runtime, assertCalls } = fakeRuntime([{}]);

  await runtime.inspectUserUnit({ unit, unitSource });

  assertCalls([show]);
});

test("fresh preflight accepts only a complete and inactive not-found manager record", async (t) => {
  const { directory, unit, unitSource, fakeRuntime } = fixture(t, { registered: false });
  const clean = fakeRuntime([absent]);
  await clean.runtime.inspectAbsentUserUnit({ unit, unitSource });
  clean.assertCalls([freshShow]);

  const cases = [
    ["loaded foreign fragment", { LoadState: "loaded", FragmentPath: join(directory, "foreign", unitName) }],
    ["resolved alias", { Id: "other.service" }],
    ["additional alias", { Names: `${unitName} other.service` }],
    ["effective drop-in", { DropInPaths: join(directory, `${unitName}.d`, "override.conf") }],
    ["active process", { ActiveState: "active", SubState: "running", MainPID: mainPid }],
    ["queued job", { Job: "57" }],
    ["missing property", { Job: undefined }],
  ];
  for (const [name, fields] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([{ ...absent, ...fields }]);
      await assert.rejects(async () => runtime.inspectAbsentUserUnit({ unit, unitSource }),
        { code: "runtime_unit_drift" });
      assertCalls([freshShow]);
    });
  }

  await t.test("manager error is not evidence of absence", async () => {
    const { runtime, assertCalls } = fakeRuntime([new Error("manager unavailable")]);
    await assert.rejects(async () => runtime.inspectAbsentUserUnit({ unit, unitSource }),
      { code: "runtime_manager_failed" });
    assertCalls([freshShow]);
  });
});

test("fresh preflight requires both paths absent before consulting the manager", async (t) => {
  for (const present of ["unitSource", "unit"]) {
    await t.test(present, async (subtest) => {
      const { unit, unitSource, fakeRuntime } = fixture(subtest, { registered: false });
      if (present === "unitSource") writeFileSync(unitSource, "", { mode: 0o600 });
      else symlinkSync(unitSource, unit);
      const { runtime, assertCalls } = fakeRuntime([]);

      await assert.rejects(async () => runtime.inspectAbsentUserUnit({ unit, unitSource }),
        { code: "runtime_unit_drift" });
      assertCalls([]);
    });
  }
});

test("pending fresh recovery may inspect manager absence with only an owner-controlled source present", async (t) => {
  const { unit, unitSource, entrypoint, fakeRuntime } = fixture(t, { registered: false });
  const target = { unit, unitSource, allowExistingSource: true };
  const missing = fakeRuntime([absent]);
  await missing.runtime.inspectAbsentUserUnit(target);
  missing.assertCalls([freshShow]);

  writeFileSync(unitSource, "", { mode: 0o600 });
  const pending = fakeRuntime([absent]);
  await pending.runtime.inspectAbsentUserUnit(target);
  pending.assertCalls([freshShow]);

  const loaded = fakeRuntime([stopped]);
  await assert.rejects(async () => loaded.runtime.inspectAbsentUserUnit(target), { code: "runtime_unit_drift" });
  loaded.assertCalls([freshShow]);

  const unsafe = fakeRuntime([]);
  symlinkSync(unitSource, unit);
  await assert.rejects(async () => unsafe.runtime.inspectAbsentUserUnit(target), { code: "runtime_unit_drift" });
  rmSync(unit);
  chmodSync(unitSource, 0o622);
  await assert.rejects(async () => unsafe.runtime.inspectAbsentUserUnit(target), { code: "runtime_unit_drift" });
  rmSync(unitSource);
  symlinkSync(entrypoint, unitSource);
  await assert.rejects(async () => unsafe.runtime.inspectAbsentUserUnit(target), { code: "runtime_unit_drift" });
  unsafe.assertCalls([]);
});

test("fresh start checks the effective unit and waits for Node before verifying readiness", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const argv = typeSimpleArgv(node, entrypoint, socket);
  const { runtime, assertCalls } = fakeRuntime([stopped, {}, {}, {}], () => argv.shift(), {
    readinessAttempts: 3,
  });

  await runtime.startFreshUserUnit({ unit, unitSource, node, entrypoint, socket });

  assertCalls([
    reload, freshShow, start, freshShow, readArgs, retryWait, freshShow, readArgs,
    retryWait, freshShow, readArgs, readProof, ["readSocketPeer", socket],
  ]);
});

test("fresh start refuses a changed effective fragment, drop-in, or already-active unit after reload", async (t) => {
  const { directory, unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t);
  const cases = [
    ["foreign fragment", { ...stopped, FragmentPath: join(directory, "foreign", unitName) }],
    ["drop-in", { ...stopped, DropInPaths: join(directory, `${unitName}.d`, "override.conf") }],
    ["already active", {}],
  ];
  for (const [name, record] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([record]);
      await assert.rejects(async () => runtime.startFreshUserUnit({ unit, unitSource, node, entrypoint, socket }),
        { code: "runtime_unit_drift" });
      assertCalls([reload, freshShow]);
    });
  }
});

test("fresh rollback stops only the exact registered unit and confirms that it stopped", async (t) => {
  const { directory, unit, unitSource, node, entrypoint, oldEntrypoint, socket, fakeRuntime } = fixture(t);
  const failed = { ...stopped, ActiveState: "failed", SubState: "failed" };
  const stops = [freshShow, readArgs, stop, freshShow];
  const cases = [
    ["stop confirmed without a socket", [{}, stopped], undefined, stops],
    ["still running after stop", [{}, {}], "runtime_service_unverified", stops],
    ["registered inactive", [stopped], undefined, [freshShow]],
    ["failed startup", [failed], undefined, [freshShow]],
    ["failed startup with a queued job", [{ ...failed, Job: "57" }], "runtime_service_unverified", [freshShow]],
    ["active without a MainPID", [{ MainPID: 0 }], "runtime_service_unverified", [freshShow]],
    ["same registration with a foreign running script", [{}], "runtime_service_unverified", [freshShow, readArgs],
      [node, oldEntrypoint]],
    ["same registration with no process args", [{}], "runtime_service_unverified", [freshShow, readArgs], []],
    ["foreign fragment", [{ FragmentPath: join(directory, "foreign", unitName) }], "runtime_unit_drift", [freshShow]],
    ["foreign alias", [{ Id: "other.service" }], "runtime_unit_drift", [freshShow]],
    ["drop-in", [{ DropInPaths: join(directory, `${unitName}.d`, "override.conf") }], "runtime_unit_drift", [freshShow]],
  ];
  for (const [name, records, code, calls, args] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime(records, args);
      const undo = () => runtime.stopFreshUserUnit({ unit, unitSource, node, entrypoint, socket });
      if (code) await assert.rejects(undo, { code });
      else await undo();
      assertCalls(calls);
    });
  }
});

test("fresh rollback does not issue stop when a partially written unit was never loaded", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t, { registered: false });
  writeFileSync(unitSource, "", { mode: 0o600 });
  const { runtime, assertCalls } = fakeRuntime([absent]);

  await runtime.stopFreshUserUnit({ unit, unitSource, node, entrypoint, socket });

  assertCalls([freshShow]);
});

test("fresh removal reloads only after the files are gone and verifies manager absence", async (t) => {
  const { unit, unitSource, fakeRuntime } = fixture(t);
  const occupied = fakeRuntime([]);
  await assert.rejects(async () => occupied.runtime.reloadAfterFreshRemoval({ unit, unitSource }),
    { code: "runtime_unit_drift" });
  occupied.assertCalls([]);

  rmSync(unit);
  rmSync(unitSource);
  const removed = fakeRuntime([absent]);
  await removed.runtime.reloadAfterFreshRemoval({ unit, unitSource });
  removed.assertCalls([reload, freshShow]);

  const revived = fakeRuntime([{ ...absent, LoadState: "loaded", FragmentPath: unit }]);
  await assert.rejects(async () => revived.runtime.reloadAfterFreshRemoval({ unit, unitSource }),
    { code: "runtime_unit_drift" });
  revived.assertCalls([reload, freshShow]);
});

test("runtime rejects a non-Waystation unit before executing systemctl", async (t) => {
  const { directory, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t);
  for (const name of ["unrelated.service", "--other.service"]) {
    const { runtime, assertCalls } = fakeRuntime([]);

    await assert.rejects(async () => runtime.activateUserUnit({
      unit: join(directory, name), unitSource, node, entrypoint, socket,
    }), { code: "runtime_unit_unsupported" });

    assertCalls([]);
  }
});

test("Wick Daily activation checks effective daemon dependencies after reload before starting the daemon", async (t) => {
  for (const [method, property, dependency, state] of [
    ["activateUserUnit", "Wants", wickService, {}],
    ["activateUserUnit", "Requires", wickTimer, {}],
    ["startFreshUserUnit", "Wants", wickTimer, stopped],
  ]) {
    await t.test(`${method}: ${property}=${dependency}`, async (subtest) => {
      const { unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(subtest);
      const { runtime, calls } = fakeRuntime([], undefined, {
        dependencyAfterReload: { ...state, [property]: `network.target ${dependency}` },
      });
      await assert.rejects(() => runtime[method]({ unit, unitSource, node, entrypoint, socket }, { wickDaily: true }),
        { code: "runtime_unit_drift" });

      const reloadIndex = calls.findIndex(([, , verb]) => verb === "daemon-reload");
      assert.notEqual(reloadIndex, -1);
      assert.deepEqual(calls[reloadIndex], reload);
      assert.ok(calls.slice(reloadIndex + 1).some(([, , verb, , properties]) =>
        verb === "show" && properties.slice("--property=".length).split(",").includes(property)),
      `expected to inspect ${property} after reload`);
      assert.ok(calls.every(([, , verb]) => ["show", "daemon-reload"].includes(verb)),
        "must not start or restart the daemon");
    });
  }
});

test("Wick Daily opt-in activation starts only the daemon when the installed Wick units are dormant", async (t) => {
  for (const [method, command, state] of [
    ["activateUserUnit", restart, {}],
    ["startFreshUserUnit", start, stopped],
  ]) {
    await t.test(method, async (subtest) => {
      const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(subtest);
      const { runtime, calls } = fakeRuntime([], undefined, {
        wickUnits: installDormantWickUnits(unit),
        dependencyAfterReload: { ...state, Wants: "network.target", Requires: "dbus.socket" },
      });
      await listen();

      await runtime[method]({ unit, unitSource, node, entrypoint, socket }, { wickDaily: true });

      assert.deepEqual(calls.filter(([executable, , verb]) => executable === "systemctl" && verb !== "show"),
        [reload, command]);
      const reloadIndex = calls.findIndex(([, , verb]) => verb === reload[2]);
      const startIndex = calls.findIndex(([, , verb]) => verb === command[2]);
      const beforeStart = calls.slice(reloadIndex + 1, startIndex);
      for (const name of [wickService, wickTimer]) {
        assert.ok(beforeStart.some((call) =>
          call.at(-1) === name && call[4].slice("--property=".length).split(",").includes("TriggeredBy")),
        `expected to inspect ${name} TriggeredBy before starting the daemon`);
      }
      const daemonFields = beforeStart.filter((call) => call.at(-1) === unitName)
        .flatMap((call) => call[4].slice("--property=".length).split(","));
      assert.ok(daemonFields.includes("Wants") && daemonFields.includes("Requires"));
    });
  }
});

test("Wick Daily opt-in fresh start blocks foreign effective triggers before starting the daemon", async (t) => {
  for (const [name, triggeredUnit, foreignTrigger, triggeredBy] of [
    ["service triggered by the managed timer and legacy.timer", wickService, "legacy.timer",
      `${wickTimer} legacy.timer`],
    ["timer triggered by legacy.path", wickTimer, "legacy.path", "legacy.path"],
  ]) {
    await t.test(name, async (subtest) => {
      const { unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(subtest);
      const { runtime, calls } = fakeRuntime([], undefined, {
        wickUnits: installDormantWickUnits(unit),
        wickTriggeredBy: { [triggeredUnit]: triggeredBy },
        dependencyAfterReload: { ...stopped, Wants: foreignTrigger },
      });

      await assert.rejects(
        () => runtime.startFreshUserUnit({ unit, unitSource, node, entrypoint, socket }, { wickDaily: true }),
        { code: "runtime_unit_drift" },
      );

      assert.deepEqual(calls.filter(([executable, , verb]) => executable === "systemctl" && verb !== "show"),
        [reload]);
      const reloadIndex = calls.findIndex(([, , verb]) => verb === reload[2]);
      assert.ok(calls.slice(reloadIndex + 1).some((call) =>
        call.at(-1) === triggeredUnit && call[4].slice("--property=".length).split(",").includes("TriggeredBy")),
      `expected to inspect ${triggeredUnit} TriggeredBy after reload`);
    });
  }
});

test("runtime rejects foreign or unverifiable unit definitions before reloading or restarting", async (t) => {
  const { directory, unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t);
  const cases = [
    ["foreign fragment", { FragmentPath: join(directory, "override", unitName) }],
    ["drop-in", { DropInPaths: join(directory, `${unitName}.d`, "override.conf") }],
    ["foreign resolved unit", { Id: "unrelated.service" }],
    ["missing drop-in property", { DropInPaths: undefined }],
    ["unloaded unit", { LoadState: "not-found" }],
  ];
  for (const [name, fields] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([fields, fields]);
      const target = { unit, unitSource };

      await assert.rejects(async () => runtime.inspectUserUnit(target), { code: "runtime_unit_drift" });
      await assert.rejects(async () => runtime.activateUserUnit({
        ...target, node, entrypoint, socket,
      }), { code: "runtime_unit_drift" });

      assertCalls([show, show]);
    });
  }
});

test("runtime does not restart if a drop-in becomes effective after daemon-reload", async (t) => {
  const { directory, unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t);
  const { runtime, assertCalls } = fakeRuntime([{}, {
    DropInPaths: join(directory, `${unitName}.d`, "late.conf"),
  }]);

  await assert.rejects(async () => runtime.activateUserUnit({
    unit, unitSource, node, entrypoint, socket,
  }), { code: "runtime_unit_drift" });

  assertCalls([show, reload, show]);
});

test("runtime verifies the post-restart MainPID argv and a private Unix socket", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const { runtime, assertCalls } = fakeRuntime([{ MainPID: 111 }, { MainPID: 111 }, {}]);

  await runtime.activateUserUnit({ unit, unitSource, node, entrypoint, socket });

  assertCalls([show, reload, show, restart, show, readArgs, readProof, ["readSocketPeer", socket]]);
});

test("runtime retries transient startup and verifies the listener against the newly reported MainPID", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  const startingPid = 222;
  let waits = 0;
  const { runtime, assertCalls } = fakeRuntime([
    { MainPID: 111 },
    { MainPID: 111 },
    { ActiveState: "activating", SubState: "start", MainPID: 0 },
    { MainPID: startingPid },
    {},
  ], undefined, {
    readinessAttempts: 3,
    async onRetry() {
      waits += 1;
      if (waits === 2) await listen();
    },
  });

  await runtime.activateUserUnit({ unit, unitSource, node, entrypoint, socket });

  assertCalls([
    show, reload, show, restart, show, retryWait, show, ["readProcessArgs", startingPid],
    retryWait, show, readArgs, readProof, ["readSocketPeer", socket],
  ]);
});

test("runtime waits for a Type=simple MainPID to exec Node before verifying its socket", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const cases = [
    { name: "exec with matching peer", peerPid: mainPid },
    { name: "exec with wrong peer", peerPid: mainPid + 1, code: "runtime_socket_unverified" },
  ];
  for (const { name, peerPid, code } of cases) {
    await t.test(name, async () => {
      const argv = typeSimpleArgv(node, entrypoint, socket);
      // The executor can overwrite argv before launching env.
      argv.splice(1, 0, ["(env)"]);
      const { runtime, assertCalls } = fakeRuntime([{}, {}, {}, {}, {}, {}], () => argv.shift(), {
        readinessAttempts: 4,
        socketPeer: { pid: peerPid, uid: process.getuid(), gid: process.getgid() },
      });
      const activate = () => runtime.activateUserUnit({ unit, unitSource, node, entrypoint, socket });

      if (code) await assert.rejects(activate, { code });
      else await activate();

      assertCalls([
        show, reload, show, restart, show, readArgs, retryWait, show, readArgs,
        retryWait, show, readArgs, retryWait, show, readArgs, readProof, ["readSocketPeer", socket],
      ]);
    });
  }
});

test("runtime stops after the configured readiness attempts if the socket never appears", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, fakeRuntime } = fixture(t);
  const { runtime, assertCalls } = fakeRuntime([{}, {}, {}, {}], undefined, { readinessAttempts: 2 });

  await assert.rejects(async () => runtime.activateUserUnit({
    unit, unitSource, node, entrypoint, socket,
  }), { code: "runtime_socket_unverified" });

  assertCalls([show, reload, show, restart, show, readArgs, retryWait, show, readArgs]);
});

test("runtime can verify readiness without reloading or restarting the unit", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const { runtime, assertCalls } = fakeRuntime([{}]);

  await runtime.verifyUserUnit({ unit, unitSource, node, entrypoint, socket });

  assertCalls([show, readArgs, readProof, ["readSocketPeer", socket]]);
});

test("standalone verification rejects executor and env argv without waiting for Node", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const [executorArgs, envArgs] = typeSimpleArgv(node, entrypoint, socket);
  for (const args of [executorArgs, envArgs]) {
    const { runtime, assertCalls } = fakeRuntime([{}], args, { readinessAttempts: 3 });

    await assert.rejects(() => runtime.verifyUserUnit({ unit, unitSource, node, entrypoint, socket }),
      { code: "runtime_service_unverified" });

    assertCalls([show, readArgs]);
  }
});

test("runtime rejects a service that is not actively running after restart", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const cases = [
    ["inactive", { ActiveState: "inactive", SubState: "dead" }],
    ["active but exited", { SubState: "exited" }],
    ["missing main process", { MainPID: 0 }],
  ];
  for (const [name, fields] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([{}, {}, fields]);

      await assert.rejects(async () => runtime.activateUserUnit({
        unit, unitSource, node, entrypoint, socket,
      }), { code: "runtime_service_unverified" });

      assertCalls([show, reload, show, restart, show]);
    });
  }
});

test("runtime exhausts post-restart retries without probing the socket for persistent wrong argv", async (t) => {
  const { unit, unitSource, node, entrypoint, oldEntrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const cases = [
    ["stale entrypoint with the expected path in another argument", [node, oldEntrypoint, entrypoint]],
    ["different interpreter", ["/fixture/bin/other-node", entrypoint]],
    ["extra argument after the expected entrypoint", [node, entrypoint, "--unexpected"]],
    ["persistent env wrapper", typeSimpleArgv(node, entrypoint, socket)[1]],
  ];
  for (const [name, args] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([{}, {}, {}, {}, {}], args, { readinessAttempts: 3 });

      await assert.rejects(async () => runtime.activateUserUnit({
        unit, unitSource, node, entrypoint, socket,
      }), { code: "runtime_service_unverified" });

      assertCalls([
        show, reload, show, restart, show, readArgs, retryWait, show, readArgs, retryWait, show, readArgs,
      ]);
    });
  }
});

test("runtime refuses sockets that cannot be tied unambiguously to the running MainPID", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  await listen();
  const unrelatedInode = "42421";
  const cases = [
    ["another process owns the pathname", {
      unixTable: unixTable(listenerRecord(unrelatedInode, socket)),
      processSocketInodes: [listeningInode],
    }],
    ["stale and current listeners report the same pathname", {
      unixTable: unixTable(listenerRecord(listeningInode, socket), listenerRecord(unrelatedInode, socket)),
      processSocketInodes: [listeningInode],
    }],
    ["the main process holds only a non-listening socket at the pathname", {
      unixTable: unixTable(listenerRecord(listeningInode, socket, "00000000")),
      processSocketInodes: [listeningInode],
    }],
  ];
  for (const [name, socketProof] of cases) {
    await t.test(name, async () => {
      const { runtime, assertCalls } = fakeRuntime([{}, {}, {}], undefined, {
        readinessAttempts: 2,
        socketProof,
      });

      await assert.rejects(async () => runtime.activateUserUnit({
        unit, unitSource, node, entrypoint, socket,
      }), { code: "runtime_socket_unverified" });

      assertCalls([show, reload, show, restart, show, readArgs, readProof]);
    });
  }
});

test("runtime rejects a replacement socket whose peer PID differs despite matching proc records", async (t) => {
  const { unit, unitSource, node, entrypoint, socket, listen, fakeRuntime } = fixture(t);
  const replacement = join(dirname(socket), "other.sock");
  await listen();
  await listen(replacement);
  renameSync(replacement, socket);
  // The old listener is still open, so the apparent proc proof can outlive its registration.
  const { runtime, assertCalls } = fakeRuntime([{}], undefined, {
    readinessAttempts: 2,
    socketPeer: { pid: mainPid + 1, uid: process.getuid(), gid: process.getgid() },
  });

  await assert.rejects(async () => runtime.verifyUserUnit({
    unit, unitSource, node, entrypoint, socket,
  }), { code: "runtime_socket_unverified" });

  assertCalls([show, readArgs, readProof, ["readSocketPeer", socket]]);
});

test("runtime requires a private Unix socket at the exact configured path", async (t) => {
  const cases = [
    ["missing", async () => {}],
    ["regular file", async ({ socket }) => writeFileSync(socket, "", { mode: 0o600 })],
    ["non-private socket", async ({ listen, socket }) => listen(socket, 0o660)],
    ["symlink to a private socket", async ({ listen, socket }) => {
      const other = join(dirname(socket), "other.sock");
      await listen(other);
      symlinkSync(other, socket);
    }],
  ];
  for (const [name, prepare] of cases) {
    await t.test(name, async (subtest) => {
      const target = fixture(subtest);
      await prepare(target);
      const { unit, unitSource, node, entrypoint, socket, fakeRuntime } = target;
      const { runtime, assertCalls } = fakeRuntime([{}, {}, {}]);

      await assert.rejects(async () => runtime.activateUserUnit({
        unit, unitSource, node, entrypoint, socket,
      }), { code: "runtime_socket_unverified" });

      assertCalls([show, reload, show, restart, show, readArgs]);
    });
  }
});
