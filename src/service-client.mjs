import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isAbsolute, resolve } from "node:path";
import { isCanonicalGitHubRepository } from "./github-repository.mjs";

const timeoutMs = 5000;
const maxResponseBytes = 1024 * 1024;

export function serviceEnvironment(options = {}, env = process.env) {
  const result = { ...env };
  if (options.serviceUrl !== undefined) result.WAYSTATION_URL = options.serviceUrl;
  if (options.serviceSocket !== undefined) result.WAYSTATION_SOCKET = options.serviceSocket;
  if (options.project !== undefined) result.WAYSTATION_PROJECT = options.project;
  return result;
}

export function serviceConfigurationKey(env) {
  return JSON.stringify([env.WAYSTATION_MODE, env.WAYSTATION_SOCKET, env.WAYSTATION_URL, env.WAYSTATION_PROJECT]);
}

export function serviceMode(env = process.env) {
  const mode = env.WAYSTATION_MODE;
  const hasSocket = env.WAYSTATION_SOCKET !== undefined;
  const hasUrl = env.WAYSTATION_URL !== undefined;
  if (mode !== undefined && mode !== "local" && mode !== "service") {
    throw new Error("Invalid WAYSTATION_MODE; use local or service");
  }
  if (hasSocket && !env.WAYSTATION_SOCKET.trim()) {
    throw new Error("WAYSTATION_SOCKET must not be empty");
  }
  if (mode === "local" && (hasSocket || hasUrl)) {
    throw new Error("WAYSTATION_MODE=local conflicts with service transport");
  }
  if (hasSocket && hasUrl) throw new Error("WAYSTATION_SOCKET conflicts with WAYSTATION_URL transport");
  return mode === "service" || hasSocket || hasUrl;
}

function serviceConfig(env) {
  if (!serviceMode(env)) throw new Error("Service mode is no longer configured");
  const socket = env.WAYSTATION_SOCKET;
  const configuredUrl = env.WAYSTATION_URL;
  const project = env.WAYSTATION_PROJECT;
  let url;
  if (configuredUrl !== undefined) {
    if (!/^https:\/\/[^/?#\\\s@]+\/?$/i.test(configuredUrl)) {
      throw new Error("WAYSTATION_URL must be an HTTPS origin without credentials, path, query or fragment");
    }
    try { url = new URL(configuredUrl); }
    catch { throw new Error("WAYSTATION_URL must be a valid HTTPS origin"); }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("WAYSTATION_URL must be an HTTPS origin without credentials, path, query or fragment");
    }
  } else if (!socket || !isAbsolute(socket) || socket.includes("\0") || resolve(socket) !== socket) {
    throw new Error("WAYSTATION_SOCKET must be an absolute, normalized socket path");
  }
  if (project !== undefined && (!/^[a-z0-9]+$/.test(project) || project === "global")) {
    throw new Error("WAYSTATION_PROJECT must be a registered project slug");
  }
  return { socket: url ? undefined : socket, url, project };
}

export function requireServiceConfig(env = process.env) {
  serviceConfig(env);
}

function postService({ socket, url }, path, body, signal) {
  return new Promise((resolveResponse, reject) => {
    let req;
    let timer;
    let settled = false;
    let receivedResponse = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolveResponse(value);
    };
    const fail = (error) => {
      settle(error);
      req?.destroy();
    };
    try {
      const options = { method: "POST", headers: { "content-type": "application/json" }, signal };
      const onResponse = (res) => {
        receivedResponse = true;
        const chunks = [];
        let size = 0;
        let ended = false;
        res.on("data", (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxResponseBytes) {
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
            fail(new Error(`Service work request failed (HTTP ${res.statusCode})`));
            return;
          }
          try { settle(null, JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
          catch { fail(new Error("Invalid service response")); }
        });
      };
      req = url
        ? httpsRequest(new URL(path, url), { ...options, rejectUnauthorized: true }, onResponse)
        : httpRequest({ ...options, socketPath: socket, path }, onResponse);
      req.on("error", fail);
      req.on("close", () => {
        if (!receivedResponse) fail(new Error("Service request closed before response"));
      });
      req.on("upgrade", (_res, upgradedSocket) => {
        fail(new Error("Unexpected service protocol upgrade"));
        upgradedSocket.destroy();
      });
      timer = setTimeout(() => fail(new Error("Service request timed out")), timeoutMs);
      req.end(JSON.stringify(body));
    } catch (error) {
      fail(error);
    }
  });
}

export async function serviceWork(env = process.env, signal, repository) {
  const config = serviceConfig(env);
  const { project } = config;
  if (!project && !repository) return { project: null, inProgress: [], ready: [] };
  if (!project && !isCanonicalGitHubRepository(repository)) throw new Error("Invalid GitHub repository identity");
  const result = await postService(config, "/v1/work", project ? { project } : { repository }, signal);
  const row = (item) => item && typeof item === "object" &&
    typeof item.id === "string" && typeof item.name === "string" &&
    (item.priority === null || ["P1", "P2", "P3", "P4"].includes(item.priority)) &&
    typeof item.blocked === "boolean";
  if (!result || (project ? result.project !== project : !(result.project === null ||
      (typeof result.project === "string" && /^[a-z0-9]+$/.test(result.project) && result.project !== "global"))) || !Array.isArray(result.ready) ||
      !Array.isArray(result.inProgress) || !result.ready.every(row) || !result.inProgress.every(row)) {
    throw new Error("Invalid service work response");
  }
  if (result.project === null && (result.ready.length || result.inProgress.length)) throw new Error("Invalid service work response");
  return result;
}

const identifier = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const exactKeys = (value, keys) => value !== null && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

export async function serviceWorkIssue(id, env = process.env, signal, repository, expectedProject) {
  const config = serviceConfig(env);
  if (typeof id !== "string" || !id) throw new Error("Invalid work issue id");
  if (!config.project && !isCanonicalGitHubRepository(repository)) throw new Error("No linked GitHub repository");
  if (!config.project && (typeof expectedProject !== "string" || !/^[a-z0-9]+$/.test(expectedProject) || expectedProject === "global")) {
    throw new Error("Invalid expected project");
  }
  const result = await postService(config, "/v1/work/issue",
    config.project ? { project: config.project, id } : { repository, expectedProject, id }, signal);
  if (!exactKeys(result, ["id", "name", "priority", "blocked", "status", "description", "notes"]) ||
      result.id !== id || typeof result.name !== "string" ||
      !(result.priority === null || ["P1", "P2", "P3", "P4"].includes(result.priority)) ||
      typeof result.blocked !== "boolean" || !["open", "in-progress"].includes(result.status) ||
      typeof result.description !== "string" || typeof result.notes !== "string") {
    throw new Error("Invalid service work issue response");
  }
  return result;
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
  if (!exactKeys(result, ["selection"])) throw new Error("Invalid service selection response");
  const selection = result.selection;
  if (selection === null) return null;
  if (!exactKeys(selection, ["project", "coreId", "terminalId", "sessionId"]) ||
      selection.project !== scope.project || selection.coreId !== scope.coreId ||
      selection.terminalId !== scope.terminalId || !identifier(selection.sessionId)) {
    throw new Error("Invalid service selection response");
  }
  return selection;
}
