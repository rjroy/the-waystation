# Protected knowledge operations over HTTPS

Protected knowledge tools are an opt-in for a trusted OpenCode server. Keep
the host credential and daemon verifier separate. This documents configuration
shape, not permission to enable or deploy it.

## Configure the host and daemon

The daemon launcher accepts `WAYSTATION_KNOWLEDGE_HOSTS_FILE`, an absolute
JSON file mapping each `hostId` to the lowercase SHA-256 hex digest of that
host's token:

```json
{
  "<host-id>": "<64-character-lowercase-sha256-token-digest>"
}
```

The file must be a regular, single-link, non-symlink file owned by the daemon
UID, with no group/other permissions, and no larger than 128 KiB. Protected
knowledge also requires `WAYSTATION_APPLICATION_WRITE=1` on the daemon.
That flag enables application writes but does not authenticate a host.

On the OpenCode host, configure the plugin's absolute POSIX
`knowledgeHostFile` path and its HTTPS `serviceUrl`. Use the plugin's
`project` option if pinning a project; otherwise the session's GitHub
repository determines its scope. The credential file contains exactly these
three fields (use operator-provisioned values):

```json
{"hostId":"<host-id>","token":"<operator-provisioned-token>","serviceUrl":"https://waystation.example.ts.net"}
```

The credential's `serviceUrl` must match the configured HTTPS origin in its
normalized form, without a trailing slash, path, or explicit default port.
Legacy credentials with `serviceSocket` are not accepted. On migration or an
origin change, provision the HTTPS-bound credential separately; setting the
client URL or running the installer does not provision ingress or credentials.
The plugin credential file must be absolute, regular, owner-private, no more
than 4 KiB, and on a supported POSIX host. The daemon verifies the token
against its digest map. Invalid or unsafe files or configuration leave
protected tools unavailable. Requests use verified TLS and do not fall back
to a private socket or direct store access. HTTP/TLS transport debugging
disables protected requests to avoid credential exposure.

POSIX file permissions do **not** isolate arbitrary programs running as the
same account. Before deployment, the OpenCode server holding the token must
run with a protected OS/service identity and be isolated from arbitrary
same-account programs, model tools, and control APIs that could read or use
its credential. `chmod` alone is not that isolation. Windows credential loading
is intentionally unsupported; this does not affect the Herdr observation
adapter on Windows.

Trusted programs may assert session context for issue/claim calls; that
assertion is not proof of identity and does not grant claim authority by itself.
For protected knowledge, the daemon authenticates the configured host, while
the OpenCode server supplies the actual calling session and scope from host
context. Curator/reviewer authority is tied to assigned, host-qualified
OpenCode sessions; an ordinary host credential does not grant a curator or
reviewer role.

## Import and review workflow

`waystation_knowledge_import` stores a pending proposal and starts a curator.
Review requires separately dispatching a reviewer; the reviewer must be
independent and accept/reject the exact candidate revision. If import returns
a pending proposal with dispatch failure, inspect it and retry with
`waystation_knowledge_redispatch`. After changing host identity, redispatch
existing assignments: legacy grants do not match the new host-qualified
session identities.

Tests exercise HTTPS-bound host-file validation, protected request routing,
OpenCode session/scope binding, and worker dispatch. They do not establish
production identity isolation or a live deployment.
