import { Rpc } from "@opencode/plugin/rpc";

const strings = (...keys) => ({
  type: "object",
  properties: Object.fromEntries(keys.map((key) => [key, { type: "string" }])),
  required: keys,
  additionalProperties: false,
});

export const contract = Rpc.define({
  id: "waystation-tui-contract-probe",
  methods: {
    work: {
      input: strings("sessionID"),
      output: strings("sessionID", "directory", "setupDirectory"),
      errors: { location_mismatch: strings("directory") },
    },
  },
  events: {},
});
