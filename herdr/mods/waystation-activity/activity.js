const PRIORITY = { blocked: 3, done: 2, working: 1, idle: 0 };
const REASON = { blocked: "Blocked", done: "Unread", working: "Working", idle: "Idle" };
export const inPossibilities = row => row.status === "working" || (row.status === "idle" && row.pinned);

const word = value => typeof value === "string" ? value.trim() : "";
const parts = values => values.filter(Boolean).join(" · ");
const terminalId = address => address.slice(address.lastIndexOf("/") + 1);
const terminalPinned = terminal => Boolean(terminal?.labels?.["herdr.pinned"]);

function machineOf(address) {
  const slash = address.indexOf("/");
  return slash < 0 ? null : address.slice(0, slash);
}

function titleOf(row, terminal, tab) {
  const harness = row.program?.name;
  const live = word(row.title)
    .replace(/^(?:(?:\[ [!.] \]|[✦✋⏳\u2800-\u28ff]\uFE0F?)[\s·-]+)+/u, "");
  const generic = [row.address, terminalId(row.address), harness, row.program?.key, row.app, "agent"]
    .some(value => word(value).toLowerCase() === live.toLowerCase());
  const meaningful = !generic && !/^(?:[~/\\]|\d+$|[a-z]:[\\/]|[\w.-]+@[\w.-]+(?::|$))/i.test(live);
  return (meaningful && live) || word(row.pane_name)
    || (tab?.named && word(tab.name)) || word(terminal?.name)
    || word(harness) || "Agent";
}

function attachDisambiguators(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify([inPossibilities(row), row.title, row.spaceName]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      const unique = (key, value) => value && group.every(other => other === row || other[key] !== value);
      row.detail = (unique("paneName", row.paneName) && row.paneName)
        || (unique("machine", row.machine) && row.machine)
        || (unique("tab", row.tab) && row.tabIndex > 0 && `Tab ${row.tabIndex}`)
        || (group.filter(other => terminalId(other.address) === terminalId(row.address)).length === 1
          ? terminalId(row.address) : row.address);
    }
  }
}

export function activityRows(agents, terminals, spaces, machines, selectedAgent, includeIdle = false) {
  const ready = new Set(machines.filter(machine => machine.layout === "ready").map(machine => machine.name));
  const byAddress = new Map(agents.map(agent => [agent.address, agent]));
  const terminalByAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
  const spaceById = new Map(spaces.map(space => [space.id, space]));
  const tabById = new Map(spaces.flatMap(space => (space.tabs ?? []).map(tab => [tab.id, tab])));
  const rows = new Map();

  function add(agent, owner, terminal, pane, status = agent.status) {
    if (!Object.hasOwn(PRIORITY, status) || rows.has(agent.address)) return;
    const pinned = pane ? Boolean(agent.pinned) : terminalPinned(terminal);
    if (status === "idle" && !(pinned || (includeIdle && pane))) return;
    const machine = machineOf(agent.address);
    if (!ready.has(machine) || (terminal && terminal.state !== "live")) return;
    const spaceName = word(owner.space_name) || word(spaceById.get(owner.space)?.name);
    const title = titleOf(agent, terminal, pane ? tabById.get(owner.tab) : undefined);
    const reason = REASON[status];
    const harness = word(agent.program?.name) || word(agent.app);
    rows.set(agent.address, {
      address: agent.address, pane, machine, title, reason, spaceName, harness,
      ownerSpace: owner.space, ownerMachine: machineOf(owner.address),
      status, pinned,
      focused: Boolean(agent.focused || selectedAgent === agent.address),
      program: agent.program, since: agent.since, seq: agent.seq,
      paneName: agent.pane_name, tab: owner.tab, tabIndex: owner.tab_index,
    });
  }

  for (const agent of byAddress.values()) {
    if (agent.pane) add(agent, agent, terminalByAddress.get(agent.address), agent.pane);
  }
  // Parking removes a pane, not the terminal's pin. A helper's raw "done" is
  // idle rather than native unread, and never changes its owner's status.
  for (const helper of terminalByAddress.values()) {
    const status = helper.status === "error" ? "blocked" : helper.status === "done" ? "idle" : helper.status;
    if (!helper.parent || byAddress.has(helper.address) || helper.state !== "live"
      || !Object.hasOwn(PRIORITY, status) || (status === "idle" && !terminalPinned(helper))) continue;
    const seen = new Set([helper.address]);
    let parent = helper.parent;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const owner = byAddress.get(parent);
      if (owner?.pane) {
        const ownerTerminal = terminalByAddress.get(parent);
        if (ready.has(machineOf(parent)) && (!ownerTerminal || ownerTerminal.state === "live")) {
          add(helper, owner, helper, null, status);
        }
        break;
      }
      parent = terminalByAddress.get(parent)?.parent;
    }
  }

  const list = [...rows.values()].sort((a, b) => PRIORITY[b.status] - PRIORITY[a.status]
    || Number(b.pinned) - Number(a.pinned) || (b.since ?? 0) - (a.since ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));
  attachDisambiguators(list);
  for (const row of list) {
    row.context = parts([row.spaceName, row.machine, row.harness]);
    row.label = parts([row.title, row.reason, row.context, row.detail, row.address === row.detail ? "" : row.address]);
  }
  return list;
}
