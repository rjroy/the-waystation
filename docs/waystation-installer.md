# Standalone Waystation installer

Use `scripts/waystation-install.mjs` from a trusted Waystation checkout to stage and activate a versioned deployment. This is separate from the [OpenCode package installer](ai-install.md). The script does not require Ansible or CI and does not download packages, initialize a store, install credentials, or change ingress.

## Prepare the payload

Use Linux with a systemd user manager, Node.js, util-linux `flock`, and `/usr/bin/python3`. Python is used to verify Linux Unix-socket peer credentials. Run as the account that owns the Waystation deployment, not as root. Install the checkout's locked dependencies before running the installer.

The release directory has exactly two entries:

```text
<artifact>/
  app/       Expanded npm package, with its production node_modules
  herdr/     layouts/waystation.json and the version's three Waystation mods
```

Take both trees from the same release. Include the packaged CLI executables and preserve their executable bits. Dependency symlinks must be relative and resolve inside `app/`; the installer rejects symlinks in the Herdr payload. Do not include environment files, credentials, stores, or host configuration.

```sh
node scripts/waystation-install.mjs stage \
  --artifact /absolute/release-input \
  --destination /absolute/releases/waystation-1.2.0-example
```

The destination's parent must already exist and be owned by the deployment user, with no group or world write access. Stage publishes to a new destination; it leaves an identical existing payload unchanged and refuses to overwrite different contents. Keep staged releases at their published paths. The service, CLI, and OpenCode configuration point directly into them.

An interrupted publisher can leave a `.<destination-name>.stage-lock` directory next to the destination. If `stage` reports `stage_busy`, first confirm no publisher is running. Only then remove that empty lock with `rmdir` and retry. Do not remove an already published release.

## Describe the host

For an upgrade, `appDir` is the **currently installed** application, not the candidate and not a `current` symlink. Start with the existing unit, CLI link, and OpenCode config. Do not replace them to make preflight pass.

```json
{
  "appDir": "/home/operator/releases/waystation-1.1.0/app",
  "openCodeConfig": "/home/operator/.config/opencode/opencode.json",
  "herdrHome": "/home/operator/.config/herdr",
  "service": {
    "unit": "/home/operator/.config/systemd/user/waystation-service.service",
    "unitSource": "/home/operator/dotfiles/units/waystation-service.service",
    "runtimeDir": "/run/user/1000",
    "store": "/home/operator/waystation-data/data",
    "socket": "/run/user/1000/waystation/service.sock",
    "ingress": "local"
  },
  "activation": {
    "cli": "/home/operator/.local/bin/waystation",
    "herdr": true
  }
}
```

The supported upgrade uses a user-owned unit registration symlink named `waystation-service.service`, pointing to `unitSource` outside the user unit search paths. The unit runs an absolute Node executable and the currently installed service entry point, using literal inline environment settings. Its store, socket, and ingress must match the host file; choose `tailscale` only if it is already the unit's recorded ingress. The effective unit must be running without drop-ins before an upgrade. An existing direct unit using an environment file can be inspected, but the installer does not convert or activate it.

OpenCode must already have one Waystation entry pointing to `appDir`, either as a string or as an object with a `package` field. The installer replaces only that package path. Keep project overlays and other copies of the plugin out of the managed scope. Existing plugin options and unrelated JSONC are preserved. The existing CLI link must resolve to `appDir/bin/waystation.mjs`.

Set `activation.herdr` to `true` to update the managed Waystation Herdr files. The installer leaves the selected layout, session state, unrelated mods, and existing user properties alone. It does not opt the profile into Wick or grant local store authority. See the [Herdr documentation](../herdr/README.md) for those settings.

### Fresh install

Use the same host settings shape with `"appDir": null` and an absolute `"node"` path in `service`, for example `"/usr/bin/node"`. Set `"ingress": "local"` and use the user manager's runtime directory, normally `/run/user/<uid>`. Put the socket one directory below it, for example `/run/user/1000/waystation/service.sock`. Prepare the private authority store separately before applying. If it does not exist, follow the [store runbook](ai-install.md#3-initialize-once-and-register-projects) using `node "$release/app/bin/waystation.mjs"` as your CLI. The installer never replaces or initializes the store.

The CLI link, socket, unit registration and unit source must not exist. The registration, source, CLI and OpenCode config parents must already exist and be controlled by the deployment user. Provision `default.target.wants/` as a sibling of the unit in the user unit directory. The installer adds only the managed Waystation link there so the service starts with that user manager. It does not enable linger. Start with no existing Waystation OpenCode entry; the installer adds one with the configured store, creating the selected config file if absent. If a Herdr update is requested, existing settings and unrelated files still belong to the operator.

Treat disagreement with this baseline as drift, not permission to overwrite an existing installation. For a later upgrade, use the staged release's `app/` as the current `appDir` and omit the fresh-only `service.node` field.

## Activate and verify

Use absolute paths in `host.json`. Inspect the staged release and host settings before applying:

```sh
node scripts/waystation-install.mjs plan --artifact "$release" --config "$host"
```

Review the targets, current and next release, ingress, and any Herdr actions. `plan` does not write anything. It checks the supplied paths and unit files; apply also checks the effective user manager before publishing. Save the `activation.digest` separately from the transaction receipt. If an activation digest is missing, the reported plan is inspection-only.

Use a new receipt path in an existing private directory (mode `0700`), separate from the artifact and managed configuration:

```sh
node scripts/waystation-install.mjs apply \
  --artifact "$release" --config "$host" --receipt "$receipt" --approve "$digest"
node scripts/waystation-install.mjs verify \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Commands return JSON and exit nonzero on rejection. Keep the receipt private: it contains the before and after contents needed to restore managed files, which can include sensitive configuration. Keep the original host settings, receipt, digest, and release directories to verify, repeat, or roll back the same transaction.

Apply reloads unit definitions in the user manager and starts or restarts only the Waystation unit. It verifies the Waystation main process and connects to the configured Unix socket to check its peer credentials before publishing Herdr changes. It does not restart Herdr or OpenCode. OpenCode watches supported config paths, but verification of the managed entry alone is not proof that a running host has loaded it. Check plugin loading from a registered project using the existing [OpenCode verification steps](ai-install.md#5-verify-and-hand-off). Do not interrupt running sessions.

In a private OpenCode v2.5.1 rehearsal, replacing the watched config switched between two staged builds and back without changing the server PID or session ID. This verified plugin and tool registration, not continuity of an in-progress model response.

Repeating an approved, completed apply with the same receipt is a no-op if the release and installed files still match. To check whether the service is currently ready, run `verify`. For a later upgrade, make a new host settings file with the then-current `appDir` and use a new receipt. Keep the earlier host settings file unchanged for recovery.

## Roll back

```sh
node scripts/waystation-install.mjs rollback \
  --config "$host" --receipt "$receipt" --approve "$digest"
```

Use the original approval digest. For upgrades, retain the previous app at its original path. Rollback restores the approved previous files and service. For a fresh install, rollback stops the installed unit and removes its managed files and links, restoring any pre-existing managed file contents. It leaves stores, credentials, staged releases, and directories intact. It refuses conflicting edits. On a recovery-required error, keep the receipt and releases, stop other configuration writers, and inspect the error before retrying rollback.

Only run one deployment or recovery at a time. The installer serializes cooperating invocations with a lock and checks for drift, but it cannot atomically compare and replace every file against unrelated writers. Do not edit the target files or run dotfiles deployment, package updates, or Herdr configuration changes during cutover.
