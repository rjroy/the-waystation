import { Plugin } from "@opencode/plugin";
import { snapshot } from "./work-query.mjs";
import { sessionOperation } from "./refresh.mjs";
import { registerWorkRpc } from "./work-rpc.mjs";
import { registerKnowledgeTools } from "./host-knowledge.mjs";
import { setStoreOverride } from "./store-config.mjs";
import { requireServiceConfig, serviceConfigurationKey, serviceEnvironment, serviceMode, serviceWork } from "./service-client.mjs";
import { repositoryForLocation } from "./github-repository.mjs";

const marker = "[Waystation context]";
const help = "Use waystation_work() for work, waystation_issue_get({id}) and waystation_issue_patch({id,revision,changes}) for issues, and waystation_refresh({issueIds,knowledgePaths,issueRefs,knowledgeRefs}) for current data. Shorthand uses the active project; issueRefs explicitly name {project,id}, knowledgeRefs name {scope,path}, including global. Knowledge tools provide explicitly scoped get, add, patch and remove; import creates a pending proposal for an assigned curator and independent reviewer. Use waystation_knowledge_redispatch for pending work. Configure an absolute WAYSTATION_STORE, initialize with waystation init, and register a Git repository with waystation register <slug> <repository>.";
const helpTopics = {
  issues: "Use waystation_work for ready and in-progress work. Use waystation_issue_find({query?,project?}) to find IDs or titles, including blocked and closed issues; an explicit project must be registered. Use waystation_issue_create to create in the active project, and waystation_issue_get then waystation_issue_patch with its revision to edit or reparent. Claim ready work with waystation_issue_claim; release with its epoch and generation, or take over with previousSession and that token. Preview a subtree transfer with waystation_issue_transfer_preview({id,destination}), then confirm with its token using waystation_issue_transfer_confirm. Mutations are scoped to the active project.",
  knowledge: "Use waystation_knowledge_get, add, patch and remove with explicit scope and path. Patch and remove require the current revision. Import source with waystation_knowledge_import to create a pending proposal and dispatch a curator; use waystation_knowledge_redispatch if dispatch needs retrying.",
  review: "Knowledge imports need an assigned curator to stage a candidate and an independent assigned reviewer to accept or reject it. Use waystation_knowledge_proposal_get to inspect the proposal and waystation_knowledge_redispatch to assign a worker. Preserve conflicts for operator decision.",
  admin: "Set the store with the plugin's store option in OpenCode configuration, or the WAYSTATION_STORE environment variable for CLI commands. Run waystation init and waystation register <slug> <repository> to register each Git repository, then waystation setup to install the managed Waystation block in each registered repository's AGENTS.md. Session location determines the active project; model inputs cannot override mutation authority.",
};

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
      const session = await ctx.session.get({ sessionID: context.sessionID });
      if (!session || session.id !== context.sessionID) throw new Error("Calling session identity unavailable.");
      const result = sessionOperation(session.location?.directory, session.id, operation, input);
      return { content: JSON.stringify(result) };
    } catch (error) {
      return { content: `Waystation ${operation} failed: ${error.message}` };
    }
  };
}

async function location(ctx, sessionID) {
  const session = await ctx.session.get({ sessionID });
  return session.location?.directory;
}

function renderWork(work) {
  if (work.project === null) return "No linked Waystation project for this session.";
  const line = (item) => `- ${item.id}${item.priority ? ` ${item.priority}` : ""} ${item.name}${item.blocked ? " [Blocked]" : ""}`;
  return `Project: ${work.project}\n\nIn progress:\n${work.inProgress.map(line).join("\n") || "(none)"}\n\nReady:\n${work.ready.map(line).join("\n") || "(none)"}`;
}

