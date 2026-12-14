import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const publish = fileURLToPath(new URL("../scripts/waystation-publish.mjs", import.meta.url));
const version = "2.3.4";
const tag = `v${version}`;
const repo = "fixture-owner/fixture-release";
const archiveName = `the-waystation-${version}.tar.gz`;
const checksumName = `${archiveName}.sha256`;

function write(path, content, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
}

function writeArtifact(directory, source, { packageVersion, validShape = true, marker, variant = "original" }) {
  const bin = Object.fromEntries(
    ["waystation", "waystation-service", "waystation-migrate", "waystation-herdr"]
      .map((name) => [name, `./bin/${name}.mjs`]),
  );
  const exports = { ".": "./src/server.mjs", "./tui": "./src/tui.tsx" };
  write(join(source, "app/package.json"), JSON.stringify({
    name: "the-waystation", type: "module", version: packageVersion, bin, exports,
  }));
  for (const path of [...Object.values(bin), ...Object.values(exports), "scripts/waystation-nightly.mjs"]) {
    write(join(source, "app", path), `import { writeFileSync } from "node:fs";
// ${variant} payload
writeFileSync(${JSON.stringify(marker)}, "unexpected execution");
process.exit(99);\n`, 0o700);
  }
  const mods = {
    "waystation-activity": ["activity.js", "cached-icons.js", "icons/inbox.svg", "icons/play.svg"],
    "waystation-chrome": ["approved-a5.svg", "fonts/IMFellEnglishSC-Regular.ttf", "fonts/OFL-IMFellEnglishSC.txt",
      "fonts/OFL-SourceSans3.txt", "fonts/SourceSans3-Bold.ttf", "fonts/SourceSans3-Medium.ttf",
      "fonts/SourceSans3-Regular.ttf", "fonts/SourceSans3-SemiBold.ttf"],
    "waystation-creations": ["LICENSE", "PROVENANCE.md", "agents.js", "cached-icons.js", "creation-cli.js", "linked-projects.js",
      "menus.js", "observation-cli.js", "observation-sidebar.js", "observations.js", "project-icon.js", "sidebar.js", "spaces.js",
      "wick-cli.js", "wick-sidebar.js", "icons/cube.svg", "icons/binoculars.svg", "icons/compass-star.svg",
      "icons/wick-dashboard.svg"],
    "wick-dashboard": [],
  };
  for (const [mod, assets] of Object.entries(mods)) {
    const root = join(source, "herdr/mods", mod);
    write(join(root, "mod.json"), '{"place":"none"}\n');
    for (const file of ["main.js", ...assets]) write(join(root, file), `fixture: ${file}\n`);
  }
  if (validShape) {
    const block = (id, part, size) => ({ id, type: "block", size,
      content: { mod: "waystation-creations", props: { part } } });
    write(join(source, "herdr/layouts/waystation.json"), JSON.stringify({
      id: "root", type: "row", children: [{ id: "sidebar-lists", type: "column", children: [
        { id: "sidebar-upper", type: "column", size: { weight: 1 }, children: [
          block("spaces", "spaces", { weight: 1 }),
          { id: "agents", type: "block", size: { weight: 1 }, content: { mod: "waystation-activity" } },
          block("observations", "observation-sidebar", { px: 168 }),
        ] },
        block("wick", "wick-sidebar", { px: 32 }),
      ] }],
    }));
  }
  mkdirSync(directory);
  const archive = join(directory, archiveName);
  const result = spawnSync("/usr/bin/tar", ["-czf", archive, "-C", source, "app", "herdr"], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const checksum = join(directory, checksumName);
  write(checksum, `${digest}  ${archiveName}\n`);
  return { archive, checksum };
}

// No real gh, credentials, or host-management binaries are on the child's PATH.
const fakeGh = String.raw`import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const { tag, repo, archiveName, checksumName, original, substitute, remote, log } =
  JSON.parse(readFileSync(process.env.RELEASE_FIXTURE, "utf8"));
const args = process.argv.slice(2);
const [group, command] = args;
const root = "repos/" + repo + "/releases";
const assets = [[501, archiveName, "archive"], [502, checksumName, "checksum"]].map(([id, name, key]) => ({
  id, name, state: "uploaded", size: readFileSync(original[key]).length,
}));
const state = () => existsSync(remote) ? JSON.parse(readFileSync(remote, "utf8")) : null;
const save = (release) => writeFileSync(remote, JSON.stringify(release));
const send = (value) => process.stdout.write(JSON.stringify(value));
const has = (option, value) => args.includes(option) && args[args.indexOf(option) + 1] === value;
const note = (action) => appendFileSync(log, action + "\n");

if (group === "api" && args.includes(root)) {
  note("list");
  assert.ok(args.includes("--paginate") && args.includes("--slurp"), args.join(" "));
  assert.ok(!args.includes("--method") || has("--method", "GET"), args.join(" "));
  send([[{ id: 10, tag_name: "v1.0.0", draft: false, assets: [] }], state() ? [state()] : []]);
} else if (group === "release" && command === "create") {
  note("create draft");
  assert.equal(args[2], tag);
  assert.ok(args.includes("--draft") && args.includes("--verify-tag") && has("--repo", repo), args.join(" "));
  for (const key of ["archive", "checksum"]) {
    const path = args.find((arg) => basename(arg) === basename(original[key]));
    assert.ok(path, "missing upload: " + key);
    assert.deepEqual(readFileSync(path), readFileSync(original[key]));
  }
  assert.equal(state(), null);
  save({ id: 30, tag_name: tag, draft: true, assets });
  process.stdout.write("https://github.invalid/fixture-release\n");
} else if (group === "api" && assets.some(({ id }) => args.includes(root + "/assets/" + id))) {
  const { id } = assets.find(({ id }) => args.includes(root + "/assets/" + id));
  const key = id === 501 ? "archive" : "checksum";
  note("download " + key);
  assert.ok(args.some((arg) => /^Accept:\s*application\/octet-stream$/i.test(arg)), args.join(" "));
  assert.equal(state()?.draft, true);
  process.stdout.write(readFileSync(substitute?.[key] ?? original[key]));
} else if (group === "api" && args.includes(root + "/30") && has("--method", "PATCH")) {
  note("promote");
  assert.ok(has("-F", "draft=false") || has("--field", "draft=false"), args.join(" "));
  assert.equal(state()?.draft, true);
  const release = { ...state(), draft: false };
  save(release);
  send(release);
} else {
  note("unexpected gh command");
  assert.fail(args.join(" "));
}
`;

function fixture(t, { existing, substitute, packageVersion = version, validShape = true } = {}) {
  const directory = mkdtempSync("/tmp/opencode/ws-release-publish-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  const tmp = join(directory, "tmp");
  const marker = join(directory, "unexpected-rollout");
  const log = join(directory, "gh.log");
  const remote = join(directory, "remote.json");
  const config = join(directory, "fixture.json");
  const original = writeArtifact(join(directory, "inputs"), join(directory, "source"), {
    packageVersion, validShape, marker,
  });
  // The replacement pair has the same name and version, passes artifact validation,
  // and has a matching checksum, but its bytes are not what the publisher uploaded.
  let replacement;
  if (substitute === "pair") {
    replacement = writeArtifact(join(directory, "replacement"), join(directory, "other-source"), {
      packageVersion, marker, variant: "replacement",
    });
  } else if (substitute === "checksum") {
    replacement = { checksum: join(directory, "replacement", checksumName) };
    write(replacement.checksum, `${"0".repeat(64)}  ${archiveName}\n`);
  }
  if (existing !== undefined) write(remote, JSON.stringify({ id: 30, tag_name: tag, draft: existing, assets: [] }));
  write(config, JSON.stringify({ tag, repo, archiveName, checksumName, log, remote, original, substitute: replacement }));
  write(join(bin, "gh.mjs"), `#!${process.execPath}\n${fakeGh}`, 0o700);
  symlinkSync("gh.mjs", join(bin, "gh"));
  for (const command of ["tar", "gzip", "python3"]) symlinkSync(`/usr/bin/${command}`, join(bin, command));
  for (const command of ["curl", "herdr", "opencode", "rsync", "scp", "ssh", "systemctl", "waystation", "wget"]) {
    write(join(bin, command), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, ${
      JSON.stringify(command)
    }); process.exit(99);\n`, 0o700);
  }
  mkdirSync(home);
  mkdirSync(tmp);
  const run = () => {
    const result = spawnSync(process.execPath, [
      publish, "--tag", tag, "--archive", original.archive, "--checksum", original.checksum, "--repo", repo,
    ], {
      cwd: directory, env: { HOME: home, TMPDIR: tmp, PATH: bin, RELEASE_FIXTURE: config },
      encoding: "utf8", timeout: 15000, killSignal: "SIGKILL",
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.ok(!existsSync(marker), "publication must not run a deployment command or start the app");
    assert.deepEqual(readdirSync(home), [], "publication must not change installed host state");
    return {
      ...result,
      calls: existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [],
      release: existsSync(remote) ? JSON.parse(readFileSync(remote, "utf8")) : null,
    };
  };
  return { run };
}

function expectDraftDownloads(calls, expectedTail) {
  assert.deepEqual(calls.slice(0, 3), ["list", "create draft", "list"]);
  assert.deepEqual(calls.slice(3, 5).sort(), ["download archive", "download checksum"]);
  assert.deepEqual(calls.slice(5), expectedTail);
}

test("publishes a verified draft only after downloading both uploaded assets, without rolling out", (t) => {
  const result = fixture(t).run();
  assert.equal(result.status, 0, result.stderr);
  expectDraftDownloads(result.calls, ["promote"]);
  assert.equal(result.release?.draft, false);
});

for (const draft of [true, false]) {
  test(`refuses a pre-existing ${draft ? "draft" : "published"} release without mutation`, (t) => {
    const result = fixture(t, { existing: draft }).run();
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, ["list"]);
    assert.deepEqual(result.release, { id: 30, tag_name: tag, draft, assets: [] });
  });
}

for (const substitute of ["checksum", "pair"]) {
  const failure = substitute === "pair" ? "a different, internally consistent asset pair" : "a corrupted checksum";
  test(`leaves the draft unpromoted after downloading ${failure}`, (t) => {
    const result = fixture(t, { substitute }).run();
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls.slice(0, 3), ["list", "create draft", "list"]);
    assert.ok(result.calls.slice(3).includes(`download ${substitute === "pair" ? "archive" : "checksum"}`));
    assert.ok(result.calls.slice(3).every((call) => call === "download archive" || call === "download checksum"));
    assert.equal(result.release?.draft, true);
  });
}

for (const [scenario, options] of [
  ["the package version does not match its tag", { packageVersion: "2.3.5" }],
  ["the artifact is incomplete even though its checksum matches", { validShape: false }],
]) {
  test(`does not create a release when ${scenario}`, (t) => {
    const result = fixture(t, options).run();
    assert.notEqual(result.status, 0);
    assert.ok(result.calls.every((call) => call === "list"), result.calls.join(", "));
    assert.equal(result.release, null);
  });
}
