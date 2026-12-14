import { Model, Plugin, Provider } from "@opencode/plugin";

export default Plugin.define({
  id: "wick-dashboard-native-provider",
  async setup(ctx) {
    const url = new URL(process.env.WICK_DASHBOARD_NATIVE_PROVIDER_URL);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/v1" ||
        url.username || url.password || url.search || url.hash) {
      throw new Error("The dashboard recording provider must be a loopback fixture");
    }
    const providerID = Provider.ID.make("wick-dashboard-native");
    await ctx.provider.transform((editor) => editor.add({
      info: {
        ...Provider.Info.empty(providerID),
        name: "Wick dashboard recording provider",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: url.href },
      },
      models: [Model.Info.default(providerID, Model.ID.make("mock"))],
    }));
  },
});
