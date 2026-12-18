import { constants } from 'node:fs';
import {
  link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, unlink, writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { archive, isDay } from './archive.mjs';

const maxBytes = 64 * 1024 * 1024;
const previewUrl = 'https://wick.invalid/edition.html';
const editionPolicy = {
  'default-src': "'none'",
  'img-src': 'data:',
  'style-src': "'unsafe-inline'",
  'base-uri': "'none'",
  'form-action': "'none'",
};
const previewPolicy = [
  ...Object.entries(editionPolicy).map(([name, value]) => `${name} ${value}`),
  'sandbox',
].join('; ');

function ioError(action, error) {
  const code = /^[A-Z][A-Z0-9]+$/.test(error?.code ?? '') ? ` (${error.code})` : '';
  return new Error(`${action}${code}.`);
}

async function requireDirectParent(path, label) {
  const parent = dirname(path);
  if (await realpath(parent) !== parent) {
    throw new Error(`${label} must not be reached through a directory symlink.`);
  }
}

async function readCandidate(candidate) {
  const path = resolve(candidate);
  let file;
  try {
    await requireDirectParent(path, 'The candidate');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('The candidate must be a regular file without other hard links.');
    }
    if (stat.size > maxBytes) throw new Error('The candidate exceeds 64 MiB.');
    const bytes = await file.readFile();
    if (bytes.length > maxBytes) throw new Error('The candidate exceeds 64 MiB.');
    return bytes;
  } catch (error) {
    if (!error.code) throw error;
    throw ioError('Cannot read the candidate as a regular file without following symlinks', error);
  } finally {
    await file?.close();
  }
}

