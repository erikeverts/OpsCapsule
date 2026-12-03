import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { EXTENSION_HOST_API_VERSION } from "../../shared/extensions.js";
import type {
  RuntimePaths,
  TargetReadinessCheck,
} from "../../shared/contracts.js";
import type { ResolvedWorkspaceTarget } from "../workspace-registry.js";
import {
  discoverSshKeys,
  startSshAgentProxy,
} from "../credentials/ssh-agent.js";
import type { BuiltInExtensionDefinition } from "./host.js";

export const SSH_EXTENSION = "dev.opscapsule.ssh-agent";
export const sshAgentExtension: BuiltInExtensionDefinition = {
  manifest: {
    apiVersion: "opscapsule.dev/v1alpha1",
    kind: "Extension",
    metadata: {
      id: SSH_EXTENSION,
      version: "1.0.0",
      publisher: "OpsCapsule",
      name: "SSH agent",
      description:
        "Use host-agent keys assigned in Workspace Studio → Targets. Every process in that capsule can request signatures for the session.",
    },
    compatibility: {
      hostApi: EXTENSION_HOST_API_VERSION,
      opscapsule: ">=0.4.0 <1.0.0",
      platforms: ["darwin-arm64", "darwin-x64"],
    },
    execution: { mode: "built-in" },
    contributes: {
      readinessChecks: [
        { id: "ssh-agent", scope: "target", label: "Assigned SSH keys" },
      ],
    },
    permissions: {
      host: { sshAgent: "sign-with-assigned-ssh-keys", sshKnownHosts: "read-public-host-keys" },
      capsule: {
        sockets: [
          {
            id: "ssh-agent",
            scope: "target",
            label: "Session SSH agent socket",
          },
        ],
        environment: [{ name: "SSH_AUTH_SOCK", scope: "target" }],
      },
    },
  },
  targetServices: [],
};

async function hostAgentPath() {
  let path = process.env.SSH_AUTH_SOCK;
  if (!path) {
    const result = await promisify(execFile)(
      "/bin/launchctl",
      ["getenv", "SSH_AUTH_SOCK"],
      { timeout: 2000 },
    );
    path = result.stdout.trim();
  }
  if (!path || !isAbsolute(path)) throw new Error("No host SSH agent socket");
  return path;
}

export async function discoverMacSshKeys() {
  try {
    return { sshKeys: await discoverSshKeys(await hostAgentPath()) };
  } catch {
    return {
      sshKeys: [],
      sshAgentError:
        "Cannot reach the host SSH agent. Check SSH_AUTH_SOCK and load the key in the host agent.",
    };
  }
}

export async function inspectTargetSsh(
  resolved: ResolvedWorkspaceTarget,
  enabled: () => Promise<boolean>,
): Promise<
  | {
      check: TargetReadinessCheck;
      hostPath?: string;
      fingerprints?: string[];
    }
  | undefined
> {
  const ids = resolved.target.sshCredentials;
  if (!ids?.length) return;
  const refs = resolved.workspace.manifest.credentials.filter(
    (ref) => ids.includes(ref.id) && ref.kind === "ssh-agent",
  );
  const check: TargetReadinessCheck = {
    id: "ssh-agent",
    label: "Assigned SSH keys",
    status: "warning",
    detail: "",
    details: refs.map(
      (ref) => JSON.stringify(ref.name) + " · " + ref.fingerprint,
    ),
  };
  if (
    process.platform !== "darwin" ||
    resolved.target.isolation.mode !== "enforced"
  ) {
    check.detail = "SSH keys require enforced isolation on macOS.";
  } else if (!(await enabled())) {
    check.detail =
      "Enable SSH agent in Settings → Extensions to use these keys.";
  } else {
    try {
      const hostPath = await hostAgentPath();
      const available = new Set(
        (await discoverSshKeys(hostPath)).map((key) => key.fingerprint),
      );
      const missing = refs.filter(
        (ref) => !ref.fingerprint || !available.has(ref.fingerprint),
      );
      if (refs.length === ids.length && !missing.length) {
        const pinned = resolved.target.sshKnownHosts
          ?.split(/\r?\n/)
          .some((line) => line.trim() && !line.trim().startsWith("#"));
        check.status = pinned ? "pass" : "warning";
        check.detail = pinned
          ? `${refs.length} assigned SSH ${refs.length === 1 ? "key" : "keys"} available.`
          : "Assigned keys are available. Open the target’s SSH access section and add a trusted server.";
        return {
          check,
          hostPath,
          fingerprints: refs.map((ref) => ref.fingerprint!),
        };
      }
      check.detail =
        "Launching without SSH. Load all missing keys in the host agent.";
      check.details = missing.map(
        (ref) => JSON.stringify(ref.name) + " · " + ref.fingerprint,
      );
    } catch {
      check.detail =
        "Launching without SSH. The host SSH agent is unavailable.";
    }
  }
  return { check };
}

