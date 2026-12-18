import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";

const launches = [];
export class View {}
export const home = () => "/fixture/Wick Reader's Home";
export const theme = () => ({});
export const props = () => ({ overlay: "fixture-overlay" });
export const checking = () => false;
export const closeOverlay = () => {};
export const notify = () => {};
export async function exec(command, args, options) {
  launches.push({ command, args, on: options?.on ?? null, shell: options?.shell ?? false });
  return { code: 0, stdout: "", stderr: "" };
}

export function div() {
  const node = { content: [], click: undefined };
  const methods = {
    child: (child) => { node.content.push(child); return element; },
    on_click: (click) => { node.click = click; return element; },
  };
  const element = new Proxy(node, {
    get(target, key) {
      if (key === "then" || key in target) return target[key];
      return methods[key] ?? (() => element);
    },
  });
  return element;
}
export const v_flex = div;
export const h_flex = div;

function text(node) {
  return typeof node === "string" ? node : (node?.content ?? []).map(text).join(" ");
}

function* actions(node) {
  if (node?.click) yield node;
  for (const child of node?.content ?? []) yield* actions(child);
}

export async function assertReader(entry) {
  const manifest = JSON.parse(await readFile(new URL("./mod.json", entry), "utf8"));
  assert.equal(manifest.place, "none");
  const entries = manifest.palette.filter(({ title }) => title === "Wick: Read magazine");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].command, "mod.open");
  assert.deepEqual(entries[0].args, { name: "wick-reader" });

  // Supply only the Herdr host APIs needed to render and click the actions.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== entry.href) return nextResolve(specifier, context);
      assert.ok(["herdr", "gpui-kit", "gpui-base"].includes(specifier), `Unexpected mod import: ${specifier}`);
      return { url: import.meta.url, shortCircuit: true };
    },
  });
  try {
    const { default: Reader } = await import(entry.href);
    const tasks = [];
    const cx = {
      spawn: (task) => { tasks.push(Promise.resolve().then(() => task(cx))); },
      notify: () => {},
    };
    const reader = new Reader();
    await reader.init?.(props(), cx);
    const controls = [...actions(reader.render(cx))];
    await Promise.all(tasks.splice(0));
    assert.deepEqual(launches, [], "rendering must not launch the opener");

    for (const [label, target] of [[/latest/i, "latest.html"], [/archive|editions/i, "editions"]]) {
      const matches = controls.filter((control) => label.test(text(control)));
      assert.equal(matches.length, 1, `expected one clickable ${label} action`);
      await matches[0].click({}, cx);
      await Promise.all(tasks.splice(0));
      assert.deepEqual(launches.splice(0), [{
        command: "/usr/bin/xdg-open",
        args: [`${home()}/.local/share/wick/${target}`],
        on: null,
        shell: false,
      }]);
    }
  } finally {
    hooks.deregister();
    launches.length = 0;
  }
}
