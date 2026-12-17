import { request as httpsRequest } from "node:https";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { debuglog } from "node:util";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";
import { projectDashboardEdition, validDashboardInput, validDashboardResult } from "./dashboard-client.mjs";
import { matchesIssueList } from "./issue-list.mjs";
import { validMagazineInput, validateMagazineResult } from "./magazine-document.mjs";
import { uuidPattern, validKnowledgePath, validKnowledgeScope } from "./knowledge-transaction.mjs";
import { validProjectName } from "./project-records.mjs";
import { validWickModel } from "./wick-model.mjs";

const timeoutMs = 5000;
const maxResponseBytes = 1024 * 1024;
const unknownObservationWrite = () => Object.assign(
  new Error("Observation write outcome unknown; re-read before retrying"), { code: "write_outcome_unknown" });
const unknownCreationWrite = () => Object.assign(
  new Error("Creation write outcome unknown; re-read before retrying"), { code: "write_outcome_unknown" });
const unknownDashboardRefresh = () => Object.assign(
  new Error("Dashboard refresh outcome unknown; reconcile the request before retrying"), { code: "write_outcome_unknown" });
const unknownSettingsWrite = () => Object.assign(
  new Error("Settings save outcome unknown; re-read before retrying"), { code: "write_outcome_unknown" });

export function serviceEnvironment(options = {}, env = process.env) {
  if (options.serviceSocket !== undefined) {
    throw new Error("serviceSocket is not supported; use serviceUrl or WAYSTATION_URL");
  }
  const result = { ...env };
  if (options.serviceUrl !== undefined) result.WAYSTATION_URL = options.serviceUrl;
  if (options.project !== undefined) result.WAYSTATION_PROJECT = options.project;
  return result;
}

export function serviceConfigurationKey(env) {
  return JSON.stringify([env.WAYSTATION_MODE, env.WAYSTATION_SOCKET, env.WAYSTATION_URL, env.WAYSTATION_PROJECT]);
}

export function serviceMode(env = process.env) {
  const mode = env.WAYSTATION_MODE;
  const hasUrl = env.WAYSTATION_URL !== undefined;
  if (mode !== undefined && mode !== "local" && mode !== "service") {
    throw new Error("Invalid WAYSTATION_MODE; use local or service");
  }
  if (env.WAYSTATION_SOCKET !== undefined) {
    throw new Error("WAYSTATION_SOCKET is not supported; use WAYSTATION_URL");
  }
  if (mode === "local" && hasUrl) {
    throw new Error("WAYSTATION_MODE=local conflicts with service transport");
  }
  return mode === "service" || hasUrl;
}

export function requireLocalCommandConfig(command, env = process.env) {
  if (!serviceMode(env)) return;
  if (env.WAYSTATION_MODE === "service") {
    throw new Error(`${command} require local authority and are unavailable with WAYSTATION_MODE=service`);
  }
  // An HTTPS URL can coexist with an explicit store, but must not imply one.
  if (!env.WAYSTATION_STORE?.trim()) {
    throw new Error(`${command} require an explicit WAYSTATION_STORE when WAYSTATION_URL is set`);
  }
}

export function parseServiceOrigin(configuredUrl, name = "WAYSTATION_URL") {
  const originRequired = `${name} must be an HTTPS origin without credentials, path, query or fragment`;
  if (typeof configuredUrl !== "string" || !/^https:\/\/[^/?#\\\s@]+\/?$/i.test(configuredUrl)) {
    throw new Error(originRequired);
  }
  let url;
  try { url = new URL(configuredUrl); }
  catch { throw new Error(`${name} must be a valid HTTPS origin`); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error(originRequired);
  }
  return url;
}

function serviceConfig(env) {
  serviceMode(env);
  if (env.WAYSTATION_MODE === "local") {
    throw new Error("WAYSTATION_MODE=local is not supported for service clients; unset WAYSTATION_MODE or set it to service, and set WAYSTATION_URL to an HTTPS origin");
  }
  const configuredUrl = env.WAYSTATION_URL;
  const project = env.WAYSTATION_PROJECT;
  if (configuredUrl === undefined) throw new Error("WAYSTATION_URL is required");
  const url = parseServiceOrigin(configuredUrl);
  if (project !== undefined && !projectSlug(project)) {
    throw new Error("WAYSTATION_PROJECT must be a registered project slug");
  }
  return { url, project };
}

// The credential is kept only in the plugin closure. Same-account processes are
// not isolated by POSIX file permissions.
function trustedFilePath(path) {
  const uid = process.getuid();
  const trustedOwner = (stat) => stat.uid === 0 || stat.uid === uid;
  const parts = path.split("/").filter(Boolean);
  let current = "/";
  const directorySafe = (stat) => stat.isDirectory() && trustedOwner(stat) &&
    (!(stat.mode & 0o022) || !!(stat.mode & 0o1000));
  if (!directorySafe(lstatSync(current))) return false;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]);
    const stat = lstatSync(current);
    if (index < parts.length - 1) {
      if (!directorySafe(stat)) return false;
    } else if (!trustedOwner(stat) || !stat.isFile()) {
      return false;
    }
  }
  return parts.length > 0;
}

export function loadKnowledgeHost(file, env) {
  try {
    if (process.platform === "win32" || typeof process.getuid !== "function" ||
        process.getuid() !== process.geteuid() || typeof file !== "string" ||
        !isAbsolute(file) || resolve(file) !== file || file.includes("\0") || !trustedFilePath(file)) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let data;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || !(stat.mode & 0o400) ||
          (stat.mode & 0o7177) || stat.size > 4096) return null;
      const buffer = Buffer.alloc(4097);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size > 4096) return null;
      data = JSON.parse(buffer.subarray(0, size).toString("utf8"));
    } finally { closeSync(fd); }
    if (!exactKeys(data, ["hostId", "token", "serviceUrl"])) return null;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(data.hostId) || typeof data.hostId !== "string" ||
        typeof data.token !== "string" || !/^[A-Za-z0-9_-]{20,256}$/.test(data.token)) return null;
    const config = serviceConfig(env);
    if (data.serviceUrl !== config.url.origin) return null;
    return { hostId: data.hostId, token: data.token, origin: config.url.origin };
  } catch { return null; }
}

export function knowledgeHostCurrent(host, env) {
  try {
    const config = serviceConfig(env);
    return host.origin === config.url.origin;
  } catch { return false; }
}

export function requireServiceConfig(env = process.env) {
  serviceConfig(env);
}

const aliasMetadata = Symbol("Waystation project aliases");
export const canonicalProject = (response, id) => response?.[aliasMetadata]?.get(id) ?? id;
export function canonicalIssue(response, id) {
  const dash = typeof id === "string" ? id.indexOf("-") : -1;
  return dash < 0 ? id : canonicalProject(response, id.slice(0, dash)) + id.slice(dash);
}

function attachProjectAliases(body, header) {
  if (header === undefined) return body;
  const aliases = JSON.parse(header);
  if (!Array.isArray(aliases) || !aliases.every((pair) => Array.isArray(pair) && pair.length === 2 &&
      pair.every(projectSlug) && pair[0] !== pair[1])) throw new Error("Invalid service project aliases");
  const map = new Map(aliases);
  if (map.size !== aliases.length || aliases.some(([, id]) => map.has(id))) throw new Error("Invalid service project aliases");
  return Object.defineProperty(body, aliasMetadata, { value: map });
}

