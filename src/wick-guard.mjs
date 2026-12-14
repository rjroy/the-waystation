import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { dashboardRpc, validDashboardEvidenceToken, wickRpc } from "./wick-rpc.mjs";

const agentPrefix = "waystation-wick-";
const sessionLeaseMs = 6 * 60_000;
const waystationReads = new Set([
  "waystation_work", "waystation_refresh", "waystation_issue_get", "waystation_issue_find",
  "waystation_knowledge_get",
]);
const readOnly = new Set(["read", "glob", "grep", ...waystationReads]);
const blocked = [
  "shell", "edit", "write", "patch", "external_directory", "subagent", "execute", "question", "skill",
  "waystation_issue_create", "waystation_issue_patch", "waystation_issue_claim", "waystation_issue_release",
  "waystation_issue_takeover", "waystation_issue_transfer_preview", "waystation_issue_transfer_confirm",
  "waystation_knowledge_add", "waystation_knowledge_patch", "waystation_knowledge_remove",
  "waystation_knowledge_import", "waystation_knowledge_redispatch",
];
const deny = () => blocked.map((action) => ({ action, resource: "*", effect: "deny" }));

export async function registerWickGuard(ctx, projectAt, dashboardDirectory, investigate) {
  // Do not advertise Wick on a host that lacks the full guard lifecycle.
  if (!ctx.agent?.list || !ctx.agent?.transform || !ctx.permission?.assert || !ctx.permission?.hook || !ctx.tool?.hook ||
      !ctx.session?.hook || !ctx.session?.create || !ctx.session?.remove) return;

  const sessions = new Map();
  const agents = new Set();
  const opening = new Set();
  let unloading = false;

  const guarded = (event) => sessions.has(event.sessionID) || agents.has(event.agent);
  const permitted = (event, action) => {
    const record = sessions.get(event.sessionID);
    return !unloading && record && !record.ending && readOnly.has(action);
  };
  const narrow = (event) => {
    if (!guarded(event)) return;
    for (const action of Object.keys(event.tools)) {
      if (!permitted(event, action)) delete event.tools[action];
    }
  };
  await ctx.session.hook("context", narrow);
  await ctx.session.hook("generate", narrow);
  await ctx.session.hook("compaction", narrow);
  await ctx.tool.hook("execute.before", async (event) => {
    if (!guarded(event)) return;
    const action = event.tool;
    if (!permitted(event, action)) {
      throw new Error("This tool is not available in a Wick recommendation session");
    }
    // Built-in reads already check their own resources. Waystation's custom
    // readers don't, so assert their action here before invoking the executor.
    if (!waystationReads.has(action)) return;
    await ctx.permission.assert({
      action, resources: ["*"], sessionID: event.sessionID, agent: event.agent,
      source: { type: "tool", messageID: event.messageID, id: event.id },
    });
    if (!permitted(event, action)) throw new Error("The Wick recommendation session is closing");
  });
  await ctx.permission.hook("evaluate", (event) => {
    if (!guarded(event)) return;
    if (!permitted(event, event.action)) event.effect = "deny";
    else if (event.effect === "ask") {
      event.effect = "deny";
      event.message = "Wick cannot approve permissions during an unattended run";
    }
  });

  function close(sessionID, record) {
    if (record.closing) return record.closing;
    record.ending = true;
    record.closing = (async () => {
      // OpenCode remove stops the session and descendants before deleting it.
      if (!record.removed) {
        await ctx.session.remove({ sessionID });
        record.removed = true;
      }
      await record.agent.dispose();
      clearTimeout(record.timer);
      agents.delete(record.agentID);
      sessions.delete(sessionID);
    })().finally(() => { record.closing = undefined; });
    return record.closing;
  }

  async function open({ project, model }, { signal, error }) {
    const unavailable = () => error("guard_unavailable", "Wick guard or checkout project is unavailable", {});
    if (unloading || signal.aborted || ctx.location.workspaceID) return unavailable();
    const directory = ctx.location.directory;
    let agent;
    let agentID;
    let issued;
    let record;
    try {
      if (await projectAt(directory, signal) !== project || unloading || signal.aborted) return unavailable();
      const { data: [operator] } = await ctx.agent.list();
      if (!operator || operator.hidden || operator.mode === "subagent") return unavailable();

      // Each run gets a unique hidden agent, so recovery cannot run it after
      // this guard disappears. OpenCode does not fall back for an explicit ID.
      agentID = agentPrefix + randomUUID();
      agents.add(agentID);
      agent = await ctx.agent.transform((editor) => {
        const configured = editor.get(operator.id);
        if (!configured) return;
        editor.update(agentID, (guard) => {
          Object.assign(guard, structuredClone(configured), { hidden: true });
        });
      });
      if (unloading || signal.aborted) {
        await agent.dispose();
        agents.delete(agentID);
        return unavailable();
      }
      // Do not cancel the create request mid-write. Track the resulting ID and
      // remove it if admission was cancelled while the server was creating it.
      issued = await ctx.session.create({
        agent: agentID, title: "Wick: What's next?", location: { directory }, model, permissions: deny(),
      });
      record = { agent, agentID };
      sessions.set(issued.id, record);
      record.timer = setTimeout(() => {
        void close(issued.id, record).catch(() => console.error("Could not remove an expired Wick session"));
      }, sessionLeaseMs);
      record.timer.unref();
      const projectUnchanged = !unloading && !signal.aborted && await projectAt(directory, signal) === project;
      if (!projectUnchanged || unloading || signal.aborted || record.ending ||
          issued.location?.directory !== directory || issued.parentID) {
        await close(issued.id, record);
        return unavailable();
      }
      return { sessionID: issued.id };
    } catch {
      if (record) {
        await close(issued.id, record).catch(() =>
          console.error("Could not remove a Wick session after aborted guard admission"));
      } else {
        if (agent) await agent.dispose();
        agents.delete(agentID);
      }
      return unavailable();
    }
  }

  const rpc = await ctx.rpc.register(wickRpc, {
    async open(input, context) {
      const request = open(input, context);
      opening.add(request);
      try { return await request; } finally { opening.delete(request); }
    },
    async close({ sessionID }, { error }) {
      const record = sessions.get(sessionID);
      if (!record) return error("guard_unavailable", "Wick session guard is unavailable", {});
      try {
        await close(sessionID, record);
        return {};
      } catch {
        return error("guard_unavailable", "Wick session cleanup could not be confirmed", {});
      }
    },
  });
  async function disposeRecommendations() {
    unloading = true;
    await Promise.allSettled(opening);
    const results = await Promise.allSettled(Array.from(sessions, ([id, record]) => close(id, record)));
    if (results.some(({ status }) => status === "rejected")) {
      console.error("Could not confirm removal of all Wick sessions during guard unload");
    }
    await rpc.dispose();
  }
  const dashboard = await registerDashboardGuard(ctx, dashboardDirectory, investigate);
  return {
    isDashboard: (event) => dashboard?.guarded(event) ?? false,
    async dispose() {
      await Promise.all([disposeRecommendations(), dashboard?.dispose()]);
    },
  };
}

