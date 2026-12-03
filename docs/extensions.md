# Extensions

OpsCapsule's extension contract separates target-specific capabilities from the
core isolation application. The core owns workspaces, targets, capsules,
credentials, permission grants, and sandbox policy. An extension contributes
typed functionality and requests a bounded set of capabilities.

The current implementation includes a compile-time built-in host and has moved
the Colima container runtime behind its first versioned target-service
contract. It does not discover, install, or execute external extension
packages. Only the `built-in` execution mode is valid.

See [ADR 0011](adr/0011-secure-extension-contract.md) for the architecture and
[the extension threat model](extension-security.md) for the security boundary.

## Manifest

Extension manifests are strict, versioned documents:

```yaml
apiVersion: opscapsule.dev/v1alpha1
kind: Extension

metadata:
  id: dev.opscapsule.example
  name: Example extension
  version: 1.0.0
  publisher: Example publisher

compatibility:
  hostApi: opscapsule.dev/extension-host/v1alpha1
  opscapsule: ">=0.5.0 <1.0.0"
  platforms:
    - darwin-arm64

execution:
  mode: built-in
```

The complete Colima manifest is
[`examples/extensions/colima/extension.yaml`](../examples/extensions/colima/extension.yaml).
The trusted implementation and an equivalent compiled manifest are registered
by the application; the YAML remains the reviewable example, not a dynamically
loaded entry point.

`metadata.publisher` is a display claim, not verification. A future installer
will record the package source, digest, signature/provenance, and approval
outside the self-declared manifest.

## Contributions

Contributions describe functionality the core knows how to present and govern:

- `settings`: a schema inside the extension bundle and its configuration scope;
- `readinessChecks`: named results aggregated into core readiness UI;
- `actions`: named operations with read, write, or destructive risk;
- `taskSources`: normalized task feeds for a workspace or target;
- `contextSources`: normalized agent-context sources; and
- `targetServices`: implementations of a separately versioned service contract.

Contribution ids are stable and unique across all contribution categories
within an extension. Permission ids use a separate extension-wide namespace.
Contributions do not grant a permission and do not provide executable UI or
Electron IPC.

## Permissions

The manifest asks for permissions in two distinct zones:

```yaml
permissions:
  host:
    privateState: [target]
    commands: []
    network: []
    targetDirectories: []
    credentials: []
  capsule:
    sockets: []
    environment: []
```

- Host permissions govern what an extension activation may ask the core to do.
- Capsule permissions govern the exact resources the core may add to a target
  capsule because of that extension.

A parsed request is not an approval. The built-in host binds each activation to
an exact extension version, canonical manifest digest, and activation scope.
Colima and Scratchpad use their reviewed bundled permissions. Git identity
uses a persisted application grant for the effective Git author name and email.
A missing, invalid, or outdated grant skips its readiness and session setup.
Changing its version or manifest requires enabling it again.

The manifest cannot contain arbitrary filesystem or socket paths, command-line
shell expressions, environment values, or credentials. Permission vocabulary is
closed: unknown fields fail validation.

## Scope and lifecycle

Extensions are installed globally but enabled explicitly. In the current
compatibility layer, declaring `containerRuntime.provider: colima` on a target
enables the bundled Colima extension for that target. Settings and grants may
be application-, workspace-, or target-scoped. Its target service activates for
a particular capsule session.

The lifecycle phases are:

```text
installed -> disabled -> enabled -> activating -> active
                                      |            |
                                      v            v
                                    failed <- deactivating
```

Uninstall first revokes and deactivates running resources. Failure of a required
target service may block that capsule; failure of an optional task or context
source must remain isolated to that source.

## Host API

`opscapsule.dev/extension-host/v1alpha1` contains:

- an activation context bound to extension id, exact version, manifest digest,
  workspace/target/session identity, and granted permissions;
- schema-validated settings reads; and
- readiness-result reporting.

The Colima migration adds a separate
`opscapsule.dev/container-runtime/v1alpha1` target-service contract. The service
can prepare, start, stop, reset, and inspect persistent runtime state. Before
the core exposes its results, it verifies that every socket permission and
environment variable was declared by the extension manifest. The sandbox and
process environment consume only that validated resource set.

