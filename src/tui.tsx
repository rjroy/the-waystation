import { Plugin } from "@opencode/plugin/tui";
import type { Context, PanelInput } from "@opencode/plugin/tui/context";
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core";
import { randomUUID } from "node:crypto";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor } from "solid-js";
import { resolveHerdrTerminal } from "./herdr-identity.mjs";
import { createSelectionObserver } from "./selection-observer.mjs";
import { requireServiceConfig, serviceEnvironment, serviceReportSelection } from "./service-client.mjs";
import { workRpc } from "./work-rpc.mjs";

const panelName = "waystation.work";
const refreshMs = 5_000;
const requestTimeoutMs = 8_000;
type Scope = { key: string; sessionID: string; location: { directory: string } };
type Row = { id: string; name: string; priority: "P1" | "P2" | "P3" | "P4" | null; blocked: boolean };
type Work = { project: string | null; projectName?: string; inProgress: Row[]; ready: Row[] };
type Issue = Row & { status: "open" | "in-progress"; description: string; notes: string };
type ReadState<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

function scopeFor(context: Context, sessionID: Accessor<string>) {
  return createMemo((): Scope | undefined => {
    const id = sessionID();
    const location = context.data.session.get(id)?.location;
    return location ? { key: `${id}\0${location.directory}`, sessionID: id, location } : undefined;
  }, undefined, { equals: (previous, next) => previous?.key === next?.key });
}

function messageFor(cause: unknown) {
  if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string") {
    return cause.message;
  }
  return "Could not reach Waystation. Try refreshing.";
}

function scopedRead<S extends { key: string }, T>(
  scope: Accessor<S | undefined>,
  read: (scope: S, signal: AbortSignal) => Promise<T>,
  interval?: number,
) {
  const [result, setResult] = createSignal<{ key: string; state: ReadState<T> }>();
  let refresh = () => {};
  createEffect(() => {
    const selected = scope();
    setResult();
    if (!selected) return;
    const owner = new AbortController();
    let busy = false;
    refresh = async () => {
      if (busy || owner.signal.aborted) return;
      busy = true;
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(requestTimeoutMs)]);
      try {
        const value = await read(selected, signal);
        if (!owner.signal.aborted && selected.key === scope()?.key) {
          setResult({ key: selected.key, state: { kind: "ready", value } });
        }
      } catch (cause) {
        if (!owner.signal.aborted && selected.key === scope()?.key) {
          setResult({ key: selected.key, state: { kind: "error", message: messageFor(cause) } });
        }
      } finally {
        busy = false;
      }
    };
    void refresh();
    const timer = interval === undefined ? undefined : setInterval(refresh, interval);
    onCleanup(() => {
      if (timer !== undefined) clearInterval(timer);
      owner.abort();
      refresh = () => {};
    });
  });
  const state = createMemo((): ReadState<T> => {
    const snapshot = result();
    if (!scope()) return { kind: "error", message: "The active session has no project location." };
    return snapshot?.key === scope()?.key ? snapshot!.state : { kind: "loading" };
  });
  const value = createMemo(() => {
    const current = state();
    return current.kind === "ready" ? current.value : undefined;
  });
  return { state, value, refresh: () => refresh() };
}

function projectWork(context: Context, scope: Accessor<Scope | undefined>) {
  return scopedRead(scope, (selected, signal): Promise<Work> =>
    context.client.rpc(workRpc).work({ sessionID: selected.sessionID }, { location: selected.location, signal }) as Promise<Work>, refreshMs);
}

function projectLabel(work: Work | undefined) {
  if (!work || work.project === null) return undefined;
  return work.projectName ?? work.project;
}

function oneLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function rowLabel(row: Row) {
  return [row.id, row.priority, row.blocked ? "[Blocked]" : null, oneLine(row.name)].filter(Boolean).join("  ");
}

function ReadMessage<T>(props: { context: Context; state: ReadState<T>; loading: string }) {
  const message = () => {
    const state = props.state;
    return state.kind === "error" ? state.message : props.loading;
  };
  return <text fg={props.context.theme.text.muted} wrapMode="word">{message()}</text>;
}

function Sidebar(props: { context: Context; sessionID: string; open: () => void }) {
  const context = props.context;
  const work = projectWork(context, scopeFor(context, () => props.sessionID));
  return (
    <box flexDirection="column" gap={1} marginTop={1}>
      <text fg={context.theme.text.base} attributes={TextAttributes.BOLD}>Project work</text>
      <Show when={work.value()} fallback={<ReadMessage context={context} state={work.state()} loading="Loading work…" />}>
        {(current) => (
          <box flexDirection="column">
            <text fg={context.theme.text.muted} wrapMode="none">
              {projectLabel(current()) ?? "No linked Waystation project"}
            </text>
            <text fg={context.theme.text.base}>
              In progress {current().inProgress.length}    Ready {current().ready.length}
            </text>
            <Show when={current().inProgress.find((row) => row.blocked)}>
              {(row) => <text fg={context.theme.text.muted} wrapMode="none">{row().id}  [Blocked]</text>}
            </Show>
          </box>
        )}
      </Show>
      <text fg={context.theme.text.muted} onMouseDown={(event) => { if (event.button === 0) props.open(); }}>
        Open project work
      </text>
    </box>
  );
}

