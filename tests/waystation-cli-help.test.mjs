import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/waystation.mjs", import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync("/tmp/opencode/ws-cli-help-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH };
  for (const [name, folder] of [
    ["HOME", "home"], ["TMPDIR", "tmp"], ["XDG_CONFIG_HOME", "config"],
    ["XDG_CACHE_HOME", "cache"], ["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"],
    ["XDG_RUNTIME_DIR", "run"],
  ]) {
    env[name] = join(cwd, folder);
    mkdirSync(env[name], { mode: 0o700 });
  }
  function run(args, overrides = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env: { ...env, ...overrides }, encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, args.join(" "));
    return result;
  }
  return { cwd, run };
}

function helpOutput(result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", label);
  assert.ok(result.stdout.trim(), `${label} must print help to stdout`);
  return result.stdout;
}

function commandDetail(lines, command) {
  const start = lines.findIndex((line) => {
    const title = line.trim();
    return title === command || title.startsWith(`${command} `);
  });
  assert.notEqual(start, -1, `missing details for ${command}`);
  const indentation = lines[start].search(/\S/);
  const remainder = lines.slice(start + 1);
  const end = remainder.findIndex((line) => /\S/.test(line) && line.search(/\S/) <= indentation);
  return (end === -1 ? remainder : remainder.slice(0, end)).join(" ");
}

test("bare waystation and its top-level help aliases print identical help without configuration", (t) => {
  const { run } = fixture(t);
  const help = helpOutput(run([]), "waystation");
  for (const alias of ["--help", "-h", "help"]) {
    assert.equal(helpOutput(run([alias]), `waystation ${alias}`), help);
  }
});

test("waystation help has a purpose, a synopsis line for every operation, and command details", (t) => {
  const { run } = fixture(t);
  const help = helpOutput(run(["--help"]), "waystation --help");
  const lines = help.split("\n");
  const start = lines.findIndex((line) => /^\s*synopsis:?\s*$/i.test(line));
  assert.ok(start > 0, "missing SYNOPSIS after the purpose");
  assert.ok(lines.slice(0, start).some((line) => (line.match(/\b[\w-]+\b/g)?.length ?? 0) >= 4),
    "give a short purpose before the synopsis");

  const afterHeading = lines.slice(start + 1);
  const end = afterHeading.findIndex((line) => /^\s*(?:commands|description)(?: and options)?:?\s*$/i.test(line));
  assert.ok(end > 0, "missing detailed command section after the synopsis");
  const synopsis = afterHeading.slice(0, end).map((line) => line.trim());
  const invocations = [
    ["init"], ["register", "--name"], ["set-project-name"], ["rename-project", "--name"],
    ["refresh-repository"], ["setup"], ["doctor"], ["selection", "--core", "--terminal"],
    ["service wick latest"], ["service wick issue", "--id"],
    ["issue list", "--project", "--status", "--priority", "--all", "--json"],
    ["creation list"], ["creation identify", "--folder", "--machine", "--system-id"],
    ["creation remember", "--folder", "--machine", "--system-id"], ["creation resolve", "--folder"],
    ["observation projects"], ["observation overview"], ["observation list", "--project"],
    ["observation get", "--project", "--id"], ["observation create", "--project", "--text"],
    ["observation patch", "--project", "--id", "--revision", "--text", "--status"],
  ];
  for (const [command, ...flags] of invocations) {
    // Observation transport/format options may appear before its operation.
    const name = command.replace(/^observation /, "observation (?:\\[[^\\]]+\\] )*");
    const linesForCommand = synopsis.filter((line) => new RegExp(`^waystation ${name}(?:\\s|$)`).test(line));
    assert.ok(linesForCommand.length, `missing its own synopsis line: waystation ${command}`);
    assert.ok(linesForCommand.every((line) => !/\|\s*waystation\b/.test(line)), command);
    const forms = linesForCommand.join("\n");
    for (const flag of flags) assert.ok(forms.includes(flag), `missing ${flag} from the ${command} synopsis`);
  }

  const detailLines = afterHeading.slice(end + 1);
  const details = detailLines.join("\n");
  for (const token of [
    "WAYSTATION_STORE", "--expected-project", "--repository", "--service-url", "--service-project",
    "--format", "summary", "open", "in-progress", "closed", "P1", "P4",
  ]) {
    assert.ok(details.includes(token), `missing ${token} from command details`);
  }

  const selection = commandDetail(detailLines, "selection");
  assert.match(selection,
    /\b(?:requires?|needs?|must|set|provide|supply)\b[^.;]*\bWAYSTATION_PROJECT\b|\bWAYSTATION_PROJECT\b[^.;]*\b(?:required|mandatory|must)\b/i,
    "selection must document that its project pin is required");
  assert.match(selection, /\bWAYSTATION_SELECTION=1\b/, "selection must document server opt-in");

  const resolve = commandDetail(detailLines, "creation resolve");
  assert.match(resolve, /--folder/, "resolve must document its folder guard");
  assert.match(resolve, /\b(?:saved|remembered|recorded|stored)\b/i, "the folder guard matches the saved location");
  assert.match(resolve,
    /\b(?:sub[- ]?(?:director(?:y|ies)|folders?)|nested|(?:below|under|inside|within) .*?(?:checkout|root)|not (?:necessarily|just|only) .*?root)\b/i,
    "the saved location can be a subdirectory");
});

