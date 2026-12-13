import { debuglog } from "node:util";
import { assertOrdinaryWriter, prepareWorkerEnrollment } from "./knowledge-authority.mjs";
import { assignKnowledgeWorkerLocked, runKnowledgeOperationLocked } from "./knowledge-store.mjs";
import { commitKnowledgeFiles, readKnowledgeEpoch } from "./knowledge-transaction.mjs";
import { withStoreLock } from "./store-init.mjs";
import { projectRecords, readSnapshot, storePath } from "./work-query.mjs";
import { resolveProjectId } from "./project-records.mjs";
import { resolveStore } from "./store-config.mjs";

const log = debuglog("waystation");
const text = { type: "string" };
const address = { scope: text, path: text };
const grantFields = { proposal: text, generation: { type: "integer", minimum: 1 }, revision: text };
const change = {
  type: "object",
  properties: { operation: { enum: ["add", "patch", "remove"] }, ...address, revision: text, content: text },
  required: ["operation", "scope", "path"], additionalProperties: false,
};
const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
export const knowledgeGetInput = object(address, ["scope", "path"]);
export const knowledgePatchInput = object({ ...address, revision: text, content: text }, ["scope", "path", "revision", "content"]);
export const knowledgeToolDefinitions = [
  ["get", "Read knowledge at an explicitly named scope and path.", knowledgeGetInput],
  ["add", "Add knowledge at an explicitly named scope and path.", object({ ...address, content: text }, ["scope", "path", "content"])],
  ["patch", "Replace knowledge using its current revision.", knowledgePatchInput],
  ["remove", "Remove knowledge using its current revision.", object({ ...address, revision: text }, ["scope", "path", "revision"])],
  ["import", "Persist source as a pending project proposal and dispatch a curator.", object({ project: text, data: text }, ["project", "data"])],
  ["proposal_get", "Read a proposal in the active project.", object({ proposal: text }, ["proposal"])],
  ["proposal_edit", "Stage a candidate using the calling curator's assignment.", object({ ...grantFields, changes: { type: "array", items: change, minItems: 1, maxItems: 20 } }, ["proposal", "generation", "revision", "changes"])],
  ["accept", "Accept the assigned exact candidate as an independent reviewer.", object(grantFields, ["proposal", "generation", "revision"])],
  ["reject", "Reject the assigned exact candidate as an independent reviewer.", object({ ...grantFields, reason: text }, ["proposal", "generation", "revision", "reason"])],
  ["redispatch", "Create a new host worker for a pending proposal role.", object({ proposal: text, role: { enum: ["curator", "reviewer"] } }, ["proposal", "role"])],
];

function locked(location, action) {
  const store = storePath(resolveStore());
  return withStoreLock(store, () => action(store, readSnapshot(store, location, false).project));
}

function proposalForProject(store, project, sessionID, id) {
  const proposal = runKnowledgeOperationLocked(store, "proposal-get", { proposal: id }, { sessionID });
  if (proposal.project !== project) throw new Error("Proposal is outside the active project scope.");
  return proposal;
}

function executeLocked(location, sessionID, operation, input) {
  return locked(location, (store, project) => {
    if (["proposal-get", "proposal-edit", "accept", "reject"].includes(operation)) {
      proposalForProject(store, project, sessionID, input.proposal);
    }
    if (operation === "import" && resolveProjectId(projectRecords(store), input.project) !== project) {
      throw new Error("Import must target the active project.");
    }
    return runKnowledgeOperationLocked(store, operation, input, { sessionID });
  });
}

function dispatchState(proposal, role) {
  if (!["curator", "reviewer"].includes(role)) throw new Error("Invalid worker role.");
  if (proposal.status === "accepted") throw new Error("Accepted proposal cannot be reassigned.");
  if (role === "reviewer" && (proposal.status !== "pending" || !proposal.candidates.length)) {
    throw new Error("No pending proposal candidate to review.");
  }
  if (!Number.isSafeInteger(proposal.generation + 1)) throw new Error("Assignment generation exhausted.");
  return JSON.stringify({
    revision: proposal.revision,
    generation: proposal.generation,
    status: proposal.status,
    assignments: proposal.assignments,
  });
}

async function disposeUnassigned(ctx, workerID) {
  if (typeof ctx.session.remove !== "function") return "Unprompted worker could not be removed; it remains quarantined.";
  try {
    log("removing unassigned worker %s", workerID);
    await ctx.session.remove({ sessionID: workerID });
    log("removed unassigned worker %s", workerID);
    return "Unassigned worker removed.";
  } catch (error) {
    log("failed to remove unassigned worker %s: %s", workerID, error.message);
    return "Unprompted worker could not be removed; it remains quarantined.";
  }
}

