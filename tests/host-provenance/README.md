# Native session provenance proof

This is a rerunnable, sanitized form of the native session proof for OpenCode
2.4.0 and 2.4.1. It uses the public server API and fixture-only Git projects.
It does not exercise this plugin or prove that a production admission gate
exists.

## Run

On Linux, install `bwrap`, Python 3, Git, `ip`, and `ss` under `/usr`, and
enable unprivileged user and network namespaces. Supply the **absolute path to
the actual native Linux executable**, not an npm wrapper or symlink requiring
other package files. The executable must be compatible with the system
libraries exposed from `/usr`. Supply each binary separately:

```sh
PROOF_TMPDIR=/path/to/disposable/parent bash tests/host-provenance/run.sh /absolute/path/to/opencode-2.4.0 2.4.0
PROOF_TMPDIR=/path/to/disposable/parent bash tests/host-provenance/run.sh /absolute/path/to/opencode-2.4.1 2.4.1
```

`PROOF_TMPDIR` must already exist; it defaults to `TMPDIR`, then `/tmp`. It
replaces the original proof's retired temporary locations. The script checks
the reported binary version and exits nonzero on failed assertions. Successful
runs end with `PASS`. No binary is included or downloaded.

The launcher creates a private temporary directory and removes it on exit.
Bubblewrap exposes only that directory, the selected executable, the probe,
and read-only `/usr`; it clears the inherited environment, gives the server
fresh HOME and XDG directories, and creates a private network namespace with
only loopback. It generates a one-run server password and uses no host
credentials. It runs a foreground server, never the host service. Traces,
database, and fixtures are disposable and are not checked in. Console output
may contain fixture paths and session IDs.

## What it checks

The probe checks server identity and fixture locations, then subscribes to
live `session.created` events before creating sessions. It correlates the
event's session, aggregate, project, and location with a trusted dispatch
that supplies no session ID. It restarts the server and shows that an old
session can be retrieved and resumed without a new creation event. The
fixture-only resumed execution is interrupted; no model is configured and
the sandbox has no external network.

It also demonstrates why the event alone is not admission authority: import
emits `session.created`, and an importer can supply the projected creation
time. Deleting and recreating an ID produces a different event ID but the same
aggregate and sequence zero. A trusted grant must be tied to the dispatch and
creation incarnation, and an unverifiable gap cannot safely establish one.
The proof additionally checks root and child location precedence and scoped
session lists. It uses the server's local OpenAPI response at runtime but
does not preserve it.

The stock public events are live-only for this proof. A surviving session ID,
its projected timestamp, or a creation event without trusted dispatch is not
proof of fresh trusted creation. This experiment does not establish a
transparent admission path for ordinary sessions after restore.
