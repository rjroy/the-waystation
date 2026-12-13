import { Rpc } from "@opencode/plugin/rpc";
import { repositoryForLocation } from "./github-repository.mjs";
import { canonicalIssue, canonicalProject, requireServiceConfig, serviceConfigurationKey, serviceEnvironment,
  serviceWork, serviceWorkIssue } from "./service-client.mjs";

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
      output: {
        ...shape({ project: { anyOf: [string, { type: "null" }] }, inProgress: rows, ready: rows }),
        properties: { project: { anyOf: [string, { type: "null" }] }, inProgress: rows, ready: rows, projectName: string },
      },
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
        const latestDirectory = await sessionDirectory();
        signal.throwIfAborted();
        if (serviceConfigurationKey(serviceEnvironment(serviceOptions)) !== config ||
            latestDirectory !== directory ||
            (!env.WAYSTATION_PROJECT && repositoryForLocation(directory) !== repository)) {
          throw new Error("Session or service scope changed");
        }
      };
      await unchanged();
      const work = await serviceWork(env, signal, repository, detail ? { references: [input.project ?? null, input.id] } : undefined);
      await unchanged();
      if (!detail) return work;
      const id = canonicalIssue(work, input.id);
      if (!work.project || (input.project !== undefined && canonicalProject(work, input.project) !== work.project) ||
          ![...work.inProgress, ...work.ready].some((row) => row.id === id)) {
        return error("issue_unavailable", "This issue is no longer in the work list.", {});
      }
      const issue = await serviceWorkIssue(id, env, signal, repository, work.project);
      await unchanged();
      return issue;
    } catch (cause) {
      if (cause?.code === "issue_unavailable") return error("issue_unavailable", "This issue is no longer in the work list.", {});
      return error("read_failed", "Could not read the active session's Waystation work.", {});
    }
  }

  await ctx.rpc.register(workRpc, {
    async work(input, context) {
      return serviceRead(input, context, false);
    },
    async issue(input, context) {
      return serviceRead(input, context, true);
    },
  });
}
