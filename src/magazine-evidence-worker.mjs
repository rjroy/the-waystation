import { Worker, parentPort, workerData } from "node:worker_threads";
import { magazineEvidenceAuthority } from "./magazine-investigation.mjs";

// One serial, short-lived evidence authority per production job. Neither the
// model capability nor the provider reservation crosses this boundary.
if (parentPort && workerData?.magazineEvidence) {
  const { store, scope, knowledge, dashboardDirectory, exactScope } = workerData;
  const authority = magazineEvidenceAuthority(store, scope, knowledge, dashboardDirectory, { exactScope });
  parentPort.on("message", ({ id, operation, args }) => {
    try {
      let value;
      switch (operation) {
        case "open": value = { binding: authority.binding, directory: authority.directory }; break;
        case "read": value = authority.read(...args); break;
        case "revalidate": authority.revalidate(...args); break;
        case "verifyForCommit": authority.verifyForCommit(...args); break;
        default: throw new Error("Unknown evidence operation");
      }
      parentPort.postMessage({ id, value });
    } catch { parentPort.postMessage({ id, failed: true }); }
  });
}

export async function openMagazineEvidence({ store, scope, knowledge, dashboardDirectory, exactScope }) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { magazineEvidence: true, store, scope, knowledge, dashboardDirectory, exactScope },
  });
  const pending = new Map();
  let serial = 0, closed = false;
  const unavailable = () => new Error("Magazine evidence unavailable");
  function close() {
    closed = true;
    for (const { reject } of pending.values()) reject(unavailable());
    pending.clear();
  }
  worker.on("error", close);
  worker.on("exit", close);
  worker.on("message", ({ id, failed, value }) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (failed) request.reject(unavailable());
    else request.resolve(value);
  });
  function ask(operation, ...args) {
    if (closed || pending.size >= 26) throw unavailable();
    const id = ++serial;
    return new Promise((resolve, reject) => {
      worker.postMessage({ id, operation, args });
      pending.set(id, { resolve, reject });
    });
  }
  try {
    return {
      ...await ask("open"),
      read: (...args) => ask("read", ...args),
      revalidate: dependencies => ask("revalidate", dependencies),
      verifyForCommit: (dependencies, lockFd) => ask("verifyForCommit", dependencies, lockFd),
      close: () => worker.terminate(),
    };
  } catch (error) {
    await worker.terminate();
    throw error;
  }
}