The host intentionally contains no generic filesystem, process, network,
credential, socket, renderer, or Electron operation. New authority classes
require an explicit core change and security review; arbitrary plugins do not
get to invent them.

## Capsule pane views

A bundled extension can declare a target-scoped `paneViews` contribution.
Scratchpad declares a `plain-text-note` presentation and requests private
target state. The host offers enabled, platform-compatible views when a
capsule starts. A user opens a view from the second shell's tab bar. Settings
changes apply to subsequent launches.

The core renders the presentation and implements its storage. The note IPC
accepts a live session ID and a registered view key. The main process resolves
the owning workspace, target, and extension before accessing a fixed file
under the workspace's private app state. The note grants no new capsule
mounts or agent context. Each target saves its tab order and selection locally.
On restore, only views available to the new capsule can open. Closing a tab
preserves the note, and deleting the
workspace removes it with the rest of the workspace state.

## Git identity

Git identity contributes an application checkbox and a target readiness check.
When enabled, it resolves the workspace inheritance policy before reading any
author information. The session receives a private Git configuration containing
the effective author name and email for its configured repositories, including
conditional identities. The core continues to resolve the Git executable
independently. Git authentication and signing are separate capabilities.

On first upgrade, installations with an existing workspace configuration
directory carry their Git policy forward to the original bundled manifest.
Fresh installs enable the extension explicitly. Disabling it removes the grant
and takes effect on subsequent readiness checks and capsule launches.

## SSH agent on macOS

1. Load a key in your host SSH agent and check its fingerprint with `ssh-add -l`.
2. In **Settings → Extensions**, choose **Allow and enable** for **SSH agent**.
3. In **Settings → Credentials**, add an **SSH agent key** and select its fingerprint. In **Workspace Studio → Credentials**, add the reusable credential to the workspace. You can also create a workspace- or target-scoped reference there. For **Target** scope, select **Assigned target** on the credential itself. Choosing a different target moves the assignment when you save.
4. In **Workspace Studio → Targets**, select the target and expand **SSH access**. Check its signing keys. Under **Trusted servers**, choose **Add host**, pick a server saved in `~/.ssh/known_hosts`, and select **Trust saved keys**. For a hashed entry, enter the hostname (and port if needed). You can also choose a trusted `known_hosts` file for that hostname. Only the selected server’s public keys are saved with the target. For a new server, verify its fingerprint through a trusted channel before adding it. Save the workspace.
5. Launch an enforced capsule. Review the keys in the native permission dialog. **Remember for this target** saves approval on this Mac for this set of keys and host entries. Choose **Launch without SSH** to skip it for this session.

Run `ssh-add -l` in a capsule to see its assigned, loaded identities. The agent pane and both terminals share that session’s socket. Git fetch, pull and push use the sandbox network policy and strict OpenSSH host verification. The OpenSSH shim reads the target’s public host entries. Its default is to reject unlisted and changed server keys.

Any process able to reach the session socket can request signatures with the assigned keys. Assignment applies across allowed network destinations. Host agent confirmation and expiry constraints still apply. The proxy checks each signing request, refuses key management, and closes existing connections when the session stops. Private keys stay in the host agent.

A target starts with zero assignments. A missing assigned identity or an unavailable host agent produces a readiness warning and the capsule launches without SSH. Key assignments take effect on the next launch. Disabled extensions, context-only targets, Linux, Windows and WSL receive no SSH socket. Socket isolation applies between enforced capsules. Context-only processes run with the host user’s permissions.

## Extension settings

Open **Settings → Extensions** to enable or disable a bundled extension for this
installation. Use **Configure** or select the enabled extension in the settings
sidebar to see its permissions, contributions and configured targets. **Edit
target settings** opens that target in Workspace Studio. Colima CPU, memory
and disk settings belong to individual targets.

Disabling an extension preserves its target configuration and persistent data.
Running capsules continue until stopped. A target that requires the disabled
extension reports a readiness failure and can launch again when the extension
is enabled or the requirement is removed from the target.

Extensions currently ship with OpsCapsule. Installing and uninstalling
third-party packages is outside the current host contract.