export default Plugin.define({
  id: "waystation",
  async setup(ctx) {
    const configured = ctx.options ?? {};
    const options = { serviceUrl: configured.serviceUrl, serviceSocket: configured.serviceSocket, project: configured.project };
    const env = serviceEnvironment(options);
    if (serviceMode(env)) {
      requireServiceConfig(env);
      await registerWorkRpc(ctx, options);
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "waystation_work",
          description: "List the configured service project's in-progress and ready work.",
          input: { type: "object", properties: {}, additionalProperties: false },
          async execute(_input, context) {
            try {
              const current = serviceEnvironment(options);
              requireServiceConfig(current);
              const key = serviceConfigurationKey(current);
              const ensureCurrent = () => {
                if (key !== serviceConfigurationKey(serviceEnvironment(options))) throw new Error("Service configuration changed during work read");
              };
              const session = current.WAYSTATION_PROJECT ? null : await ctx.session.get({ sessionID: context.sessionID });
              if (session && session.id !== context.sessionID) throw new Error("Calling session identity unavailable");
              if (session && (!session.location?.directory || session.location.directory !== ctx.location.directory)) throw new Error("Session location changed");
              const repository = session ? repositoryForLocation(session.location?.directory) : undefined;
              ensureCurrent();
              const work = await serviceWork(current, undefined, repository);
              ensureCurrent();
              if (session) {
                const latest = await ctx.session.get({ sessionID: context.sessionID });
                if (!latest || latest.id !== session.id || latest.location?.directory !== session.location.directory ||
                    repositoryForLocation(latest.location.directory) !== repository) throw new Error("Session scope changed during work read");
                ensureCurrent();
              }
              return { content: renderWork(work) };
            }
            catch (error) { return { content: `Waystation cannot read work: ${error.message}` }; }
          },
        });
        editor.add({
          name: "waystation_issue_claim",
          description: "Claims are unavailable in service mode until session association is supported.",
          input: { type: "object", properties: { id: string }, required: ["id"], additionalProperties: false },
          async execute() {
            return { content: "Waystation claim failed: session mutations are unsupported in service mode." };
          },
        });
      });
      return;
    }
    setStoreOverride(ctx.options?.store);
    await registerWorkRpc(ctx);
    await ctx.tool.transform((editor) => {
      registerKnowledgeTools(ctx, editor);
      editor.add({
        name: "waystation_help",
        description: "Explain available Waystation project management tools and setup.",
        input: { type: "object", properties: { topic: { type: "string", description: "Optional help topic" } }, additionalProperties: false },
        async execute(input) {
          return { content: Object.hasOwn(helpTopics, input.topic) ? helpTopics[input.topic] : `${help} Topics: issues, knowledge, review, admin.` };
        },
      });
      editor.add({
        name: "waystation_work",
        description: "List the current project's in-progress and ready work without changing it.",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          try { return { content: renderWork(snapshot(await location(ctx, context.sessionID))) }; }
          catch (error) { return { content: `Waystation cannot read work: ${error.message}` }; }
        },
      });
      editor.add({
        name: "waystation_issue_get",
        description: "Read an issue and its current revision in the active project.",
        input: { type: "object", properties: { id: string }, required: ["id"], additionalProperties: false },
        execute: sessionTool(ctx, "get"),
      });
      editor.add({
        name: "waystation_issue_patch",
        description: "Apply a revision-checked issue edit in the active project.",
        input: { type: "object", properties: { id: string, revision: string, changes: issueChanges }, required: ["id", "revision", "changes"], additionalProperties: false },
        execute: sessionTool(ctx, "patch"),
      });
      const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
      const token = { epoch: string, generation: { type: "integer", minimum: 1 } };
      const issueTools = [
        ["create", "Create an issue in the active project.", object({
          type: string, name: string, project: { ...string, description: "Optional precondition; must match the active project." }, parent: optionalString, blocked_by: { type: "array", items: string },
          priority: issueChanges.properties.priority, status: { enum: ["observation", "open"] }, description: string, notes: string,
        }, ["type", "name"])],
        ["find", "Find issue IDs or titles, including closed and blocked issues, in a registered project.", object({ query: string, project: string }, [])],
        ["claim", "Claim ready work for the calling session.", object({ id: string }, ["id"])],
        ["release", "Release the calling session's claim using its epoch and generation.", object({ id: string, ...token }, ["id", "epoch", "generation"])],
        ["takeover", "Take over a claim using the previous owner and claim token.", object({ id: string, previousSession: string, ...token }, ["id", "previousSession", "epoch", "generation"])],
        ["transfer_preview", "Preview transfer of an active-project subtree to a registered destination.", object({ id: string, destination: string }, ["id", "destination"])],
        ["transfer_confirm", "Confirm a subtree transfer using the unchanged preview token.", object({ id: string, destination: string, token: string }, ["id", "destination", "token"])],
      ];
      for (const [name, description, input] of issueTools) {
        editor.add({ name: `waystation_issue_${name}`, description, input, execute: sessionTool(ctx, name.replaceAll("_", "-")) });
      }
      editor.add({
        name: "waystation_refresh",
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
      const text = `${marker} ${state} Use waystation_help(topic) for guidance, waystation_work() for work, and waystation_refresh() for current issues and knowledge.`;
      const index = event.system.findIndex((part) => part.text?.startsWith(marker));
      if (index < 0) event.system.push({ type: "text", text });
      else event.system[index] = { type: "text", text };
    });
  },
});