const dashboardLeaseMs = 5 * 60_000;
const dashboardTitle = "Wick Dashboard";
const denyAll = () => [{ action: "*", resource: "*", effect: "deny" }];
const dashboardSteps = 8;
const dashboardToolCalls = 24;
const dashboardToolResultBytes = 16 * 1024;

const boundedString = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, description });
const project = boundedString(252, "Canonical Waystation project ID from the snapshot.");
const path = boundedString(512, "Relative path within this project. Do not supply a checkout root.");
const line = { type: "integer", minimum: 1, description: "Optional one-based line at which to start the excerpt." };
const toolInput = (properties, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const investigationTools = new Map([
  ["tree", "List a bounded project checkout tree, optionally under a relative path.", toolInput({ project, path }, ["project"])],
  ["read", "Read a bounded excerpt of a project file.", toolInput({ project, path, startLine: line }, ["project", "path"])],
  ["search", "Find literal text in the project checkout, optionally under a relative path.",
    toolInput({ project, path, query: boundedString(256, "Literal text to find, not a regular expression.") }, ["project", "query"])],
  ["git_status", "Inspect the project's current checkout status.", toolInput({ project })],
  ["git_diff", "Inspect current changes, optionally for one relative path.", toolInput({ project, path }, ["project"])],
  ["git_log", "Read a bounded list of recent project commits.", toolInput({ project })],
  ["issue", "Read fuller details for an issue in this project.",
    toolInput({ project, id: boundedString(256, "Canonical issue ID.") })],
  ["observations", "Read recent observations in this project.", toolInput({ project })],
  ["knowledge", "Read project knowledge at a known path.", toolInput({ project, path })],
  ["prior_edition", "Read the preceding Dashboard edition available to this run.", toolInput({})],
].map(([name, description, input]) => [`wick_dashboard_${name}`, { description, input }]));

function dashboardPermissions(run) {
  return [...denyAll(), ...(run.evidenceToken ? Array.from(investigationTools.keys(), (action) =>
    ({ action, resource: "*", effect: "allow" })) : [])];
}

function scopedToolInput(action, value) {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return;
  const { properties, required } = investigationTools.get(action).input;
  if (!required.every((key) => Object.hasOwn(value, key))) return;
  const entries = [];
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.hasOwn(properties, key)) return;
    const field = properties[key];
    const item = value[key];
    if (field.type === "string"
      ? typeof item !== "string" || item.length > field.maxLength || !item.trim() || item.includes("\0")
      : !Number.isSafeInteger(item) || item < field.minimum) return;
    entries.push([key, item]);
  }
  return Object.fromEntries(entries);
}

