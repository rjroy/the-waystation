export const defaultWickModel = "openai/gpt-6.2-sol#medium";

export const validWickModel = (model) => typeof model === "string" && model.length <= 256 &&
  /^[a-z0-9_.-]+\/[a-z0-9_.:/-]+(?:#[a-z0-9_.-]+)?(?![\s\S])/i.test(model);
