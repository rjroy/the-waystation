import { div } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { focused, machines, panes, run, spaces, window } from "herdr";
import { projectIconDigest, spaceIconKey, writeCachedIcons } from "./cached-icons.js";
import { checkoutKey, coreRoutes, folderKey, folderMatch, folderOn, projectName, ready, routeFor, routeForAlias,
  ServiceRejection } from "./creation-cli.js";
import { icon } from "./menus.js";
import { observationFailure } from "./observation-cli.js";
import { readProjectIcon, stageProjectIcon } from "./project-icon.js";
import { closedSpaceMark, projectIconsOn, spaceAppearance, validMarkColor } from "./spaces.js";

const OFFLINE = "Can’t verify this machine. Reconnect it and try again.";
const REFRESH = "Refresh Creations";
const RETRY_DELAYS = [2_000, 4_000, 8_000, 16_000];
const DISCOVERY_BATCH = 4;
const IDENTIFY_INTERVAL = 60_000;
const ICON_POLL = 1_000;
const ICON_REFRESH = 30_000;
const ICON_BATCH = 6;
const MARKS = "creations.marks";
const CLOSED_FOLDS = "creations.closedFolded";

class Notice extends Error {}

export function focusedCheckout() {
  const focus = focused();
  if (!focus?.pane || typeof focus.terminal !== "string" || !focus.terminal || !focus.cwd) return null;
  const space = spaces().find(item => item.id === focus.space && item.active && item.tabs?.some(tab => tab.id === focus.tab));
  if (!space || !panes().some(pane => pane.focused && pane.pane === focus.pane && pane.tab === focus.tab &&
      pane.terminal === focus.terminal && pane.cwd === focus.cwd)) return null;
  const machine = space.machine ?? null;
  const slash = focus.terminal.indexOf("/");
  const terminalMachine = slash === -1 ? null : focus.terminal.slice(0, slash);
  if (terminalMachine !== machine || !folderOn(focus.cwd, machine)) return null;
  return { space: space.id, tab: focus.tab, pane: focus.pane, terminal: focus.terminal, folder: focus.cwd, machine };
}

const directoryKey = (folder, machineKey) => JSON.stringify([machineKey, folderKey(folder)]);
const overlaps = (spaces, previous) => [...spaces].some(id => previous?.has(id));
const disprovesIdentity = error => error instanceof ServiceRejection &&
  (error.code === "unregistered" || error.code === "checkout_changed");
const collectIcon = (map, key, digest) => map.set(key, !map.has(key) || map.get(key) === digest ? digest : null);

// Keep write safety separate from the revision-scoped display. A pending
// write still guards its origin if the user switches away and back.
export class RememberGuards {
  constructor() {
    this.entries = new Map();
  }

  forOrigin(origin) {
    const key = (target, route) => JSON.stringify([origin, route.systemId, folderKey(target.folder)]);
    return {
      has: (target, route) => this.entries.has(key(target, route)),
      begin: (target, route) => {
        const id = key(target, route);
        if (this.entries.has(id)) return null;
        const entry = { directory: directoryKey(target.folder, target.machine), pending: true };
        this.entries.set(id, entry);
        return keep => {
          if (keep) entry.pending = false;
          else this.entries.delete(id);
        };
      },
    };
  }

  observeSpaces(allSpaces) {
    if (!this.entries.size) return;
    const open = new Set(allSpaces.map(space => directoryKey(space.folder, space.machine ?? null)));
    for (const [key, entry] of this.entries) {
      if (!entry.pending && !open.has(entry.directory)) this.entries.delete(key);
    }
  }
}

export async function verifyObservationCheckout(cli, choice, pending) {
  const signature = JSON.stringify(choice);
  const current = () => {
    const win = window();
    return pending() && win?.active !== false && win?.visible !== false &&
      JSON.stringify(focusedCheckout()) === signature;
  };
  const changed = { category: "focus-changed", operation: "checkout.verify", level: "info" };
  if (!current()) return changed;
  let route;
  try { route = routeForAlias(await coreRoutes(), choice.machine); }
  catch { return current() ? { category: "routes-unavailable", operation: "herdr.routes" } : changed; }
  const unavailable = { category: "route-unavailable", operation: "checkout.verify" };
  if (!current()) return changed;
  if (!ready(route)) return unavailable;
  // The adapter inspects the live cwd and verifies the permanent core identity.
  // A saved mapping alone does not prove which repository is currently there.
  try {
    const project = await cli.identify(choice.folder, route);
    if (!current()) return changed;
    return ready(route) ? { project } : unavailable;
  } catch (error) {
    return current() ? observationFailure(error, "creation.identify") : changed;
  }
}

function matchingSpaces(allSpaces, linked, route) {
  return allSpaces.flatMap(space => {
    if ((space.machine ?? null) !== route.machine) return [];
    const match = folderMatch(space.folder, linked.folder);
    return match === "none" ? [] : [{ space, match }];
  });
}