async function dispatch(ctx, caller, proposalID, role) {
  const location = caller.location?.directory;
  const preflight = locked(location, (store, project) => {
    assertOrdinaryWriter(store, caller.id);
    const proposal = proposalForProject(store, project, caller.id, proposalID);
    return { store, epoch: readKnowledgeEpoch(store), state: dispatchState(proposal, role) };
  });
  log("creating %s worker for proposal %s", role, proposalID);
  const worker = await ctx.session.create({
    title: `Waystation ${role}: ${proposalID}`,
    location: { directory: location },
    ...(caller.model ? { model: caller.model } : {}),
  });
  if (typeof worker?.id !== "string" || !worker.id || worker.id === caller.id) {
    throw new Error("Host did not create a distinct worker at the requested location.");
  }
  // Fence the newly created identity before any assignment checks or disposal.
  // An unbound worker remains a worker even when host removal is unavailable.
  try {
    withStoreLock(preflight.store, () => {
      const enrollment = prepareWorkerEnrollment(preflight.store, worker.id);
      if (enrollment) commitKnowledgeFiles(preflight.store, [enrollment]);
    });
  } catch (error) {
    const disposition = await disposeUnassigned(ctx, worker.id);
    throw new Error(`Worker safety enrollment failed: ${error.message} ${disposition.replace("it remains quarantined", "its safety fence is not confirmed; operator action is required")}`);
  }
  if (worker.location?.directory !== location) {
    const disposition = await disposeUnassigned(ctx, worker.id);
    throw new Error(`Host created a worker at an unexpected location. ${disposition}`);
  }
  log("created %s worker %s for proposal %s", role, worker.id, proposalID);
  let grant;
  try {
    grant = locked(location, (store, project) => {
      assertOrdinaryWriter(store, caller.id);
      const proposal = proposalForProject(store, project, caller.id, proposalID);
      if (readKnowledgeEpoch(store) !== preflight.epoch || dispatchState(proposal, role) !== preflight.state) {
        throw new Error("Proposal or store changed during worker creation; redispatch required.");
      }
      return assignKnowledgeWorkerLocked(store, { proposal: proposalID, role }, worker.id);
    });
  } catch (error) {
    const disposition = await disposeUnassigned(ctx, worker.id);
    throw new Error(`${error.message} ${disposition}`);
  }
  const instruction = role === "curator"
    ? "Read the proposal with waystation_knowledge_proposal_get, then stage a candidate with waystation_knowledge_proposal_edit. Do not publish directly."
    : "Read the proposal with waystation_knowledge_proposal_get. Independently review its exact candidate and use waystation_knowledge_accept or waystation_knowledge_reject. Do not edit the candidate.";
  const prompt = `Waystation ${role} assignment: proposal ${proposalID}, generation ${grant.generation}, revision ${grant.revision}. ${instruction} Compare the exact candidate against the original source material and its meaning. Preserve conflicting claims; do not invent a resolution. Surface contradictions or disagreements to the operator for a decision.`;
  log("prompting %s worker %s for proposal %s generation %d", role, worker.id, proposalID, grant.generation);
  try {
    locked(location, (store, project) => {
      const proposal = proposalForProject(store, project, caller.id, proposalID);
      const current = proposal.assignments[role];
      if (!current || current.session !== grant.session || current.generation !== grant.generation ||
          current.revision !== grant.revision || readKnowledgeEpoch(store) !== grant.epoch) {
        throw new Error("Worker assignment changed before prompt; redispatch required.");
      }
    });
    await ctx.session.prompt({ sessionID: worker.id, text: prompt, resume: true });
    log("prompt admitted for worker %s proposal %s", worker.id, proposalID);
    return grant;
  } catch (error) {
    log("prompt failed for worker %s proposal %s: %s", worker.id, proposalID, error.message);
    throw error;
  }
}

export function registerKnowledgeTools(ctx, editor) {
  for (const [name, description, input] of knowledgeToolDefinitions) {
    editor.add({
      name: `waystation_knowledge_${name}`, description, input,
      async execute(args, context) {
        try {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (!caller || caller.id !== context.sessionID) throw new Error("Calling session identity unavailable.");
          if (name === "redispatch") {
            return { content: JSON.stringify(await dispatch(ctx, caller, args.proposal, args.role)) };
          }
          const result = executeLocked(caller.location?.directory, caller.id, name.replaceAll("_", "-"), args);
          if (name !== "import") return { content: JSON.stringify(result) };
          try {
            const assignment = await dispatch(ctx, caller, result.id, "curator");
            return { content: JSON.stringify({ ...result, assignment }) };
          } catch (error) {
            log("curator dispatch failed for pending proposal %s: %s", result.id, error.message);
            return { content: JSON.stringify({ ...result, dispatchError: error.message, guidance: "Proposal remains pending; use waystation_knowledge_redispatch to retry." }) };
          }
        } catch (error) {
          return { content: `Waystation knowledge ${name} failed: ${error.message}` };
        }
      },
    });
  }
}