function appendDashboardInvestigation(messages, calls) {
  // Replay only calls and results admitted by this guard, never ambient
  // session history, expanded instructions, or other plugin attachments.
  let step;
  let request;
  let response;
  for (const entry of calls.values()) {
    if (entry.content === undefined) continue;
    if (entry.step !== step) {
      step = entry.step;
      request = { role: "assistant", content: [] };
      response = { role: "tool", content: [] };
      messages.push(request, response);
    }
    request.content.push(entry.call);
    response.content.push({
      type: "tool-result", id: entry.call.id, name: entry.call.name,
      result: { type: "text", value: entry.content },
    });
  }
}

// OpenCode 2.5.1 assigns even a non-VCS directory its own opaque project ID.
// A checkout root can also be its own canonical directory, so reject VCS
// markers independently, including worktree files and ancestor repositories.
function neutralIdentity(ctx, directory, projectID) {
  const project = ctx.location?.project;
  if (typeof directory !== "string" || !isAbsolute(directory) || ctx.options?.dashboardDirectory !== directory ||
      ctx.location?.directory !== directory || ctx.location.workspaceID !== undefined ||
      !projectID || project?.id !== projectID ||
      (projectID !== "global" && (project.directory !== directory || project.canonical !== directory))) return;
  try {
    if (realpathSync(directory) !== directory) return;
    for (let parent = directory; ; parent = dirname(parent)) {
      if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false }) ||
          lstatSync(join(parent, ".hg"), { throwIfNoEntry: false })) return;
      if (dirname(parent) === parent) break;
    }
    const stat = statSync(directory, { bigint: true });
    if (stat.isDirectory()) return `${stat.dev}:${stat.ino}`;
  } catch {
    return;
  }
}

// OpenCode 2.5.1 hydrates an omitted session variant as "default", even
// when the catalog has no variant entry. A configured default still applies.
const dashboardVariant = (model) => model.variant ?? "default";

// The provider driver applies HTTP body overlays *after* session context
// hooks. Arbitrary provider-specific keys can replace the prompt or tools, so
// only empty overlays are safe. Never include provider data in diagnostics.
async function dashboardOverlayError(ctx, selection) {
  const { providerID, id } = selection;
  const variant = dashboardVariant(selection);
  const unknown = "Wick dashboard could not verify model request body overlays";
  if (!ctx.provider?.get || !ctx.model?.list) return unknown;
  try {
    const [providerResult, modelResult] = await Promise.all([
      ctx.provider.get({ providerID }), ctx.model.list(),
    ]);
    if (providerResult.location?.directory !== ctx.location.directory ||
        modelResult.location?.directory !== ctx.location.directory) return unknown;
    const provider = providerResult.data;
    const model = modelResult.data.find((item) => item.providerID === providerID && item.id === id);
    if (provider.id !== providerID || !model) return unknown;
    const layers = [provider, model];
    const selected = model.variants.find((item) => item.id === variant);
    if (selected) layers.push(selected);
    else if (variant !== "default") return unknown;
    if (layers.some(({ body }) => body !== undefined && Object.keys(body).length > 0)) {
      return "Wick dashboard does not permit model request body overlays";
    }
  } catch {
    return unknown;
  }
}

