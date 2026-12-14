import { createHash } from "crypto";
import { layoutOptions, setShared, shared } from "herdr";

// Activity consumes the same wire format from a separate mod runtime. Keep
// arbitrary file paths and service arguments out of the persisted snapshot.
const CACHE = "waystation.project-icons.v1";
const DIGEST = /^[a-f0-9]{64}$/;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const iconScope = service => service && hash([
  shared("layout") ?? "waystation", service.command, service.args, service.url, service.project ?? null,
  ...(service.revision ? [service.revision] : []),
]);
export const spaceIconKey = space => hash([space.machine ?? null, space.id, space.folder]);
export const projectIconAsset = digest => `data/waystation-project-icons/v1-${digest}.svg`;
export const projectIconDigest = path => /^data\/waystation-project-icons\/v1-([a-f0-9]{64})\.svg$/.exec(path)?.[1];

export function writeCachedIcons(scope, projects, spaces, previousScope = scope) {
  const projectEntries = sorted(projects);
  const spaceEntries = sorted(spaces);
  // Arrays keep a deterministic order even through Herdr's JSON store.
  const snapshot = projectEntries.length || spaceEntries.length
    ? [scope, projectEntries, spaceEntries] : null;
  const before = shared(CACHE);
  const changed = snapshot ? JSON.stringify(snapshot) !== JSON.stringify(before)
    : before?.[0] === scope || before?.[0] === previousScope;
  if (changed) setShared(CACHE, snapshot);
}

const sorted = map => [...map.keys()].sort().flatMap(key => {
  const digest = map.get(key);
  return digest ? [[key, digest]] : [];
});

export function cachedProjectIcons(service) {
  if (!service || ["color", "letter"].includes(layoutOptions().space_marks)) return () => null;
  const snapshot = shared(CACHE);
  if (snapshot?.[0] !== iconScope(service) || !Array.isArray(snapshot[1])) return () => null;
  const projects = new Map(snapshot[1].filter(entry => Array.isArray(entry) && entry.length === 2));
  return project => {
    const digest = projects.get(project);
    return typeof digest === "string" && DIGEST.test(digest) ? projectIconAsset(digest) : null;
  };
}
