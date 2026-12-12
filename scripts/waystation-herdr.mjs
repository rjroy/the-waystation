import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanAbsolute, PlanError } from "./waystation-install.mjs";

const layoutPath = "layouts/waystation.json";
const modFiles = {
  "waystation-activity": ["activity.js", "icons/inbox.svg", "icons/play.svg"],
  "waystation-chrome": [
    "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
    "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
    "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
  ],
  "waystation-creations": [
    "LICENSE", "PROVENANCE.md", "agents.js", "creation-cli.js", "linked-projects.js", "menus.js",
    "observation-cli.js", "observation-sidebar.js", "observations.js", "sidebar.js", "spaces.js",
    "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
  ],
};
const managedMods = Object.entries(modFiles).flatMap(([mod, files]) =>
  ["mod.json", "main.js", ...files].map((file) => `mods/${mod}/${file}`));
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const artifactError = "artifact_incompatible";
const targetError = "target_drift";

function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

function managedFile(path, profile) {
  const live = profile !== undefined;
  const code = live ? targetError : artifactError;
  const parts = path.slice(1).split("/");
  let display = "/";
  let fd;
  try {
    fd = openSync(display, readFlags | constants.O_DIRECTORY);
    // Walk from an open directory, so a renamed ancestor cannot redirect a later open.
    for (const part of parts.slice(0, -1)) {
      display = join(display, part);
      const child = openSync(`/proc/self/fd/${fd}/${part}`, readFlags | constants.O_DIRECTORY);
      closeSync(fd);
      fd = child;
      if (live && (display === profile || display.startsWith(`${profile}/`))) {
        const { mode, uid } = fstatSync(fd);
        if (uid !== process.geteuid() || (mode & 0o022) !== 0) {
          fail(code, display, "Expected an owner-controlled Herdr directory.");
        }
      }
    }
    display = path;
    const entry = `/proc/self/fd/${fd}/${parts.at(-1)}`;
    const entryStat = lstatSync(entry, { bigint: true });
    if (!entryStat.isFile() || entryStat.nlink !== 1n) {
      fail(code, path, "Expected a regular Herdr file without links.");
    }
    const file = openSync(entry, readFlags);
    try {
      const stat = fstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.dev !== entryStat.dev || stat.ino !== entryStat.ino || stat.nlink !== 1n) {
        fail(code, path, "Herdr file changed during inspection.");
      }
      const { mode, uid, gid } = stat;
      if ((mode & 0o7022n) !== 0n || (live && uid !== BigInt(process.geteuid()))) {
        fail(code, path, "Expected a Herdr file with safe ownership and mode.");
      }
      const bytes = readFileSync(file);
      const checked = fstatSync(file, { bigint: true });
      if (stat.mtimeNs !== checked.mtimeNs || stat.ctimeNs !== checked.ctimeNs || checked.size !== BigInt(bytes.length)) {
        fail(code, path, "Herdr file changed during inspection.");
      }
      return { bytes: bytes.toString("base64"), mode: Number(mode & 0o777n), uid: Number(uid), gid: Number(gid) };
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof PlanError) throw error;
    if (live && error.code === "ENOENT") return null;
    fail(code, display, "Cannot read the managed Herdr file; expected a regular file and real directories.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLayout(image, path, code) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(Buffer.from(image.bytes, "base64")));
  } catch {
    fail(code, path, "Expected a UTF-8 Herdr JSON layout.");
  }
}

function layoutAnchors(layout, path, code, packaged) {
  const nodes = [];
  const pending = [{ node: layout, parent: null }];
  while (pending.length) {
    const entry = pending.pop();
    const { node } = entry;
    if (!object(node) || (Object.hasOwn(node, "children") && !Array.isArray(node.children))) {
      fail(code, path, "Expected a Herdr layout tree with children arrays.");
    }
    nodes.push(entry);
    for (const child of node.children ?? []) pending.push({ node: child, parent: node });
  }
  const lists = nodes.filter(({ node }) => node.id === "sidebar-lists");
  const list = lists[0]?.node;
  if (lists.length !== 1 || list.type !== "column" || !Array.isArray(list.children)) {
    fail(code, path, "Expected a unique sidebar-lists column for Spaces, Observations and Wick.");
  }

  function anchor(id, mod, part, optional = false) {
    const matches = nodes.filter(({ node }) => node.id === id ||
      (node.content?.mod === mod && (part === undefined || node.content?.props?.part === part)));
    if (optional && matches.length === 0) return null;
    const entry = matches[0];
    const block = entry?.node;
    if (matches.length !== 1 || block.id !== id || block.type !== "block" ||
        block.content?.mod !== mod || (part !== undefined && block.content?.props?.part !== part)) {
      fail(code, path, `Expected an unambiguous ${id} block in sidebar-lists.`);
    }
    return block;
  }

  const spaces = anchor("spaces", "waystation-creations", "spaces");
  const agents = anchor("agents", "waystation-activity");
  const observations = anchor("observations", "waystation-creations", "observation-sidebar");
  const wick = anchor("wick", "waystation-creations", "wick-sidebar", !packaged);
  const uppers = nodes.filter(({ node }) => node.id === "sidebar-upper");
  const upper = uppers[0]?.node;
  if (uppers.length > 1 || (upper && (uppers[0].parent !== list ||
      upper.type !== "column" || !Array.isArray(upper.children))) || (!upper && packaged)) {
    fail(code, path, "Expected a unique sidebar-upper column inside sidebar-lists.");
  }

  const group = [spaces, agents, observations];
  const siblings = (upper ?? list).children;
  const groupAt = siblings.indexOf(spaces);
  if (groupAt < 0 || !group.every((block, index) => siblings[groupAt + index] === block)) {
    fail(code, path, "Expected consecutive Spaces, Agents and Observations blocks in the sidebar.");
  }
  const insertAt = upper ? list.children.indexOf(upper) + 1 : groupAt + group.length;
  if (wick && list.children[insertAt] !== wick) {
    fail(code, path, "Expected Wick immediately after the upper sidebar sections.");
  }
  if (packaged) {
    const sized = (node, unit, other) =>
      Number.isFinite(node.size?.[unit]) && node.size[unit] > 0 && node.size[other] === undefined;
    if (list.resizable === false || upper.resizable === false ||
        ![upper, spaces, agents].every((node) => sized(node, "weight", "px")) ||
        ![observations, wick].every((node) => sized(node, "px", "weight"))) {
      fail(code, path, "Expected weighted upper sidebar sections and independently resizable fixed Observations and Wick blocks.");
    }
  }
  return { spaces, wick, upper, list, insertAt, group, groupAt };
}

