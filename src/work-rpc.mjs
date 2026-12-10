import { Rpc } from "@opencode/plugin/rpc";

const string = { type: "string" };
const key = { type: "string", minLength: 1 };
const shape = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const row = {
  id: string,
  name: string,
  priority: { enum: ["P1", "P2", "P3", "P4", null] },
  blocked: { type: "boolean" },
};
const rows = { type: "array", items: shape(row) };
const errors = {
  location_mismatch: shape({}),
  session_unavailable: shape({}),
  project_unregistered: shape({}),
  read_failed: shape({}),
};

export const workRpc = Rpc.define({
  id: "waystation",
  methods: {
    work: {
      input: shape({ sessionID: key }),
      output: shape({ project: string, inProgress: rows, ready: rows }),
      errors,
    },
    issue: {
      input: shape({ sessionID: key, id: key }),
      output: shape({
        ...row,
        status: { enum: ["open", "in-progress"] },
        description: string,
        notes: string,
      }),
      errors: { ...errors, issue_unavailable: shape({}) },
    },
  },
  events: {},
});

function workRow({ id, name, priority, blocked }) {
  return { id, name, priority, blocked };
}

export async function registerWorkRpc(ctx) {
  // Import the store only on the server. The same contract runs in the TUI
  // when it is attached to another machine and has no local store.
  const [
    { readSnapshot, storePath }, { withStoreLock }, { decodeIssueBody }, { resolveStore },
    { readFileSync, constants }, { join },
  ] = await Promise.all([
    import("./work-query.mjs"), import("./store-init.mjs"), import("./issue-store.mjs"), import("./store-config.mjs"),
    import("node:fs"), import("node:path"),
  ]);

  async function atSession({ sessionID }, { error, signal }, read) {
    let directory;
    try {
      const session = await ctx.session.get({ sessionID });
      directory = session.location?.directory;
    } catch {
      return error("session_unavailable", "Open an active session to see its project work.", {});
    }
    if (!directory || directory !== ctx.location.directory) {
      return error("location_mismatch", "The session has moved. Reopen the work list from its active location.", {});
    }
    try {
      signal.throwIfAborted();
      const store = storePath(resolveStore());
      return withStoreLock(store, () => read(readSnapshot(store, directory), store));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not read the project store.";
      const type = message.startsWith("This repository is not registered.") ? "project_unregistered" : "read_failed";
      return error(type, message, {});
    }
  }

  await ctx.rpc.register(workRpc, {
    async work(input, context) {
      return atSession(input, context, ({ project, inProgress, ready }) => ({
        project,
        inProgress: inProgress.map(workRow),
        ready: ready.map(workRow),
      }));
    },
    async issue(input, context) {
      return atSession(input, context, ({ inProgress, ready }, store) => {
        const item = inProgress.find(({ id }) => id === input.id) ?? ready.find(({ id }) => id === input.id);
        if (!item) return context.error("issue_unavailable", "This issue is no longer in the work list.", {});
        const bytes = readFileSync(join(store, "issues", `${item.id}.md`), { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
        let body;
        if (item.description_bytes !== undefined || item.notes_bytes !== undefined) {
          body = decodeIssueBody(bytes, item);
        } else {
          // The work reader also accepts plain Markdown records without byte
          // framing. Their text after the validated header is the description.
          const text = bytes.toString("utf8");
          const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text);
          if (!header) throw new Error("The issue no longer has a valid header.");
          body = { description: text.slice(header[0].length).trim(), notes: "" };
        }
        return { ...workRow(item), status: item.status, ...body };
      });
    },
  });
}
