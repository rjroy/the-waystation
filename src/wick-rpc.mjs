import { Rpc } from "@opencode/plugin/rpc";

const key = { type: "string", minLength: 1, maxLength: 256 };
const shape = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const unavailable = { guard_unavailable: shape({}) };
const session = shape({ sessionID: key });

export const wickRpc = Rpc.define({
  id: "waystation-wick",
  methods: {
    open: {
      input: shape({ project: key, model: shape({ providerID: key, id: key, variant: key }, ["providerID", "id"]) }),
      output: session,
      errors: unavailable,
    },
    close: { input: session, output: shape({}), errors: unavailable },
  },
  events: {},
});
