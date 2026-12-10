import { Model, Plugin, Provider } from "@opencode/plugin";
import { appendFileSync, writeFileSync } from "node:fs";

// This plugin observes the host, not the plugin implementation. It also supplies
// a loopback-only model so the real session runner reaches its context hook.
export default Plugin.define({
  id: "waystation-host-test-observer",
  async setup(ctx) {
    const providerID = Provider.ID.make("host-test");
    const model = Model.Info.default(providerID, Model.ID.make("mock"));
    await ctx.provider.transform((editor) => editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Host test",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: process.env.HOST_TEST_MODEL_URL },
      },
      models: [model],
    }));
    const tools = await ctx.tool.list();
    writeFileSync(process.env.HOST_TEST_TOOLS, JSON.stringify(tools.map((tool) => ({
      id: tool.id,
      description: tool.description,
      hasInput: tool.input != null,
    }))));
    await ctx.session.hook("context", (event) => {
      appendFileSync(process.env.HOST_TEST_CONTEXT, `${JSON.stringify({
        system: event.system.map((part) => part.text ?? ""),
        tools: Object.keys(event.tools),
      })}\n`);
    });
  },
});