function postService({ url }, path, body, signal, observation = false, write = false, issue = false, host = null, workReferences) {
  const creation = path.startsWith("/v1/creation/");
  const dashboard = path.startsWith("/v1/wick/dashboard/");
  const magazine = path.startsWith("/v1/wick/magazine/");
  const settings = path.startsWith("/v1/settings/");
  const resource = issue ? "issue" : observation ? "observation" : creation ? "creation" :
    dashboard ? "Wick dashboard" : settings ? "settings" : path.startsWith("/v1/wick/") ? "Wick" : "work";
  return new Promise((resolveResponse, reject) => {
    let req;
    let timer;
    let settled = false;
    let receivedResponse = false;
    let connected = false;
    let attempted = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolveResponse(value);
    };
    const fail = (error, definitive = false) => {
      const tlsNotAuthenticated = !connected && !receivedResponse;
      settle(write && attempted && !definitive && !tlsNotAuthenticated
        ? host ? new Error("Knowledge write outcome unknown; re-read before retrying") :
          issue ? new Error("Issue write outcome unknown; re-read before retrying") :
            creation ? unknownCreationWrite() : dashboard ? unknownDashboardRefresh() :
              settings ? unknownSettingsWrite() : unknownObservationWrite()
        : host ? new Error("Knowledge service request failed") : error);
      req?.destroy();
    };
    try {
      if (signal?.aborted) throw new Error("Service request aborted");
      const options = { method: "POST", headers: { "content-type": "application/json" }, signal };
      if (path === "/v1/wick/latest") options.headers["Waystation-Wick-Fields"] = "latestIssueCreatedAt";
      if (path === "/v1/creation/remember") options.headers["Waystation-Creation-Fields"] = "projectName";
      if (workReferences) options.headers["Waystation-Work-References"] = JSON.stringify(workReferences);
      if (host) options.agent = false;
      const onResponse = (res) => {
        receivedResponse = true;
        const chunks = [];
        let size = 0;
        let ended = false;
        res.on("data", (chunk) => {
          if (settled) return;
          size += chunk.length;
          const limit = host && ["/v1/knowledge/host/proposal-get", "/v1/knowledge/host/proposal-edit",
            "/v1/knowledge/host/accept", "/v1/knowledge/host/reject"].includes(path)
            ? 32 * 1024 * 1024 : maxResponseBytes;
          if (size > limit) {
            fail(new Error("Service response too large"));
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on("error", fail);
        res.on("aborted", () => fail(new Error("Service response aborted")));
        res.on("close", () => {
          if (!ended) fail(new Error("Service response closed prematurely"));
        });
        res.on("end", () => {
          ended = true;
          if (settled) return;
            if (res.statusCode !== 200) {
              if (path === "/v1/work/issue" && res.statusCode === 404) {
                let response;
                try { response = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* generic failure below */ }
                if (exactKeys(response, ["error"]) && response.error === "issue_unavailable") {
                  fail(Object.assign(new Error("Issue is no longer in the work list"), { code: response.error }));
                  return;
                }
              }
              if (path === "/v1/issue/list" && [404, 409, 413].includes(res.statusCode)) {
                let response;
                try { response = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* generic failure below */ }
                const message = {
                  404: ["project_unregistered", "Project is not registered at the Waystation authority. Specify --project <slug>."],
                  409: ["repository_ambiguous", "Project detection is ambiguous at the Waystation authority. Specify --project <slug>."],
                  413: ["issue_row_too_large", "An issue row exceeds the service response limit."],
                }[res.statusCode];
                if (exactKeys(response, ["error"]) && response.error === message[0]) {
                  fail(new Error(message[1]));
                  return;
                }
              }
            if (res.statusCode === 413 &&
                (path === "/v1/observation/get" || path === "/v1/observation/patch")) {
               let response;
               try { response = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ambiguous reply */ }
               if (exactKeys(response, ["error"]) && response.error === "observation_detail_too_large") {
                 fail(Object.assign(new Error("Observation detail too large for service response"), {
                   code: response.error,
                 }), true);
                 return;
               }
             }
               if (write || host || observation || creation || dashboard || magazine || settings) {
              let response;
              try { response = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ambiguous reply */ }
              const known = host ? new Map([
                [400, ["invalid_request", "invalid_json"]], [401, ["unauthorized"]],
                [403, ["write_disabled", "write_forbidden", "reservation_unavailable"]], [404, ["project_unregistered", "project_unavailable", "proposal_unavailable"]],
                [409, ["revision_conflict", "repository_ambiguous", "knowledge_conflict", "worker_already_enrolled"]], [408, ["request_timeout"]],
                [413, ["body_too_large"]], [415, ["json_required"]], [503, ["service_busy"]],
              ]) : issue ? new Map([
                [400, ["invalid_request", "invalid_json"]], [403, ["write_disabled", "session_unassociated", "write_forbidden"]],
                [404, ["issue_unavailable", "project_unregistered"]],
                [409, ["claim_conflict", "revision_conflict", "transfer_conflict", "repository_ambiguous"]],
                [408, ["request_timeout"]], [413, ["body_too_large"]], [415, ["json_required"]],
               ]) : creation ? new Map([
                 [400, ["invalid_request", "invalid_json"]], [403, ["write_disabled"]],
                 [404, ["project_unregistered", "project_unavailable",
                   ...(path === "/v1/creation/resolve" ? ["checkout_unavailable"] : [])]],
                 [409, ["repository_ambiguous", "project_changed",
                   ...(path === "/v1/creation/resolve" ? ["checkout_ambiguous"] : [])]],
                  [408, ["request_timeout"]], [413, ["body_too_large", "creation_history_capacity"]],
                  [415, ["json_required"]],
                  ...(path === "/v1/creation/remember" ? [[503, ["service_busy"]]] : []),
                   ]) : magazine ? new Map([
                     [400, ["invalid_request"]], [404, ["edition_unavailable", "project_unregistered"]],
                   ]) : dashboard ? new Map([
                   [400, ["invalid_request", "invalid_json"]], [403, ["write_disabled"]],
                    [404, ["project_unregistered", "project_unavailable", "not_found",
                      ...(path === "/v1/wick/dashboard/edition" ? ["edition_unavailable"] : [])]],
                   [413, ["body_too_large"]], [415, ["json_required"]],
                 ]) : settings ? new Map([
                   [400, ["invalid_request", "invalid_json"]], [403, ["write_disabled"]],
                   [404, ["not_found"]], [408, ["request_timeout"]], [413, ["body_too_large"]],
                   [415, ["json_required"]], [503, ["service_busy"]],
                 ]) : new Map([
                 [400, ["invalid_request", "invalid_json"]], [403, ["write_disabled"]],
                 [404, ["observation_unavailable", "project_unregistered", "project_unavailable"]], [409, ["revision_conflict"]],
                 [408, ["request_timeout"]], [413, ["body_too_large"]], [415, ["json_required"]],
               ]);
              const rejected = exactKeys(response, ["error"]) &&
                known.get(res.statusCode)?.includes(response.error);
              if (host && rejected) {
                settle(new Error(`Knowledge service rejected request (HTTP ${res.statusCode}: ${response.error})`));
                return;
              }
               const conflict = observation && res.statusCode === 409 && (rejected || !write);
               const error = new Error(conflict ? "Revision conflict: observation has changed"
                 : `Service ${resource} request failed (HTTP ${res.statusCode}${rejected && (write || creation) ? `: ${response.error}` : ""})`);
                 if (rejected && (observation || creation || dashboard || magazine || settings)) error.code = response.error;
               fail(error, rejected);
               return;
             }
             fail(new Error(`Service ${resource} request failed (HTTP ${res.statusCode})`));
            return;
          }
          try {
            settle(null, attachProjectAliases(JSON.parse(Buffer.concat(chunks).toString("utf8")),
              res.headers["waystation-project-aliases"]));
          }
          catch { fail(new Error("Invalid service response")); }
        });
      };
      req = httpsRequest(new URL(path, url), { ...options, rejectUnauthorized: true }, onResponse);
      if (host) req.setHeader("authorization", `Waystation-Host ${host.hostId}.${host.token}`);
      req.on("socket", (connection) => {
        const markConnected = () => { connected = true; };
        // HTTPS cannot send the request until certificate authentication succeeds.
        // A reused socket has already emitted secureConnect for an earlier request.
        if (req.reusedSocket || connection.authorized) markConnected();
        else connection.once("secureConnect", markConnected);
      });
      req.on("error", (error) => fail(error));
      req.on("close", () => {
        if (!receivedResponse) fail(new Error("Service request closed before response"));
      });
      req.on("upgrade", (_res, upgradedSocket) => {
        fail(new Error("Unexpected service protocol upgrade"));
        upgradedSocket.destroy();
      });
      timer = setTimeout(() => fail(new Error("Service request timed out")), timeoutMs);
      attempted = true;
      req.end(JSON.stringify(body));
    } catch (error) {
      fail(error);
    }
  });
}

const uuid = (value) => typeof value === "string" && uuidPattern.test(value);
const boundedText = (value, limit) => typeof value === "string" &&
  Buffer.byteLength(value) <= limit && Buffer.from(value).toString("utf8") === value;
const hostChange = (input, operation, proposal = false) => {
  const fields = [...(proposal ? ["operation"] : []), "scope", "path",
    ...(operation === "add" ? [] : ["revision"]), ...(operation === "remove" ? [] : ["content"])];
  return exactKeys(input, fields) && validKnowledgeScope(input.scope) && validKnowledgePath(input.path) &&
    (operation === "add" || revision(input.revision)) &&
    (operation === "remove" || boundedText(input.content, 32 * 1024));
};
const positiveGeneration = (value) => Number.isSafeInteger(value) && value > 0;
const role = (value) => value === "curator" || value === "reviewer";

function validHostInput(operation, input) {
  if (["add", "patch", "remove"].includes(operation)) return hostChange(input, operation);
  if (operation === "import") return exactKeys(input, ["project", "data"]) && projectSlug(input.project) &&
    boundedText(input.data, 4 * 1024 * 1024) && !!input.data.trim();
  if (operation === "dispatch-bind") return exactKeys(input, ["reservation"]) &&
    typeof input.reservation === "string" && /^[A-Za-z0-9_-]{43}$/.test(input.reservation);
  if (operation === "dispatch-prepare" || operation === "dispatch-check") {
    return exactKeys(input, ["proposal", "role", "workerSession", ...(operation === "dispatch-check" ? ["generation", "revision"] : [])]) &&
      uuid(input.proposal) && role(input.role) && identifier(input.workerSession) &&
      (operation !== "dispatch-check" || (positiveGeneration(input.generation) && revision(input.revision)));
  }
  if (!["proposal-get", "proposal-edit", "accept", "reject"].includes(operation)) return false;
  const fields = ["proposal", ...(operation === "proposal-get" ? [] : ["generation", "revision"]),
    ...(operation === "proposal-edit" ? ["changes"] : []), ...(operation === "reject" ? ["reason"] : [])];
  if (!exactKeys(input, fields) || !uuid(input.proposal) ||
      (operation !== "proposal-get" && (!positiveGeneration(input.generation) || !revision(input.revision))) ||
      (operation === "reject" && (!boundedText(input.reason, 4096) || !input.reason.trim()))) return false;
  if (operation === "proposal-edit") {
    if (!Array.isArray(input.changes) || !input.changes.length || input.changes.length > 20 ||
        input.changes.some((change) => !change || !["add", "patch", "remove"].includes(change.operation) ||
          !hostChange(change, change.operation, true) || change.scope === "global")) return false;
    const paths = input.changes.map(({ path }) => path).sort();
    if (paths.some((path, index) => index > 0 && (path === paths[index - 1] || path.startsWith(`${paths[index - 1]}/`)))) return false;
  }
  return true;
}

function validHostResult(operation, input, result, project) {
  if (operation === "add" || operation === "patch") {
    return knowledgeItem(result) && result.scope === canonicalProject(result, input.scope) && result.path === input.path;
  }
  if (operation === "remove") return exactKeys(result, ["scope", "path", "removed", "revision"]) &&
    result.scope === canonicalProject(result, input.scope) && result.path === input.path && result.removed === true && result.revision === input.revision;
  if (operation === "import") return exactKeys(result, ["id", "status", "revision"]) &&
    uuid(result.id) && result.status === "pending" && revision(result.revision);
  if (operation === "dispatch-prepare") return exactKeys(result, ["reservation"]) &&
    typeof result.reservation === "string" && /^[A-Za-z0-9_-]{43}$/.test(result.reservation);
  if (operation === "dispatch-check") return exactKeys(result, ["current"]) && result.current === true;
  if (operation === "dispatch-bind") return exactKeys(result, ["proposal", "role", "session", "generation", "revision", "epoch"]) &&
    uuid(result.proposal) && role(result.role) && typeof result.session === "string" &&
    positiveGeneration(result.generation) && revision(result.revision) && uuid(result.epoch);
  return result && typeof result === "object" && !Array.isArray(result) &&
    ["waystation-proposal-v1", "projman-proposal-v1"].includes(result.format) &&
    result.id === input.proposal && result.project === canonicalProject(result, project) &&
    revision(result.revision) && ["pending", "accepted", "rejected"].includes(result.status) &&
    typeof result.original === "string" && typeof result.createdAt === "string" &&
    Number.isSafeInteger(result.generation) && result.generation >= 0 &&
    result.assignments && typeof result.assignments === "object" && !Array.isArray(result.assignments) &&
    Array.isArray(result.candidates) && Array.isArray(result.reviews);
}

export async function serviceKnowledgeHost(operation, input, env, session, repository, project, signal, host) {
  if (["http", "https", "net", "tls"].some((category) => debuglog(category).enabled)) {
    throw new Error("Protected request unavailable with transport debug enabled");
  }
  const config = serviceConfig(env);
  if (!validHostInput(operation, input) || !identifier(session) ||
      !projectSlug(project) || (config.project && config.project !== project) ||
      (!config.project && !isCanonicalGitHubRepository(repository)) || !knowledgeHostCurrent(host, env)) {
    throw new Error("Invalid knowledge patch input or scope");
  }
  const scope = config.project ? { project } : { repository, expectedProject: project };
  const read = operation === "proposal-get" || operation === "dispatch-check";
  const result = await postService(config, `/v1/knowledge/host/${operation}`, { caller: { session, scope }, input },
    signal, false, !read, false, host);
  if (!validHostResult(operation, input, result, project) || JSON.stringify(result).includes(host.token)) {
    throw new Error(read ? "Invalid knowledge service response" : "Knowledge write outcome unknown; re-read before retrying");
  }
  return result;
}

export async function serviceKnowledgePatch(input, env, session, repository, project, signal, host) {
  return serviceKnowledgeHost("patch", input, env, session, repository, project, signal, host);
}

const workRowFields = ["id", "name", "priority", "blocked"];
const workDetailFields = [...workRowFields, "status", "description", "notes"];

function projectWork({ project, inProgress, ready }, row) {
  return { project, inProgress: inProgress.map(row), ready: ready.map(row) };
}

export async function serviceWork(env = process.env, signal, repository, { expectedProject, references } = {}) {
  const config = serviceConfig(env);
  const { project } = config;
  if (!project && !repository) return { project: null, inProgress: [], ready: [] };
  if (!project && !isCanonicalGitHubRepository(repository)) throw new Error("Invalid GitHub repository identity");
  if (expectedProject !== undefined && (project || !projectSlug(expectedProject))) throw new Error("Invalid expected work project");
  const scope = project ? { project } : { repository, ...(expectedProject === undefined ? {} : { expectedProject }) };
  const result = await postService(config, "/v1/work", scope, signal, false, false, false, null, references);
  const row = (item) => hasKeys(item, workRowFields) &&
    typeof item.id === "string" && typeof item.name === "string" &&
    (item.priority === null || ["P1", "P2", "P3", "P4"].includes(item.priority)) &&
    typeof item.blocked === "boolean";
  if (!hasKeys(result, ["project", "ready", "inProgress"]) || (project ? result.project !== canonicalProject(result, project) : !(result.project === null ||
      (typeof result.project === "string" && /^[a-z0-9]+$/.test(result.project) && result.project !== "global"))) || !Array.isArray(result.ready) ||
      !Array.isArray(result.inProgress) || !result.ready.every(row) || !result.inProgress.every(row)) {
    throw new Error("Invalid service work response");
  }
  if (result.project === null && (result.ready.length || result.inProgress.length)) throw new Error("Invalid service work response");
  if (expectedProject !== undefined && result.project !== null && result.project !== canonicalProject(result, expectedProject)) {
    throw new Error("Invalid service work project");
  }
  const work = projectWork(result, (item) => projectFields(item, workRowFields));
  if (validProjectName(result.projectName)) work.projectName = result.projectName;
  if (result[aliasMetadata]) Object.defineProperty(work, aliasMetadata, { value: result[aliasMetadata] });
  return work;
}

export const identifier = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const hasKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  keys.every((key) => Object.hasOwn(value, key));
const exactKeys = (value, keys) => hasKeys(value, keys) && Object.keys(value).length === keys.length;
// Successful ordinary reads validate the fields they understand, then return
// only those fields. Keep exact key checks for protocol and authority envelopes.
const projectFields = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));