async function registerDashboardHooks(ctx, guarded, sessions, active, investigate) {
  function lookup(event) {
    const run = sessions.get(event.sessionID);
    return run && active(run) && (event.agent === undefined || event.agent === run.agentID) ? run : undefined;
  }
  function current(event) {
    const run = lookup(event);
    if (!run) throw new Error("Wick dashboard session is unavailable");
    return run;
  }
  const permitted = (event, action) => {
    const run = lookup(event);
    return run?.evidenceToken && run.text && investigationTools.has(action);
  };
  if (investigate) await ctx.tool.transform((editor) => {
    for (const [name, definition] of investigationTools) {
      editor.add({
        name, ...definition, options: { codemode: { pinned: true } },
        async execute(input, context) {
          const run = lookup(context);
          const scoped = scopedToolInput(name, input);
          if (!run?.evidenceToken || !run.text || !run.steps || context.agent !== run.agentID ||
              context.codemode || context.signal?.aborted || !scoped ||
              typeof context.id !== "string" || !context.id || context.id.length > 256 ||
              run.calls.has(context.id) || run.calls.size >= dashboardToolCalls ||
              context.id.includes(run.evidenceToken) || JSON.stringify(scoped).includes(run.evidenceToken)) {
            return { content: '{"error":"Dashboard investigation call unavailable"}' };
          }
          const entry = { step: run.steps, call: { type: "tool-call", id: context.id, name, input: scoped } };
          run.calls.set(context.id, entry);
          const access = run.access.signal;
          const signal = context.signal ? AbortSignal.any([access, context.signal]) : access;
          const evidenceToken = run.evidenceToken;
          const unavailable = '{"error":"Dashboard evidence unavailable"}';
          try {
            const result = await investigate({ runId: run.runID, evidenceToken, tool: name, input: scoped }, signal);
            const content = JSON.stringify(result);
            entry.content = typeof result?.ref === "string" && content && !content.includes(evidenceToken) &&
              Buffer.byteLength(content) <= dashboardToolResultBytes ? content : unavailable;
          } catch {
            // No raw transport or authority errors, which could carry request data.
            entry.content = unavailable;
          }
          if (signal.aborted || !active(run)) {
            entry.content = unavailable;
          }
          return { content: entry.content };
        },
      });
    }
  });
  await ctx.session.hook("prompt", (event) => {
    if (!guarded(event)) return;
    const run = current(event);
    const { text, files, agents, skills } = event.prompt;
    if (run.text !== undefined || !text || files?.length || agents?.length || skills?.length ||
        (run.evidenceToken && text.includes(run.evidenceToken))) {
      throw new Error("Wick dashboard requires a single text prompt");
    }
    run.text = text;
  });
  function isolate(event, allowTools) {
    if (!guarded(event)) {
      for (const action of Object.keys(event.tools)) {
        if (investigationTools.has(action)) delete event.tools[action];
      }
      return;
    }
    event.system.length = 0;
    const run = lookup(event);
    for (const tool of Object.keys(event.tools)) {
      if (!allowTools || !run?.evidenceToken || !run.text || !investigationTools.has(tool)) delete event.tools[tool];
    }
    // Rebuild from the original prompt, not OpenCode's expanded history. A
    // context preview before prompt admission is never eligible for inference.
    const messages = event.messages.splice(0);
    if (!run) throw new Error("Wick dashboard session is unavailable");
    const [message] = messages;
    const [part] = message?.content ?? [];
    const preview = messages.length === 1 && message.role === "user" &&
      message.content.length === 1 && part.type === "text" ? part.text : undefined;
    const text = run.text ?? preview;
    if (text && !(run.evidenceToken && text.includes(run.evidenceToken))) {
      event.messages.push({ role: "user", content: [{ type: "text", text }] });
    }
    if (allowTools && run.calls) appendDashboardInvestigation(event.messages, run.calls);
  }
  await ctx.session.hook("context", (event) => isolate(event, true));
  await ctx.session.hook("generate", (event) => isolate(event, false));
  await ctx.session.hook("compaction", (event) => {
    isolate(event, false);
    if (!guarded(event)) return;
    event.result = { summary: "" };
  });
  await ctx.session.hook("title", (event) => {
    if (!guarded(event)) return;
    event.system.length = 0;
    event.messages.length = 0;
    event.result = dashboardTitle;
  });
  await ctx.session.hook("model.request", async (event) => {
    if (!guarded(event)) return;
    const run = current(event);
    if (!run.text || run.steps >= (run.evidenceToken ? dashboardSteps : 1) || event.kind !== "primary" ||
        event.model.providerID !== run.model.providerID || event.model.id !== run.model.id ||
        dashboardVariant(event.model) !== dashboardVariant(run.model)) {
      throw new Error("Unexpected Wick dashboard model request");
    }
    run.steps++;
    // Provider configuration may have reloaded since admission.
    const overlayError = await dashboardOverlayError(ctx, event.model);
    if (overlayError) throw new Error(overlayError);
    current(event);
  });
  await ctx.session.hook("retry", (event) => {
    if (guarded(event)) event.decision = { retry: false };
  });
  await ctx.tool.hook("execute.before", async (event) => {
    if (!guarded(event) && !investigationTools.has(event.tool)) return;
    if (event.codemode || !permitted(event, event.tool)) {
      throw new Error("This tool is not available in this Wick dashboard session");
    }
    await ctx.permission.assert({
      action: event.tool, resources: ["*"], sessionID: event.sessionID, agent: event.agent,
      source: { type: "tool", messageID: event.messageID, id: event.id },
    });
    if (!permitted(event, event.tool)) throw new Error("The Wick dashboard investigation is closing");
  });
  await ctx.permission.hook("evaluate", (event) => {
    if (!guarded(event) && !investigationTools.has(event.action)) return;
    if (!permitted(event, event.action) || event.effect === "ask") event.effect = "deny";
  });
}

