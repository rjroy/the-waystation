import { div } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { focused, machines, panes, run, spaces, window } from "herdr";
import { checkoutKey, coreRoutes, folderMatch, folderOn, ready, routeFor, routeForAlias } from "./creation-cli.js";
import { icon } from "./menus.js";
import { closedSpaceMark, spaceAppearance, validMarkColor } from "./spaces.js";

const OFFLINE = "Can’t verify this machine. Reconnect it and try again.";
const REFRESH = "Refresh Creations";
const VISIT_DELAY = 900;
const RETRY_DELAY = 30_000;
const ROUTE_RETRIES = [2_000, 4_000, 8_000, 16_000];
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

const paneKey = ({ tab, pane, terminal }) => JSON.stringify([tab, pane, terminal]);

function exactCheckout(checkouts, systemId, folder) {
  const matches = [...checkouts.values()].filter(row =>
    row.systemId === systemId && folderMatch(folder, row.folder) !== "none");
  return matches.length === 1 && folderMatch(folder, matches[0].folder) === "exact" ? matches[0] : null;
}

export async function verifyObservationCheckout(cli, choice, pending) {
  const signature = JSON.stringify(choice);
  const current = () => {
    const win = window();
    return pending() && win?.active !== false && win?.visible !== false &&
      JSON.stringify(focusedCheckout()) === signature;
  };
  if (!current()) return null;
  const [routes, checkouts] = await Promise.all([coreRoutes(), cli.list(1_000)]);
  if (!current()) return null;
  const route = routeForAlias(routes, choice.machine);
  if (!ready(route)) return null;
  // Resolve inspects a saved root, not a child cwd where another repo may live.
  const row = exactCheckout(checkouts, route.systemId, choice.folder);
  if (!row) return null;
  const resolved = await cli.resolve(row, 2_000);
  if (!current() || resolved.machine !== choice.machine || !ready(route)) return null;
  // Discovery is independent. Recheck alias, readiness and mapping uniqueness
  // on fresh authority snapshots, without starting a watcher or writing a link.
  const [latestRoutes, latestRows] = await Promise.all([coreRoutes(), cli.list(1_000)]);
  const latestRoute = routeForAlias(latestRoutes, choice.machine);
  const latest = exactCheckout(latestRows, route.systemId, choice.folder);
  return current() && ready(latestRoute) && latestRoute.systemId === route.systemId &&
    latest?.project === resolved.project && latest.folder === resolved.folder ? resolved.project : null;
}