const issueArguments = {
  get: ["id"], find: ["query", "project"],
  create: ["type", "name", "project", "parent", "blocked_by", "priority", "status", "description", "notes"],
  patch: ["id", "revision", "changes"], claim: ["id"],
  release: ["id", "epoch", "generation"], takeover: ["id", "previousSession", "epoch", "generation"],
  "transfer-preview": ["id", "destination"], "transfer-confirm": ["id", "destination", "token"],
};
export const issueId = (value) => typeof value === "string" && /^[a-z0-9]+-[a-z0-9]+(?:\.[0-9]+)*$/.test(value);
export const projectSlug = (value) => typeof value === "string" && /^[a-z0-9]+$/.test(value) && value !== "global";
export const revision = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const priority = (value) => [null, "P1", "P2", "P3", "P4"].includes(value);
const status = (value) => ["observation", "open", "in-progress", "closed"].includes(value);
const parentId = (value) => value === null || issueId(value);
const nonempty = (value) => typeof value === "string" && !!value.trim();
const issueDetailFields = [
  "id", "project", "name", "status", "revision", "type", "parent", "blocked_by", "priority", "description", "notes", "ready",
];
const claimFields = ["session", "generation", "epoch"];
const claimGeneration = (value) => Number.isSafeInteger(value) && value >= 0;
const validClaim = (value) => value === null ||
  (hasKeys(value, claimFields) && nonempty(value.session) && positiveGeneration(value.generation) && nonempty(value.epoch));