async function registerDashboardGuard(ctx, directory, investigate) {
  const projectID = ctx.location?.project?.id;
  const identity = neutralIdentity(ctx, directory, projectID);
  if (!identity || !ctx.session.interrupt) return;
  const bound = () => neutralIdentity(ctx, directory, projectID) === identity;
  // The directory can survive a guard restart. The run registry cannot.
  const guardBinding = randomUUID();
  const matches = (binding) => binding === undefined || binding === guardBinding;
  const unavailable = (error) => error("guard_unavailable", "Wick dashboard guard is unavailable", {});
  const runs = new Map();
  const sessions = new Map();
  const agents = new Set();
  const tombstones = new Map();
  let unloading = false;
  const guarded = (event) => sessions.has(event.sessionID) || agents.has(event.agent);
  const active = (run) => !unloading && !run.ending && Date.now() < run.deadline && bound();
  await registerDashboardHooks(ctx, guarded, sessions, active, investigate);

  // No delayed open with its original deadline can be valid past this window.
  function prune(now) {
    for (const [id, until] of tombstones) if (until <= now) tombstones.delete(id);
  }

  function close(run) {
    if (run.closing) return run.closing;
    run.ending = true;
    run.access?.abort();
    run.evidenceToken = undefined;
    run.closing = (async () => {
      // A cancelled create may still commit. Its outcome must settle before
      // removing the session or confirming cancellation to another producer.
      await run.creating;
      if (run.sessionID && !run.removed) {
        try {
          await ctx.session.remove({ sessionID: run.sessionID });
        } catch (cause) {
          if (cause?._tag !== "SessionNotFoundError") {
            // Try to stop inference even when deletion failed. An interrupt
            // alone is never sufficient to confirm cleanup.
            await ctx.session.interrupt({ sessionID: run.sessionID });
            throw cause;
          }
        }
        run.removed = true;
      }
      await run.agent?.dispose();
      clearTimeout(run.timer);
      agents.delete(run.agentID);
      sessions.delete(run.sessionID);
      runs.delete(run.runID);
      tombstones.set(run.runID, Date.now() + dashboardLeaseMs);
    })().catch((cause) => {
      run.closing = undefined;
      throw cause;
    });
    return run.closing;
  }

  async function create(run, signal) {
    run.overlayError = await dashboardOverlayError(ctx, run.model);
    if (run.overlayError || !active(run) || signal.aborted) return false;
    // Do not clone the operator's system prompt, request overrides or grants.
    run.agent = await ctx.agent.transform((editor) => {
      editor.update(run.agentID, (agent) => {
        Object.assign(agent, {
          hidden: true, mode: "primary", steps: run.evidenceToken ? dashboardSteps : 1, permissions: dashboardPermissions(run),
        });
      });
    });
    if (!active(run) || signal.aborted) return false;
    // Retain a cleanup address even if the create reply is lost.
    run.sessionID = `ses_${randomBytes(13).toString("hex")}`;
    const issued = await ctx.session.create({
      id: run.sessionID, agent: run.agentID, title: dashboardTitle, location: { directory },
      model: run.model, permissions: dashboardPermissions(run),
    });
    // Never adopt (or subsequently remove) an unrelated session on a malformed reply.
    if (!issued?.id || (issued.id !== run.sessionID && issued.agent !== run.agentID)) return false;
    run.sessionID = issued.id;
    sessions.set(issued.id, run);
    return issued.agent === run.agentID && !issued.parentID && !issued.fork &&
      issued.location?.directory === directory && issued.location.workspaceID === undefined &&
      (issued.projectID ?? issued.location.project?.id) === projectID;
  }

  const rpc = await ctx.rpc.register(dashboardRpc, {
    async identity(_input, { signal, error }) {
      if (unloading || signal.aborted || !bound()) return unavailable(error);
      return { binding: guardBinding };
    },
    async open({ runID, deadline, model, binding, evidenceToken }, { signal, error }) {
      if (!matches(binding)) return unavailable(error);
      if (evidenceToken !== undefined && (!investigate || !validDashboardEvidenceToken(evidenceToken))) return unavailable(error);
      const now = Date.now();
      prune(now);
      if (unloading || signal.aborted || !bound() || runs.has(runID) || tombstones.has(runID) ||
          !Number.isSafeInteger(deadline) || deadline <= now || deadline > now + dashboardLeaseMs) return unavailable(error);
      const run = {
        runID, deadline, model, steps: 0, agentID: `${agentPrefix}dashboard-${randomUUID()}`,
        ...(evidenceToken ? { evidenceToken, access: new AbortController(), calls: new Map() } : {}),
      };
      runs.set(runID, run);
      agents.add(run.agentID);
      run.timer = setTimeout(() => {
        void close(run).catch(() => console.error("Could not remove an expired Wick dashboard session"));
      }, deadline - Date.now());
      run.timer.unref();
      run.creating = create(run, signal).catch(() => false);
      if (await run.creating && active(run) && !signal.aborted) return { sessionID: run.sessionID };
      await close(run).catch(() => console.error("Could not clean up aborted Wick dashboard admission"));
      if (run.overlayError) return error("guard_unavailable", run.overlayError, {});
      return unavailable(error);
    },
    async cancel({ runID, binding }, { error }) {
      if (!matches(binding)) return unavailable(error);
      const now = Date.now();
      prune(now);
      tombstones.set(runID, now + dashboardLeaseMs);
      const run = runs.get(runID);
      try {
        if (run) await close(run);
        return {};
      } catch {
        return error("guard_unavailable", "Wick dashboard cleanup could not be confirmed", {});
      }
    },
  });
  return {
    guarded,
    async dispose() {
      unloading = true;
      const results = await Promise.allSettled(Array.from(runs.values(), close));
      if (results.some(({ status }) => status === "rejected")) {
        console.error("Could not confirm removal of all Wick dashboard sessions during guard unload");
      }
      await rpc.dispose();
    },
  };
}
