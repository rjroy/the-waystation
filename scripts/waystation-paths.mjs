// Shared path, manifest and inspection primitives.
//
// These are the pieces every installer-side script needs: the application
// manifest contract, the managed Herdr payload inventory, absolute path
// rules, client service validation, and safe filesystem inspection.

import { lstatSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export const appBins = {
  waystation: "./bin/waystation.mjs",
  "waystation-service": "./bin/waystation-service.mjs",
  "waystation-migrate": "./bin/waystation-migrate.mjs",
  "waystation-herdr": "./bin/waystation-herdr.mjs",
};
export const appExports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
const layout = "layouts/waystation.json";
export { layout as layoutPath };
const wickIcon = "icons/book-open.svg";
const legacyWickIcon = "mods/waystation-creations/icons/wick-dashboard.svg";
const modAssets = {
  "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
  "waystation-chrome": [
    "approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
    "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
    "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf",
  ],
  "waystation-creations": [
    "LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js", "menus.js",
    "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
    "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
    wickIcon,
  ],
  // Magazine still uses this mod ID in stored Herdr layouts.
  "wick-dashboard": [],
};
export const modNames = Object.keys(modAssets);
export const managedMods = Object.freeze(modNames.flatMap((mod) =>
  ["mod.json", "main.js", ...modAssets[mod]].map((file) => `mods/${mod}/${file}`)));
export const herdrFiles = [...managedMods, layout];
export const wickReaderPaths = ["mods/wick-reader/main.js", "mods/wick-reader/mod.json"];
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const pathControls = /[\x00-\x1f\x7f]/;

export class PlanError extends Error {
  constructor(code, path, message) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

export function fail(code, path, message) {
  throw new PlanError(code, path, message);
}

function pathIsLiteral(path) {
  return path.length > 0 && !pathControls.test(path);
}

export function cleanAbsolute(path) {
  return typeof path === "string" && isAbsolute(path) && !path.endsWith("/") &&
    pathIsLiteral(path) && normalize(path) === path;
}

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validClientService(value) {
  if (!isObject(value) || typeof value.url !== "string" ||
      /[\s\x00-\x1f\x7f]/.test(value.url) || !/^https:\/\/[^/?#\\@]+\/?$/i.test(value.url)) return false;
  if (!URL.canParse(value.url)) return false;
  const url = new URL(value.url);
  return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password &&
    url.pathname === "/" && !url.search && !url.hash &&
    (value.project === undefined || (typeof value.project === "string" && value.project !== "" &&
      !/[^a-z0-9]/.test(value.project) && value.project !== "global"));
}

export function inspectPath(path, type, { code, missing, optional = false, requireDirectUnit = false }) {
  let current = "/";
  for (const part of path.slice(1).split("/")) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") fail(code, current, "Cannot inspect path.");
      if (optional) return null;
      fail(missing ?? code, path, "Required path is missing.");
    }
    if (stat.isSymbolicLink()) {
      if (type === "symlink" && current === path) return stat;
      if (requireDirectUnit && current === path) {
        fail("unit_source_unsupported", path, "Linked service units need an explicitly approved unit source.");
      }
      fail(code, current, "Symbolic links are not followed.");
    }
    if (current === path) {
      const matches = (type === "directory" && stat.isDirectory()) ||
        (type === "socket" && stat.isSocket()) || (type === "file" && stat.isFile());
      if (!matches) fail(code, path, `Expected a ${type}.`);
      return stat;
    }
    if (!stat.isDirectory()) fail(code, current, "Expected a directory ancestor.");
  }
}
