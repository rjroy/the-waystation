import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { assertReader } from "./fixtures/wick-daily/reader.mjs";
import { pack, run, scratch, success } from "./fixtures/wick-daily/runtime.mjs";

const payload = [
  "README.md", "editor.mjs", "preview", "preview.json", "publish.mjs",
  "wick-daily.service", "wick-daily.timer", "wick-reader/main.js", "wick-reader/mod.json",
];
const day = "2026-12-16";

test("the unpacked release app supplies Wick Daily without a separate install", async (t) => {
  const f = await scratch(t);
  const release = join(f.root, "release");
  const app = join(release, "app");
  await mkdir(release, { mode: 0o700 });
  await rename(await pack(f), app);
  const wick = join(app, "wick-daily");
  const entries = await readdir(wick, { recursive: true });
  for (const file of payload) assert.ok(entries.includes(file), `packed payload is missing ${file}`);
  for (const file of payload) {
    const body = await readFile(join(wick, file), "utf8");
    assert.doesNotMatch(body, /\/home\/[\w.-]+\/|\/Users\/[\w.-]+\/|Projects\/development\/the-waystation/, file);
    if (file !== "README.md") assert.doesNotMatch(body, /\.dotfiles\b|\.lore\/local\b/, file);
  }
  for (const asset of ["docs/wick-editor-assignment.md", "docs/wick-editorial-brief.md",
    "src/magazine-investigation.mjs", "src/work-query.mjs", "src/store-init.mjs", "src/magazine-assignment.mjs"]) {
    await access(join(app, asset), constants.R_OK);
  }

  const service = await readFile(join(wick, "wick-daily.service"), "utf8");
  const timer = await readFile(join(wick, "wick-daily.timer"), "utf8");
  assert.doesNotMatch(service, /wick-package|checkout\/data/, "the service must not use a legacy install or store path");
  assert.match(service, /^Requisite=@WAYSTATION_UNIT@$/m);
  assert.match(service, /^After=@WAYSTATION_UNIT@$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^WorkingDirectory=("?)@WAYSTATION_APP@\/wick-daily\1$/m);
  assert.match(service, /^Environment=("?)WAYSTATION_STORE=@WAYSTATION_STORE@\1$/m);
  assert.match(service, /^ExecStart=.+\beditor\.mjs"?$/m);
  assert.match(timer, /^OnCalendar=\*-\*-\* 05:00:00 America\/Los_Angeles$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  // Exercise the packed CLI without running systemd or approaching Codex.
  const usage = run(f, process.execPath, ["editor.mjs", "--not-an-option"], { cwd: wick });
  assert.equal(usage.status, 1, usage.output);
  assert.match(usage.output, /Usage: editor\.mjs \[--check\]/);

  const preview = join(wick, "preview");
  await access(preview, constants.X_OK);
  const previewUsage = run(f, preview, [], { cwd: wick });
  assert.equal(previewUsage.status, 2, previewUsage.output);
  assert.match(previewUsage.output, /Usage: preview/);
  const config = JSON.parse(await readFile(join(wick, "preview.json"), "utf8"));
  assert.equal(config.browser.contextOptions.javaScriptEnabled, false);
  assert.equal(config.browser.contextOptions.offline, true);

  const library = join(f.home, ".local/share/wick");
  const archiveDir = join(library, "editions");
  const candidate = join(f.root, "draft.html");
  await mkdir(join(f.home, ".local/share"), { recursive: true, mode: 0o700 });
  await mkdir(library, { mode: 0o700 });
  await mkdir(archiveDir, { mode: 0o700 });
  await writeFile(candidate, "<!doctype html><body>Truncated fixture", { mode: 0o600 });
  const inspect = `
    import assert from "node:assert/strict";
    import { archive } from "./editor.mjs";
    import { publish } from "./publish.mjs";
    const { library, archiveDir, candidate, day } = JSON.parse(process.argv[1]);
    assert.deepEqual(archive(library, day), { archiveDir, archiveFiles: [], latest: null });
    await assert.rejects(publish({ candidate, library, day }), /explicit closing body and html tags/);
  `;
  success(run(f, process.execPath, ["--input-type=module", "-e", inspect,
    JSON.stringify({ library, archiveDir, candidate, day })], { cwd: wick }));
  assert.deepEqual(await readdir(library), ["editions"]);
  assert.deepEqual(await readdir(archiveDir), []);

  await assertReader(pathToFileURL(join(wick, "wick-reader/main.js")));
});
