import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { assertReader } from "./fixtures/wick-daily/reader.mjs";
import { pack, run, scratch, success } from "./fixtures/wick-daily/runtime.mjs";

const payload = [
  "README.md", "archive.mjs", "editor.mjs", "preview.json", "publish.mjs",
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
  assert.ok(!entries.includes("preview"), "the package must not ship the legacy preview wrapper");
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
  assert.match(service, /^RuntimeDirectory=wick-daily$/m);
  const execStart = /^ExecStart=(.+)$/m.exec(service)?.[1] ?? "";
  const args = execStart.split(/\s+/).map((arg) => arg.replace(/^"(.*)"$/, "$1"));
  assert.deepEqual(args.slice(0, 2), ["/usr/bin/env", "-i"]);
  assert.deepEqual(args.slice(-2), ["%h/.local/share/mise/installs/node/26.14.0/bin/node", "editor.mjs"]);
  for (const setting of [
    "HOME=%h",
    "PATH=/usr/bin:/bin",
    "TMPDIR=%t/wick-daily",
    "WAYSTATION_STORE=@WAYSTATION_STORE@",
    "WAYSTATION_MAGAZINE_DIRECTORY=%h/.local/share/waystation/wick-neutral",
  ]) {
    assert.ok(args.slice(2, -2).includes(setting), `ExecStart is missing ${setting}`);
  }
  assert.match(timer, /^OnCalendar=\*-\*-\* 05:00:00 America\/Los_Angeles$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  // Exercise the packed CLI without running systemd or approaching Codex.
  const usage = run(f, process.execPath, ["editor.mjs", "--not-an-option"], { cwd: wick });
  assert.equal(usage.status, 1, usage.output);
  assert.match(usage.output, /Usage: editor\.mjs \[--check\]/);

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
