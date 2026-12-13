import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));

// Parse the actual modules without running CLI or daemon startup. Also follow
// literal lazy imports, which do not appear in the static ESM module requests.
const collectGraph = String.raw`
  import { readFileSync } from "node:fs";
  import { relative, resolve } from "node:path";
  import { fileURLToPath, pathToFileURL } from "node:url";
  import { SourceTextModule } from "node:vm";

  const files = new Set();
  function visit(url) {
    const path = relative(process.cwd(), fileURLToPath(url));
    if (files.has(path)) return;
    files.add(path);
    const source = readFileSync(url, "utf8");
    const module = new SourceTextModule(source, { identifier: path });
    const imports = module.moduleRequests?.map(({ specifier }) => specifier) ?? module.dependencySpecifiers;
    const lazy = source.matchAll(/\bimport\s*\(\s*(["'])(\.\.?\/[^"'\r\n]+)\1\s*\)/g);
    for (const specifier of [...imports, ...Array.from(lazy, (match) => match[2])]) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) visit(new URL(specifier, url));
    }
  }
  for (const entrypoint of process.argv.slice(1)) visit(pathToFileURL(resolve(entrypoint)));
  process.stdout.write(JSON.stringify([...files].sort()));
`;

test("npm selects the dashboard runtime dependency graph of the shipped adapter and daemon", (t) => {
  const scratch = mkdtempSync("/tmp/opencode/ws-dashboard-package-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const options = {
    cwd: repo, encoding: "utf8", timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config") },
  };
  const { bin } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const entrypoints = ["waystation-herdr", "waystation-service"].map((name) => {
    assert.equal(typeof bin?.[name], "string", `Missing shipped entrypoint for ${name}`);
    return bin[name];
  });
  const graph = JSON.parse(execFileSync(process.execPath, [
    "--experimental-vm-modules", "--input-type=module", "--eval", collectGraph, "--", ...entrypoints,
  ], options));
  const [pack] = JSON.parse(execFileSync("npm", [
    "pack", "--dry-run", "--ignore-scripts", "--json", "--offline",
    "--cache", join(scratch, "npm-cache"),
    "--userconfig", join(scratch, "user-npmrc"),
    "--globalconfig", join(scratch, "global-npmrc"),
  ], options));
  const selected = new Set(pack.files.map(({ path }) => path));
  const missing = graph.filter((path) => !selected.has(path));
  assert.deepEqual(missing, [], "npm pack omitted dependencies of the shipped adapter or daemon");

  const dashboardModules = ["client", "document", "service", "evidence", "store"]
    .map((name) => `src/dashboard-${name}.mjs`);
  const unreachable = dashboardModules.filter((path) => !graph.includes(path));
  assert.deepEqual(unreachable, [], "dashboard modules must be reachable from a shipped entrypoint");
});
