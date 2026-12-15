import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";

const fixture = JSON.parse(readFileSync(process.env.WS_HERDR_REMOTE_FIXTURE, "utf8"));
const [request, ...extra] = process.argv.slice(2);
assert.deepEqual(extra, []);
const { url, project, operation, params, ...other } = JSON.parse(request);
assert.ok((fixture.probeUrls ?? [fixture.url]).includes(url), `Unexpected probe URL: ${url}`);
assert.deepEqual(params, {});
assert.deepEqual(other, {});
assert.ok(project === "ws" || (project === undefined && operation === "projects.list"));
const published = readFileSync(fixture.layout, "utf8") !== fixture.initialLayout;
const script = process.argv[1];
appendFileSync(fixture.journal, `${JSON.stringify({ event: "adapter", published, script, operation, url })}\n`);
if (operation === "projects.list") {
  console.log(JSON.stringify({ ok: true, result: { projects: ["ws"] } }));
} else if (operation === "dashboard.latest" && script !== fixture.previous) {
  console.log(JSON.stringify({
    ok: true,
    result: { available: true, scope: { projects: ["ws"], project: null }, edition: null, run: null, outcome: null },
  }));
} else {
  console.log(JSON.stringify({ ok: false, error: `Unknown operation: ${operation}` }));
  process.exitCode = 1;
}
