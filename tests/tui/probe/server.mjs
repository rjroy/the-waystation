import { Plugin } from "@opencode/plugin";
import { contract } from "./rpc.mjs";

export default Plugin.define({
  id: "waystation-tui-contract-probe",
  async setup(ctx) {
    await ctx.rpc.register(contract, {
      async work({ sessionID }, { error }) {
        const session = await ctx.session.get({ sessionID });
        if (session.location?.directory !== ctx.location.directory) {
          return error("location_mismatch", "Location mismatch", { directory: ctx.location.directory });
        }
        return { sessionID: session.id, directory: session.location.directory, setupDirectory: ctx.location.directory };
      },
    });
  },
});