export async function prepareSessionSsh(
  runtime: RuntimePaths,
  hostPath: string,
  keys: string[],
  knownHosts: string,
) {
  const path = join(runtime.temp, "ssh-agent.sock");
  const bin = join(runtime.root, "bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const trust = join(runtime.temp, "ssh_known_hosts");
  await writeFile(trust, knownHosts.trim() + "\n", { mode: 0o600, flag: "wx" });
  // Git gets a proxy command from Sandbox Runtime. Plain ssh needs the same
  // transport. Its script runs inside the capsule and enforces target egress.
  const quoted = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const connector = join(runtime.temp, "ssh-connect");
  await writeFile(
    connector,
    '#!/bin/sh\nexec /bin/sh -c "$SRT_SSH_PROXY_COMMAND" sh "$@"\n',
    { mode: 0o700, flag: "wx" },
  );
  const shim = `#!/bin/sh
if [ -n "$SRT_SSH_PROXY_COMMAND" ]; then
  set -- -o ${quoted("ProxyCommand=" + quoted(connector) + " '%h' %p")} "$@"
fi
exec /usr/bin/ssh -F /dev/null -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=${quoted(trust)} -o UpdateHostKeys=no -o ForwardAgent=no -o IdentityFile=none "$@"
`;
  await writeFile(join(bin, "ssh"), shim, { mode: 0o700, flag: "wx" });
  const proxy = await startSshAgentProxy(path, hostPath, keys);
  runtime.sshAgentSocket = path;
  runtime.toolShimDirectory = bin;
  return proxy;
}

export async function activateTargetSsh(
  runtime: RuntimePaths,
  resolved: ResolvedWorkspaceTarget,
  workspaceState: string,
  enabled: () => Promise<boolean>,
  ask: (
    target: string,
    keys: string[],
  ) => Promise<{ allow: boolean; remember: boolean }>,
) {
  const offer = await inspectTargetSsh(resolved, enabled);
  if (!offer?.hostPath || !offer.fingerprints) return;
  const workspaceId = resolved.workspace.manifest.metadata.id;
  const targetId = resolved.target.id;
  const trust = resolved.target.sshKnownHosts ?? "";
  // Imported manifests describe desired keys. Local approval lives outside all
  // target-writable roots and is removed with the workspace.
  const directory = join(workspaceState, workspaceId, "ssh-approvals");
  const path = join(directory, targetId + ".sha256");
  const digest = createHash("sha256")
    .update(JSON.stringify([offer.fingerprints.slice().sort(), trust]))
    .digest("hex");
  if ((await readFile(path, "utf8").catch(() => "")) !== digest) {
    const choice = await ask(
      workspaceId + " / " + targetId,
      offer.check.details ?? [],
    );
    if (!choice.allow) return;
    if (choice.remember) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, randomUUID() + ".tmp");
      try {
        await writeFile(temporary, digest, { flag: "wx", mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  }
  if (await enabled())
    return prepareSessionSsh(
      runtime,
      offer.hostPath,
      offer.fingerprints,
      trust,
    );
}
