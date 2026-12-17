import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      activateUserUnit: missing,
      verifyUserUnit: missing,
    }),
  };
});

const unitName = "waystation-service.service";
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

  function managerRecord(fields, fresh) {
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
    return `${Object.entries(properties).filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
  }

  function fakeRuntime(records, args = [node, entrypoint], {
    readinessAttempts = 1,
    onRetry,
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
    return { runtime, assertCalls };
  }

  return { directory, unit, unitSource, node, entrypoint, oldEntrypoint, socket, listen, fakeRuntime };
}

function deploymentPinFixture(t, {
  procArgs, inaccessibleLinks = false, nightlyLoaded = true, hook, workingDirectory = "",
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
      assert.deepEqual(call, expected);
      // systemctl show --all does not print empty Exec* arrays for a loaded unit.
      const lines = nightlyLoaded ? [
        "LoadState=loaded",
        `ExecStart={ path=${node} ; argv[]=${node} ${nightly} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`,
        `WorkingDirectory=${cwd}`,
        "NeedDaemonReload=no",
        ...(hook ? [`${hook}={ path=/usr/bin/true ; argv[]=/usr/bin/true ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`] : []),
      ] : ["LoadState=not-found"];
      return { stdout: `${lines.join("\n")}\n`, stderr: "" };
    },
  });
  return { runtime, oldRelease, node, nightly, assertShow: () => assert.deepEqual(calls, [expected]) };
}

test("runtime deployment pins accept omitted empty nightly hooks in real systemctl output", async (t) => {
  const { runtime, oldRelease, node, nightly, assertShow } = deploymentPinFixture(t);
  assert.deepEqual(await runtime.deploymentPins([oldRelease]), [node, nightly]);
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
