import assert from "node:assert/strict";
import {
  lstat, mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { browserSkip, pack, provisionBrowser, run, scratch, success } from "./fixtures/wick-daily/runtime.mjs";

const previousDay = "2026-12-15";
const nextDay = "2026-12-16";
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const illustration = `<img alt="A dot of ink" src="data:image/png;base64,${pixel}">`;
const restrictiveCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`;

function issue(title, { art = illustration, extra = "" } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  ${restrictiveCsp}
  <title>${title}</title>
  <style>body { color: #333; }</style>
</head>
<body>
  <main id="issue"><h1>${title}</h1><p>The press is quiet tonight.</p>${art}${extra}</main>
  <a href="#issue">Back to the issue</a>
</body>
</html>
`;
}

async function assertPublished(f, day, html) {
  const edition = join(f.editions, `${day}.html`);
  assert.ok((await lstat(edition)).isFile(), "the edition is a regular file");
  assert.equal(await readlink(f.latest), `editions/${day}.html`);
  assert.deepEqual(await readFile(edition), Buffer.from(html));
  assert.deepEqual(await readFile(f.latest), Buffer.from(html));
}

async function assertRetained(f) {
  await assertPublished(f, previousDay, f.previous);
  assert.deepEqual(await readdir(f.editions), [`${previousDay}.html`]);
}

