import { lstat, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildColimaStartArguments,
  ColimaContainerRuntime,
  createColimaRuntimePaths,
  type ContainerCommandRunner,
} from "../src/main/container-runtimes/colima.js";
import {
  buildWorkspaceEnvironment,
  createWorkspaceRuntime,
} from "../src/main/runtime-directory.js";
import { WorkspaceRegistry } from "../src/main/workspace-registry.js";
import { parseWorkspaceManifest } from "../src/shared/workspace-schema.js";
import type { RuntimePaths } from "../src/shared/contracts.js";
import type { ContainerRuntimePreparation } from "../src/main/extensions/host.js";

const temporaryDirectories: string[] = [];
const temporaryRuntimeHomes: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRuntimeHomes.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

async function configuredTarget() {
  const root = await mkdtemp(join(tmpdir(), "opscapsule-containers-"));
  temporaryDirectories.push(root);
  const registry = new WorkspaceRegistry(root);
  await registry.initialize();
  const document = await registry.document("atlas");
  document.manifest.targets[0]!.containerRuntime = {
    mode: "isolated",
    provider: "colima",
    persistence: "target",
    resources: { cpus: 3, memoryGiB: 6, diskGiB: 48 },
  };
  document.manifest.targets[0]!.isolation.mode = "enforced";
  document.manifest.targets[0]!.isolation.network = {
    mode: "public",
    allowedDomains: [],
  };
  await registry.save("atlas", document.revision, document.manifest);
  return {
    root,
    target: await registry.resolveTarget("atlas", "development"),
  };
}

async function shortRuntimeRoot(): Promise<string> {
  const parent = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(parent, "ocr-test-"));
  temporaryDirectories.push(root);
  return root;
}

function runtimePaths(
  preparation: ContainerRuntimePreparation,
): NonNullable<RuntimePaths["containerRuntime"]> {
  return {
    extensionId: "dev.opscapsule.colima",
    serviceId: "docker-runtime",
    contract: "opscapsule.dev/container-runtime/v1alpha1",
    activationSessionId: "test-session",
    ...preparation,
  };
}

function colimaDetails(paths: NonNullable<RuntimePaths["containerRuntime"]>) {
  return {
    colimaHome: paths.providerState.colimaHome!,
    profile: paths.providerState.profile!,
    dockerConfig: paths.providerState.dockerConfig!,
    socket: paths.capsule.sockets.find(
      ({ permissionId }) => permissionId === "docker-socket",
    )!.path,
  };
}