const validOptionalClaim = (item) => (!Object.hasOwn(item, "claim") || validClaim(item.claim)) &&
  (!Object.hasOwn(item, "claim_generation") || claimGeneration(item.claim_generation));
function projectIssueWithClaim(item, fields) {
  const result = projectFields(item, fields);
  if (Object.hasOwn(item, "claim_generation")) result.claim_generation = item.claim_generation;
  if (Object.hasOwn(item, "claim")) {
    result.claim = item.claim === null ? null : projectFields(item.claim, claimFields);
  }
  return result;
}
const projectIssueDetail = (item) => projectIssueWithClaim(item, issueDetailFields);
const refreshWorkFields = [...workRowFields, "project", "status"];
const refreshWorkMetadata = Object.entries({
  type: nonempty,
  parent: parentId,
  blocked_by: (value) => Array.isArray(value) && value.every(issueId),
});
function projectRefreshWorkRow(item) {
  const row = projectIssueWithClaim(item, refreshWorkFields);
  for (const [field] of refreshWorkMetadata) {
    if (Object.hasOwn(item, field)) row[field] = item[field];
  }
  return row;
}
const fullIssue = (item) => item && typeof item === "object" && !Array.isArray(item) &&
  issueId(item.id) && nonempty(item.name) && nonempty(item.type) && status(item.status) &&
  priority(item.priority) && parentId(item.parent) && projectSlug(item.project) && revision(item.revision) &&
  Array.isArray(item.blocked_by) && item.blocked_by.every(issueId) &&
  typeof item.description === "string" && typeof item.notes === "string" && typeof item.ready === "boolean" &&
  claimGeneration(item.claim_generation) && validClaim(item.claim);
const knowledgeFields = ["scope", "path", "revision", "content", "createdAt", "editedAt", "reviewedAt", "reviewDigest"];
const knowledgeItem = (item) => item && typeof item === "object" && !Array.isArray(item) &&
  validKnowledgeScope(item.scope) && validKnowledgePath(item.path) && revision(item.revision) &&
  typeof item.content === "string" && typeof item.createdAt === "string" && typeof item.editedAt === "string" &&
  (item.reviewedAt === null || typeof item.reviewedAt === "string") &&
  (item.reviewDigest === null || revision(item.reviewDigest)) &&
  ((item.reviewedAt === null) === (item.reviewDigest === null));

export async function serviceKnowledgeGet(input, env, signal) {
  const config = serviceConfig(env);
  if (!exactKeys(input, ["scope", "path"]) || !validKnowledgeScope(input.scope) || !validKnowledgePath(input.path)) {
    throw new Error("Invalid knowledge address");
  }
  const result = await postService(config, "/v1/knowledge/get", { scope: input.scope, path: input.path }, signal);
  if (!knowledgeItem(result) || result.scope !== canonicalProject(result, input.scope) || result.path !== input.path) {
    throw new Error("Invalid service knowledge response");
  }
  return projectFields(result, knowledgeFields);
}