test("invalid arguments report a specific diagnostic before full help on stderr, even without configuration", async (t) => {
  const { run } = fixture(t);
  const help = helpOutput(run(["--help"]), "waystation --help");
  const cases = [
    [["unknown-command"], /unknown-command/, /unknown|unrecognized|invalid/i],
    [["register", "alpha"], /repository/i, /missing|required|expects/i],
    [["register", "alpha", ".", "--name"], /--name/, /missing|required|expects/i],
    [["register", "bad-slug", "."], /project (?:id|slug)|bad-slug/i, /invalid|alphanumeric|letters and digits/i],
    [["doctor", "--bogus"], /--bogus/, /unknown|unexpected|unrecognized|invalid/i],
    [["selection", "--core", "core1"], /--terminal/, /missing|required|expects/i],
    [["selection", "--core", "core/1", "--terminal", "terminal1"], /--core/, /invalid|value|native.id/i],
    [["service", "unknown-service"], /unknown-service/],
    [["service", "wick", "latest", "--project", "alpha", "--repository", "github.com/owner/repo"],
      /--project/, /--repository/, /conflict|exclusive|together|either|choose|one of|exactly one/i],
    [["service", "wick", "issue", "--project", "alpha"], /--id/, /missing|required|expects/i],
    [["issue", "list", "--status", "pending"], /--status/, /invalid|pending|expected/i],
    [["issue", "list", "--json", "--json"], /--json/, /duplicate|repeated|once/i],
    [["creation", "remember"], /--folder/, /missing|required|expects/i],
    [["creation", "identify", "--folder", "relative/path"], /--folder/, /absolute|invalid/i],
    [["observation", "get", "--project", "alpha"], /--id/, /missing|required|expects/i],
    [["observation", "create", "--project", "alpha", "--text"], /--text/, /missing|required|expects/i],
    [["observation", "--service-url", "https://example.invalid", "projects"],
      /--service-url/, /--service-project/],
    [["observation", "patch", "--project", "alpha", "--id", "alpha-001", "--revision", "a".repeat(64),
      "--status", "in-progress"], /--status/, /invalid|in-progress|open|closed/i],
  ];
  for (const [args, ...diagnostics] of cases) {
    await t.test(args.join(" "), () => {
      const { status, stdout, stderr } = run(args);
      assert.notEqual(status, 0, "invalid invocation succeeded");
      assert.equal(stdout, "");
      assert.ok(stderr.endsWith(help), `expected the full help after the diagnostic:\n${stderr}`);
      const diagnostic = stderr.slice(0, -help.length);
      assert.match(diagnostic, /\n$/, "help must start on its own line after the diagnostic");
      const firstLine = diagnostic.split("\n")[0];
      for (const pattern of diagnostics) assert.match(firstLine, pattern);
      assert.doesNotMatch(firstLine, /WAYSTATION_(?:URL|MODE|STORE|PROJECT)/,
        "configuration must not mask an argument error");
    });
  }
});

test("valid arguments that fail configuration or execution do not print usage help", (t) => {
  const { cwd, run } = fixture(t);
  const help = helpOutput(run(["--help"]), "waystation --help");
  const missingParent = join(cwd, "missing-store-parent");
  for (const [args, env, patterns] of [
    [["init"], {}, [/WAYSTATION_STORE/]],
    [["issue", "list", "--project", "alpha"], {}, [/WAYSTATION_URL/]],
    [["observation", "create", "--project", "alpha", "--text", "--json drops the final row"], {}, [/WAYSTATION_URL/]],
    [["register", "alpha", ".", "--name", "--json"], {}, [/WAYSTATION_STORE/]],
    [["set-project-name", "alpha", "--json"], {}, [/WAYSTATION_STORE/]],
    [["rename-project", "alpha", "beta", "--name", "--json"], {}, [/WAYSTATION_STORE/]],
    [["init"], { WAYSTATION_MODE: "local", WAYSTATION_STORE: join(missingParent, "data") },
      [/missing-store-parent/, /ENOENT|does not exist|no such file/i]],
  ]) {
    const label = args.join(" ");
    const { status, stdout, stderr } = run(args, env);
    assert.notEqual(status, 0, label);
    assert.equal(stdout, "", label);
    for (const pattern of patterns) assert.match(stderr, pattern, label);
    assert.ok(!stderr.includes(help), `${label}: runtime errors must not print help`);
    assert.doesNotMatch(stderr, /^\s*synopsis:?\s*$/im, label);
  }
});
