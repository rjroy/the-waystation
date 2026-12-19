import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { managedFile } from "./waystation-herdr.mjs";
import { fileState, inspectPath, linkState, PlanError, serviceUpgradeLock, wickReaderPaths } from "./waystation-install.mjs";

const drift = "target_drift";
const incompatible = "artifact_incompatible";
const names = ["wick-daily.service", "wick-daily.timer"];
const readerFiles = wickReaderPaths.map((path) => basename(path));
const generatedReaderFiles = new Set(["gpui-kit.d.ts", "jsconfig.json"]);

function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function targets(host, config, directory, previousBackup) {
  const { service, appDir, herdrHome, activation } = host;
  const unitPaths = names.map((name) => join(dirname(service.unit), name));
  const reader = join(herdrHome, "mods/wick-reader");
  const runtime = join(service.runtimeDir, "wick-daily");
  const protectedPaths = [config, directory, appDir, host.openCodeConfig, activation.cli, activation.backupCli,
    service.unit, service.unitSource, serviceUpgradeLock(service.unitSource), service.store, service.socket,
    service.magazineSocket, service.node, previousBackup?.directory].filter(Boolean);
  for (const path of [...unitPaths, reader, runtime]) {
    if (protectedPaths.some((other) => overlaps(path, other)) ||
        (path !== reader && overlaps(path, herdrHome)) || (path !== runtime && overlaps(path, service.runtimeDir))) {
      throw new PlanError(drift, path, "Wick Daily targets must not overlap other deployment paths.");
    }
  }
  return { unitPaths, reader };
}

// Only the installer-supported templates may become user units. In particular, an
// artifact cannot add hooks, install dependencies or a second schedule. Receipt
// recovery can reconstruct these images without trusting the candidate on disk.
function unitImages(service, app, entries) {
  const unit = basename(service.unit);
  if (![app, service.store].every((path) => /^[A-Za-z0-9_./+,:@=-]+$/.test(path)) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.@-]*\.service$/.test(unit)) {
    throw new PlanError("activation_unsupported", service.unit, "Wick Daily requires literal unit arguments.");
  }
  return names.map((name) => {
    const source = readFileSync(new URL(`../wick-daily/${name}`, import.meta.url), "utf8");
    if (entries) checkSource(entries, app, name, Buffer.from(source));
    const substitutions = { UNIT: unit, STORE: service.store, APP: app };
    const text = source.replace(/@WAYSTATION_(UNIT|STORE|APP)@/g, (_, key) => substitutions[key]);
    return image(Buffer.from(text).toString("base64"));
  });
}

function image(bytes) {
  return { bytes, mode: 0o644, uid: process.geteuid(), gid: process.getegid() };
}

function checkSource(entries, app, file, bytes) {
  const entry = entries.get(`app/wick-daily/${file}`);
  if (entry?.type !== "file" || entry.value !== createHash("sha256").update(bytes).digest("hex")) {
    throw new PlanError(incompatible, join(app, "wick-daily", file), "Missing, unsupported or changed Wick Daily asset.");
  }
}

function checkPayload(entries, app) {
  for (const file of ["wick-daily/editor.mjs", "wick-daily/archive.mjs", "wick-daily/publish.mjs",
    "wick-daily/preview", "wick-daily/preview.json", "docs/wick-editor-assignment.md", "docs/wick-editorial-brief.md"]) {
    const entry = entries.get(`app/${file}`);
    if (entry?.type !== "file" || (entry.mode & 0o022) !== 0) {
      throw new PlanError(incompatible, join(app, file), "Expected a protected packaged Wick Daily file.");
    }
  }
  const preview = join(app, "wick-daily/preview");
  try { accessSync(preview, constants.X_OK); } catch {
    throw new PlanError(incompatible, preview, "Expected an executable Wick Daily preview wrapper.");
  }
}

function managedTimerEnabled(path, timerPath) {
  const parent = inspectPath(dirname(path), "directory", { code: drift });
  if (parent.uid !== process.geteuid() || (parent.mode & 0o022) !== 0) {
    throw new PlanError(drift, dirname(path), "Expected an owner-controlled timer enablement directory.");
  }
  if (!inspectPath(path, "symlink", { code: drift, optional: true })) return false;
  const { uid, target } = linkState(path, drift);
  if (uid !== process.geteuid() || ![timerPath, "../wick-daily.timer"].includes(target)) {
    throw new PlanError(drift, path, "Expected an owner-controlled enable link to the managed Wick Daily timer.");
  }
  return true;
}

