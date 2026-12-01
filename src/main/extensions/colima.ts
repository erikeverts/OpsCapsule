import {
  checkColimaPrerequisites,
  ColimaContainerRuntime,
  createColimaRuntimePaths,
  hasTargetColimaPersistentData,
} from "../container-runtimes/colima.js";
import type { RuntimePaths } from "../../shared/contracts.js";
import type { ExtensionHostApiV1Alpha1 } from "../../shared/extensions.js";
import type { ResolvedWorkspaceTarget } from "../workspace-registry.js";
import {
  CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT,
  type BuiltInExtensionDefinition,
  type ContainerRuntimeTargetService,
} from "./host.js";

export const COLIMA_EXTENSION_ID = "dev.opscapsule.colima";
export const COLIMA_SERVICE_ID = "docker-runtime";

/** Kept in code because bundled extensions are compile-time trusted modules. */
export const COLIMA_EXTENSION_MANIFEST = {
  apiVersion: "opscapsule.dev/v1alpha1",
  kind: "Extension",
  metadata: {
    id: COLIMA_EXTENSION_ID,
    name: "Isolated Docker runtime",
    version: "1.0.0",
    publisher: "OpsCapsule",
    description: "Provides a target-owned Docker engine through Colima.",
  },
  compatibility: {
    hostApi: "opscapsule.dev/extension-host/v1alpha1",
    opscapsule: ">=0.4.0 <1.0.0",
    platforms: ["darwin-arm64", "darwin-x64"],
  },
  execution: { mode: "built-in" },
  contributes: {
    settings: [],
    readinessChecks: [
      {
        id: "runtime-prerequisites",
        label: "Isolated container runtime",
        scope: "target",
      },
      {
        id: "runtime-boundary",
        label: "Container network boundary",
        scope: "target",
      },
    ],
    actions: [
      {
        id: "reset-runtime",
        label: "Reset Docker environment",
        scope: "target",
        risk: "destructive",
      },
    ],
    taskSources: [],
    contextSources: [],
    targetServices: [
      {
        id: COLIMA_SERVICE_ID,
        label: "Docker runtime",
        scope: "target",
        contract: CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT,
      },
    ],
  },
  permissions: {
    host: {
      privateState: ["target"],
      commands: [
        {
          id: "colima",
          label: "Colima",
          command: "colima",
          scope: "target",
        },
        {
          id: "docker",
          label: "Docker CLI",
          command: "docker",
          scope: "target",
        },
      ],
      network: [
        {
          id: "runtime-egress",
          label: "Container runtime network",
          scope: "target",
          mode: "public",
          allowedDomains: [],
        },
      ],
      targetDirectories: [
        {
          id: "target-mounts",
          label: "Configured target directories",
          scope: "target",
          access: "declared",
        },
      ],
      credentials: [],
    },
    capsule: {
      sockets: [
        {
          id: "docker-socket",
          label: "Target Docker socket",
          scope: "target",
        },
      ],
      environment: [
        { name: "DOCKER_HOST", scope: "target" },
        { name: "DOCKER_CONFIG", scope: "target" },
      ],
    },
  },
} as const;

class ColimaTargetService implements ContainerRuntimeTargetService {
  readonly contributionId = COLIMA_SERVICE_ID;
  readonly contract = CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT;
  readonly provider = "colima";

  constructor(private readonly runtime = new ColimaContainerRuntime()) {}

  supports(target: ResolvedWorkspaceTarget): boolean {
    return target.target.containerRuntime?.provider === this.provider;
  }

  async checkReadiness(
    target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void> {
    try {
      await checkColimaPrerequisites(target);
      await host.reportReadiness({
        contributionId: "runtime-prerequisites",
        status: "pass",
        detail: "Colima and the Docker CLI are available.",
        details: [],
      });
    } catch (error) {
      await host.reportReadiness({
        contributionId: "runtime-prerequisites",
        status: "fail",
        detail: error instanceof Error ? error.message : String(error),
        details: [],
      });
    }
    await host.reportReadiness({
      contributionId: "runtime-boundary",
      status: "warning",
      detail: "The target VM starts with the capsule and has its own network boundary.",
      details: [
        "Containers can mount only this target's configured host directories.",
        "Container traffic uses the VM network and is not filtered by the capsule process network policy.",
        "Images, containers, and volumes persist for this target until its Docker environment is reset.",
      ],
    });
  }

  prepare(
    baseDirectory: string,
    targetState: string,
    target: ResolvedWorkspaceTarget,
    _host: ExtensionHostApiV1Alpha1,
    options?: { runtimeHomeRoot?: string },
  ) {
    return createColimaRuntimePaths(
      baseDirectory,
      targetState,
      target,
      options?.runtimeHomeRoot,
    );
  }

  start(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    target: ResolvedWorkspaceTarget,
    _host: ExtensionHostApiV1Alpha1,
  ): Promise<void> {
    return this.runtime.start(runtime, target);
  }

  stop(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    _host: ExtensionHostApiV1Alpha1,
  ): Promise<void> {
    return this.runtime.stop(runtime);
  }

  reset(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    target: ResolvedWorkspaceTarget,
    _host: ExtensionHostApiV1Alpha1,
  ): Promise<void> {
    return this.runtime.reset(runtime, target);
  }

  hasPersistentData(
    baseDirectory: string,
    target: ResolvedWorkspaceTarget,
  ): Promise<boolean> {
    return hasTargetColimaPersistentData(baseDirectory, target);
  }
}

export function colimaBuiltInExtension(): BuiltInExtensionDefinition {
  return {
    manifest: COLIMA_EXTENSION_MANIFEST,
    targetServices: [new ColimaTargetService()],
  };
}
