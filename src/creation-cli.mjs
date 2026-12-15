import { readOperation, readOptions, readPositionals, UsageError } from "./cli-args.mjs";
import { creationOperations, creationRequest, pathKind } from "./creation-client.mjs";
import { identifier, projectSlug } from "./service-client.mjs";

const folderOption = [pathKind, "an absolute folder path"];
const nativeId = [identifier, "1 to 128 ASCII letters, digits, underscores or hyphens"];

function parseCreationArgs(operation, args) {
  if (operation === "resolve") {
    const [[project, systemId], flags] = readPositionals(args, ["project slug", "system ID"]);
    if (!projectSlug(project)) {
      throw new UsageError("Invalid project slug; use lowercase ASCII letters and digits, excluding global");
    }
    if (!identifier(systemId)) throw new UsageError(`Invalid system ID; expected ${nativeId[1]}`);
    const options = readOptions(flags, { "--folder": folderOption });
    const folder = options.get("--folder");
    return folder === undefined ? { project, systemId } : { project, systemId, folder };
  }
  if (operation === "list") {
    readOptions(args, {});
    return {};
  }

  const options = readOptions(args, {
    "--folder": folderOption,
    "--machine": nativeId,
    "--system-id": nativeId,
  }, ["--folder"]);
  const folder = options.get("--folder");
  const machine = options.get("--machine");
  if (machine === undefined && pathKind(folder) !== (process.platform === "win32" ? "windows" : "posix")) {
    throw new UsageError("Invalid value for --folder; expected an absolute path on the local machine without --machine");
  }
  return { folder, machine, systemId: options.get("--system-id") };
}

export function runCreation(args) {
  const [operation, rest] = readOperation(args, "creation", creationOperations);
  return creationRequest(operation, parseCreationArgs(operation, rest));
}
