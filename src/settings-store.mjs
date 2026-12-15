import { defaultWickModel, validWickModel } from "./wick-model.mjs";
import { readWickStateFile, writeWickStateFileLocked } from "./wick-state-files.mjs";

const settingsFile = ".settings.json";

function savedModel(store) {
  const value = readWickStateFile(store, settingsFile, 512);
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 1 || !Object.hasOwn(value, "wickModel") || !validWickModel(value.wickModel)) {
    throw new Error("Invalid saved Wick model");
  }
  return value.wickModel;
}

export function effectiveWickModel(store, fallback = defaultWickModel) {
  const model = savedModel(store) ?? fallback;
  if (!validWickModel(model)) throw new Error("WAYSTATION_WICK_MODEL must be a provider/model[#variant]");
  return model;
}

export function saveWickModelLocked(store, wickModel) {
  if (!validWickModel(wickModel)) throw new Error("Invalid Wick model");
  if (savedModel(store) !== wickModel) writeWickStateFileLocked(store, settingsFile, { wickModel });
  return wickModel;
}
