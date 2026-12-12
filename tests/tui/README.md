# Real terminal and RPC fixture

Run from the repository root with installed package dependencies, the
installed native OpenCode binary, and Linux `bwrap`, `tmux`, Python 3, Git,
and OpenSSL. `bwrap` needs unprivileged user and network namespaces. The harness
resolves the installed `opencode` from PATH, following symlinks and bin
shims to the real executable; set `OPENCODE_HOST_BIN` to override with an
absolute path.

```sh
OPENCODE_HOST_BIN=/absolute/path/to/opencode \
  OPENCODE_TUI_KEEP_FIXTURE=1 \
  node --test tests/tui-work.test.mjs
```

To isolate host compatibility from the product regression, add
`--test-name-pattern='TUI/RPC contract'` before the test path. Use
`--test-name-pattern='Waystation shows'` for the product test alone.

The harness packs only public fixture or manifest-listed source files, extracts
the package into a disposable `node_modules`, and loads it through `plugins` in
the fixture's `opencode.json`. No registry access is needed. The server listens
on an ephemeral loopback port inside a network namespace. Both the server and
the PTY see only fixture config, session storage, a disposable Git repository,
and read-only runtime dependencies. Product tests start a disposable Waystation
authority with a loopback HTTPS ingress in the same namespace. OpenCode gets
only the HTTPS origin and fixture CA, not `WAYSTATION_STORE` or the authority's
Unix socket. Fixture admin commands still use the store for seeding and
comparison. The tests do not submit model prompts.

The compatibility package exports `.` and `./tui` with `Plugin.define` for
each host. It registers a JSON Schema `Rpc.define` contract with `methods`
and `events` via `await ctx.rpc.register(contract, handlers)`. The TUI takes
the session ID from the host `session.panel` input, reads the session's
location using `context.data.session.get`, and uses
`context.client.rpc(contract).work({ sessionID }, { location })`. The server
gets the same session from `ctx.session.get({ sessionID })` and compares its
location with the location bound to plugin setup (`ctx.location`).
The terminal captures a `sidebar.content` contribution at 132 columns, a
side panel at 132 columns, and a fullscreen session panel at 70 columns.

`OPENCODE_TUI_KEEP_FIXTURE=1` prints the temporary directory and keeps the
terminal screen captures, server log and compatibility RPC responses. The
default removes these disposable files after each test.

To check an in-flight read during a native tab switch in one terminal:

```sh
OPENCODE_HOST_BIN=/absolute/path/to/opencode OPENCODE_TUI_KEEP_FIXTURE=1 \
  node --test tests/tui-switch.test.mjs
```

This test preopens Alpha and Beta tabs, holds the fixture's real Waystation
store lock, and checks `/proc/locks` for a pending read on that inode. It
switches to Beta before releasing the lock, then checks that only Beta
issues appear in the final panel and the intervening PTY output. It keeps
the session IDs, directories, pane identity and lock waiter in
`switch-evidence.json` when the fixture is kept.

To check the actual TUI selection reporter against the HTTPS authority and
reject legacy socket and untrusted TLS settings:

```sh
OPENCODE_HOST_BIN=/absolute/path/to/opencode \
  node --test tests/tui-selection.test.mjs
```
