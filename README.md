# OpsCapsule

An isolated workspace for cloud operations and agent-assisted work.

OpsCapsule is an early open-source experiment for running multiple customer or
project contexts side by side without sharing mutable AWS or Kubernetes state. It
is designed to be agent-agnostic and LLM-agnostic: an agent is a runtime launched
inside a capsule, not a framework embedded into the application.

## Iteration 4

The current iteration provides:

- a Workspace Studio for creating and editing manifests without hand-writing
  YAML;
- reusable workspace-level agent profiles with a workspace default and optional
  target overrides;
- managed OpenCode and Claude Code settings imports, plus a generic
  custom-command adapter;
- portable workspace instructions translated to `AGENTS.md`, `CLAUDE.md`, or
  an explicit environment path by the selected adapter;
- structured warnings for imported identity overrides, credentials, hooks,
  plugins, and MCP declarations;
- safe, per-session inheritance of effective Git name and email without
  mounting the user's Git configuration;
- a visible, non-mutating readiness report for agent, filesystem, and sandbox
  prerequisites before launch;
- persistent agent data, cache, and session state isolated by workspace, target,
  and profile;
- agent executable and sandbox-reachability checks before terminals start;
- form-based management of directories, AWS connections, Kubernetes contexts,
  agent profiles, targets, and isolation policies;
- generated stable ids for workspaces and their resources, plus version-control
  indicators for configured directories;
- discovery and workspace-scoped import of local AWS profiles and Kubernetes
  contexts, while excluding AWS access keys and login caches;
- per-workspace configuration directories and persistent, target-specific cloud
  CLI state;
- live validation and a generated YAML preview;
- revision-aware, atomic manifest saves that refuse to overwrite external edits;
- versioned YAML workspace manifests;
- multiple cloud connections, Kubernetes contexts, directories, and named targets
  per workspace;
- an AWS provider adapter behind a cloud-provider-neutral interface;
- concurrent target capsules with distinct environments, synthetic homes,
  temporary directories, and single-context kubeconfigs;
- OS-enforced filesystem and network policies for every terminal process;
- optional target-owned Colima Docker engines that expose one exact socket and
  only the target's configured directory mounts;
- three PTY-backed terminals per capsule: one agent runtime and two shells;
- a generic command runtime adapter for any interactive agent CLI;
- a sandboxed Electron renderer with a narrow, validated preload API; and
- automated checks for workspace isolation and IPC input validation.

On a target’s first launch, the lower-right pane starts on **Terminal**. Choose
**+ → Scratchpad** to open a target-local note. Switching tabs keeps the shell
running and collecting output. Each target remembers its open tabs and last
selected tab across capsule and app restarts. Closing the Scratchpad tab keeps
it closed on the next launch and preserves its note. Manage Scratchpad under
**Settings → Extensions**.

The included examples contain no credentials and use `.invalid` endpoints.
Provider and agent credential brokering, workspace metadata and reference
documents, identity preflight, release signing/notarization, and a full security
review are still required before production use.

## Development

Prerequisites are Node.js 24, npm, and the platform build tools
needed by `node-pty`.

Enforced isolation additionally requires:

- macOS: `rg` (ripgrep); or
- Linux: `bwrap`, `socat`, and `rg`.

Isolated Docker targets on macOS additionally require `colima` and the `docker`
CLI. Their container traffic uses VM egress and is not covered by the capsule's
process network filter; see [isolated containers](docs/container-runtimes.md).

Windows can parse the same manifests but currently requires explicit
`context-only` mode while its isolation backend is evaluated.

```sh
npm install
npm run dev
```

On macOS, the development command runs inside the dependency's `Electron.app`
bundle. The Dock icon is replaced at runtime, but Stage Manager and some window
previews may still show Electron's bundle icon. A packaged `OpsCapsule.app` will
use the supplied `assets/icons/macos/OpsCapsule.icns` throughout.

Useful checks:

```sh
npm test
npm run typecheck
npm run build
npm run verify:terminal-worker
```

The macOS packaging foundation builds an ad-hoc-signed application bundle and
ZIP/DMG artifacts. Tagged versions are published as clearly marked, unnotarized
GitHub prereleases for Apple Silicon; the release workflow can also be run
manually as a non-publishing build. OpsCapsule's own terminal worker uses
Electron's embedded Node.js; configured third-party agent commands remain
external dependencies.

```sh
# Build and verify the application bundle.
npm run package && npm run verify:package

# Or build the ZIP/DMG distributables, then verify their application bundle.
npm run make && npm run verify:package
```

See [packaging](docs/packaging.md) for artifact layout, release procedure,
verification, Gatekeeper expectations, and the remaining signing work.

See [workspace manifests](docs/workspace-manifests.md),
[ADR 0001](docs/adr/0001-electron-typescript-spike.md),
[ADR 0002](docs/adr/0002-workspace-targets-and-isolation.md),
[ADR 0003](docs/adr/0003-workspace-studio.md), and
[ADR 0004](docs/adr/0004-managed-workspace-resources.md) for current
configuration and decisions. The Iteration 4 agent-profile contract is described in
[agent profiles](docs/agent-profiles.md) and
[ADR 0005](docs/adr/0005-managed-agent-profiles.md). The application-owned
terminal runtime and `RunAsNode` decision are documented in
[ADR 0006](docs/adr/0006-terminal-utility-process.md). Windows support is
addressed in [ADR 0008](docs/adr/0008-windows-through-wsl.md). The proposed credential
broker, credential scopes, and the separation between operational and inference
identities are described in
[ADR 0007](docs/adr/0007-credential-broker-and-inference-identity.md), with
setup and testing steps in [credentials](docs/credentials.md). Non-secret
facts a workspace carries, and how they reach the agent, are described in
[workspace context](docs/workspace-context.md). Application settings, and how
themes are defined, are described in [preferences](docs/preferences.md). Safe
host Git identity inheritance is recorded in
[ADR 0009](docs/adr/0009-safe-host-git-configuration.md). Target-owned Docker
VMs and the decision not to expose a shared host daemon are documented in
[ADR 0010](docs/adr/0010-target-owned-container-runtimes.md).
The versioned contribution, permission, and lifecycle boundary for optional
capabilities is described in [extensions](docs/extensions.md),
[ADR 0011](docs/adr/0011-secure-extension-contract.md), and the
[extension threat model](docs/extension-security.md). The bundled Colima
runtime now uses that host boundary; OpsCapsule still does not load third-party
extension code.

On macOS, the built-in [SSH agent extension](docs/extensions.md#ssh-agent-on-macos)
lets an enforced capsule use the host-agent keys assigned to its target. Each
session gets its own socket and verified host entries for Git over SSH.
