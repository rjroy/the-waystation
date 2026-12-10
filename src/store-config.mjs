import { isAbsolute } from "node:path";

// The host process environment is fixed when an OpenCode service starts, so a
// launcher or shell export cannot reach the plugin. The store path therefore
// arrives through the plugin's options in OpenCode configuration. The
// WAYSTATION_STORE environment variable remains the fallback for CLI commands and
// shell-launched hosts.
let override;

export function setStoreOverride(value) {
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error("The waystation store option must be an absolute path");
  }
  override = value;
}

export function resolveStore(value = process.env.WAYSTATION_STORE) {
  return override === undefined ? value : override;
}