import { Model, Plugin, Provider } from "@opencode/plugin";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

// A marker from the host's context hook lets the loopback model route scripted
// responses to the actual calling session. It does not grant any authority.
export default Plugin.define({
  id: "knowledge-test-observer",
  async setup(ctx) {
    const providerID = Provider.ID.make("host-test");
    await ctx.provider.transform((editor) => editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Host test",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: process.env.HOST_TEST_MODEL_URL },
      },
      models: [Model.Info.default(providerID, Model.ID.make("mock"))],
    }));
    await ctx.session.hook("context", (event) => {
      event.system.push({ type: "text", text: `[host-test-session:${event.sessionID}]` });
    });
    // The fixture can reject a worker's real prompt admission to exercise the
    // dispatch-failure boundary. Ordinary test sessions remain unaffected.
    await ctx.session.hook("prompt", (event) => {
      const path = process.env.HOST_TEST_DISPATCH_FAULT;
      if (!path || !existsSync(path)) return;
      const fault = JSON.parse(readFileSync(path, "utf8"));
      if (fault.allow.includes(event.sessionID)) return;
      appendFileSync(`${path}.observed`, `${event.sessionID}\n`);
      throw new Error("fixture: worker prompt admission failed");
    });
  },
});
