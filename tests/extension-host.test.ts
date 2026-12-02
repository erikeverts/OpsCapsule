import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionAvailability } from "../src/main/extensions/availability.js";
import { describe, expect, it } from "vitest";
import type { RuntimePaths } from "../src/shared/contracts.js";
import type { ExtensionHostApiV1Alpha1 } from "../src/shared/extensions.js";
import type { ResolvedWorkspaceTarget } from "../src/main/workspace-registry.js";
import {
  BuiltInExtensionHost,
  CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT,
  type ContainerRuntimePreparation,
  type ContainerRuntimeTargetService,
} from "../src/main/extensions/host.js";
import { COLIMA_EXTENSION_MANIFEST } from "../src/main/extensions/colima.js";

function configuredTarget(): ResolvedWorkspaceTarget {
  return {
    workspace: {
      manifest: {
        metadata: { id: "atlas", name: "Atlas" },
      },
    },
    target: {
      id: "development",
      name: "Development",
      containerRuntime: { provider: "colima" },
    },
  } as unknown as ResolvedWorkspaceTarget;
}

function runtime(paths: NonNullable<RuntimePaths["containerRuntime"]>): RuntimePaths {
  return {
    root: "/tmp/session",
    home: "/tmp/session/home",
    temp: "/tmp/session/tmp",
    kubeconfig: "/tmp/session/kubeconfig",
    sandboxConfig: "/tmp/session/sandbox.json",
    targetState: "/tmp/state",
    agentState: "/tmp/state/agent",
    containerRuntime: paths,
  };
}

class FakeContainerService implements ContainerRuntimeTargetService {
  readonly contributionId = "docker-runtime";
  readonly contract = CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT;
  readonly provider = "colima";
  started = 0;
  stopped = 0;

  constructor(
    private readonly preparation: ContainerRuntimePreparation = {
      provider: "colima",
      stateDirectory: "/tmp/extension-state",
      capsule: {
        sockets: [
          { permissionId: "docker-socket", path: "/tmp/docker.sock" },
        ],
        environment: {
          DOCKER_HOST: "unix:///tmp/docker.sock",
          DOCKER_CONFIG: "/tmp/docker-config",
        },
      },
      providerState: { profile: "test" },
    },
  ) {}

  supports(target: ResolvedWorkspaceTarget): boolean {
    return target.target.containerRuntime?.provider === this.provider;
  }

  async checkReadiness(
    _target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void> {
    await host.reportReadiness({
      contributionId: "runtime-prerequisites",
      status: "pass",
      detail: "Runtime tools are available.",
      details: [],
    });
    await host.reportReadiness({
      contributionId: "runtime-boundary",
      status: "warning",
      detail: "Container networking has a separate boundary.",
      details: [],
    });
  }

  async prepare(): Promise<ContainerRuntimePreparation> {
    return this.preparation;
  }

  async start(): Promise<void> {
    this.started += 1;
  }

  async stop(): Promise<void> {
    this.stopped += 1;
  }

  async reset(): Promise<void> {}

  async hasPersistentData(): Promise<boolean> {
    return false;
  }
}

function host(service = new FakeContainerService()): BuiltInExtensionHost {
  return new BuiltInExtensionHost([
    { manifest: COLIMA_EXTENSION_MANIFEST, targetServices: [service] },
  ]);
}

describe("built-in extension host", () => {
  it("routes readiness and lifecycle through the versioned target service", async () => {
    const service = new FakeContainerService();
    const extensions = host(service);
    const target = configuredTarget();

    const readiness = await extensions.checkTargetReadiness(target);
    expect(readiness.map(({ status }) => status)).toEqual(["pass", "warning"]);
    expect(extensions.inventory([target])[0]).toMatchObject({
      id: "dev.opscapsule.colima",
      phase: "enabled",
      targets: [{ readiness: "attention", phase: "enabled" }],
    });

    const paths = await extensions.prepareContainerRuntime(
      "/tmp/opscapsule",
      "/tmp/target-state",
      "session-1",
      target,
    );
    expect(paths).toMatchObject({
      extensionId: "dev.opscapsule.colima",
      serviceId: "docker-runtime",
      contract: CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT,
      capsule: {
        environment: { DOCKER_HOST: "unix:///tmp/docker.sock" },
      },
    });
    expect(extensions.inventory([target])[0]?.phase).toBe("activating");

    await extensions.startContainerRuntime(runtime(paths!), target);
    expect(service.started).toBe(1);
    expect(extensions.inventory([target])[0]?.phase).toBe("active");

    await extensions.stopContainerRuntime(runtime(paths!));
    expect(service.stopped).toBe(1);
    expect(extensions.inventory([target])[0]?.phase).toBe("enabled");
  });

  it("persists local availability and only blocks targets requiring the disabled service", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opscapsule-availability-"));
    try {
      const flags = new ExtensionAvailability(directory);
      const extensions = host();
      const id = COLIMA_EXTENSION_MANIFEST.metadata.id;
      const target = configuredTarget();
      const check = () => extensions.assertTargetEnabled(target, key => flags.enabled(key));
      await check();
      await flags.setEnabled(id, false);
      expect(await new ExtensionAvailability(directory).enabled(id)).toBe(false);
      await expect(check()).rejects.toThrow("Settings → Extensions");
      const plain = configuredTarget();
      delete plain.target.containerRuntime;
      await extensions.assertTargetEnabled(plain, key => flags.enabled(key));
      await flags.setEnabled(id, true);
      await check();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses capsule resources not declared by the manifest", async () => {
    const service = new FakeContainerService({
      provider: "colima",
      stateDirectory: "/tmp/extension-state",
      capsule: {
        sockets: [],
        environment: { UNDECLARED_AUTHORITY: "value" },
      },
      providerState: {},
    });

    await expect(
      host(service).prepareContainerRuntime(
        "/tmp/opscapsule",
        "/tmp/target-state",
        "session-2",
        configuredTarget(),
      ),
    ).rejects.toThrow("undeclared environment variable");
  });

  it("rejects missing and duplicate target-service implementations", () => {
    expect(
      () =>
        new BuiltInExtensionHost([
          { manifest: COLIMA_EXTENSION_MANIFEST, targetServices: [] },
        ]),
    ).toThrow("has no implementation");

    const service = new FakeContainerService();
    expect(
      () =>
        new BuiltInExtensionHost([
          {
            manifest: COLIMA_EXTENSION_MANIFEST,
            targetServices: [service, service],
          },
        ]),
    ).toThrow("Duplicate implementation");
  });

  it("exposes a renderer-safe bundled inventory without resource paths", () => {
    const entry = host().inventory([configuredTarget()])[0]!;
    expect(entry).toMatchObject({
      source: "bundled",
      execution: "built-in",
      publisher: "OpsCapsule",
      targets: [{ workspaceId: "atlas", targetId: "development" }],
    });
    expect(JSON.stringify(entry)).not.toContain("/tmp/");
    expect(entry.permissions.capsule).toContain("Target Docker socket");
  });
});