function action(t, id, label, enabled, handler) {
  return Button.new(id).flex().items_center().justify_start().px(7).gap(7).h(28)
    .min_w(0).flex_none().rounded(6).border(1).border_color("#00000000")
    .text_size(12.5).text_color(enabled ? t.foreground : t.dim)
    .accessibility_label(label).disabled(!enabled).tab_stop(enabled)
    .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
      .focus(s => s.border_color(t.accent)).on_click(handler));
}

function readMarks() {
  try {
    return new Map(Object.entries(JSON.parse(localStorage.getItem(MARKS) ?? "{}") ?? {}).filter(([, mark]) =>
      typeof mark?.glyph === "string" && mark.glyph.length > 0 && mark.glyph.length <= 64 && validMarkColor(mark.color)));
  } catch { return new Map(); }
}

function readClosedFolds() {
  try {
    const ids = JSON.parse(localStorage.getItem(CLOSED_FOLDS) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === "string") : []);
  } catch { return new Set(); }
}

export class LinkedProjects {
  constructor(cli, current, currentIconScope, rememberGuards, cx) {
    this.cli = cli;
    this.current = current;
    this.currentIconScope = currentIconScope;
    this.iconScope = currentIconScope();
    this.checkouts = null;
    this.projectNames = new Map();
    this.launches = new Map();
    this.discovery = new Map();
    this.identifications = new Map();
    this.rememberGuards = rememberGuards;
    this.reportedDiscoveryFailures = new Set();
    this.marks = readMarks();
    this.closedFolded = readClosedFolds();
    this.routeRead = 0;
    this.routeEpoch = 0;
    this.routeLoss = new Map();
    this.visualCatalog = null;
    this.icons = new Map();
    this.iconReads = new Map();
    this.loadQuietly(cx);
    this.discoveryTimer = cx.timer.every(650, cx => this.discover(cx));
    this.refreshTimer = cx.timer.every(30_000, cx => {
      if (!this.current() || this.busy || this.probing) return;
      this.loadQuietly(cx);
    });
    this.iconTimer = cx.timer.every(ICON_POLL, cx => this.refreshIcons(cx));
  }

  cancel() {
    this.discoveryTimer.cancel();
    this.refreshTimer.cancel();
    this.iconTimer.cancel();
    this.clearIconSnapshot();
  }

  clearIconSnapshot() {
    writeCachedIcons(this.iconScope, new Map(), new Map());
  }

  spaceCandidates(row, allSpaces) {
    const route = routeFor(this.routes ?? this.visualCatalog?.routes, row.systemId);
    const candidates = (this.routes ? ready(route) : route?.connected) ? matchingSpaces(allSpaces, row, route)
      .filter(({ match }) => match === "exact").map(({ space }) =>
        ({ space, state: this.discovery.get(directoryKey(space.folder, route.machine)) })) : [];
    return { route, candidates };
  }

  visualSpaces(row, route, candidates) {
    // An inconclusive catalog read may preserve earlier artwork for these
    // exact Spaces. This proof must not be used for linked actions.
    const loss = this.visualCatalog?.loss ?? this.routeLoss;
    return candidates.flatMap(({ space, state }) => {
      const previous = this.currentProof(state, route, state?.visualIdentity, loss);
      return previous?.project === row.project && previous.spaces.has(space.id) ? [space] : [];
    });
  }

  publishIcons() {
    if (!this.current()) return;
    // A layout change retags the artwork only. The discovery and action
    // state belongs to the service, including unconfirmed write guards.
    const scope = this.currentIconScope();
    const projects = new Map();
    const live = new Map();
    const allSpaces = spaces();
    for (const [key, row] of this.checkouts ?? []) {
      const digest = projectIconDigest(this.verifiedIconPath(row, key));
      if (!digest) continue;
      // Distinct verified artwork for the same project is ambiguous for
      // project-only previews, even though each live Space can keep its own.
      collectIcon(projects, row.project, digest);
      const { route, candidates } = this.spaceCandidates(row, allSpaces);
      for (const space of this.visualSpaces(row, route, candidates)) {
        collectIcon(live, spaceIconKey(space), digest);
      }
    }
    writeCachedIcons(scope, projects, live, this.iconScope);
    this.iconScope = scope;
  }

  async refreshIcons(cx) {
    if (this.refreshingIcons || this.loadingCheckouts || !this.current() || !projectIconsOn() || !this.checkouts) return;
    this.invalidateUnavailableRoutes();
    for (const key of this.icons.keys()) if (!this.checkouts.has(key)) this.icons.delete(key);
    const now = Date.now();
    const due = [];
    for (const [key, row] of this.checkouts) {
      const route = routeFor(this.routes, row.systemId);
      if (!ready(route) || !folderOn(row.folder, route.machine)) continue;
      const loss = this.routeLoss.get(route.machine);
      const previous = this.icons.get(key);
      const retryAt = previous?.row === row && previous.machine === route.machine && previous.loss === loss
        ? previous.retryAt : 0;
      const identification = this.identifications.get(directoryKey(row.folder, row.systemId));
      const dueAt = Math.min(retryAt, identification?.result ? identification.result.at + IDENTIFY_INTERVAL : 0);
      if (dueAt <= now) due.push({ key, row, route, loss, dueAt });
    }
    if (!due.length) return;
    // A large inventory may take longer than the refresh period to visit.
    // First visits and the oldest due entries must outrank refreshed ones.
    const batch = due.sort((a, b) => a.dueAt - b.dueAt).slice(0, ICON_BATCH);
    this.refreshingIcons = true;
    for (const attempt of batch) this.iconReads.set(attempt.key, attempt);
    try {
      await Promise.all(batch.map(attempt => this.refreshIcon(attempt, cx)));
    } finally {
      this.iconReads.clear();
      this.refreshingIcons = false;
      this.publishIcons();
    }
  }