function WorkGroup(props: {
  context: Context;
  heading: string;
  empty: string;
  items: Row[];
  currentID?: string;
  select: (id: string) => void;
}) {
  const theme = () => props.context.theme;
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={theme().text.base} attributes={TextAttributes.BOLD}>{props.heading}  ({props.items.length})</text>
      <Show when={props.items.length} fallback={<text fg={theme().text.muted}>{props.empty}</text>}>
        <For each={props.items}>
          {(row) => {
            const selected = () => row.id === props.currentID;
            return (
              <text
                id={`waystation-row-${row.id}`}
                height={1}
                wrapMode="none"
                truncate
                fg={theme().text.base}
                bg={selected() ? theme().background.raised.high : undefined}
                attributes={selected() ? TextAttributes.BOLD : TextAttributes.NONE}
                onMouseDown={(event) => { if (event.button === 0) props.select(row.id); }}
              >
                {`${selected() ? "> " : "  "}${rowLabel(row)}`}
              </text>
            );
          }}
        </For>
      </Show>
    </box>
  );
}

function IssueDetail(props: { context: Context; issue: Issue }) {
  const colors = () => props.context.theme.text;
  return (
    <box flexDirection="column" gap={1} flexShrink={0}>
      <box flexDirection="column">
        <text fg={colors().base} attributes={TextAttributes.BOLD} wrapMode="word">{oneLine(props.issue.name)}</text>
        <text fg={colors().muted} wrapMode="word">
          {[props.issue.id, props.issue.priority, props.issue.status === "open" ? "Ready" : "In progress", props.issue.blocked ? "Blocked" : null]
            .filter(Boolean).join("  ·  ")}
        </text>
      </box>
      <Show when={props.issue.description}>
        <box flexDirection="column">
          <text fg={colors().base} attributes={TextAttributes.BOLD}>Description</text>
          <text fg={colors().base} wrapMode="word">{props.issue.description}</text>
        </box>
      </Show>
      <Show when={props.issue.notes}>
        <box flexDirection="column">
          <text fg={colors().base} attributes={TextAttributes.BOLD}>Notes</text>
          <text fg={colors().base} wrapMode="word">{props.issue.notes}</text>
        </box>
      </Show>
      <Show when={!props.issue.description && !props.issue.notes}>
        <text fg={colors().muted}>No description or notes</text>
      </Show>
    </box>
  );
}

