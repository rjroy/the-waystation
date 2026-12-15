import { createHash } from "crypto";
import { layoutOptions, shared, window } from "herdr";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function localServicePreference() {
  const raw = shared("waystation.local-service.v1");
  if (raw == null) return {};
  if (typeof raw !== "string" || raw.length > 512) return null;
  try {
    const [url, revision] = JSON.parse(raw);
    if (typeof url === "string" && (revision === null || typeof revision === "string") &&
        JSON.stringify([url, revision]) === raw) {
      return { url, revision };
    }
  } catch {}
  return null;
}

// This mod only reads the Creations wire format; it never imports the
// publisher or the discovery code from another mod's directory.
export function cachedSpaceIcons(root, allSpaces, findNode) {
  const platform = window()?.platform;
  if ((platform !== "linux" && platform !== "windows") ||
      ["color", "letter"].includes(layoutOptions().space_marks)) return () => null;
  const content = findNode(root, "spaces")?.content;
  if (content?.mod !== "waystation-creations" || content.props?.part !== "spaces") return () => null;
  const service = content.props.waystationService;
  if (!service || !Array.isArray(service.args) ||
      (service.project !== undefined && typeof service.project !== "string")) return () => null;
  const preference = localServicePreference();
  if (!preference) return () => null;
  const scope = hash([
    shared("layout") ?? "waystation", service.command, service.args, preference.url ?? service.url, service.project ?? null,
    ...(preference.revision ? [preference.revision] : []),
  ]);
  const snapshot = shared("waystation.project-icons.v1");
  if (snapshot?.[0] !== scope || !Array.isArray(snapshot[2])) return () => null;
  const icons = new Map(snapshot[2].filter(entry => Array.isArray(entry) && entry.length === 2));
  const live = new Map();
  for (const { id, machine = null, folder } of allSpaces) {
    const identity = JSON.stringify([machine, id]);
    // Do not select arbitrarily if the current native model is ambiguous.
    live.set(identity, live.has(identity) || typeof folder !== "string" ? null : folder);
  }
  return (id, machine) => {
    const folder = live.get(JSON.stringify([machine, id]));
    if (!folder) return null;
    const digest = icons.get(hash([machine, id, folder]));
    return typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)
      ? `data/waystation-project-icons/v1-${digest}.svg` : null;
  };
}