  async refreshIcon(attempt, cx) {
    const { key, row, route, loss } = attempt;
    const directory = directoryKey(row.folder, row.systemId);
    const openKey = directoryKey(row.folder, route.machine);
    const started = Date.now();
    const identification = await this.identifyDirectory(row.folder, route, loss);
    if (!identification) return;
    let identity = identification.result;
    const live = () => this.iconReads.get(key) === attempt && this.routeCurrent(route, loss) &&
      this.checkouts?.get(key) === row && projectIconsOn() && this.identifications.get(directory) === identification;
    const sameLifetime = () => {
      const open = this.openDirectories().get(openKey);
      return open ? overlaps(open.spaces, identification.spaces) : !identification.spaces?.size;
    };
    let newArtwork = false;
    const current = () => live() && identification.result === identity && (!newArtwork || sameLifetime());
    if (!current()) return;
    const entry = this.icons.get(key);
    const previous = entry?.row === row && entry.machine === route.machine ? entry : null;
    let root = identity.project === row.project ? identity.root : null;
    let result = { path: null };
    let retry = false;
    if (!identity.definitive || (identity.project === row.project && !root)) {
      result = { transient: true };
    } else if (root) {
      try {
        const readRoot = root;
        const { candidate, problem } = await readProjectIcon(root, route.machine);
        if (!live()) return;
        if (candidate) {
          newArtwork = previous?.path !== candidate.path || previous?.root !== root;
          // Discovery may have just completed before the first artwork tick.
          // A handoff is only valid for the same continuously Open directory.
          const recentOpenHandoff = !previous && identification.spaces?.size && identity.at >= started - 2 * ICON_POLL;
          const fresh = (identity.at >= started || recentOpenHandoff) &&
            Date.now() - identity.at <= 2 * ICON_POLL;
          if (newArtwork && (!fresh || !current() || identification.pending)) {
            if (await this.identifyDirectory(row.folder, route, loss, identity) !== identification || !live()) return;
            identity = identification.result;
            if (identity.definitive) root = identity.project === row.project ? identity.root : null;
          }
          if (!identity.definitive || (identity.project === row.project && !root)) {
            result = { transient: true };
          } else if (root === readRoot) {
            result = await stageProjectIcon(candidate, current);
          } else {
            retry = Boolean(root); // The verified root changed; read it on the next tick.
          }
        } else {
          result = { path: null, problem };
        }
      } catch { result = { transient: true, problem: "icon read failed" }; }
    }
    if (!current()) return;
    const shown = previous?.path ?? null;
    // An inconclusive result preserves only artwork verified earlier.
    const path = result.transient && (!root || root === previous?.root) ? shown : result.path ?? null;
    this.icons.set(key, { row, machine: route.machine, loss, retryAt: retry ? 0 : Date.now() + ICON_REFRESH,
      root: root ?? (result.transient ? previous?.root : null), path, problem: result.problem });
    if (result.problem && previous?.problem !== result.problem) {
      console.warn(`Waystation project icon (${row.project}): ${result.problem}`);
    }
    if (path !== shown) cx.notify();
  }

  iconPath(row, key) {
    return projectIconsOn() ? this.verifiedIconPath(row, key) : null;
  }

  verifiedIconPath(row, key) {
    const entry = this.icons.get(key);
    if (entry?.row !== row) return null;
    // A missed catalog read does not contradict the last bound core. Successful
    // catalog/alias checks prune entries whose bindings no longer match.
    return !this.routes || routeFor(this.routes, row.systemId)?.machine === entry.machine ? entry.path : null;
  }

  pruneIconRoutes(matches) {
    for (const [key, { row, machine }] of this.icons) {
      if (!matches(row.systemId, machine)) this.icons.delete(key);
    }
  }

  discardConflictingIcons(folder, systemId, project) {
    for (const [key, row] of this.checkouts ?? []) {
      if (row.systemId === systemId && row.project !== project && folderMatch(folder, row.folder) === "exact") {
        this.icons.delete(key);
        this.iconReads.delete(key);
      }
    }
  }

  loadQuietly(cx) {
    if (this.loadingCheckouts || !this.current()) return;
    this.loadingCheckouts = true;
    cx.spawn(async cx => {
      try { await this.readCheckouts(); }
      catch { return; } // An unavailable service should not interrupt ordinary Spaces.
      finally { this.loadingCheckouts = false; }
      this.discover(cx);
      cx.notify();
    });
  }

