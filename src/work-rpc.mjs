import { Rpc } from "@opencode/plugin/rpc";
import { repositoryForLocation } from "./github-repository.mjs";
import { requireServiceConfig, serviceConfigurationKey, serviceEnvironment, serviceWork, serviceWorkIssue } from "./service-client.mjs";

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
      output: shape({ project: { anyOf: [string, { type: "null" }] }, inProgress: rows, ready: rows }),
      errors,
    },
    issue: {
      input: { ...shape({ sessionID: key, id: key }), properties: { sessionID: key, id: key, project: string } },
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

export async function registerWorkRpc(ctx, serviceOptions) {
  // Import the store only on the server. The same contract runs in the TUI
  // when it is attached to another machine and has no local store.
  const [
    { readSnapshot, storePath }, { withStoreLock }, { resolveStore }, { workRow, workIssue },
  ] = await Promise.all([
    import("./work-query.mjs"), import("./store-init.mjs"), import("./store-config.mjs"), import("./work-view.mjs"),
  ]);

  async function atSession({ sessionID }, { error, signal }, read) {
    let directory;
    try {
      const session = await ctx.session.get({ sessionID });
      if (!session || session.id !== sessionID) throw new Error("Session identity unavailable");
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

  async function serviceRead(input, context, detail) {
    const { error, signal } = context;
    const sessionDirectory = async () => {
      const session = await ctx.session.get({ sessionID: input.sessionID });
      if (!session || session.id !== input.sessionID) throw new Error("Session identity unavailable");
      if (!session.location?.directory || session.location.directory !== ctx.location.directory) throw new Error("Session location changed");
      return session.location.directory;
    };
    try {
      signal.throwIfAborted();
      const env = serviceEnvironment(serviceOptions);
      requireServiceConfig(env);
      const config = serviceConfigurationKey(env);
      const directory = await sessionDirectory();
      const repository = env.WAYSTATION_PROJECT ? null : repositoryForLocation(directory);
      const unchanged = async () => {
        signal.throwIfAborted();
        if (serviceConfigurationKey(serviceEnvironment(serviceOptions)) !== config ||
            await sessionDirectory() !== directory ||
            (!env.WAYSTATION_PROJECT && repositoryForLocation(directory) !== repository)) {
          throw new Error("Session or service scope changed");
        }
      };
      await unchanged();
      const work = await serviceWork(env, signal, repository);
      await unchanged();
      if (!detail) return work;
      if (!work.project || (input.project !== undefined && input.project !== work.project) ||
          ![...work.inProgress, ...work.ready].some((item) => item.id === input.id)) {
        return error("issue_unavailable", "This issue is no longer in the work list.", {});
      }
      const issue = await serviceWorkIssue(input.id, env, signal, repository, work.project);
      await unchanged();
      return issue;
    } catch {
      return error("read_failed", "Could not read the active session's Waystation work.", {});
    }
  }

  await ctx.rpc.register(workRpc, {
    async work(input, context) {
      if (serviceOptions) return serviceRead(input, context, false);
      return atSession(input, context, ({ project, inProgress, ready }) => ({
        project,
        inProgress: inProgress.map(workRow),
        ready: ready.map(workRow),
      }));
    },
    async issue(input, context) {
      if (serviceOptions) return serviceRead(input, context, true);
      return atSession(input, context, (snapshot, store) =>
        (input.project === undefined || input.project === snapshot.project ? workIssue(snapshot, store, input.id) : null) ??
          context.error("issue_unavailable", "This issue is no longer in the work list.", {}));
    },
  });
}