export async function serviceRefresh(input, env, repository, expectedProject, signal) {
  const config = serviceConfig(env);
  const fields = ["issueIds", "knowledgePaths", "issueRefs", "knowledgeRefs"];
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !fields.includes(key)) ||
      !projectSlug(expectedProject) || (config.project && config.project !== expectedProject) ||
      (!config.project && !isCanonicalGitHubRepository(repository))) throw new Error("Invalid refresh scope or input");
  const body = config.project ? { project: config.project } : { repository, expectedProject };
  let count = 0;
  for (const field of fields) {
    if (!Object.hasOwn(input, field)) continue;
    if (!Array.isArray(input[field])) throw new Error("Invalid refresh input");
    count += input[field].length;
    body[field] = input[field];
  }
  const canonicalSelector = (value) => {
    if (typeof value !== "string" || !/^[A-Za-z0-9]+$/.test(value)) throw new Error("Invalid refresh selector");
    return value.toLowerCase();
  };
  if (body.issueRefs) body.issueRefs = body.issueRefs.map((ref) => {
    if (!exactKeys(ref, ["project", "id"])) throw new Error("Invalid refresh input");
    return { project: canonicalSelector(ref.project), id: ref.id };
  });
  if (body.knowledgeRefs) body.knowledgeRefs = body.knowledgeRefs.map((ref) => {
    if (!exactKeys(ref, ["scope", "path"])) throw new Error("Invalid refresh input");
    return { scope: canonicalSelector(ref.scope), path: ref.path };
  });
  if (count > 20 || (body.issueIds ?? []).some((id) => !issueId(id)) ||
      (body.knowledgePaths ?? []).some((path) => !validKnowledgePath(path)) ||
      (body.issueRefs ?? []).some((ref) => !validKnowledgeScope(ref.project) || ref.project === "global" || !issueId(ref.id)) ||
      (body.knowledgeRefs ?? []).some((ref) =>
        !validKnowledgeScope(ref.scope) || !validKnowledgePath(ref.path))) throw new Error("Invalid refresh input");
  const result = await postService(config, "/v1/refresh", body, signal);
  const project = canonicalProject(result, expectedProject);
  const workRow = (item, expectedStatus) => item && typeof item === "object" && !Array.isArray(item) &&
    issueId(item.id) && item.project === project && nonempty(item.name) && item.status === expectedStatus &&
    priority(item.priority) && typeof item.blocked === "boolean" && validOptionalClaim(item) &&
    refreshWorkMetadata.every(([field, validate]) => !Object.hasOwn(item, field) || validate(item[field]));
  const work = result?.work;
  const missing = result?.missing;
  let valid = hasKeys(result, ["work", "issues", "knowledge", "missing"]) &&
    hasKeys(work, ["project", "ready", "inProgress"]) &&
    work.project === project && Array.isArray(work.ready) && Array.isArray(work.inProgress) &&
    work.ready.every((item) => workRow(item, "open") && !item.blocked) &&
    work.inProgress.every((item) => workRow(item, "in-progress")) &&
    Array.isArray(result.issues) && result.issues.every(fullIssue) &&
    Array.isArray(result.knowledge) && result.knowledge.every(knowledgeItem) &&
    hasKeys(missing, fields) && fields.every((field) => Array.isArray(missing[field]));
  if (valid) {
    const key = (scope, id) => JSON.stringify([scope, id]);
    const issueKey = (scope, id) => key(canonicalProject(result, scope), canonicalIssue(result, id));
    const knowledgeKey = (scope, path) => key(canonicalProject(result, scope), path);
    const issueExpected = [
      ...(body.issueIds ?? []).map((id) => issueKey(expectedProject, id)),
      ...(body.issueRefs ?? []).map(({ project, id }) => issueKey(project, id)),
    ];
    const knowledgeExpected = [
      ...(body.knowledgePaths ?? []).map((path) => knowledgeKey(expectedProject, path)),
      ...(body.knowledgeRefs ?? []).map(({ scope, path }) => knowledgeKey(scope, path)),
    ];
    const consume = (list, value) => {
      const index = list.indexOf(value);
      if (index < 0) return false;
      list.splice(index, 1);
      return true;
    };
    for (const field of fields) {
      const referenceKey = (value) => {
        if (field === "issueRefs") return hasKeys(value, ["project", "id"]) ? key(value.project, value.id) : null;
        if (field === "knowledgeRefs") return hasKeys(value, ["scope", "path"]) ? key(value.scope, value.path) : null;
        return typeof value === "string" ? JSON.stringify(value) : null;
      };
      const requested = (body[field] ?? []).map(referenceKey);
      if (!missing[field].every((value) => {
        const reference = referenceKey(value);
        return reference !== null && consume(requested, reference);
      })) { valid = false; break; }
    }
    if (valid) {
      valid = missing.issueIds.every((id) => consume(issueExpected, issueKey(expectedProject, id))) &&
        missing.issueRefs.every(({ project, id }) => consume(issueExpected, issueKey(project, id))) &&
        missing.knowledgePaths.every((path) => consume(knowledgeExpected, knowledgeKey(expectedProject, path))) &&
        missing.knowledgeRefs.every(({ scope, path }) => consume(knowledgeExpected, knowledgeKey(scope, path))) &&
        result.issues.every(({ project, id }) => consume(issueExpected, key(project, id))) &&
        result.knowledge.every(({ scope, path }) => consume(knowledgeExpected, key(scope, path))) &&
        issueExpected.length === 0 && knowledgeExpected.length === 0;
    }
  }
  if (!valid) throw new Error("Invalid service refresh response");
  return {
    work: projectWork(work, projectRefreshWorkRow),
    issues: result.issues.map(projectIssueDetail),
    knowledge: result.knowledge.map((item) => projectFields(item, knowledgeFields)),
    missing: {
      issueIds: missing.issueIds, knowledgePaths: missing.knowledgePaths,
      issueRefs: missing.issueRefs.map((ref) => projectFields(ref, ["project", "id"])),
      knowledgeRefs: missing.knowledgeRefs.map((ref) => projectFields(ref, ["scope", "path"])),
    },
  };
}

const issueSummaryFields = ["id", "name", "type", "status", "priority", "parent"];
const issueListFields = ["id", "name", "priority", "status"];