test("packed publisher with sandboxed Chromium", { skip: browserSkip }, async (t) => {
  const runtime = await scratch(t);
  const { node } = await provisionBrowser(runtime.home);
  const wick = join(await pack(runtime), "wick-daily");
  const publisher = pathToFileURL(join(wick, "publish.mjs")).href;
  const { archive } = await import(pathToFileURL(join(wick, "editor.mjs")));

  async function fixture(subtest) {
    const f = await scratch(subtest);
    const library = join(f.root, "library");
    const workspace = join(f.root, "workspace");
    const editions = join(library, "editions");
    await mkdir(library, { mode: 0o700 });
    await mkdir(editions, { mode: 0o700 });
    await mkdir(workspace, { mode: 0o700 });
    const candidate = join(workspace, "edition.html");
    function invoke(day) {
      const script = `
        import { publish } from ${JSON.stringify(publisher)};
        try { await publish(JSON.parse(process.argv[1])); }
        catch (error) { console.error(error.message); process.exitCode = 1; }
      `;
      return run({ ...f, env: { ...f.env, HOME: runtime.home } }, node, [
        "--input-type=module", "-e", script, JSON.stringify({ candidate, library, day }),
      ], { timeout: 75_000 });
    }
    return {
      ...f, library, editions, latest: join(library, "latest.html"), candidate,
      async submit(day, html) {
        await writeFile(candidate, html);
        success(invoke(day));
      },
      reject(day, reason) {
        const result = invoke(day);
        assert.equal(result.status, 1, result.output);
        if (reason) assert.match(result.output, reason);
        assert.doesNotMatch(result.output, /Cannot (?:load the installed Playwright|start sandboxed Chromium)|Chromium could not render/);
      },
    };
  }

  async function withPrevious(subtest) {
    const f = await fixture(subtest);
    const previous = issue("First Edition");
    await f.submit(previousDay, previous);
    return { ...f, previous };
  }

  await t.test("publishes the first edition into an empty archive, then advances latest", async (subtest) => {
    const f = await fixture(subtest);
    assert.deepEqual(archive(f.library, previousDay), { archiveDir: f.editions, archiveFiles: [], latest: null });
    const first = issue("First Edition");
    await f.submit(previousDay, first);
    await assertRetained({ ...f, previous: first });
    const firstPath = join(f.editions, `${previousDay}.html`);
    assert.deepEqual(archive(f.library, nextDay), { archiveDir: f.editions, archiveFiles: [firstPath], latest: firstPath });

    const next = issue("Second Edition");
    await f.submit(nextDay, next);
    await assertPublished(f, nextDay, next);
    assert.equal(await readFile(firstPath, "utf8"), first);
    assert.deepEqual((await readdir(f.editions)).sort(), [`${previousDay}.html`, `${nextDay}.html`]);
  });

  await t.test("refuses to overwrite an existing edition or rewind latest", async (subtest) => {
    const f = await withPrevious(subtest);
    const next = issue("Second Edition");
    await f.submit(nextDay, next);
    await writeFile(f.candidate, issue("Replacement Edition"));
    f.reject(nextDay, /edition date|already exists/i);
    await assertPublished(f, nextDay, next);
    f.reject(previousDay, /edition date|already exists/i);
    await assertPublished(f, nextDay, next);
    assert.equal(await readFile(join(f.editions, `${previousDay}.html`), "utf8"), f.previous);
  });

  await t.test("refuses to publish an older missing date", async (subtest) => {
    const f = await fixture(subtest);
    const next = issue("Newer Edition");
    await f.submit(nextDay, next);
    await writeFile(f.candidate, issue("Older Edition"));
    f.reject(previousDay, /edition date.*latest/i);
    await assertPublished(f, nextDay, next);
    assert.deepEqual(await readdir(f.editions), [`${nextDay}.html`]);
  });

  await t.test("retains latest when the candidate is missing", async (subtest) => {
    const f = await withPrevious(subtest);
    await unlink(f.candidate);
    f.reject(nextDay, /candidate.*ENOENT/i);
    await assertRetained(f);
  });

  for (const [name, html] of [
    ["a truncated document", issue("Draft").split("</main>")[0]],
    ["a script", issue("Active", { extra: "<script>void 0</script>" })],
    ["an event handler", issue("Active", { extra: '<p onclick="void 0">Caption</p>' })],
    ["a closed shadow root", issue("Shadow Root", { extra: '<div><template shadowrootmode="closed"><span>Caption</span></template></div>' })],
    ["a missing CSP", issue("Missing Policy").replace(restrictiveCsp, "")],
    ["a permissive CSP", issue("Permissive Policy").replace("img-src data:", "img-src data: https:")],
    ["a late CSP", issue("Late Policy").replace(restrictiveCsp, "").replace("</head>", `  ${restrictiveCsp}\n</head>`)],
    ["a remote image", issue("Network Image", { extra: '<img alt="Remote" src="https://example.invalid/art.png">' })],
    ["a remote CSS asset", issue("Network CSS").replace("color: #333;", 'background-image: url("https://example.invalid/art.png");')],
    ["a workspace image", issue("Workspace Image", { extra: '<img alt="Local" src="art.png">' })],
    ["a document without embedded art", issue("No Illustration", { art: "" })],
  ]) {
    await t.test(`rejects ${name} without losing the candidate or latest`, async (subtest) => {
      const f = await withPrevious(subtest);
      await writeFile(f.candidate, html);
      f.reject(nextDay);
      await assertRetained(f);
      assert.equal(await readFile(f.candidate, "utf8"), html);
    });
  }

  await t.test("refuses a candidate symlink to a file outside the workspace", async (subtest) => {
    const f = await withPrevious(subtest);
    const outside = join(f.root, "other.html");
    await writeFile(outside, issue("Outside the Workspace"));
    await unlink(f.candidate);
    await symlink(outside, f.candidate);
    f.reject(nextDay, /candidate.*without following symlinks/i);
    await assertRetained(f);
  });

  await t.test("refuses an editions directory symlink outside the library", async (subtest) => {
    const f = await withPrevious(subtest);
    await rename(f.editions, join(f.root, "other-editions"));
    await symlink("../other-editions", f.editions);
    await writeFile(f.candidate, issue("Second Edition"));
    f.reject(nextDay, /editions.*not a symlink/i);
    assert.equal(await readlink(f.editions), "../other-editions");
    await assertRetained(f);
  });

  await t.test("refuses a latest link outside the archive", async (subtest) => {
    const f = await withPrevious(subtest);
    const outside = join(f.root, "other.html");
    const outsideHtml = issue("Outside the Library");
    await writeFile(outside, outsideHtml);
    await unlink(f.latest);
    await symlink("../other.html", f.latest);
    await writeFile(f.candidate, issue("Second Edition"));
    f.reject(nextDay, /latest.*dated file within editions/i);
    assert.equal(await readlink(f.latest), "../other.html");
    assert.equal(await readFile(outside, "utf8"), outsideHtml);
    assert.deepEqual(await readdir(f.editions), [`${previousDay}.html`]);
    assert.equal(await readFile(join(f.editions, `${previousDay}.html`), "utf8"), f.previous);
  });
});
