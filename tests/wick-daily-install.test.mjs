import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { assertReader } from "./fixtures/wick-daily/reader.mjs";
import { mise, pack, run, scratch, success } from "./fixtures/wick-daily/runtime.mjs";

const payload = [
  "README.md", "editor.mjs", "preview", "preview.json", "publish.mjs",
  "wick-daily.service", "wick-daily.timer", "wick-reader/main.js", "wick-reader/mod.json",
];
const day = "2026-12-16";

test("the packed app supplies a standalone Wick install without private checkout paths", async (t) => {
  const f = await scratch(t);
  const app = await pack(f);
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
  assert.match(service, /^Requisite=waystation-service\.service$/m);
  assert.match(service, /^After=waystation-service\.service$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.match(timer, /^OnCalendar=\*-\*-\* 05:00:00 America\/Los_Angeles$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  const work = /^WorkingDirectory=%h\/(\.local\/share\/waystation\/[\w.-]+\/wick-daily)$/m.exec(service)?.[1];
  assert.ok(work, "the unit must resolve the Wick folder relative to the installed package alias");
  assert.ok(!work.split("/").some((part) => part === "." || part === ".."));
  const cwd = join(f.home, work);
  const alias = dirname(cwd);
  await mkdir(dirname(alias), { recursive: true, mode: 0o700 });
  await symlink(app, alias);
  const { node } = mise(f.home);
  assert.match(service, /^ExecStart=%h\/\.local\/share\/mise\/installs\/node\/26\.14\.0\/bin\/node editor\.mjs$/m);
  await mkdir(dirname(node), { recursive: true, mode: 0o700 });
  await symlink(process.execPath, node);
  // Exercise unit path resolution, but never run systemd or approach Codex.
  const usage = run(f, node, ["editor.mjs", "--not-an-option"], { cwd });
  assert.equal(usage.status, 1, usage.output);
  assert.match(usage.output, /Usage: editor\.mjs \[--check\]/);

  const preview = join(cwd, "preview");
  await access(preview, constants.X_OK);
  const previewUsage = run(f, preview, [], { cwd });
  assert.equal(previewUsage.status, 2, previewUsage.output);
  assert.match(previewUsage.output, /Usage: preview/);
  const config = JSON.parse(await readFile(join(cwd, "preview.json"), "utf8"));
  assert.equal(config.browser.contextOptions.javaScriptEnabled, false);
  assert.equal(config.browser.contextOptions.offline, true);

  const library = join(f.home, ".local/share/wick");
  const archiveDir = join(library, "editions");
  const candidate = join(f.root, "draft.html");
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
  success(run(f, node, ["--input-type=module", "-e", inspect,
    JSON.stringify({ library, archiveDir, candidate, day })], { cwd }));
  assert.deepEqual(await readdir(library), ["editions"]);
  assert.deepEqual(await readdir(archiveDir), []);

  const reader = join(f.env.XDG_CONFIG_HOME, "herdr-app/mods/wick-reader");
  await mkdir(dirname(reader), { recursive: true, mode: 0o700 });
  await symlink(join(cwd, basename(reader)), reader);
  // Node resolves the symlink before invoking Herdr's host-import fixture.
  await assertReader(pathToFileURL(await realpath(join(reader, "main.js"))));
});