function WorkPanel(props: { context: Context; panel: PanelInput }) {
  const { context, panel } = props;
  const scope = scopeFor(context, () => panel.sessionID);
  const work = projectWork(context, scope);
  const items = createMemo(() => {
    const current = work.value();
    return current ? [...current.inProgress, ...current.ready] : [];
  });
  const [cursor, setCursor] = createSignal<{ scope: string; id: string }>();
  const [opened, setOpened] = createSignal<{ scope: string; id: string; project: string }>();
  let scroll: ScrollBoxRenderable | undefined;
  const currentID = createMemo(() => {
    const selected = cursor();
    return selected?.scope === scope()?.key && items().some((item) => item.id === selected?.id)
      ? selected?.id : items()[0]?.id;
  });
  const detailScope = createMemo(() => {
    const selected = opened();
    const current = scope();
    if (!selected || !current || selected.scope !== current.key || work.value()?.project !== selected.project ||
        !items().some((item) => item.id === selected.id)) return undefined;
    return { ...current, id: selected.id, project: selected.project, key: `${current.key}\0${selected.project}\0${selected.id}` };
  }, undefined, { equals: (previous, next) => previous?.key === next?.key });
  const detail = scopedRead(detailScope, (selected, signal): Promise<Issue> =>
    context.client.rpc(workRpc).issue({ sessionID: selected.sessionID, id: selected.id, project: selected.project },
      { location: selected.location, signal }) as Promise<Issue>, refreshMs);

  createEffect(() => {
    const selected = opened();
    if (selected && (selected.scope !== scope()?.key || (work.state().kind !== "loading" && !detailScope()))) setOpened();
  });
  createEffect(() => {
    const id = currentID();
    if (detailScope()) {
      scroll?.scrollTo(0);
    } else if (id) {
      scroll?.scrollChildIntoView(`waystation-row-${id}`);
    }
  });

  function inspect(id: string | undefined) {
    const active = scope();
    const project = work.value()?.project;
    if (!active || !project || !id || !items().some((item) => item.id === id)) return;
    setCursor({ scope: active.key, id });
    setOpened({ scope: active.key, id, project });
    panel.focus();
  }

  function move(delta: number) {
    if (detailScope()) {
      scroll?.scrollBy(delta);
      return;
    }
    const active = scope();
    if (!active) return;
    const list = items();
    const index = list.findIndex((item) => item.id === currentID());
    const selected = list[Math.max(0, Math.min(index + delta, list.length - 1))];
    if (selected) setCursor({ scope: active.key, id: selected.id });
  }

  context.keymap.layer(() => ({
    priority: 10,
    enabled: () => panel.focused,
    commands: [
      { id: "waystation.work.down", title: "Next issue or line", bind: "down", run: () => move(1) },
      { id: "waystation.work.up", title: "Previous issue or line", bind: "up", run: () => move(-1) },
      { id: "waystation.work.inspect", title: "Read issue details", bind: "enter", run: () => { if (!detailScope()) inspect(currentID()); } },
      { id: "waystation.work.refresh", title: "Refresh project work", bind: "r", run: () => { if (detailScope()) detail.refresh(); else work.refresh(); } },
      { id: "waystation.work.back", title: "Back or close project work", bind: "escape", run: () => { if (detailScope()) setOpened(); else panel.close(); } },
    ],
  }));

  return (
    <box flexDirection="column" paddingX={2} paddingY={1} minHeight={0} flexGrow={1} gap={1}>
      <box flexDirection="column" flexShrink={0}>
        <text fg={context.theme.text.base} attributes={TextAttributes.BOLD}>Project work</text>
        <Show when={projectLabel(work.value())}>
          {(label) => <text fg={context.theme.text.muted} wrapMode="none">{label()}  ·  Read only</text>}
        </Show>
      </box>
      <scrollbox flexGrow={1} minHeight={0} focusable={false} ref={(value) => { scroll = value; }}>
        <Show
          when={detailScope()}
          fallback={
            <Show when={work.value()} fallback={<ReadMessage context={context} state={work.state()} loading="Loading work…" />}>
              {(current) => current().project === null ? (
                <text fg={context.theme.text.muted}>No linked Waystation project for this session.</text>
              ) : (
                <box flexDirection="column" gap={1} flexShrink={0}>
                  <WorkGroup context={context} heading="In progress" empty="No issues in progress"
                    items={current().inProgress} currentID={currentID()} select={inspect} />
                  <WorkGroup context={context} heading="Ready" empty="No ready issues"
                    items={current().ready} currentID={currentID()} select={inspect} />
                </box>
              )}
            </Show>
          }
        >
          <Show when={detail.value()} fallback={<ReadMessage context={context} state={detail.state()} loading="Loading issue…" />}>
            {(issue) => <IssueDetail context={context} issue={issue()} />}
          </Show>
        </Show>
      </scrollbox>
      <text fg={context.theme.text.muted} flexShrink={0} wrapMode="word">
        {detailScope() ? "Up/Down scroll   R refresh   Esc back" : "Up/Down select   Enter details   R refresh   Esc close"}
      </text>
    </box>
  );
}

export default Plugin.define({
  id: "waystation",
  setup(context) {
    let disposeObserver = () => {};
    const readEnv = () => serviceEnvironment();
    const env = readEnv();
    if (env.WAYSTATION_SELECTION === "1" && env.WAYSTATION_PROJECT) {
      requireServiceConfig(env);
      const project = env.WAYSTATION_PROJECT;
      const observer = createSelectionObserver({
          readRoute: () => context.ui.router.current(),
          resolveTerminal: resolveHerdrTerminal,
          publish: (selection: Parameters<typeof serviceReportSelection>[0]) => {
            const current = readEnv();
            if (current.WAYSTATION_SELECTION !== "1" || current.WAYSTATION_PROJECT !== project) return Promise.resolve();
            return serviceReportSelection(selection, current);
          },
          publisherId: randomUUID(),
          renewMs: 10_000,
      });
      const poll = () => { void observer.poll().catch(() => {}); };
      poll();
      const timer = setInterval(poll, 500);
      disposeObserver = () => {
        clearInterval(timer);
        observer.dispose();
      };
    }

    function open() {
      if (!context.ui.panel.open(panelName)) {
        void context.ui.dialog.alert({ title: "Project work", message: "No linked Waystation project. Open a session in a registered repository." });
      }
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "waystation.work.open",
        title: "Open project work",
        group: "Waystation",
        description: "See in-progress and ready issues for the active project",
        palette: true,
        slash: { name: "waystation-work" },
        run: open,
      }],
    }));
    const removeSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Sidebar context={context} sessionID={input.sessionID} open={open} />,
    });
    const removePanel = context.ui.slot({
      append: "session.panel",
      render: (input) => (
        <Show when={input.name === panelName}>
          <WorkPanel context={context} panel={input} />
        </Show>
      ),
    });
    return () => {
      disposeObserver();
      context.ui.panel.close();
      removePanel();
      removeSidebar();
    };
  },
});
