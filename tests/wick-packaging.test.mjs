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

test("npm ships the Wick and Magazine runtime without retired Dashboard or daily CLI files", (t) => {
  const scratch = mkdtempSync("/tmp/opencode/ws-wick-package-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const options = {
    cwd: repo, encoding: "utf8", timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config") },
  };
  const { name: packageName, bin, exports } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const plugin = exports?.["."];
  assert.equal(typeof plugin, "string", "Missing shipped OpenCode plugin entrypoint");
  const entrypoints = [plugin, ...["waystation-herdr", "waystation-service", "waystation-magazine"].map((name) => {
    assert.equal(typeof bin?.[name], "string", `Missing shipped entrypoint for ${name}`);
    return bin[name];
  })];
  const graph = JSON.parse(execFileSync(process.execPath, [
    "--experimental-vm-modules", "--input-type=module", "--eval", collectGraph, "--", ...entrypoints,
  ], options));
  const packOutput = JSON.parse(execFileSync("npm", [
    "pack", "--dry-run", "--ignore-scripts", "--json", "--offline",
    "--cache", join(scratch, "npm-cache"),
    "--userconfig", join(scratch, "user-npmrc"),
    "--globalconfig", join(scratch, "global-npmrc"),
  ], options));
  // npm 11 emits an array; npm 12 keys tarball metadata by package name.
  const packs = Array.isArray(packOutput) ? packOutput : Object.values(packOutput);
  assert.equal(packs.length, 1, "npm pack must select exactly one package");
  const [pack] = packs;
  assert.equal(pack.name, packageName, "npm pack must select the checkout package");
  const selected = new Set(pack.files.map(({ path }) => path));
  const retired = [
    "src/dashboard-service.mjs",
    "src/dashboard-migration.mjs",
    "scripts/waystation-dashboard-migrate.mjs",
  ];
  assert.deepEqual(retired.filter((path) => selected.has(path)), [], "npm pack must not ship retired Dashboard files");
  assert.ok(!Object.hasOwn(bin, "waystation-dashboard-migrate"), "npm must not expose the retired migration command");
  for (const path of ["docs/wick-editor-assignment.md", "docs/wick-editorial-brief.md"]) {
    assert.ok(selected.has(path), `npm pack must include ${path}`);
  }
  const manualCli = "bin/waystation-magazine.mjs";
  assert.equal(bin["waystation-magazine"], `./${manualCli}`, "npm must expose the manual publication command");
  assert.ok(selected.has(manualCli), `npm pack must include ${manualCli}`);
  assert.ok(!Object.hasOwn(bin, "waystation-magazine-daily"), "npm must not expose the retired daily command");
  assert.ok(!selected.has("bin/waystation-magazine-daily.mjs"), "npm pack must exclude the retired daily entrypoint");

  const missing = graph.filter((path) => !selected.has(path));
  assert.deepEqual(missing, [], "npm pack omitted dependencies of a shipped Wick entrypoint");

  const magazineModules = ["assignment", "document", "editorial", "investigation", "producer-lock"]
    .map((name) => `src/magazine-${name}.mjs`);
  assert.deepEqual(magazineModules.filter((path) => !graph.includes(path)), [],
    "the Wick graph must include magazine dependencies, including lazy dispatch");
});
