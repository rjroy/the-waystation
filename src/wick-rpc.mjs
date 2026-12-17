import { Rpc } from "@opencode/plugin/rpc";
import { magazineKinds } from "./magazine-assignment.mjs";

const key = { type: "string", minLength: 1, maxLength: 256 };
const shape = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const unavailable = { guard_unavailable: shape({}) };
const session = shape({ sessionID: key });
const model = shape({ providerID: key, id: key, variant: key }, ["providerID", "id"]);
const capabilityLength = 43;
// OpenCode 2.5.1 disables JSON Schema patterns. Validate the alphabet at both runtime boundaries.
const evidenceToken = { type: "string", minLength: capabilityLength, maxLength: capabilityLength };
export const validMagazineEvidenceToken = (value) =>
  typeof value === "string" && value.length === capabilityLength && !/[^A-Za-z0-9_-]/.test(value);

export const wickRpc = Rpc.define({
  id: "waystation-wick",
  methods: {
    open: {
      input: shape({ project: key, model }),
      output: session,
      errors: unavailable,
    },
    close: { input: session, output: shape({}), errors: unavailable },
  },
  events: {},
});

export const magazineRpc = Rpc.define({
  id: "waystation-wick-magazine",
  methods: {
    identity: { input: shape({}), output: shape({ binding: key }), errors: unavailable },
    open: {
      input: shape({
        runID: key, deadline: { type: "integer", minimum: 1 }, model, binding: key, evidenceToken,
        assignment: { type: "string", enum: magazineKinds },
        provider: shape({ endpoint: { type: "string", maxLength: 512 }, model: key, revision: key }),
        promptDigest: { type: "string", minLength: 64, maxLength: 64 },
      }),
      output: session,
      errors: unavailable,
    },
    cancel: { input: shape({ runID: key, binding: key }), output: shape({}), errors: unavailable },
  },
  events: {},
});