// Runs in Chromium. Return fixed messages so logs never contain private edition content.
async function inspectEdition(policy) {
  const tags = new Set(`
    html head title meta style body main header footer article section nav aside address div span
    h1 h2 h3 h4 h5 h6 hgroup p br wbr hr pre blockquote q cite code samp kbd var dfn abbr
    em strong b i u s small mark sub sup time data bdi bdo ruby rp rt ins del
    a img figure figcaption ol ul li dl dt dd table caption colgroup col thead tbody tfoot tr th td
    details summary
  `.trim().split(/\s+/));
  const globalAttrs = new Set('id class lang dir title role style hidden inert tabindex translate'.split(' '));
  const tagAttrs = new Map(Object.entries({
    meta: 'charset name content http-equiv',
    style: 'media type',
    a: 'href',
    img: 'src alt width height decoding loading',
    ol: 'start reversed type',
    li: 'value',
    col: 'span',
    colgroup: 'span',
    th: 'abbr colspan rowspan scope headers',
    td: 'colspan rowspan headers',
    time: 'datetime',
    data: 'value',
    del: 'datetime',
    ins: 'datetime',
    details: 'open name',
  }).map(([tag, attrs]) => [tag, new Set(attrs.split(' '))]));

  function hasAssetCss(css) {
    // With escapes forbidden, URL-bearing functions and at-keywords have these literal
    // spellings in CSS. Only permit at-rules that cannot name an external resource.
    return /\\|(?:url|src|image|(?:-webkit-)?image-set)\(/i.test(css)
      || /@(?!media\b|supports\b|container\b|layer\b|keyframes\b|page\b|starting-style\b)/i.test(css);
  }

  function isEmbeddedRaster(src) {
    const match = /^data:image\/(png|jpeg|webp|gif);base64,([a-z0-9+/]+={0,2})$/i.exec(src ?? '');
    if (!match) return false;
    const prefix = atob(match[2].slice(0, 16));
    switch (match[1].toLowerCase()) {
      case 'png': return prefix.startsWith('\x89PNG\r\n\x1a\n');
      case 'jpeg': return prefix.startsWith('\xff\xd8\xff');
      case 'webp': return prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP';
      case 'gif': return prefix.startsWith('GIF87a') || prefix.startsWith('GIF89a');
      default: return false;
    }
  }

  function hasRestrictivePolicy(content) {
    const remaining = new Map(Object.entries(policy));
    for (const directive of (content ?? '').split(';')) {
      const [name, value, ...extra] = directive.split(/[\t\n\f\r ]+/).filter(Boolean);
      if (!name) continue;
      const key = name.toLowerCase();
      if (extra.length || !remaining.has(key) || remaining.get(key) !== value) return false;
      remaining.delete(key);
    }
    return remaining.size === 0;
  }

  if (document.characterSet !== 'UTF-8') return 'The edition must declare UTF-8 near the start.';
  if (document.compatMode !== 'CSS1Compat') return 'The edition must use the HTML doctype.';
  let foundPolicy = false;
  for (const element of document.querySelectorAll('*')) {
    const tag = element.localName;
    if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !tags.has(tag)) {
      return 'The edition contains a non-static or unsupported HTML element.';
    }
    if (!foundPolicy && (tag === 'body' || tag === 'style' || element.hasAttribute('style'))) {
      return 'Declare the Content Security Policy in the head before any CSS or body content.';
    }
    for (const { name, value } of element.attributes) {
      if (name.startsWith('on')) return 'Event handlers are not allowed in an edition.';
      if (!globalAttrs.has(name) && !tagAttrs.get(tag)?.has(name)
        && !name.startsWith('aria-') && !name.startsWith('data-')) {
        return 'The edition contains an unsupported HTML attribute.';
      }
      if (name === 'style' && hasAssetCss(value)) return 'Inline CSS cannot load assets or use escapes.';
    }
    if (tag === 'style' && hasAssetCss(element.textContent)) {
      return 'Edition CSS cannot load assets, use escapes, or use asset-related at-rules.';
    }
    if (tag === 'meta') {
      const charset = element.getAttribute('charset');
      const equiv = element.getAttribute('http-equiv');
      if (charset !== null && !/^utf-8$/i.test(charset)) return 'Only UTF-8 encoding is allowed.';
      if (equiv !== null) {
        if (!/^content-security-policy$/i.test(equiv)) {
          return 'Only Content-Security-Policy is allowed as a meta http-equiv.';
        }
        if (foundPolicy || element.parentElement !== document.head) {
          return 'Declare exactly one Content Security Policy directly in the head.';
        }
        if (!hasRestrictivePolicy(element.getAttribute('content'))) {
          return "Use this restrictive Content Security Policy: default-src 'none'; img-src data:; "
            + "style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'.";
        }
        foundPolicy = true;
      }
    }
    if (tag === 'a' && element.hasAttribute('href') && !element.getAttribute('href').startsWith('#')) {
      return 'Links must be fragments within the edition. Cite outside sources in text.';
    }
    if (tag === 'img') {
      try {
        if (!isEmbeddedRaster(element.getAttribute('src'))) throw new Error();
      } catch {
        return 'Images must be embedded base64 PNG, JPEG, WebP, or GIF files.';
      }
    }
  }

  const options = { checkOpacity: true, checkVisibilityCSS: true };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let readable = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!/[\p{L}\p{N}]/u.test(node.data) || !node.parentElement.checkVisibility(options)) continue;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      readable = true;
      break;
    }
  }
  if (!readable) return 'The edition has no readable body text.';

  const images = [...document.images];
  if (!images.length) return 'The edition has no embedded illustration.';
  for (const image of images) image.loading = 'eager';
  try {
    await Promise.all(images.map((image) => image.decode()));
  } catch {
    return 'An embedded illustration could not be decoded.';
  }
  if (!images.some((image) => image.naturalWidth && image.naturalHeight
    && image.checkVisibility(options) && image.getBoundingClientRect().width > 0
    && image.getBoundingClientRect().height > 0)) {
    return 'The edition has no visible embedded illustration.';
  }
  return null;
}

async function inspectPreview(browser, page) {
  const problem = await page.evaluate(inspectEdition, editionPolicy);
  if (problem) return problem;

  // Chromium consumes declarative shadow templates as it parses the original bytes.
  // Page JavaScript cannot see closed roots, but the DevTools DOM includes them.
  const session = await browser.newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    const nodes = [root];
    while (nodes.length) {
      const node = nodes.pop();
      if (node.shadowRoots?.some((shadow) => shadow.shadowRootType !== 'user-agent')) {
        return 'Shadow DOM is not allowed in an edition.';
      }
      for (const child of node.children ?? []) nodes.push(child);
    }
    return null;
  } finally {
    await session.detach();
  }
}