function addChange(changes, path, before, source, nextBytes = source.bytes) {
  if (before?.bytes === nextBytes) return;
  const { mode, uid, gid } = before ?? { mode: source.mode, uid: process.geteuid(), gid: process.getegid() };
  changes.push({ path, kind: "file", before, after: { bytes: nextBytes, mode, uid, gid } });
}

function configureWick(props, { wickSocket, creationCli, creationStore }, path, live) {
  if (wickSocket === undefined) return false;
  const code = live ? targetError : artifactError;
  // Herdr's remote Observations setting takes precedence over the local CLI and store.
  if (Object.hasOwn(props, "observationService")) {
    fail(code, path, "An explicit observationService is incompatible with local Wick opt-in.");
  }

  const additions = [];
  for (const [key, requested] of Object.entries({ wickSocket, creationCli, creationStore })) {
    const exists = Object.hasOwn(props, key);
    const value = requested === undefined && live ? props[key] : requested;
    if (!cleanAbsolute(value)) {
      fail(code, path, `Expected an explicit, clean absolute ${key} path for local Wick authority.`);
    }
    if (exists && props[key] !== value) {
      fail(code, path, `The existing ${key} differs from the requested local Wick authority.`);
    }
    if (!exists) additions.push([key, value]);
  }
  for (const [key, value] of additions) props[key] = value;
  return additions.length > 0;
}

export function planHerdr({ artifact, herdrHome, wickSocket, creationCli, creationStore }) {
  if (!cleanAbsolute(artifact)) fail(artifactError, null, "Expected an absolute release path.");
  if (!cleanAbsolute(herdrHome)) fail(targetError, null, "Expected an absolute Herdr profile path.");
  if (artifact === herdrHome || artifact.startsWith(`${herdrHome}/`) || herdrHome.startsWith(`${artifact}/`)) {
    fail(targetError, herdrHome, "The Herdr profile and release must not overlap.");
  }
  if (wickSocket !== undefined && !cleanAbsolute(wickSocket)) {
    fail(targetError, herdrHome, "Expected a clean, absolute wickSocket path.");
  }

  const payload = join(artifact, "herdr");
  const sourcePath = join(payload, layoutPath);
  const path = join(herdrHome, layoutPath);
  const source = managedFile(sourcePath);
  const before = managedFile(path, herdrHome);
  const packaged = parseLayout(source, sourcePath, artifactError);
  const packagedAnchors = layoutAnchors(packaged, sourcePath, artifactError, true);
  const layout = before ? parseLayout(before, path, targetError) : packaged;
  const anchors = before ? layoutAnchors(layout, path, targetError, false) : packagedAnchors;
  let edited = configureWick(anchors.spaces.content.props, { wickSocket, creationCli, creationStore },
    before ? path : sourcePath, before !== null);
  if (!anchors.wick) {
    anchors.list.children.splice(anchors.insertAt, 0, packagedAnchors.wick);
    edited = true;
  }
  if (!anchors.upper) {
    // Move the existing blocks intact, not copies from the artifact. Their sizes
    // and routing props belong to this profile.
    const upper = { ...packagedAnchors.upper, children: anchors.group };
    if (anchors.list.resizable === false) upper.resizable = false;
    anchors.list.children.splice(anchors.groupAt, anchors.group.length, upper);
    edited = true;
  }

  const changes = [];
  for (const modFile of managedMods) {
    const targetPath = join(herdrHome, modFile);
    addChange(changes, targetPath, managedFile(targetPath, herdrHome), managedFile(join(payload, modFile)));
  }
  const nextBytes = edited
    ? Buffer.from(`${JSON.stringify(layout, null, 2)}\n`).toString("base64")
    : (before ?? source).bytes;
  addChange(changes, path, before, source, nextBytes);
  return { changes };
}
