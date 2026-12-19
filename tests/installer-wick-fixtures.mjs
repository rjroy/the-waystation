import assert from "node:assert/strict";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const readerFiles = ["mod.json", "main.js"];

export function writeWickPayload(write, app, marker) {
  const daily = join(app, "wick-daily");
  write(join(daily, "editor.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "unexpected Wick editor execution");
process.exit(99);
`, 0o700);
  for (const file of ["archive.mjs", "publish.mjs"]) {
    write(join(daily, file), "export {};\n");
  }
  write(join(daily, "preview"), "#!/bin/sh\nexit 99\n", 0o700);
  write(join(daily, "preview.json"), "{}\n");
  for (const file of ["wick-editor-assignment.md", "wick-editorial-brief.md"]) {
    write(join(app, "docs", file), `Fixture: ${file}\n`);
  }
  for (const file of ["wick-daily.service", "wick-daily.timer"]) {
    write(join(daily, file), readFileSync(new URL(`../wick-daily/${file}`, import.meta.url)));
  }
  write(join(daily, "wick-reader/mod.json"), '{"place":"none"}\n');
  write(join(daily, "wick-reader/main.js"), "// fixture Wick reader\nexport {};\n");
}

export function wickPaths({ service, herdrHome }) {
  const units = dirname(service.unit);
  return {
    unit: join(units, "wick-daily.service"),
    timer: join(units, "wick-daily.timer"),
    reader: join(herdrHome, "mods/wick-reader"),
  };
}

function assertAbsent(path) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `expected ${path} to be absent`);
}

export function assertWickUnscheduled(f) {
  const units = dirname(f.service.unit);
  for (const target of ["timers.target", "default.target"]) {
    for (const kind of ["wants", "requires"]) {
      for (const name of ["wick-daily.timer", "wick-daily.service"]) {
        assertAbsent(join(units, `${target}.${kind}`, name));
      }
    }
  }
  assertAbsent(join(f.env.HOME, ".local/share/wick"));
}

export function assertWickInstalled(f, app) {
  const { unit, timer, reader } = wickPaths(f);
  const daily = join(app, "wick-daily");
  const service = readFileSync(unit, "utf8");
  const start = service.split("\n").find((line) => line.startsWith("ExecStart=")) ?? "";
  const workingDirectory = service.split("\n").find((line) => line.startsWith("WorkingDirectory=")) ?? "";
  assert.ok(start.includes(join(daily, "editor.mjs")) ||
    (start.includes("editor.mjs") && workingDirectory.includes(daily)), "run the staged editor");
  assert.ok(service.includes(`WAYSTATION_STORE=${f.service.store}`), "use the configured host store");
  assert.ok(service.split("\n").includes(`After=${basename(f.service.unit)}`), "order Wick after the configured daemon");
  assert.match(readFileSync(timer, "utf8"), /^OnCalendar=.+$/m);
  for (const file of readerFiles) {
    assert.deepEqual(readFileSync(join(reader, file)), readFileSync(join(daily, "wick-reader", file)));
  }
  assertWickUnscheduled(f);
}

export function assertWickRemoved(f) {
  const { unit, timer, reader } = wickPaths(f);
  for (const path of [unit, timer, ...readerFiles.map((file) => join(reader, file))]) assertAbsent(path);
  assertWickUnscheduled(f);
}