function matchingSpaces(allSpaces, linked, route, observed) {
  const key = checkoutKey(linked);
  return allSpaces.flatMap(space => {
    if ((space.machine ?? null) !== route.machine) return [];
    const proof = observed.get(space.id);
    const match = proof ? (proof.key === key ? "exact" : "none") : folderMatch(space.folder, linked.folder);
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
  constructor(cli, cx) {
    this.cli = cli;
    this.checkouts = null;
    this.launches = new Map();
    this.observed = new Map(); // one current checkout proof per native Space
    this.attempted = new Map(); // machine ID + cwd -> next retry on a later visit
    this.marks = readMarks();
    this.closedFolded = readClosedFolds();
    this.routeRead = 0;
    this.loadQuietly(cx);
    cx.timer.every(650, cx => this.discover(cx));
    cx.timer.every(30_000, cx => {
      if (!window()?.visible || this.busy || this.probing) return;
      if (!this.checkouts) this.loadQuietly(cx);
      else if (this.checkouts.size) cx.spawn(cx => this.refreshLabels(cx));
    });
  }

  loadQuietly(cx) {
    if (this.loadingCheckouts) return;
    this.loadingCheckouts = true;
    cx.spawn(async cx => {
      try { await this.readCheckouts(); }
      catch { return; } // An unavailable store should not interrupt ordinary Spaces.
      finally { this.loadingCheckouts = false; }
      cx.notify();
    });
  }

  task(cx, busy, fallback, work, refresh = false) {
    if (this.busy) return;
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
    if (this.probing) {
      this.notice = { text: "Try refreshing in a moment.", refresh: true };
      cx.notify();
      return;
    }
    this.task(cx, "Refreshing Creations…", "Can’t refresh Creations.", () => this.readCheckouts(), true);
  }

  async readCheckouts() {
    const checkouts = await this.cli.list();
    // A missing core does not remove saved projects.
    if (checkouts.size) await this.refreshLabels();
    this.checkouts = checkouts;
  }

  async verifyRoutes() {
    const read = ++this.routeRead;
    let routes;
    try { routes = await coreRoutes(); }
    catch { throw new Notice(OFFLINE); }
    finally {
      if (read === this.routeRead) {
        this.routes = routes ?? null;
        for (const [id, proof] of this.observed) {
          if (proof.machine !== null && routeFor(this.routes, proof.systemId)?.machine !== proof.machine) this.observed.delete(id);
        }
      }
    }
    if (read !== this.routeRead) throw new Notice(OFFLINE);
    return routes;
  }

  invalidateUnavailableRoutes(known = null) {
    if (!this.routes?.remotes.length) return false;
    const available = new Set(machines().filter(slot => slot.layout === "ready").map(slot => slot.name));
    const removed = new Set(this.routes.remotes.filter(route => route.connected && (
      !available.has(route.machine) ||
      (known && !known.some(machine => machine.name === route.machine && machine.id === route.systemId && machine.state === "connected"))
    )).map(route => route.machine));
    if (!removed.size) return false;
    // A ready slot with the same name later may belong to a different core.
    ++this.routeRead;
    this.routes = { ...this.routes, remotes: this.routes.remotes.map(route =>
      removed.has(route.machine) ? { ...route, connected: false } : route) };
    for (const [id, proof] of this.observed) if (removed.has(proof.machine)) this.observed.delete(id);
    return true;
  }

  async refreshLabels(cx = null) {
    if (this.refreshingLabels) return;
    this.refreshingLabels = true;
    try { await this.verifyRoutes(); }
    catch {} // Labels are advisory. Actions will always ask again.
    finally {
      this.refreshingLabels = false;
      cx?.notify();
    }
  }

  discover(cx) {
    if (this.invalidateUnavailableRoutes()) cx.notify();
    const win = window();
    const choice = win?.visible && win.active !== false && this.checkouts ? focusedCheckout() : null;
    if (!choice) { this.visit = null; return; }
    const signature = JSON.stringify(choice);
    const now = Date.now();
    if (this.visit?.signature !== signature) {
      this.visit = { signature, tryAt: now + VISIT_DELAY, routeBackoff: 0, done: false };
    }
    const visit = this.visit;
    if (now < visit.tryAt || visit.done || this.busy || this.probing || this.refreshingLabels) return;

    const known = this.routes && routeForAlias(this.routes, choice.machine);
    if (known && this.retryAt(known, choice) > now) return;
    this.probing = true;
    cx.spawn(async cx => {
      try {
        const route = routeForAlias(await this.verifyRoutes(), choice.machine);
        // Only the stable terminal that prompted this probe can authorize the link.
        const currentWindow = window();
        if (this.visit !== visit || !currentWindow?.visible || currentWindow.active === false ||
            JSON.stringify(focusedCheckout()) !== signature) return;
        if (!ready(route)) throw new Notice(OFFLINE);
        if (this.retryAt(route, choice) > Date.now()) return;
        visit.done = true;
        const seen = this.observed.get(choice.space);
        const verified = seen?.systemId === route.systemId && seen.signature === signature;
        const stored = verified ? this.checkouts.get(seen.key) : [...this.checkouts.values()].find(row =>
          row.systemId === route.systemId && folderMatch(choice.folder, row.folder) === "exact");
        // An exact saved root needs no new write. Subdirectories still need the CLI,
        // since another checkout could be nested there.
        if (stored && (!verified || stored.folder === seen.root)) {
          this.rememberSpace(choice, signature, stored);
          return;
        }
        const candidate = this.candidateKey(route, choice);
        this.attempted.delete(candidate);
        this.attempted.set(candidate, Date.now() + RETRY_DELAY);
        if (this.attempted.size > 64) this.attempted.delete(this.attempted.keys().next().value);
        const row = await this.cli.link(choice.folder, route);
        const key = checkoutKey(row);
        const prior = this.checkouts.get(key);
        if (prior && prior.folder !== row.folder) return;
        if (!prior) this.checkouts.set(key, row);
        this.rememberSpace(choice, signature, row);
        this.attempted.delete(candidate);
      } catch {
        // Keep waiting for the route at a capped interval. A rejected link ends this visit.
        if (!visit.done) {
          visit.tryAt = Date.now() + ROUTE_RETRIES[visit.routeBackoff];
          visit.routeBackoff = Math.min(visit.routeBackoff + 1, ROUTE_RETRIES.length - 1);
        }
      }
      finally {
        this.probing = false;
        cx.notify();
      }
    });
  }

  candidateKey(route, choice) {
    return JSON.stringify([route.systemId, choice.folder]);
  }

  retryAt(route, choice) {
    return this.attempted.get(this.candidateKey(route, choice)) ?? 0;
  }

  rememberSpace(choice, signature, row) {
    this.observed.set(choice.space, { ...choice, signature, key: checkoutKey(row), systemId: row.systemId, root: row.folder });
  }

  observations(allSpaces) {
    if (!this.observed.size) return this.observed;
    const bySpace = new Map(allSpaces.map(space => [space.id, space]));
    const byPane = new Map(panes().map(pane => [paneKey(pane), pane]));
    for (const [id, proof] of this.observed) {
      const space = bySpace.get(proof.space);
      const pane = byPane.get(paneKey(proof));
      if (!space?.tabs?.some(tab => tab.id === proof.tab) || (space.machine ?? null) !== proof.machine ||
          pane?.cwd !== proof.folder ||
          this.checkouts?.get(proof.key)?.folder !== proof.root) {
        this.observed.delete(id);
        continue;
      }
    }
    return this.observed;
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

  open(linked, cx) {
    const key = checkoutKey(linked);
    if (this.busy || this.checkouts?.get(key) !== linked) return;
    this.observeSpaces(spaces());
    if (this.launches.has(key)) {
      this.notice = { text: "Still opening this Space. Try again if it doesn’t appear.", launch: key };
      cx.notify();
      return;
    }
    this.task(cx, "Checking checkout…", "Can’t verify this checkout. Refresh and try again.", async () => {
      const routes = await this.verifyRoutes();
      const route = routeFor(routes, linked.systemId);
      if (!ready(route)) throw new Notice(OFFLINE);
      // Resolve checks both the root and the live core. Nothing awaits after it.
      const checkout = await this.cli.resolve(linked);
      if (this.routes !== routes || !ready(route) || route.machine !== checkout.machine) throw new Notice(OFFLINE);
      const allSpaces = spaces();
      const matches = matchingSpaces(allSpaces, checkout, route, this.observations(allSpaces));
      if (matches.length > 1) throw new Notice("More than one Space matches. Select a Space below.");
      if (matches[0]?.match === "uncertain") {
        throw new Notice("A Space uses a differently spelled folder. Select it below.");
      }
      if (matches.length === 1) {
        const id = matches[0].space.id;
        if (typeof id !== "string" || !id) throw new Notice("Can’t verify this Space. Try again.");
        run("space.select", { id });
      } else {
        run("space.new", { name: checkout.project, folder: checkout.folder, machine: route.machine ?? "" });
        // run only queues the command. Keep the guard until Herdr shows the Space or the wait expires.
        this.launches.set(key, { until: Date.now() + 3_000, folder: checkout.folder, machine: route.machine });
      }
    }, true);
  }

  selectRemote(linked, id, cx) {
    if (this.checkouts?.get(checkoutKey(linked)) !== linked) return;
    this.task(cx, "Checking checkout…", "Can’t verify this checkout. Refresh and try again.", async () => {
      const routes = await this.verifyRoutes();
      const route = routeFor(routes, linked.systemId);
      if (!ready(route) || route.machine === null) throw new Notice(OFFLINE);
      const checkout = await this.cli.resolve(linked);
      if (this.routes !== routes || !ready(route) || route.machine !== checkout.machine) throw new Notice(OFFLINE);
      const allSpaces = spaces();
      const selected = allSpaces.find(space => space.id === id);
      const match = selected && matchingSpaces([selected], checkout, route, this.observations(allSpaces))[0];
      if (match?.match !== "exact") throw new Notice("This Space no longer matches. Select a Space from the list.");
      run("space.select", { id });
    }, true);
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
      const entries = rows.sort((a, b) => a.project.localeCompare(b.project)).map(row => {
        const { project } = row;
        const key = checkoutKey(row);
        const mark = this.marks.get(key) ?? spaceAppearance(project);
        return cell(action(t, `closed-creation-${key}`, `Open ${project} on ${system}`, !this.busy,
          (_e, cx) => this.open(row, cx))
          .tooltip(`${project} · ${system}`).h(narrow ? 26 : 30)
          .when(narrow, el => el.w(32).px(0).justify_center())
          .child(closedSpaceMark(t, mark))
          .when(!narrow, el => el.px(8).gap(9).child(div().flex_1().min_w(0).truncate().font_semibold().child(project))));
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
    const proofs = this.observations(allSpaces);
    const claimed = new Map();
    const matches = [...this.checkouts.values()].map(row => {
      const route = routeFor(this.routes, row.systemId);
      const exact = ready(route) ? matchingSpaces(allSpaces, row, route, proofs).filter(({ match }) => match === "exact") : [];
      for (const { space } of exact) claimed.set(space.id, (claimed.get(space.id) ?? 0) + 1);
      return { row, exact };
    });
    let marksChanged = false;
    for (const { row, exact } of matches) {
      const verified = exact.filter(({ space }) => claimed.get(space.id) === 1);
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
        const title = verified.length === 1 ? row.project : null;
        const select = title && space.machine ? cx => this.selectRemote(row, space.id, cx) : null;
        live.set(space.id, { title, select });
      }
    }
    if (marksChanged) {
      try { localStorage.setItem(MARKS, JSON.stringify(Object.fromEntries(this.marks))); }
      catch {} // An unavailable preference store must not hide native Spaces.
    }
    return { notices: output, dormant: this.closedRows(t, narrow, groups), live };
  }
}
