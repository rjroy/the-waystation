import { Plugin } from "@opencode/plugin";
import { snapshot } from "./work-query.mjs";
import { sessionOperation } from "./refresh.mjs";
import { registerWorkRpc } from "./work-rpc.mjs";
import { registerKnowledgeTools } from "./host-knowledge.mjs";

const marker = "[Projman context]";
const help = "Use projman_work() for work, projman_issue_get({id}) and projman_issue_patch({id,revision,changes}) for issues, and projman_refresh({issueIds,knowledgePaths,issueRefs,knowledgeRefs}) for current data. Shorthand uses the active project; issueRefs explicitly name {project,id}, knowledgeRefs name {scope,path}, including global. Knowledge tools provide explicitly scoped get, add, patch and remove; import creates a pending proposal for an assigned curator and independent reviewer. Use projman_knowledge_redispatch for pending work. Configure an absolute PROJMAN_STORE, initialize with projman init, and register a Git repository with projman register <slug> <repository>.";

const string = { type: "string" };
const optionalString = { anyOf: [string, { type: "null" }] };
const issueChanges = {
  type: "object",
  properties: {
    name: string, type: string, parent: optionalString,
    blocked_by: { type: "array", items: string },
    priority: { anyOf: [{ enum: ["P1", "P2", "P3", "P4"] }, { type: "null" }] },
    status: { enum: ["open", "in-progress", "closed"] },
    description: string, notes: string,
  },
  additionalProperties: false,
};

function sessionTool(ctx, operation) {
  return async (input, context) => {
    try {
      const result = sessionOperation(await location(ctx, context.sessionID), context.sessionID, operation, input);
      return { content: JSON.stringify(result) };
    } catch (error) {
      return { content: `Projman ${operation} failed: ${error.message}` };
    }
  };
}

async function location(ctx, sessionID) {
  const session = await ctx.session.get({ sessionID });
  return session.location?.directory;
}

function renderWork(work) {
  const line = (item) => `- ${item.id}${item.priority ? ` ${item.priority}` : ""} ${item.name}${item.blocked ? " [Blocked]" : ""}`;
  return `Project: ${work.project}\n\nIn progress:\n${work.inProgress.map(line).join("\n") || "(none)"}\n\nReady:\n${work.ready.map(line).join("\n") || "(none)"}`;
}

export default Plugin.define({
  id: "projman",
  async setup(ctx) {
    await registerWorkRpc(ctx);
    await ctx.tool.transform((editor) => {
      registerKnowledgeTools(ctx, editor);
      editor.add({
        name: "projman_help",
        description: "Explain available Projman project management tools and setup.",
        input: { type: "object", properties: { topic: { type: "string", description: "Optional help topic" } }, additionalProperties: false },
        async execute() { return { content: help }; },
      });
      editor.add({
        name: "projman_work",
        description: "List the current project's in-progress and ready work without changing it.",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          try { return { content: renderWork(snapshot(await location(ctx, context.sessionID))) }; }
          catch (error) { return { content: `Projman cannot read work: ${error.message}` }; }
        },
      });
      editor.add({
        name: "projman_issue_get",
        description: "Read an issue and its current revision in the active project.",
        input: { type: "object", properties: { id: string }, required: ["id"], additionalProperties: false },
        execute: sessionTool(ctx, "get"),
      });
      editor.add({
        name: "projman_issue_patch",
        description: "Apply a revision-checked issue edit in the active project.",
        input: { type: "object", properties: { id: string, revision: string, changes: issueChanges }, required: ["id", "revision", "changes"], additionalProperties: false },
        execute: sessionTool(ctx, "patch"),
      });
      editor.add({
        name: "projman_refresh",
        description: "Read fresh project work, selected issues and bounded knowledge without changing the chat history.",
        input: {
          type: "object",
          properties: {
            issueIds: { type: "array", items: string, maxItems: 20 },
            knowledgePaths: { type: "array", items: string, maxItems: 20 },
            issueRefs: { type: "array", maxItems: 20, items: { type: "object", properties: { project: string, id: string }, required: ["project", "id"], additionalProperties: false } },
            knowledgeRefs: { type: "array", maxItems: 20, items: { type: "object", properties: { scope: string, path: string }, required: ["scope", "path"], additionalProperties: false } },
          },
          additionalProperties: false,
        },
        execute: sessionTool(ctx, "refresh"),
      });
    });
    await ctx.session.hook("context", async (event) => {
      let state;
      try { state = `Active project: ${snapshot(await location(ctx, event.sessionID), false).project}.`; }
      catch (error) { state = `Project unavailable: ${error.message}`; }
      const text = `${marker} ${state} Use projman_help(topic) for guidance, projman_work() for work, and projman_refresh() for current issues and knowledge.`;
      const index = event.system.findIndex((part) => part.text?.startsWith(marker));
      if (index < 0) event.system.push({ type: "text", text });
      else event.system[index] = { type: "text", text };
    });
  },
});
