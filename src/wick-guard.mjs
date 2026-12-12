import { randomUUID } from "node:crypto";
import { wickRpc } from "./wick-rpc.mjs";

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

export async function registerWickGuard(ctx, projectAt) {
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
  return async () => {
    unloading = true;
    await Promise.allSettled(opening);
    const results = await Promise.allSettled(Array.from(sessions, ([id, record]) => close(id, record)));
    if (results.some(({ status }) => status === "rejected")) {
      console.error("Could not confirm removal of all Wick sessions during guard unload");
    }
    await rpc.dispose();
  };
}