// A not-found unit can have a dangling enablement link. Check the directory
// entries themselves, including dependencies of non-default user targets.
export function checkWickSurroundings({ wickDaily, herdr }, { allowScheduled = false } = {}) {
  const units = dirname(wickDaily.changes[0].path);
  inspectPath(units, "directory", { code: drift });
  const dependencies = readdirSync(units).filter((name) => /\.(wants|requires|upholds)$/.test(name));
  let enabled = false;
  for (const name of names) {
    for (const relative of [`${name}.d`, ...dependencies.map((dir) => join(dir, name))]) {
      const path = join(units, relative);
      if (allowScheduled && relative === "timers.target.wants/wick-daily.timer") {
        enabled = managedTimerEnabled(path, wickDaily.changes[1].path);
        continue;
      }
      if (inspectPath(path, "file", { code: drift, optional: true })) {
        throw new PlanError(drift, path, "Wick Daily requires no drop-ins or enablement links.");
      }
    }
  }
  const reader = join(herdr.home, "mods/wick-reader");
  const mod = inspectPath(reader, "directory", { code: drift, optional: true });
  if (!mod) return enabled;
  if (mod.uid !== process.geteuid() || (mod.mode & 0o022) !== 0) {
    throw new PlanError(drift, reader, "Expected an owner-controlled Wick Daily reader directory.");
  }
  for (const name of readdirSync(reader)) {
    if (readerFiles.includes(name)) continue;
    const path = join(reader, name);
    if (!generatedReaderFiles.has(name)) {
      throw new PlanError(drift, path, "Unexpected file in the Wick Daily reader directory.");
    }
    // Herdr owns these files. Check only their metadata and leave them out of the transaction.
    const stat = inspectPath(path, "file", { code: drift });
    if (stat.uid !== process.geteuid() || stat.nlink !== 1 || (stat.mode & 0o7022) !== 0) {
      throw new PlanError(drift, path, "Expected an owner-controlled Herdr-generated reader file without links.");
    }
  }
  return enabled;
}

export function planWickDaily({ host, config, directory, entries, previousBackup }) {
  const { unitPaths, reader } = targets(host, config, directory, previousBackup);
  const app = join(directory, "app");
  checkPayload(entries, app);
  const after = unitImages(host.service, app, entries);
  const changes = unitPaths.map((path, index) => ({
    path, kind: "file", before: fileState(path, drift, { binary: true, optional: true }), after: after[index],
  }));
  const readerChanges = readerFiles.map((name) => {
    const path = join(reader, name);
    const source = managedFile(join(app, "wick-daily/wick-reader", name));
    checkSource(entries, app, `wick-reader/${name}`, Buffer.from(source.bytes, "base64"));
    return { path, kind: "file", before: managedFile(path, host.herdrHome), after: image(source.bytes) };
  });
  const wickDaily = { changes };
  checkWickSurroundings({ wickDaily, herdr: { home: host.herdrHome } });
  const all = [...changes, ...readerChanges];
  const existing = all.find((change) => change.before);
  if (existing) {
    if (!host.appDir || all.some((change) => !change.before)) {
      throw new PlanError(drift, existing.path, "Expected an absent or complete managed Wick Daily installation.");
    }
    const expected = [...unitImages(host.service, host.appDir), ...readerFiles.map((name) =>
      image(fileState(join(host.appDir, "wick-daily/wick-reader", name), drift, { binary: true }).bytes))];
    for (const [index, { path, before }] of all.entries()) {
      if (!isDeepStrictEqual(before, expected[index])) {
        throw new PlanError(drift, path, "Wick Daily does not match the currently installed Waystation application.");
      }
    }
  }
  // Keep unchanged files in the approval and verification scope as well.
  return { wickDaily, readerChanges };
}

export function receiptMatchesWickDaily(host, transaction) {
  const { wickDaily, herdr, config, artifact, previousBackup } = transaction;
  if (!host.activation.wickDaily) return wickDaily === undefined;
  const { unitPaths, reader } = targets(host, config, artifact.directory, previousBackup);
  if (!Array.isArray(wickDaily?.changes) || wickDaily.changes.length !== names.length) return false;
  const installed = wickDaily.changes[0]?.before !== null;
  if (installed && !host.appDir) return false;
  const before = installed ? unitImages(host.service, host.appDir) : [null, null];
  const after = unitImages(host.service, join(artifact.directory, "app"));
  const expected = unitPaths.map((path, index) => ({ path, kind: "file", before: before[index], after: after[index] }));
  if (!isDeepStrictEqual(wickDaily, { changes: expected })) return false;
  return readerFiles.every((name) => {
    const path = join(reader, name);
    const change = herdr.changes.find((item) => item.path === path);
    return change && isDeepStrictEqual(change, { path, kind: "file",
      before: installed ? image(change.before?.bytes) : null, after: image(change.after.bytes) });
  });
}