export async function serviceIssue(operation, input, env, session, repository, expectedProject, signal) {
  const config = serviceConfig(env);
  const fields = issueArguments[operation];
  if (!fields || !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !fields.includes(key))) throw new Error("Invalid issue operation input");
  if (!identifier(session)) throw new Error("Calling session identity unavailable");
  if (!projectSlug(expectedProject) || (config.project && config.project !== expectedProject) ||
      (!config.project && !isCanonicalGitHubRepository(repository))) throw new Error("Invalid issue scope");
  if (operation === "create" && input.project !== undefined &&
      (typeof input.project !== "string" || !projectSlug(input.project.toLowerCase()))) {
    throw new Error("Create project must match the active project scope");
  }
  const body = config.project ? { project: config.project, session } : { repository, expectedProject, session };
  for (const field of fields) {
    if (!Object.hasOwn(input, field) || (operation === "create" && field === "project" &&
        (input.project === undefined || input.project.toLowerCase() === expectedProject))) continue;
    const key = field === "project" ? "targetProject" : field;
    body[key] = (key === "targetProject" || key === "destination") && typeof input[field] === "string"
      ? input[field].toLowerCase() : input[field];
  }
  const write = !["get", "find", "transfer-preview"].includes(operation);
  const result = await postService(config, `/v1/issue/${operation}`, body, signal, false, write, true);
  let valid;
  if (operation === "find") {
    const target = input.project === undefined ? expectedProject : body.targetProject;
    const summary = (item) => hasKeys(item, issueSummaryFields) && issueId(item.id) &&
      typeof item.name === "string" && item.name.length <= 512 &&
      (item.type === null || (typeof item.type === "string" && item.type.length <= 128)) &&
      status(item.status) && priority(item.priority) && parentId(item.parent);
    valid = hasKeys(result, ["project", "issues", "truncated"]) && result.project === canonicalProject(result, target) &&
      Array.isArray(result.issues) && result.issues.length <= 20 &&
      result.issues.every(summary) && typeof result.truncated === "boolean";
  } else if (operation.startsWith("transfer-")) {
    valid = result && result.source === canonicalProject(result, expectedProject) &&
      result.destination === canonicalProject(result, body.destination) &&
      Array.isArray(result.ids) && result.ids.length > 0 && result.ids.every(issueId) &&
      result.ids.includes(canonicalIssue(result, input.id)) && parentId(result.detachedParent) &&
      (operation === "transfer-preview" ? nonempty(result.token) :
        result.revisions && typeof result.revisions === "object" && !Array.isArray(result.revisions) &&
        Object.keys(result.revisions).length === result.ids.length && result.ids.every((id) => revision(result.revisions[id])));
  } else {
    valid = fullIssue(result) && result.project === canonicalProject(result, expectedProject) &&
      (!input.id || result.id === canonicalIssue(result, input.id));
  }
  if (!valid) throw new Error(write ? "Issue write outcome unknown; re-read before retrying" : "Invalid service issue response");
  if (operation === "get") return projectIssueDetail(result);
  if (operation === "find") {
    return {
      project: result.project, truncated: result.truncated,
      issues: result.issues.map((item) => projectFields(item, issueSummaryFields)),
    };
  }
  return result;
}

