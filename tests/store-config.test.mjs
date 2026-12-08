import assert from "node:assert/strict";
import test from "node:test";
import { resolveStore, setStoreOverride } from "../src/store-config.mjs";

test("resolveStore falls back to the environment value", () => {
  const previous = process.env.PROJMAN_STORE;
  process.env.PROJMAN_STORE = "/env/store";
  try {
    assert.equal(resolveStore(), "/env/store");
  } finally {
    if (previous === undefined) delete process.env.PROJMAN_STORE;
    else process.env.PROJMAN_STORE = previous;
  }
});

test("setStoreOverride ignores undefined and null", () => {
  setStoreOverride(undefined);
  setStoreOverride(null);
  assert.equal(resolveStore("/env/store"), "/env/store");
});

test("setStoreOverride rejects a relative or non-string path", () => {
  assert.throws(() => setStoreOverride("relative/store"), /absolute path/);
  assert.throws(() => setStoreOverride(42), /absolute path/);
});

test("an absolute override wins over the environment value", () => {
  setStoreOverride("/override/store");
  assert.equal(resolveStore("/env/store"), "/override/store");
  assert.equal(resolveStore(), "/override/store");
});