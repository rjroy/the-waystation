import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import process from "node:process";

const fixture = JSON.parse(readFileSync(process.env.WS_HERDR_REMOTE_FIXTURE, "utf8"));
const { initialLayout, layout, mode, originalSettings, profile, settings, journal, state, rewrittenState } = fixture;
const [command, ...args] = process.argv.slice(2);
const published = readFileSync(layout, "utf8") !== initialLayout;
const fault = existsSync(mode) ? readFileSync(mode, "utf8") : null;
const emit = value => console.log(JSON.stringify(value));

if (command === "status") {
  appendFileSync(journal, `${JSON.stringify({ event: "status", published })}\n`);
  // Hot reload owns this state. Also simulate it here in case status and publication
  // share a worker and the fs watcher has not received the layout rename yet.
  if (published && readFileSync(state, "utf8") !== rewrittenState) writeFileSync(state, rewrittenState);
  const errors = published && fault === "reload-error" ? ["fixture: native mod failed to load"] : [];
  emit({ layout: "waystation", errors, focus: { space: "space-1", tab: "tab-1", terminal: "terminal-1" } });
} else if (command === "ls") {
  appendFileSync(journal, `${JSON.stringify({ event: "topology", published })}\n`);
  emit({ spaces: [{ id: "space-1", name: "Fixture", folder: null, machine: "test-desktop",
    active: true, tabs: [{ id: "tab-1", name: "Work", active: true, settled: true, terminals: [
      { terminal: fault === "pane-terminal-replaced" ? "remote/t2" : "remote/t1", pane: "remote/p1" },
    ] }] }], recent: [] });
} else if (command === "check") {
  const path = args.find(arg => isAbsolute(arg) && existsSync(resolve(arg, "mod.json")));
  if (!path) throw new Error(`Expected herdr-app check <mod-dir>: ${JSON.stringify(args)}`);
  if (path === profile || path.startsWith(`${profile}${sep}`)) throw new Error("herdr-app check touched the watched profile");
  if (readFileSync(settings, "utf8") !== originalSettings) throw new Error("fixture settings changed during rehearsal");
  appendFileSync(journal, `${JSON.stringify({ event: "check", path, published })}\n`);
  writeFileSync(resolve(path, "gpui-kit.d.ts"), "// generated during native check\n");
  writeFileSync(resolve(path, "jsconfig.json"), "{}\n");
  if (fault === "check-error" && path.split(sep).includes("wick-dashboard")) {
    console.error("fixture: native check rejected wick-dashboard");
    process.exitCode = 1;
  } else {
    emit({ ok: true, errors: [] });
  }
} else {
  throw new Error(`Unexpected herdr-app command: ${JSON.stringify([command, ...args])}`);
}