async function validateEdition(bytes) {
  let html;
  try {
    html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('The candidate is not valid UTF-8.');
  }
  if (!/^\s*<!doctype html\s*>/i.test(html) || !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)) {
    throw new Error('The candidate needs an HTML doctype and explicit closing body and html tags.');
  }

  const modulePath = join(homedir(), '.local/share/mise/installs/npm-playwright/1.64.1/node_modules/playwright/index.mjs');
  let chromium;
  try {
    ({ chromium } = await import(pathToFileURL(modulePath).href));
  } catch {
    throw new Error('Cannot load the installed Playwright 1.64.1 for offline validation.');
  }

  const tempRoot = tmpdir() === '/tmp' ? '/tmp/opencode' : tmpdir();
  const scratch = await mkdtemp(join(tempRoot, 'wick-preview-'));
  let browser;
  let deadline;
  let problem;
  try {
    const env = { PATH: '/usr/bin:/bin', HOME: scratch, TMPDIR: scratch };
    for (const key of ['CONFIG', 'CACHE', 'DATA', 'STATE', 'RUNTIME']) {
      const path = join(scratch, key.toLowerCase());
      await mkdir(path, { mode: 0o700 });
      env[`XDG_${key}_${key === 'RUNTIME' ? 'DIR' : 'HOME'}`] = path;
    }
    browser = await chromium.launchPersistentContext(join(scratch, 'profile'), {
      executablePath: '/usr/bin/chromium',
      artifactsDir: scratch,
      chromiumSandbox: true,
      headless: true,
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: 'block',
      args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'],
      env,
      timeout: 30_000,
    });
    // The candidate is served from memory, never from the workspace or over the network.
    let served = false;
    await browser.route('**/*', async (route) => {
      if (served || route.request().url() !== previewUrl || !route.request().isNavigationRequest()) {
        await route.abort();
        return;
      }
      served = true;
      await route.fulfill({
        body: bytes,
        contentType: 'text/html',
        headers: { 'content-security-policy': previewPolicy },
      });
    });
    const page = browser.pages()[0] ?? await browser.newPage();
    await page.goto(previewUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    problem = await Promise.race([
      inspectPreview(browser, page),
      new Promise((resolvePreview) => {
        deadline = setTimeout(() => resolvePreview('The edition did not finish rendering offline.'), 30_000);
      }),
    ]);
  } catch {
    throw new Error(browser
      ? 'Chromium could not render the offline edition preview.'
      : 'Cannot start sandboxed Chromium for offline validation.');
  } finally {
    clearTimeout(deadline);
    try {
      await browser?.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  if (problem) throw new Error(problem);
}

async function installEdition(bytes, library, day) {
  const relativeEdition = `editions/${day}.html`;
  const destination = join(library, relativeEdition);
  const latest = join(library, 'latest.html');
  let staging;
  let linked = false;
  let committed = false;
  try {
    archive(library, day);

    staging = await mkdtemp(join(library, '.publish-'));
    const stagedEdition = join(staging, 'edition.html');
    const stagedLatest = join(staging, 'latest.html');
    await writeFile(stagedEdition, bytes, { mode: 0o600, flag: 'wx' });
    await symlink(relativeEdition, stagedLatest);
    try {
      // A hard link makes the complete file visible without overwriting an existing edition.
      await link(stagedEdition, destination);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('An edition already exists for that date.');
      throw error;
    }
    linked = true;
    await rename(stagedLatest, latest);
    committed = true;
  } catch (error) {
    if (!error.code) throw error;
    throw ioError('Cannot install the edition in the library', error);
  } finally {
    try {
      if (linked && !committed) await unlink(destination);
    } finally {
      if (staging) {
        try {
          await rm(staging, { recursive: true, force: true });
        } catch {
          console.warn('Wick could not remove its private publication staging directory.');
        }
      }
    }
  }
}

// One writer per library: systemd serializes the service, and a manual import
// must run while the service is inactive and cannot start (timer paused).
export async function publish({ candidate, library, day }) {
  if (!isDay(day)) throw new Error('The edition day must be a valid YYYY-MM-DD date.');
  const bytes = await readCandidate(candidate);
  await validateEdition(bytes);
  await installEdition(bytes, resolve(library), day);
}