describe("isolated container runtime", () => {
  it("validates the containment requirements in the manifest", () => {
    const base = {
      apiVersion: "opscapsule.dev/v1alpha1",
      kind: "Workspace",
      metadata: { id: "example", name: "Example" },
      directories: [
        {
          id: "project",
          name: "Project",
          path: "/tmp/project",
          access: "read-write",
        },
      ],
      targets: [
        {
          id: "development",
          name: "Development",
          environment: "development",
          risk: "development",
          directories: ["project"],
          defaultDirectory: "project",
          agentRuntime: { adapter: "command", command: "$SHELL", args: [] },
          context: { metadata: [], documents: [] },
          containerRuntime: { mode: "isolated" },
          isolation: {
            mode: "enforced",
            network: { mode: "public", allowedDomains: [] as string[] },
          },
        },
      ],
    };

    const parsed = parseWorkspaceManifest(base);
    expect(parsed.targets[0]?.containerRuntime?.resources).toEqual({
      cpus: 4,
      memoryGiB: 8,
      diskGiB: 60,
    });

    const futureProvider = structuredClone(base);
    (futureProvider.targets[0]! as { containerRuntime: unknown }).containerRuntime = {
      mode: "isolated",
      provider: "future-runtime",
    };
    expect(
      parseWorkspaceManifest(futureProvider).targets[0]?.containerRuntime
        ?.provider,
    ).toBe("future-runtime");

    const contextOnly = structuredClone(base);
    contextOnly.targets[0]!.isolation.mode = "context-only";
    expect(() => parseWorkspaceManifest(contextOnly)).toThrow(
      "needs enforced isolation",
    );

    const allowlisted = structuredClone(base);
    allowlisted.targets[0]!.isolation.network = {
      mode: "allowlist",
      allowedDomains: ["example.com"],
    };
    expect(() => parseWorkspaceManifest(allowlisted)).toThrow(
      "requires public network mode",
    );
  });

  it("uses a genuinely short persistent runtime home and target-private Docker client state", async () => {
    const { root, target } = await configuredTarget();
    const runtimeRoot = await shortRuntimeRoot();
    const runtime = await createWorkspaceRuntime(
      root,
      "container-session",
      target,
      undefined,
      { containerRuntimeHomeRoot: runtimeRoot },
    );
    const paths = runtime.containerRuntime!;
    const details = colimaDetails(paths);
    temporaryRuntimeHomes.push(details.colimaHome);
    const environment = buildWorkspaceEnvironment(runtime, target);

    expect(paths.stateDirectory).not.toContain(runtime.targetState);
    expect(details.dockerConfig).toContain(runtime.targetState);
    expect(details.colimaHome).toContain(runtimeRoot);
    expect((await lstat(details.colimaHome)).isSymbolicLink()).toBe(false);
    expect(Buffer.byteLength(details.socket) + 1).toBeLessThanOrEqual(104);
    expect(
      Buffer.byteLength(
        join(
          details.colimaHome,
          "_lima",
          `colima-${details.profile}`,
          "ssh.sock.1234567890123456",
        ),
      ) + 1,
    ).toBeLessThanOrEqual(104);
    expect(environment.DOCKER_HOST).toBe(`unix://${details.socket}`);
    expect(environment.DOCKER_CONFIG).toBe(details.dockerConfig);
    expect(environment.DOCKER_CONTEXT).toBeUndefined();

    const legacyEntry = join(paths.stateDirectory, "legacy-cache");
    await mkdir(legacyEntry);
    await createColimaRuntimePaths(
      root,
      runtime.targetState,
      target,
      runtimeRoot,
    );
    expect((await lstat(join(details.colimaHome, "legacy-cache"))).isDirectory())
      .toBe(true);
    await expect(lstat(legacyEntry)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("starts Colima without host activation, home mounts, or SSH forwarding", async () => {
    const { root, target } = await configuredTarget();
    const runtimeRoot = await shortRuntimeRoot();
    const targetState = join(root, "target-state");
    await mkdir(targetState, { recursive: true });
    const paths = runtimePaths(
      await createColimaRuntimePaths(
        root,
        targetState,
        target,
        runtimeRoot,
      ),
    );
    const details = colimaDetails(paths);
    temporaryRuntimeHomes.push(details.colimaHome);
    await mkdir(join(details.colimaHome, details.profile), { recursive: true });
    await writeFile(details.socket, "test socket placeholder");
    const calls: Array<{
      executable: string;
      args: string[];
      env: NodeJS.ProcessEnv;
    }> = [];
    const execute: ContainerCommandRunner = async (executable, args, options) => {
      calls.push({ executable, args, env: options.env });
      return { stdout: "", stderr: "" };
    };
    const provider = new ColimaContainerRuntime(
      execute,
      async (command) => `/tools/${command}`,
      "darwin",
    );

    await provider.start(paths, target);

    expect(calls[0]).toEqual(expect.objectContaining({
      executable: "/tools/colima",
      args: ["stop", details.profile, "--force"],
    }));
    expect(calls[1]).toEqual(expect.objectContaining({
      executable: "/tools/colima",
      args: buildColimaStartArguments(target),
    }));
    expect(calls[1]!.args).toEqual(
      expect.arrayContaining([
        "--activate=false",
        "--template=false",
        "--ssh-agent=false",
        "--ssh-config=false",
        "--port-forwarder=none",
        "--network-address=false",
      ]),
    );
    expect(calls[1]!.args.join(" ")).not.toContain(process.env.HOME ?? "~");
    expect(calls[1]!.env).toEqual(
      expect.objectContaining({
        COLIMA_HOME: details.colimaHome,
        LIMA_HOME: join(details.colimaHome, "_lima"),
        COLIMA_CACHE_HOME: join(details.colimaHome, "cache"),
        DOCKER_CONFIG: details.dockerConfig,
      }),
    );
    expect(calls[2]!.args).toEqual(
      expect.arrayContaining([
        "--host",
        `unix://${details.socket}`,
        "version",
      ]),
    );
  });
});