  task(cx, busy, fallback, work, refresh = false) {
    if (this.busy || !this.current()) return;
    this.busy = busy;
    this.notice = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        await work();
      } catch (error) {
        this.notice = { text: error instanceof Notice ? error.message : fallback, refresh: refresh && !(error instanceof Notice) };
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  load(cx) {
    if (this.probing || this.loadingCheckouts) {
      this.notice = { text: "Try refreshing in a moment.", refresh: true };
      cx.notify();
      return;
    }
    this.task(cx, "Refreshing Creations…", "Can’t refresh Creations.", () => this.readCheckouts(), true);
  }

  async readCheckouts() {
    // Inventory reads and discovery writes are serialized by loadingCheckouts,
    // busy and probing so a stale list cannot overwrite an in-flight remember.
    const previousRoutes = this.routes;
    const { rows: checkouts, projectNames } = await this.cli.listWithNames();
    // A missing core does not remove shared history. Don't supersede a
    // verification already in progress for a click with a background read.
    if (checkouts.size && !(this.loadingCheckouts && this.busy)) {
      try { await this.verifyRoutes(); }
      catch {} // Labels are advisory. Actions will always ask again.
    }
    if (!this.current()) return;
    this.reconcileHistory(checkouts, previousRoutes);
    const names = new Map();
    for (const [key, row] of checkouts) {
      const previous = this.checkouts?.get(key);
      if (previous?.folder === row.folder) checkouts.set(key, previous);
      const name = projectName(projectNames, row.project);
      if (name) names.set(row.project, name);
    }
    this.checkouts = checkouts;
    this.projectNames = names;
  }

  reconcileHistory(checkouts, previousRoutes) {
    const removed = new Set();
    for (const [key, row] of this.checkouts ?? []) {
      if (!checkouts.has(key)) removed.add(directoryKey(row.folder, row.systemId));
    }
    for (const key of removed) this.identifications.delete(key);
    for (const state of this.discovery.values()) {
      const systems = new Set([...state.repairs.keys(), ...state.writes.keys()]);
      for (const routes of [previousRoutes, this.routes]) {
        const route = routes && routeForAlias(routes, state.machine);
        if (route) systems.add(route.systemId);
      }
      if (state.identity) systems.add(state.identity.systemId);
      for (const systemId of systems) {
        let repair = state.repairs.get(systemId);
        if (removed.has(directoryKey(state.folder, systemId))) {
          // Change the repair object to revoke any proof obtained before this refresh.
          repair = { attempted: repair?.attempted ?? new Set() };
          state.repairs.set(systemId, repair);
        }
        if (repair) {
          for (const key of repair.attempted) if (checkouts.has(key)) repair.attempted.delete(key);
        }
      }
    }
  }

  async verifyRoutes() {
    const read = ++this.routeRead;
    const epoch = this.routeEpoch;
    let routes;
    try { routes = await coreRoutes(); }
    catch { throw new Notice(OFFLINE); }
    finally {
      if (read === this.routeRead) {
        const previous = this.routes;
        const next = routes ? {
          ...routes,
          localConnected: !(this.routeLoss.get(null) > epoch),
          remotes: routes.remotes.map(route => this.routeLoss.get(route.machine) > epoch
            ? { ...route, connected: false } : route),
        } : null;
        // Save only the last known visual binding across an inconclusive read.
        // Action proof and in-flight reads still lose their route below.
        if (next) this.visualCatalog = null;
        else if (previous) this.visualCatalog = { routes: previous, loss: new Map(this.routeLoss) };
        const lost = [];
        if (previous?.localConnected && (!next?.localConnected || previous.localId !== next.localId)) lost.push(null);
        for (const route of previous?.remotes ?? []) {
          const latest = routeFor(next, route.systemId);
          if (route.connected && (!latest?.connected || latest.machine !== route.machine)) lost.push(route.machine);
        }
        this.markRouteLoss(lost);
        this.routes = next;
        if (next) this.pruneIconRoutes((id, machine) => routeFor(next, id)?.machine === machine);
        this.invalidateUnavailableRoutes();
      }
    }
    if (read !== this.routeRead) throw new Notice(OFFLINE);
    return this.routes;
  }

  invalidateUnavailableRoutes(known = null) {
    if (known) this.pruneIconRoutes((id, machine) => {
      if (machine === null) return true;
      const matches = known.filter(item => item.name === machine || item.id === id);
      return matches.length === 1 && matches[0].name === machine && matches[0].id === id && matches[0].temporary === false;
    });
    if (!this.routes) return false;
    const available = new Set(machines().filter(slot => slot.layout === "ready").map(slot => slot.name));
    const removed = new Set(this.routes.remotes.filter(route => {
      if (!route.connected) return false;
      if (!available.has(route.machine)) return true;
      if (!known) return false;
      const matches = known.filter(machine => machine.name === route.machine || machine.id === route.systemId);
      return matches.length !== 1 || matches[0].name !== route.machine ||
        matches[0].id !== route.systemId || matches[0].state !== "connected";
    }).map(route => route.machine));
    const localLost = this.routes.localConnected && !available.has(null);
    if (!removed.size && !localLost) return false;
    // A ready slot with the same name later may belong to a different core.
    this.markRouteLoss(localLost ? [...removed, null] : [...removed]);
    this.routes = { ...this.routes, localConnected: this.routes.localConnected && !localLost,
      remotes: this.routes.remotes.map(route =>
        removed.has(route.machine) ? { ...route, connected: false } : route) };
    return true;
  }

  markRouteLoss(machines) {
    if (!machines.length) return;
    const epoch = ++this.routeEpoch;
    for (const machine of machines) this.routeLoss.set(machine, epoch);
    for (const [key, entry] of this.identifications) {
      if (machines.includes(entry.machine)) this.identifications.delete(key);
    }
  }

  routeCurrent(route, loss) {
    const latest = routeFor(this.routes, route.systemId);
    return this.current() && ready(latest) && latest.machine === route.machine &&
      this.routeLoss.get(route.machine) === loss;
  }

  openDirectories() {
    const directories = new Map();
    for (const space of spaces()) {
      const { folder, machine = null } = space;
      if (!folderOn(folder, machine)) continue;
      const key = directoryKey(folder, machine);
      if (!directories.has(key)) directories.set(key, { folder, machine, spaces: new Set() });
      directories.get(key).spaces.add(space.id);
    }
    return directories;
  }

  saved(target, route, project = null) {
    for (const row of this.checkouts.values()) {
      if (row.systemId === route.systemId && (!project || row.project === project) &&
          folderMatch(target.folder, row.folder) === "exact") return true;
    }
    return false;
  }

  currentProof(state, route, proof, loss = this.routeLoss) {
    return proof?.systemId === route.systemId && proof.loss === loss.get(route.machine) &&
      proof.repair === state.repairs.get(route.systemId) ? proof : null;
  }

  identity(state, route) {
    return this.currentProof(state, route, state?.identity);
  }

  async identifyDirectory(folder, route, loss, refresh = null) {
    if (!this.routeCurrent(route, loss)) return null;
    const key = directoryKey(folder, route.systemId);
    let entry = this.identifications.get(key);
    if (!entry || entry.machine !== route.machine || entry.loss !== loss) {
      entry = { machine: route.machine, loss };
      this.identifications.set(key, entry);
    }
    // Both consumers join the same read, including on expiry. A failed read
    // is a reconciliation outcome, not permission to use an earlier root.
    if (!entry.pending && (!entry.result || entry.result === refresh || Date.now() - entry.result.at >= IDENTIFY_INTERVAL)) {
      entry.spaces = this.openDirectories().get(directoryKey(folder, route.machine))?.spaces;
      entry.pending = this.cli.identifyCheckout(folder, route, 45_000).then(
        identity => { entry.result = { ...identity, definitive: true, at: Date.now() }; },
        error => { entry.result = { project: null, root: null, definitive: disprovesIdentity(error), at: Date.now() }; },
      ).finally(() => { entry.pending = null; });
    }
    if (entry.pending) await entry.pending;
    return this.identifications.get(key) === entry && this.routeCurrent(route, loss) ? entry : null;
  }

  recordIdentity(state, route, loss, repair, project, definitive, at = Date.now()) {
    const proof = { project, loss, repair, systemId: route.systemId, at };
    state.identity = proof;
    if (!definitive) return;
    state.visualIdentity = project ? { ...proof, spaces: new Set(state.spaces) } : null;
    this.discardConflictingIcons(state.folder, route.systemId, project);
  }

  discoveryAction(target, route, state) {
    if (!ready(route)) return "route";
    const proof = this.identity(state, route);
    const saved = this.saved(target, route);
    const repair = state.repairs.get(route.systemId);
    const observed = this.identifications.get(directoryKey(target.folder, route.systemId))?.result;
    const contradicted = proof && observed && observed.at >= proof.at && observed.project !== proof.project;
    if ((saved || repair) && (!proof || contradicted || Date.now() - proof.at >= IDENTIFY_INTERVAL)) {
      return "identify";
    }
    if (proof && (!proof.project || this.saved(target, route, proof.project))) return null;
    // A success that the authority never lists gets one repair per identity.
    // A later authoritative listing clears that guard; mere write success does not.
    if (repair && proof && repair.attempted.has(checkoutKey({
      project: proof.project, systemId: route.systemId, folder: target.folder,
    }))) return null;
    if (this.rememberGuards.has(target, route)) return null;
    const write = state.writes.get(route.systemId);
    if (write?.blocked) return null;
    if (write && Date.now() < write.retryAt) return null;
    return "remember";
  }

  scheduleRetry(state) {
    state.retryAt = Date.now() + RETRY_DELAYS[state.backoff];
    state.backoff = Math.min(state.backoff + 1, RETRY_DELAYS.length - 1);
  }

  discover(cx) {
    if (!this.current()) return;
    if (this.invalidateUnavailableRoutes()) cx.notify();
    if (!this.checkouts) return;
    const open = this.openDirectories();
    // A closed row can keep its already verified picture, but not the
    // Open lifetime's identity or a lookup that is still in flight.
    for (const [key, state] of this.discovery) {
      if (open.has(key)) continue;
      this.discovery.delete(key);
      const route = this.routes && routeForAlias(this.routes, state.machine);
      if (route) this.identifications.delete(directoryKey(state.folder, route.systemId));
    }
    if (this.loadingCheckouts || this.busy || this.probing) return;
    const now = Date.now();
    const due = [];
    for (const [key, target] of open) {
      const route = this.routes && routeForAlias(this.routes, target.machine);
      const previous = this.discovery.get(key);
      if (route && !overlaps(target.spaces, previous?.spaces)) {
        const directory = directoryKey(target.folder, route.systemId);
        const entry = this.identifications.get(directory);
        if (entry && !overlaps(target.spaces, entry.spaces)) this.identifications.delete(directory);
      }
      if (!this.discovery.has(key)) {
        this.discovery.set(key, { folder: target.folder, machine: target.machine,
          retryAt: 0, backoff: 0, writes: new Map(), repairs: new Map() });
      }
      const state = this.discovery.get(key);
      if (state.spaces && !overlaps(target.spaces, state.spaces)) {
        state.identity = null;
        state.visualIdentity = null;
      }
      state.spaces = target.spaces;
      if (ready(route)) {
        const proof = this.identity(state, route);
        const visual = this.currentProof(state, route, state.visualIdentity);
        // Include Spaces seen while the directory is still verified, not
        // Spaces first seen during an uncertain or expired proof.
        if (proof?.project && visual?.project === proof.project && now - proof.at < IDENTIFY_INTERVAL) {
          visual.spaces = state.spaces;
        }
      }
      if (now >= state.retryAt && this.discoveryAction(target, route, state)) due.push([key, state]);
    }
    if (!due.length) return;
    this.probing = true;
    cx.spawn(async cx => {
      try {
        const routes = await this.verifyRoutes();
        if (!this.current() || this.routes !== routes || this.busy) return;
        const open = this.openDirectories();
        const requests = [];
        for (const [key, state] of due) {
          const target = open.get(key);
          if (!target || this.discovery.get(key) !== state) continue;
          const route = routeForAlias(routes, target.machine);
          const action = this.discoveryAction(target, route, state);
          if (action === "route") this.scheduleRetry(state);
          else if (action && requests.length < DISCOVERY_BATCH) {
            requests.push(this.inspectDirectory(key, target, route, state, action));
          }
        }
        await Promise.all(requests);
      } catch {
        for (const [, state] of due) this.scheduleRetry(state);
      } finally {
        this.probing = false;
        cx.notify();
      }
    });
  }

  async inspectDirectory(key, target, route, state, action) {
    const loss = this.routeLoss.get(route.machine);
    const repair = state.repairs.get(route.systemId);
    if (action === "identify") {
      const entry = await this.identifyDirectory(target.folder, route, loss);
      if (!entry || !this.routeCurrent(route, loss) || this.discovery.get(key) !== state ||
          state.repairs.get(route.systemId) !== repair) return;
      const { project, definitive, at } = entry.result;
      const open = this.openDirectories().get(key);
      if (!open || !overlaps(open.spaces, target.spaces)) return;
      this.recordIdentity(state, route, loss, repair, project, definitive, at);
      if (this.busy || this.discoveryAction(open, route, state) !== "remember") return;
      target = open;
    }
    await this.remember(target, route, loss, repair, state);
  }

  async remember(target, route, loss, repair, state) {
    const release = this.rememberGuards.begin(target, route);
    if (!release) return;
    if (!state.writes.has(route.systemId)) {
      state.writes.set(route.systemId, { backoff: 0, retryAt: 0, blocked: false });
    }
    const write = state.writes.get(route.systemId);
    let keepGuard = true;
    try {
      const { row, projectName } = await this.cli.rememberWithName(target.folder, route);
      if (!this.current()) return;
      keepGuard = false;
      const key = checkoutKey(row);
      if (!this.checkouts.has(key)) this.checkouts.set(key, row);
      if (projectName) this.projectNames.set(row.project, projectName);
      repair?.attempted.add(key);
      write.backoff = 0;
      write.retryAt = 0;
      if (this.routeCurrent(route, loss)) {
        this.recordRememberedIdentity(state, route, loss, repair, row.project);
      }
    } catch (error) {
      const code = error instanceof ServiceRejection ? error.code : "write_outcome_unknown";
      if (["verification_failed", "service_unreachable", "service_busy"].includes(code)) {
        // Nothing was dispatched. Cap the delay, not the number of attempts.
        keepGuard = false;
        this.scheduleRetry(write);
        return;
      }
      // Never replay an uncertain or definitively refused write while this directory stays open.
      write.blocked = true;
      keepGuard = ["write_outcome_unknown", "service_error"].includes(code);
      if (code === "unregistered" && this.routeCurrent(route, loss)) {
        this.recordRememberedIdentity(state, route, loss, repair, null);
      }
      const reason = ["writes_disabled", "write_outcome_unknown", "service_error"].includes(code)
        ? code : "refused";
      if (this.current() && code !== "unregistered" && !this.reportedDiscoveryFailures.has(reason)) {
        this.reportedDiscoveryFailures.add(reason);
        console.log(`Waystation creation.remember did not confirm a directory: ${reason}`);
      }
    } finally {
      release(keepGuard);
    }
  }

  recordRememberedIdentity(state, route, loss, repair, project) {
    if (this.discovery.get(directoryKey(state.folder, route.machine)) !== state) return;
    const key = directoryKey(state.folder, route.systemId);
    const entry = this.identifications.get(key);
    // Remember does not return the verified artwork root. Keep a matching
    // identification, but don't let an older or pending contradiction win.
    if (entry && (entry.pending || !entry.result?.definitive || entry.result.project !== project)) {
      this.identifications.delete(key);
    }
    this.recordIdentity(state, route, loss, repair, project, true);
  }

  observeSpaces(allSpaces) {
    if (!this.launches.size) return;
    const now = Date.now();
    for (const [key, pending] of this.launches) {
      if (pending.until <= now || allSpaces.some(space => (space.machine ?? null) === pending.machine &&
          folderMatch(space.folder, pending.folder) === "exact")) {
        this.launches.delete(key);
        if (this.notice?.launch === key) this.notice = null;
      }
    }
  }

  async withResolved(linked, act) {
    const routes = await this.verifyRoutes();
    const route = routeFor(routes, linked.systemId);
    if (!this.current() || !ready(route)) throw new Notice(OFFLINE);
    const loss = this.routeLoss.get(route.machine);
    // The adapter checks the exact directory and permanent core after the
    // route read. Once it replies there is no more asynchronous work before acting.
    const { row: checkout, projectName } = await this.cli.resolveWithName(linked);
    this.invalidateUnavailableRoutes();
    if (!this.routeCurrent(route, loss) || route.machine !== checkout.machine ||
        this.checkouts?.get(checkoutKey(linked)) !== linked) throw new Notice(OFFLINE);
    if (projectName) this.projectNames.set(checkout.project, projectName);
    act(checkout, route);
  }

  open(linked, cx) {
    const key = checkoutKey(linked);
    if (this.busy || this.checkouts?.get(key) !== linked) return;
    this.observeSpaces(spaces());
    if (this.launches.has(key)) {
      this.notice = { text: "Still opening this Space. Try again if it doesn’t appear.", launch: key };
      cx.notify();
      return;
    }
    this.task(cx, "Checking checkout…", "Can’t verify this checkout. Refresh and try again.", () =>
      this.withResolved(linked, (checkout, route) => {
        const matches = matchingSpaces(spaces(), checkout, route);
        if (matches.length > 1) throw new Notice("More than one Space matches. Select a Space below.");
        if (matches[0]?.match === "uncertain") {
          throw new Notice("A Space uses a differently spelled folder. Select it below.");
        }
        if (matches.length === 1) {
          const id = matches[0].space.id;
          if (typeof id !== "string" || !id) throw new Notice("Can’t verify this Space. Try again.");
          run("space.select", { id });
        } else {
          run("space.new", { name: this.projectNames.get(checkout.project) ?? checkout.project,
            folder: checkout.folder, machine: route.machine ?? "" });
          // run only queues the command. Keep the guard until Herdr shows the Space or the wait expires.
          this.launches.set(key, { until: Date.now() + 3_000, folder: checkout.folder, machine: route.machine });
        }
      }), true);
  }

  selectRemote(linked, id, cx) {
    if (this.checkouts?.get(checkoutKey(linked)) !== linked) return;
    this.task(cx, "Checking checkout…", "Can’t verify this checkout. Refresh and try again.", () =>
      this.withResolved(linked, (checkout, route) => {
        if (route.machine === null) throw new Notice(OFFLINE);
        const selected = spaces().find(space => space.id === id);
        const match = selected && matchingSpaces([selected], checkout, route)[0];
        if (match?.match !== "exact") throw new Notice("This Space no longer matches. Select a Space from the list.");
        run("space.select", { id });
      }), true);
  }

  target(systemId) {
    const route = routeFor(this.routes, systemId);
    const local = route?.machine === null;
    return {
      local, online: ready(route), named: Boolean(route?.machine),
      label: local ? "This computer" : route?.machine ?? `Machine ${systemId}`,
    };
  }

  toggleClosed(id, cx) {
    if (this.closedFolded.has(id)) this.closedFolded.delete(id);
    else this.closedFolded.add(id);
    try { localStorage.setItem(CLOSED_FOLDS, JSON.stringify([...this.closedFolded])); }
    catch {} // A session can still fold systems without local preferences.
    cx.notify();
  }

  closedRows(t, narrow, groups) {
    const cell = el => narrow ? h_flex().flex_none().justify_center().child(el) : el;
    const systems = [...groups].map(([id, rows]) => ({ id, rows, ...this.target(id) }))
      .sort((a, b) => Number(b.local) - Number(a.local) || Number(b.named) - Number(a.named) ||
        a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return systems.flatMap(({ id, rows, local, label, online }) => {
      const system = `${label}${online ? "" : " · Unavailable"}`;
      const device = icon(local ? "monitor" : "server", 13);
      const collapsed = this.closedFolded.has(id);
      const description = `${collapsed ? "Expand" : "Collapse"} Closed on ${system}`;
      const head = action(t, `closed-system-${id}`, description, true, (_e, cx) => this.toggleClosed(id, cx))
        .h(26).px(narrow ? 0 : 8).gap(narrow ? 4 : 7).text_size(11).text_color(t.dim).tooltip(description)
        .when(narrow, el => el.mt(4).w(32).justify_center())
        .child(device)
        .when(!narrow, el => el.child(div().min_w(0).flex_1().truncate().child(label))
          .when(!online, el => el.child(div().flex_none().child("Unavailable"))))
        .child(icon(collapsed ? "chevron-right" : "chevron-down", narrow ? 9 : 11));
      if (collapsed) return [cell(head)];
      const entries = rows.sort((a, b) => a.project.localeCompare(b.project) || a.folder.localeCompare(b.folder)).map(row => {
        const { project, folder } = row;
        const name = this.projectNames.get(project);
        const title = name ?? project;
        const key = checkoutKey(row);
        const nativeMark = this.marks.get(key);
        const mark = !name && nativeMark ? nativeMark : spaceAppearance(title, nativeMark?.color);
        return cell(action(t, `closed-creation-${key}`, `Open ${title} on ${system} in ${folder}`, !this.busy,
          (_e, cx) => this.open(row, cx))
          .tooltip(`${title} · ${system} · ${folder}`).h(narrow ? 26 : 30)
          .when(narrow, el => el.w(32).px(0).justify_center())
          .child(closedSpaceMark(t, mark, this.iconPath(row, key)))
          .when(!narrow, el => el.px(8).gap(9).child(div().flex_1().min_w(0).truncate().font_semibold().child(title))));
      });
      return [cell(head), ...entries];
    });
  }

  rows(t, narrow, allSpaces, colors) {
    this.invalidateUnavailableRoutes();
    this.observeSpaces(allSpaces);
    const output = [];
    const live = new Map();
    const cell = el => narrow ? h_flex().flex_none().justify_center().child(el) : el;
    const message = this.busy ?? this.notice?.text;
    if (message) {
      output.push(cell(div().flex_none().px(8).py(3).text_size(11.5).line_height("15px")
        .text_color(this.notice ? t.blocked : t.muted)
        .when(narrow, el => el.tooltip(message).accessibility_label(message)
          .child(icon(this.notice ? "x" : "clock", 14)))
        .when(!narrow, el => el.child(message))));
    }
    if (!this.busy && this.notice?.refresh) {
      output.push(cell(action(t, "creation-refresh", REFRESH, true, (_e, cx) => this.load(cx))
        .h(25).tooltip(REFRESH)
        .when(narrow, el => el.w(32).px(0).justify_center().text_size(10).child("Retry"))
        .when(!narrow, el => el.child(div().truncate().child(REFRESH)))));
    }
    if (!this.checkouts?.size) return { notices: output, dormant: [], live };

    const groups = new Map();
    const visuals = new Map();
    let marksChanged = false;
    for (const row of this.checkouts.values()) {
      const { route, candidates } = this.spaceCandidates(row, allSpaces);
      const verified = this.routes ? candidates.filter(({ space, state }) =>
        state?.spaces.has(space.id) && this.identity(state, route)?.project === row.project) : [];
      const iconPath = this.iconPath(row, checkoutKey(row));
      if (iconPath) {
        for (const space of this.visualSpaces(row, route, candidates)) visuals.set(space.id, iconPath);
      }
      if (!verified.length) {
        if (!groups.has(row.systemId)) groups.set(row.systemId, []);
        groups.get(row.systemId).push(row);
        continue;
      }
      const observed = verified.length === 1 ? verified[0] : verified.find(({ space }) => space.active);
      if (observed) {
        const { space } = observed;
        const key = checkoutKey(row);
        const mark = spaceAppearance(space.name, colors[space.id]);
        const previous = this.marks.get(key);
        if (previous?.glyph !== mark.glyph || previous.color !== mark.color) {
          this.marks.set(key, mark);
          marksChanged = true;
        }
      }
      for (const { space } of verified) {
        if (live.has(space.id)) continue;
        const name = verified.length === 1 ? this.projectNames.get(row.project) : undefined;
        const title = verified.length === 1 ? name ?? row.project : null;
        const select = title && space.machine ? cx => this.selectRemote(row, space.id, cx) : null;
        live.set(space.id, { title, name, select, iconPath });
      }
    }
    // Uncertain discovery may retain artwork for the same native Space, not
    // its linked title or selection action.
    for (const [id, iconPath] of visuals) if (!live.has(id)) live.set(id, { iconPath });
    if (marksChanged) {
      try { localStorage.setItem(MARKS, JSON.stringify(Object.fromEntries(this.marks))); }
      catch {} // An unavailable preference store must not hide native Spaces.
    }
    return { notices: output, dormant: this.closedRows(t, narrow, groups), live };
  }
}