export async function serviceIssueList({ project, repository, ...filters }, env = process.env) {
  const config = serviceConfig(env);
  const selected = project ?? config.project;
  if (!selected && !isCanonicalGitHubRepository(repository)) {
    throw new Error("Cannot detect a GitHub project from this directory. Specify --project <slug>.");
  }
  const expectedProject = config.project && selected !== config.project ? config.project : undefined;
  const scope = selected ? { project: selected, ...(expectedProject ? { expectedProject } : {}) } : { repository };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const issues = [];
  let after;
  let resolvedProject;
  try {
    for (;;) {
      const page = await postService(config, "/v1/issue/list",
        { ...scope, ...filters, ...(after === undefined ? {} : { after }) }, controller.signal, false, false, true);
      const hasNext = page && Object.hasOwn(page, "next");
      if (!hasKeys(page, ["project", "issues"]) ||
          !projectSlug(page.project) || (selected !== undefined && page.project !== canonicalProject(page, selected)) ||
          (expectedProject !== undefined && page.project !== canonicalProject(page, expectedProject)) ||
          (resolvedProject !== undefined && page.project !== resolvedProject) ||
          !Array.isArray(page.issues)) throw new Error("Invalid service issue list response");
      resolvedProject = page.project;
      for (const row of page.issues) {
        if (!hasKeys(row, issueListFields) || !issueId(row.id) || !nonempty(row.name) ||
            !priority(row.priority) || !matchesIssueList(row, filters) || (after !== undefined && row.id <= after)) {
          throw new Error("Invalid service issue list row");
        }
        after = row.id;
        issues.push(projectFields(row, issueListFields));
      }
      if (!hasNext) return { project: resolvedProject, issues };
      if (!page.issues.length || page.next !== after) throw new Error("Invalid service issue list pagination");
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Service issue list request timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const observationRowFields = ["id", "project", "name", "status", "revision"];
const projectObservationRow = (item) => projectFields(item, observationRowFields);

function visibleProjectNameFields(result, visibleIds) {
  const { projectNames } = result;
  if (!hasKeys(projectNames, [])) return {};
  const visible = new Set(visibleIds);
  const entries = Object.entries(projectNames).filter(([id, name]) => visible.has(id) && validProjectName(name));
  return entries.length ? { projectNames: Object.fromEntries(entries) } : {};
}

export async function serviceObservation(operation, input, env = process.env) {
  const config = serviceConfig(env);
  const inventory = operation === "projects" || operation === "overview";
  const project = input.project ?? config.project;
  if (!inventory && !config.project) throw new Error("Service mode observation requires WAYSTATION_PROJECT");
  if (!["projects", "overview", "list", "get", "create", "patch"].includes(operation)) {
    throw new Error("Invalid observation operation");
  }
  if (inventory && !exactKeys(input, []) && !exactKeys(input, ["project"])) {
    throw new Error("Invalid observation inventory input");
  }
  if (input.project !== undefined && !projectSlug(input.project)) {
    throw new Error("Invalid observation project");
  }
  const expectedProject = config.project !== project ? config.project : undefined;
  const scope = project === undefined ? {} : { project, ...(expectedProject ? { expectedProject } : {}) };
  const canonicalScope = (response) => canonicalProject(response, project);
  const matchesScope = (response) => expectedProject === undefined ||
    canonicalProject(response, expectedProject) === canonicalScope(response);
  if (operation === "projects") {
    const result = await postService(config, "/v1/observation/projects", scope, undefined, true);
    if (!matchesScope(result) || !hasKeys(result, ["projects"]) || !Array.isArray(result.projects) ||
        !result.projects.every(projectSlug) || new Set(result.projects).size !== result.projects.length ||
        (project !== undefined && (result.projects.length !== 1 || result.projects[0] !== canonicalProject(result, project)))) {
      throw new Error("Invalid service observation projects response");
    }
    return { projects: result.projects, ...visibleProjectNameFields(result, result.projects) };
  }
  const write = operation === "create" || operation === "patch";
  if (write && expectedProject !== undefined) {
    // A legacy authority might ignore an extra scope assertion. Verify the
    // alias before sending any write, then keep the assertion on the write
    // itself so the current authority checks it under the mutation lock.
    try { await serviceObservation("projects", { project }, env); }
    catch (cause) {
      if (cause.code === "project_unavailable") throw cause;
      throw Object.assign(new Error(`Observation write not sent: ${cause.message}`, { cause }), {
        code: "scope_unverified",
      });
    }
  }
  const id = issueId;
  const row = (item, status, response) => item && typeof item === "object" && !Array.isArray(item) &&
    id(item.id) && (project === undefined ? projectSlug(item.project) : item.project === canonicalScope(response)) &&
    typeof item.name === "string" && !!item.name.trim() &&
    item.status === status && revision(item.revision);
  const full = (item, status) => row(item, status, item) &&
    typeof item.type === "string" && !!item.type.trim() &&
    (item.parent === null || id(item.parent)) &&
    Array.isArray(item.blocked_by) && item.blocked_by.every(id) &&
    [null, "P1", "P2", "P3", "P4"].includes(item.priority) &&
    typeof item.description === "string" && typeof item.notes === "string" && typeof item.ready === "boolean";
  if (operation === "list") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const observations = [];
    const seen = new Set();
    let after;
    try {
      for (;;) {
        const page = await postService(config, "/v1/observation/list",
          { ...scope, ...(after === undefined ? {} : { after }) }, controller.signal, true);
        const hasNext = page && Object.hasOwn(page, "next");
        if (!matchesScope(page) || !hasKeys(page, ["observations"]) ||
            !Array.isArray(page.observations) ||
            !page.observations.every((item) => hasKeys(item, observationRowFields) &&
              row(item, "observation", page))) {
          throw new Error("Invalid service observation response");
        }
        let previous = after;
        for (const item of page.observations) {
          if (seen.has(item.id) ||
              ((after !== undefined || hasNext) && previous !== undefined && previous >= item.id)) {
            throw new Error("Invalid service observation pagination");
          }
          seen.add(item.id);
          observations.push(projectObservationRow(item));
          previous = item.id;
        }
        if (!hasNext) return { observations };
        if (!id(page.next) || !page.observations.length || page.next !== previous ||
            (after !== undefined && after >= page.next)) {
          throw new Error("Invalid service observation pagination");
        }
        after = page.next;
      }
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Service observation request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const body = operation === "overview" ? scope : { ...input, ...scope };
  const result = await postService(config, `/v1/observation/${operation}`, body, undefined, true, write);
  let valid;
  if (operation === "overview") {
    valid = hasKeys(result, ["observations", "total"]) && Number.isSafeInteger(result.total) && result.total >= 0 &&
      Array.isArray(result.observations) && result.observations.length === Math.min(result.total, 8) &&
      result.observations.every((item) => hasKeys(item, observationRowFields) &&
        row(item, "observation", result) && Array.from(item.name).length <= 256);
  } else {
    const status = operation === "patch" && input.status ? input.status : "observation";
    valid = full(result, status) && (!input.id || result.id === canonicalIssue(result, input.id)) &&
      (!input.text || result.name === input.text);
  }
  if (!valid || !matchesScope(result)) throw write ? unknownObservationWrite() : new Error("Invalid service observation response");
  if (write) return result;
  if (operation === "overview") {
    return {
      observations: result.observations.map(projectObservationRow), total: result.total,
      ...visibleProjectNameFields(result, result.observations.map((item) => item.project)),
    };
  }
  if (!validOptionalClaim(result)) {
    throw new Error("Invalid service observation response");
  }
  return projectIssueDetail(result);
}

const creationFields = new Map([
  ["list", ["project"]],
  ["identify", ["repository", "project"]],
  ["remember", ["repository", "systemId", "folder", "project"]],
  ["resolve", ["project", "systemId", "folder"]],
]);
const windowsDrive = /^[A-Za-z]:[\\/]/;
const creationFolder = (value) => typeof value === "string" && value.length <= 4096 &&
  !/[\0\r\n]/.test(value) && (value.startsWith("/") || windowsDrive.test(value));

// Match the authority's lexical Windows key without changing the returned spelling.
function creationFolderKey(folder) {
  return windowsDrive.test(folder)
    ? folder[0].toUpperCase() + folder.slice(1).replace(/[\\/]+/g, "/").replace(/\/+$/, "")
    : folder;
}

export async function serviceCreation(operation, input, env = process.env) {
  const config = serviceConfig(env);
  const fields = creationFields.get(operation);
  if (!fields || !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !fields.includes(key))) throw new Error("Invalid creation operation input");
  if (input.project !== undefined && (!projectSlug(input.project) ||
      (operation !== "resolve" && config.project !== undefined && input.project !== config.project))) {
    throw new Error("Invalid creation project scope");
  }
  const project = input.project ?? config.project;
  const expectedProject = config.project !== project ? config.project : undefined;
  const remember = operation === "remember";
  const resolveCheckout = operation === "resolve";
  if (((operation === "identify" || remember) && !isCanonicalGitHubRepository(input.repository)) ||
      ((remember || resolveCheckout) && !identifier(input.systemId)) ||
      ((remember || input.folder !== undefined) && !creationFolder(input.folder)) ||
      (resolveCheckout && project === undefined)) throw new Error("Invalid creation operation input");

  const body = project === undefined ? { ...input } : { ...input, project,
    ...(expectedProject === undefined ? {} : { expectedProject }) };
  const result = await postService(config, `/v1/creation/${operation}`, body, undefined, false, remember);
  const inScope = (slug) => projectSlug(slug) && (project === undefined || slug === canonicalProject(result, project)) &&
    (expectedProject === undefined || slug === canonicalProject(result, expectedProject));
  const rowFields = ["project", "systemId", "folder"];
  const detailFields = resolveCheckout ? [...rowFields, "repository"] : rowFields;
  const row = (item) => inScope(item.project) && identifier(item.systemId) && creationFolder(item.folder);
  let valid;
  if (operation === "list") {
    valid = hasKeys(result, ["checkouts"]) && Array.isArray(result.checkouts) &&
      result.checkouts.every((item) => hasKeys(item, rowFields) && row(item));
  } else if (operation === "identify") {
    valid = hasKeys(result, ["project"]) && inScope(result.project);
  } else {
    valid = hasKeys(result, detailFields) &&
      (!remember || Object.keys(result).every((key) => detailFields.includes(key) || key === "projectName")) &&
      row(result) && result.systemId === input.systemId &&
      (input.folder === undefined || creationFolderKey(result.folder) === creationFolderKey(input.folder)) &&
      (!resolveCheckout || isCanonicalGitHubRepository(result.repository));
  }
  if (!valid) throw remember ? unknownCreationWrite() : new Error("Invalid creation service response");
  if (operation === "list") {
    return {
      checkouts: result.checkouts.map((item) => projectFields(item, rowFields)),
      ...visibleProjectNameFields(result, result.checkouts.map((item) => item.project)),
    };
  }
  if (operation === "identify") return { project: result.project };
  return {
    ...projectFields(result, detailFields),
    ...(validProjectName(result.projectName) ? { projectName: result.projectName } : {}),
  };
}

export async function serviceWorkIssue(id, env = process.env, signal, repository, expectedProject) {
  const config = serviceConfig(env);
  if (typeof id !== "string" || !id) throw new Error("Invalid work issue id");
  if (!config.project && !isCanonicalGitHubRepository(repository)) throw new Error("No linked GitHub repository");
  if (!config.project && (typeof expectedProject !== "string" || !/^[a-z0-9]+$/.test(expectedProject) || expectedProject === "global")) {
    throw new Error("Invalid expected project");
  }
  const result = await postService(config, "/v1/work/issue",
    config.project ? { project: config.project, id,
      ...(expectedProject !== undefined && expectedProject !== config.project ? { expectedProject } : {}) }
      : { repository, expectedProject, id }, signal);
  if (!hasKeys(result, workDetailFields) ||
      result.id !== canonicalIssue(result, id) || typeof result.name !== "string" ||
      !(result.priority === null || ["P1", "P2", "P3", "P4"].includes(result.priority)) ||
      typeof result.blocked !== "boolean" || !["open", "in-progress"].includes(result.status) ||
      typeof result.description !== "string" || typeof result.notes !== "string") {
    throw new Error("Invalid service work issue response");
  }
  return projectFields(result, workDetailFields);
}

export async function serviceWick(operation, { project, repository, expectedProject, id } = {}, env = process.env) {
  const config = serviceConfig(env);
  const detail = operation === "issue";
  if ((!detail && operation !== "latest") || (project !== undefined && !projectSlug(project)) ||
      (repository !== undefined && !isCanonicalGitHubRepository(repository)) ||
      (repository && (config.project || project)) ||
      (!detail && (id !== undefined || expectedProject !== undefined)) ||
      (detail && (!issueId(id) || (repository ? !projectSlug(expectedProject) : expectedProject !== undefined)))) {
    throw new Error("Invalid Wick request or project scope");
  }
  const selected = project ?? config.project;
  const pinned = selected !== config.project ? config.project : undefined;
  if (!selected && !repository) throw new Error("Wick requires a project or repository scope");
  const scope = selected ? { project: selected, ...(pinned ? { expectedProject: pinned } : {}) }
    : detail ? { repository, expectedProject } : { repository };
  const result = await postService(config, `/v1/wick/${operation}`, detail ? { ...scope, id } : scope);
  if (pinned && canonicalProject(result, pinned) !== canonicalProject(result, selected)) {
    throw new Error("Invalid Wick response scope");
  }
  if (detail) {
    if (!hasKeys(result, workDetailFields) ||
        result.id !== canonicalIssue(result, id) || !nonempty(result.name) || !priority(result.priority) ||
        typeof result.blocked !== "boolean" || !["open", "in-progress", "closed"].includes(result.status) ||
        typeof result.description !== "string" || typeof result.notes !== "string") {
      throw new Error("Invalid Wick issue response");
    }
    return projectFields(result, workDetailFields);
  }

  const hasDate = result != null && Object.hasOwn(result, "latestIssueCreatedAt");
  const date = result?.latestIssueCreatedAt;
  const answerFields = ["text", "issueIds"];
  if (!hasKeys(result, ["project", "answer", "status"]) ||
      (hasDate && date !== null && (typeof date !== "string" || date.length !== 24 ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date)) ||
      (selected ? result.project !== canonicalProject(result, selected) : !projectSlug(result.project)) ||
      !["disabled", "pending", "deferred", "running", "interrupted", "ready", "failed"].includes(result.status) ||
      (result.answer !== null && (!hasKeys(result.answer, answerFields) || !nonempty(result.answer.text) ||
        !Array.isArray(result.answer.issueIds) || !result.answer.issueIds.every(issueId)))) {
    throw new Error("Invalid Wick latest response");
  }
  return {
    project: result.project, status: result.status,
    answer: result.answer === null ? null : projectFields(result.answer, answerFields),
    ...(hasDate ? { latestIssueCreatedAt: date } : {}),
  };
}

export async function serviceSettings(operation, input, env = process.env) {
  const write = operation === "update";
  if ((!write && operation !== "get") || !exactKeys(input, write ? ["wickModel"] : []) ||
      (write && typeof input.wickModel !== "string")) throw new Error("Invalid settings request");
  const result = await postService(serviceConfig(env), `/v1/settings/${operation}`, input, undefined, false, write);
  if (!exactKeys(result, ["wickModel", "canWrite"]) || !validWickModel(result.wickModel) ||
      typeof result.canWrite !== "boolean" || (write && (!result.canWrite || result.wickModel !== input.wickModel))) {
    throw write ? unknownSettingsWrite() : new Error("Invalid settings response");
  }
  return result;
}

export async function serviceMagazine(operation, input, env = process.env) {
  const config = serviceConfig(env);
  if (!validMagazineInput(operation, input)) throw new Error("Invalid magazine request");
  const { project } = config;
  const body = project === undefined ? input : { ...input, project };
  const result = await postService(config, `/v1/wick/magazine/${operation}`, body);
  try {
    validateMagazineResult(operation, input, result, project && canonicalProject(result, project));
  } catch {
    throw Object.assign(new Error("Unverifiable magazine response"), { code: "edition_unavailable" });
  }
  return result;
}

export async function serviceDashboard(operation, input, env = process.env) {
  const config = serviceConfig(env);
  // Graphics lifecycle operations belong only to the local Herdr adapter.
  if (!["latest", "refresh", "wait", "history", "edition"].includes(operation) ||
      !validDashboardInput(operation, input)) throw new Error("Invalid Wick dashboard request");
  const { project } = config;
  const refresh = operation === "refresh";
  const body = project === undefined ? input : { ...input, project };
  const result = await postService(config, `/v1/wick/dashboard/${operation}`, body, undefined, false, refresh);
  if (!validDashboardResult(operation, input, result, project, (slug) => canonicalProject(result, slug))) {
    throw refresh ? unknownDashboardRefresh() : new Error("Invalid Wick dashboard response");
  }
  if ((operation === "latest" || operation === "edition") && result.edition !== null) {
    return { ...result, edition: projectDashboardEdition(result.edition) };
  }
  return result;
}

// Unlike the operator-facing Dashboard operations, investigation scope is
// derived exclusively from the authority's run capability, not client config.
export function serviceDashboardInvestigate(input, env, signal) {
  return postService(serviceConfig(env), "/v1/wick/dashboard/investigate", input, signal);
}

function selectionScope(input, project) {
  if (!input || !identifier(input.coreId) || !identifier(input.terminalId)) {
    throw new Error("Invalid selection scope");
  }
  return { project, coreId: input.coreId, terminalId: input.terminalId };
}

export async function serviceReportSelection(selection, env = process.env) {
  const config = serviceConfig(env);
  const scope = selectionScope(selection, config.project);
  if (!identifier(selection.publisherId) ||
      !(selection.sessionId === null || identifier(selection.sessionId)) ||
      !Number.isSafeInteger(selection.sequence) || selection.sequence < 0) {
    throw new Error("Invalid selection report");
  }
  const body = {
    ...scope, sessionId: selection.sessionId,
    publisherId: selection.publisherId, sequence: selection.sequence,
  };
  const result = await postService(config, "/v1/selection/report", body);
  if (!exactKeys(result, ["ok"]) || result.ok !== true) {
    throw new Error("Invalid service selection report response");
  }
  return result;
}

export async function serviceLookupSelection(input, env = process.env) {
  const config = serviceConfig(env);
  const scope = selectionScope(input, config.project);
  const result = await postService(config, "/v1/selection/lookup", scope);
  if (!hasKeys(result, ["selection"])) throw new Error("Invalid service selection response");
  const selection = result.selection;
  if (selection === null) return null;
  const selectionFields = ["project", "coreId", "terminalId", "sessionId"];
  if (!hasKeys(selection, selectionFields) ||
      selection.project !== canonicalProject(result, scope.project) || selection.coreId !== scope.coreId ||
      selection.terminalId !== scope.terminalId || !identifier(selection.sessionId)) {
    throw new Error("Invalid service selection response");
  }
  return projectFields(selection, selectionFields);
}
