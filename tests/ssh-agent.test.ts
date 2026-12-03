import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { discoverSshKeys } from "../src/main/credentials/ssh-agent.js";
import {
  activateTargetSsh,
  inspectTargetSsh,
  prepareSessionSsh,
} from "../src/main/extensions/ssh-agent.js";
import { prepareIsolation } from "../src/main/isolation/prepare.js";
import {
  cleanupSandboxCommand,
  initializeSandboxRuntime,
  resetSandboxRuntime,
  wrapSandboxedLaunch,
} from "../src/main/isolation/sandbox-command.js";
import {
  buildWorkspaceEnvironment,
  cleanupWorkspaceRuntime,
  createWorkspaceRuntime,
} from "../src/main/runtime-directory.js";
import { WorkspaceRegistry } from "../src/main/workspace-registry.js";
import { parseWorkspaceManifest } from "../src/shared/workspace-schema.js";

const run = promisify(execFile);
const canEnforce =
  process.platform === "darwin" &&
  spawnSync("/usr/bin/sandbox-exec", [
    "-p",
    "(version 1) (allow default)",
    "/usr/bin/true",
  ]).status === 0 &&
  spawnSync("rg", ["--version"]).status === 0;

it("validates SSH assignments independently of inference and operational credentials", async () => {
  const base = await mkdtemp(join(tmpdir(), "oc-ssh-schema-"));
  try {
    const registry = new WorkspaceRegistry(base);
    await registry.initialize();
    const { manifest } = await registry.document("atlas");
    const a = manifest.targets[0]!;
    const ref = {
      id: "ssh-dev",
      kind: "ssh-agent" as const,
      fingerprint: "SHA256:" + "A".repeat(43),
      name: "Development",
      scope: "workspace" as const,
    };
    manifest.credentials.push(ref);
    a.sshCredentials = [ref.id];
    expect(() => parseWorkspaceManifest(manifest)).not.toThrow();
    a.sshCredentials = ["missing"];
    expect(() => parseWorkspaceManifest(manifest)).toThrow(/SSH/);
    a.sshCredentials = [];
    a.operationalCredential = ref.id;
    expect(() => parseWorkspaceManifest(manifest)).toThrow(/SSH/);
    delete a.operationalCredential;
    manifest.inferenceCredential = ref.id;
    expect(() => parseWorkspaceManifest(manifest)).toThrow(/SSH/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const hasOpenSsh =
  process.platform !== "win32" &&
  spawnSync("/usr/bin/ssh", ["-V"]).status === 0;
it.skipIf(!hasOpenSsh)(
  "filters two live agent sessions and enforces the socket boundary on supported macOS hosts",
  async () => {
    const base = await mkdtemp(
      join(
        process.platform === "darwin" ? "/private/tmp" : tmpdir(),
        "oc-ssh-test-",
      ),
    );
    const hostSocket = join(base, "host.sock");
    const hostEnv = { ...process.env, HOME: base, SSH_AUTH_SOCK: hostSocket };
    const host = spawn("/usr/bin/ssh-agent", ["-D", "-a", hostSocket], {
      env: hostEnv,
      stdio: "ignore",
    });
    vi.stubEnv("SSH_AUTH_SOCK", hostSocket);
    const cleanups: (() => Promise<unknown>)[] = [];
    try {
      for (let i = 0; i < 100; i++) {
        try {
          await discoverSshKeys(hostSocket);
          break;
        } catch {
          await delay(20);
        }
      }
      const registry = new WorkspaceRegistry(base);
      await registry.initialize();
      const sessions = [];
      for (const label of ["development", "production"]) {
        const target = await registry.resolveTarget("atlas", label);
        target.agent.profile.runtime.command = "/bin/sh";
        const key = join(base, label);
        await run(
          "/usr/bin/ssh-keygen",
          ["-q", "-t", "ed25519", "-N", "", "-C", label, "-f", key],
          { env: hostEnv },
        );
        await run("/usr/bin/ssh-add", [key], { env: hostEnv });
        const selected = (await discoverSshKeys(hostSocket)).find(
          (k) => k.comment === label,
        )!;
        const runtime = await createWorkspaceRuntime(base, label, target);
        cleanups.push(() => cleanupWorkspaceRuntime(runtime));
        target.workspace.manifest.credentials.push({
          id: label,
          name: label,
          kind: "ssh-agent",
          scope: "target",
          fingerprint: selected.fingerprint,
        });
        const enabled = async () => true;
        expect(await inspectTargetSsh(target, enabled)).toBeUndefined();
        target.target.sshCredentials = [label];
        const decline = vi.fn(async () => ({ allow: false, remember: false }));
        expect(
          await activateTargetSsh(
            runtime,
            target,
            registry.stateDirectory,
            async () => false,
            decline,
          ),
        ).toBeUndefined();
        target.target.isolation.mode = "context-only";
        expect(
          await activateTargetSsh(
            runtime,
            target,
            registry.stateDirectory,
            enabled,
            decline,
          ),
        ).toBeUndefined();
        expect(decline).not.toHaveBeenCalled();
        target.target.isolation.mode = "enforced";
        expect(
          await activateTargetSsh(
            runtime,
            target,
            registry.stateDirectory,
            enabled,
            decline,
          ),
        ).toBeUndefined();
        let proxy;
        if (process.platform === "darwin") {
          expect(decline).toHaveBeenCalledOnce();
          proxy = await activateTargetSsh(
            runtime,
            target,
            registry.stateDirectory,
            enabled,
            async () => ({ allow: true, remember: true }),
          );
        } else {
          expect(decline).not.toHaveBeenCalled();
          // Exercise the Unix protocol in CI without offering Linux capsules the extension.
          proxy = await prepareSessionSsh(
            runtime,
            hostSocket,
            [selected.fingerprint],
            "",
          );
        }
        if (!proxy) throw new Error("Missing session proxy");
        cleanups.push(proxy.close);
        sessions.push({ runtime, target, proxy, selected, pub: key + ".pub" });
      }
      const [a, b] = [sessions[0]!, sessions[1]!];
      const target = a.target;
      const agent = (sock: string, ...args: string[]) =>
        run("/usr/bin/ssh-add", args, {
          env: { ...hostEnv, SSH_AUTH_SOCK: sock },
        });
      expect((await agent(a.runtime.sshAgentSocket!, "-l")).stdout).toContain(
        a.selected.fingerprint,
      );
      expect(
        (await agent(a.runtime.sshAgentSocket!, "-l")).stdout,
      ).not.toContain(b.selected.fingerprint);
      await agent(a.runtime.sshAgentSocket!, "-T", a.pub);
      await expect(
        agent(a.runtime.sshAgentSocket!, "-T", b.pub),
      ).rejects.toThrow();
      await expect(
        agent(b.runtime.sshAgentSocket!, "-T", a.pub),
      ).rejects.toThrow();
      await expect(agent(a.runtime.sshAgentSocket!, "-D")).rejects.toThrow();
      expect((await discoverSshKeys(hostSocket)).length).toBe(2);

      if (canEnforce) {
        const isolation = await prepareIsolation(a.runtime, target);
        if (isolation.execution.backend !== "sandbox-runtime")
          throw new Error("Missing enforced isolation");
        await initializeSandboxRuntime(isolation.execution);
        try {
          for (const socket of [
            a.runtime.sshAgentSocket!,
            b.runtime.sshAgentSocket!,
            hostSocket,
          ]) {
            const env = buildWorkspaceEnvironment(
              a.runtime,
              target,
              undefined,
              hostEnv,
            );
            expect(env.SSH_AUTH_SOCK).toBe(a.runtime.sshAgentSocket);
            const launch = await wrapSandboxedLaunch(
              {
                command: "/usr/bin/ssh-add",
                args: ["-l"],
                cwd: a.runtime.home,
                env: { ...env, SSH_AUTH_SOCK: socket },
              },
              "ssh-isolation",
            );
            try {
              const result = run(launch.command, launch.args, {
                cwd: launch.cwd,
                env: launch.env,
              });
              if (socket === a.runtime.sshAgentSocket)
                expect((await result).stdout).toContain(a.selected.fingerprint);
              else await expect(result).rejects.toThrow();
            } finally {
              cleanupSandboxCommand();
            }
          }
        } finally {
          await resetSandboxRuntime();
        }
      }

      const client = createConnection(a.runtime.sshAgentSocket!);
      await once(client, "connect");
      const closed = once(client, "close");
      await a.proxy.close();
      await closed;
      await expect(agent(a.runtime.sshAgentSocket!, "-l")).rejects.toThrow();
      await agent(b.runtime.sshAgentSocket!, "-T", b.pub);
      expect((await agent(b.runtime.sshAgentSocket!, "-l")).stdout).toContain(
        b.selected.fingerprint,
      );
      await run("/usr/bin/ssh-add", ["-d", b.pub], { env: hostEnv });
      const unloaded = await inspectTargetSsh(b.target, async () => true);
      expect(unloaded?.check.status).toBe("warning");
      expect(unloaded?.hostPath).toBeUndefined();
      await expect(
        agent(b.runtime.sshAgentSocket!, "-T", b.pub),
      ).rejects.toThrow();
      expect(
        await readFile(join(b.runtime.temp, "ssh_known_hosts"), "utf8"),
      ).toBe("\n");
    } finally {
      vi.unstubAllEnvs();
      try {
        for (const cleanup of cleanups.reverse()) await cleanup();
      } finally {
        if (host.exitCode === null && host.signalCode === null) {
          const exited = once(host, "exit");
          host.kill();
          await exited;
        }
        await rm(base, { recursive: true, force: true });
      }
    }
  },
  30_000,
);
