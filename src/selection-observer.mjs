import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const unknownRoute = Symbol("unknown route");

// Selection is a short-lived observation, not an authorization credential.
export function createSelectionObserver({
  readRoute,
  resolveTerminal,
  publish,
  now = () => performance.now(),
  renewMs = 10_000,
  publisherId = randomUUID(),
}) {
  if (!Number.isFinite(renewMs) || renewMs <= 0) throw new RangeError("renewMs must be positive");

  let disposed = false;
  let desired = unknownRoute;
  let revision = 0;
  let running = null;
  let sequence = 0;
  let lastAttempt = null;
  let possibleBinding = null;

  function sameScope(a, b) {
    return a?.coreId === b.coreId && a?.terminalId === b.terminalId;
  }

  async function drain() {
    while (!disposed) {
      const currentRevision = revision;
      const sessionId = desired;
      if (sessionId === unknownRoute) return;
      let terminal;
      try {
        terminal = await resolveTerminal();
      } catch {
        terminal = null;
      }
      if (disposed) return;
      if (currentRevision !== revision) continue;
      if (!terminal || typeof terminal.coreId !== "string" || !terminal.coreId.trim() ||
          typeof terminal.terminalId !== "string" || !terminal.terminalId.trim()) return;

      const scope = { coreId: terminal.coreId, terminalId: terminal.terminalId };
      if (sessionId === null && !sameScope(possibleBinding, scope)) return;

      const time = now();
      if (!Number.isFinite(time)) return;
      const sameAttempt = lastAttempt && sameScope(lastAttempt, scope) && lastAttempt.sessionId === sessionId;
      // Also throttle failed attempts. A changed route is never held behind this interval.
      if (sameAttempt && time - lastAttempt.time < renewMs) return;

      lastAttempt = { ...scope, sessionId, time };
      if (sessionId !== null) possibleBinding = scope;
      try {
        await publish({ ...scope, sessionId, publisherId, sequence: ++sequence });
        if (sessionId === null && sameScope(possibleBinding, scope)) possibleBinding = null;
      } catch {
        // An ambiguous failure may have reached the service. Retry only the latest state.
      }
      if (disposed || currentRevision === revision) return;
    }
  }

  function poll() {
    if (disposed) return Promise.resolve();
    let route;
    try {
      route = readRoute();
    } catch {
      route = undefined;
    }
    let next = unknownRoute;
    if (route && typeof route === "object" && !Array.isArray(route)) {
      if (route.type === "session" && typeof route.sessionID === "string" && route.sessionID.trim()) {
        next = route.sessionID;
      } else if (route.type === "home" || route.type === "plugin") {
        next = null;
      }
    }
    if (next !== desired) {
      desired = next;
      revision++;
    }
    if (!running) {
      running = drain().finally(() => { running = null; });
    }
    return running;
  }

  function dispose() {
    disposed = true;
  }

  return { poll, dispose };
}
