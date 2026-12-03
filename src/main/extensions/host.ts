import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import type { RuntimePaths, TargetReadinessCheck } from "../../shared/contracts.js";
import {
  extensionHostContextSchema,
  extensionReadinessResultSchema,
  parseExtensionManifest,
  type CapsulePaneView,
  type ExtensionActivationScope,
  type ExtensionContributionSummary,
  type ExtensionHostApiV1Alpha1,
  type ExtensionHostContext,
  type ExtensionInventoryEntry,
  type ExtensionLifecyclePhase,
  type ExtensionManifest,
  type ExtensionReadinessResult,
} from "../../shared/extensions.js";
import type { ResolvedWorkspaceTarget } from "../workspace-registry.js";
import type { createGitIdentitySession } from "./git-identity.js";
import type { ExtensionGrant } from "./availability.js";

export const CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT =
  "opscapsule.dev/container-runtime/v1alpha1";

export interface ContainerRuntimePreparation {
  provider: string;
  stateDirectory: string;
  capsule: {
    sockets: Array<{ permissionId: string; path: string }>;
    environment: Record<string, string>;
  };
  providerState: Record<string, string>;
}

export interface ContainerRuntimePrepareOptions {
  /** Test/embedding override; production providers select their own root. */
  runtimeHomeRoot?: string;
}

export interface ContainerRuntimeTargetService {
  readonly contributionId: string;
  readonly contract: typeof CONTAINER_RUNTIME_TARGET_SERVICE_CONTRACT;
  readonly provider: string;
  supports(target: ResolvedWorkspaceTarget): boolean;
  checkReadiness(
    target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void>;
  prepare(
    baseDirectory: string,
    targetState: string,
    target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
    options?: ContainerRuntimePrepareOptions,
  ): Promise<ContainerRuntimePreparation>;
  start(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void>;
  stop(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void>;
  reset(
    runtime: NonNullable<RuntimePaths["containerRuntime"]>,
    target: ResolvedWorkspaceTarget,
    host: ExtensionHostApiV1Alpha1,
  ): Promise<void>;
  hasPersistentData(
    baseDirectory: string,
    target: ResolvedWorkspaceTarget,
  ): Promise<boolean>;
}

export interface BuiltInExtensionDefinition {
  manifest: unknown;
  gitIdentity?: typeof createGitIdentitySession;
  targetServices: ContainerRuntimeTargetService[];
}

interface RegisteredExtension {
  manifest: ExtensionManifest;
  digest: string;
  gitIdentity?: typeof createGitIdentitySession;
  services: Map<string, ContainerRuntimeTargetService>;
}

interface ActivationRecord {
  extension: RegisteredExtension;
  service: ContainerRuntimeTargetService;
  context: ExtensionHostContext;
  phase: ExtensionLifecyclePhase;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function manifestDigest(manifest: ExtensionManifest): string {
  return `sha256:${createHash("sha256").update(canonicalJson(manifest)).digest("hex")}`;
}

function targetKey(target: ResolvedWorkspaceTarget): string {
  return `${target.workspace.manifest.metadata.id}/${target.target.id}`;
}

function readinessStatus(
  results: readonly ExtensionReadinessResult[],
): "ready" | "attention" | "blocked" {
  if (results.some(({ status }) => status === "fail")) {
    return "blocked";
  }
  if (results.some(({ status }) => status === "warning")) {
    return "attention";
  }
  return "ready";
}

function contributionSummaries(
  manifest: ExtensionManifest,
): ExtensionContributionSummary[] {
  return [
    ...manifest.contributes.paneViews.map(entry => ({...entry, kind: "paneView" as const})),
    ...manifest.contributes.settings.map((entry) => ({
      id: entry.id,
      label: entry.label,
      scope: entry.scope,
      ...(typeof entry.schema === "object" ? { control: entry.schema } : {}),
      kind: "settings" as const,
    })),
    ...manifest.contributes.readinessChecks.map((entry) => ({
      ...entry,
      kind: "readinessCheck" as const,
    })),
    ...manifest.contributes.actions.map((entry) => ({
      ...entry,
      kind: "action" as const,
    })),
    ...manifest.contributes.taskSources.map((entry) => ({
      ...entry,
      kind: "taskSource" as const,
    })),
    ...manifest.contributes.contextSources.map((entry) => ({
      ...entry,
      kind: "contextSource" as const,
    })),
    ...manifest.contributes.targetServices.map((entry) => ({
      ...entry,
      kind: "targetService" as const,
    })),
  ];
}

function requestedPermissionLabels(manifest: ExtensionManifest): {
  host: string[];
  capsule: string[];
} {
  return {
    host: [
      ...(manifest.permissions.host.sshKnownHosts ? ["Read public server keys from known_hosts"] : []),
      ...(manifest.permissions.host.sshAgent ? ["List host SSH public keys and request signatures with keys assigned to a target"] : []),
      ...(manifest.permissions.host.gitIdentity ? ["Read effective Git author name and email for configured repositories and the global default"] : []),
      ...manifest.permissions.host.privateState.map(
        (scope) => `Private ${scope} state`,
      ),
      ...manifest.permissions.host.commands.map(({ label }) => label),
      ...manifest.permissions.host.network.map(({ label }) => label),
      ...manifest.permissions.host.targetDirectories.map(({ label }) => label),
      ...manifest.permissions.host.credentials.map(({ label }) => label),
    ],
    capsule: [
      ...manifest.permissions.capsule.sockets.map(({ label }) => label),
      ...manifest.permissions.capsule.environment.map(
        ({ name }) => `Environment: ${name}`,
      ),
    ],
  };
}

function currentPlatform(): string {
  return `${process.platform}-${process.arch === "x64" ? "x64" : process.arch}`;
}

function assertRuntimeResources(
  extension: RegisteredExtension,
  preparation: ContainerRuntimePreparation,
): void {
  if (!isAbsolute(preparation.stateDirectory)) {
    throw new Error("An extension target service returned a relative state directory");
  }
  const allowedSockets = new Set(
    extension.manifest.permissions.capsule.sockets.map(({ id }) => id),
  );
  const seenSockets = new Set<string>();
  for (const socket of preparation.capsule.sockets) {
    if (!allowedSockets.has(socket.permissionId)) {
      throw new Error(
        `Extension '${extension.manifest.metadata.id}' exposed undeclared socket permission '${socket.permissionId}'`,
      );
    }
    if (seenSockets.has(socket.permissionId)) {
      throw new Error(`Duplicate capsule socket permission '${socket.permissionId}'`);
    }
    if (!isAbsolute(socket.path)) {
      throw new Error(`Capsule socket '${socket.permissionId}' is not absolute`);
    }
    seenSockets.add(socket.permissionId);
  }

  const allowedEnvironment = new Set(
    extension.manifest.permissions.capsule.environment.map(({ name }) => name),
  );
  for (const [name, value] of Object.entries(
    preparation.capsule.environment,
  )) {
    if (!allowedEnvironment.has(name)) {
      throw new Error(
        `Extension '${extension.manifest.metadata.id}' exposed undeclared environment variable '${name}'`,
      );
    }
    if (value.includes("\0")) {
      throw new Error(`Capsule environment variable '${name}' contains a NUL byte`);
    }
  }

  if (Object.keys(preparation.providerState).length > 64) {
    throw new Error("An extension target service returned excessive provider state");
  }
  for (const [key, value] of Object.entries(preparation.providerState)) {
    if (!/^[a-z][a-zA-Z0-9]*$/.test(key) || value.length > 8_192) {
      throw new Error(`Extension provider state entry '${key}' is invalid`);
    }
  }
}

/**
 * Compile-time registry for trusted built-ins. It deliberately has no package
 * discovery, dynamic import, install hook, renderer bridge, or generic host
 * primitive. External code is not executable through this class.
 */
export class BuiltInExtensionHost {
  private readonly extensions = new Map<string, RegisteredExtension>();
  private readonly activations = new Map<string, ActivationRecord>();
  private readonly targetPhases = new Map<string, ExtensionLifecyclePhase>();
  private readonly readiness = new Map<string, ExtensionReadinessResult[]>();

  constructor(definitions: BuiltInExtensionDefinition[]) {
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  private register(definition: BuiltInExtensionDefinition): void {
    const manifest = parseExtensionManifest(definition.manifest);
    if (this.extensions.has(manifest.metadata.id)) {
      throw new Error(`Duplicate built-in extension '${manifest.metadata.id}'`);
    }
    const declarations = new Map(
      manifest.contributes.targetServices.map((entry) => [entry.id, entry]),
    );
    const services = new Map<string, ContainerRuntimeTargetService>();
    for (const service of definition.targetServices) {
      const declaration = declarations.get(service.contributionId);
      if (!declaration) {
        throw new Error(
          `Extension '${manifest.metadata.id}' implements undeclared target service '${service.contributionId}'`,
        );
      }
      if (declaration.contract !== service.contract) {
        throw new Error(
          `Target service '${service.contributionId}' implements '${service.contract}', expected '${declaration.contract}'`,
        );
      }
      if (services.has(service.contributionId)) {
        throw new Error(
          `Duplicate implementation for target service '${service.contributionId}'`,
        );
      }
      services.set(service.contributionId, service);
    }
    for (const declaration of declarations.values()) {
      if (!services.has(declaration.id)) {
        throw new Error(
          `Extension '${manifest.metadata.id}' has no implementation for target service '${declaration.id}'`,
        );
      }
    }
    if (Boolean(definition.gitIdentity) !== Boolean(manifest.permissions.host.gitIdentity)) {
      throw new Error("A Git identity provider must declare the effective-author permission");
    }
    if (definition.gitIdentity && [...this.extensions.values()].some(entry => entry.gitIdentity)) {
      throw new Error("Only one bundled provider can supply a capsule Git identity");
    }
    this.extensions.set(manifest.metadata.id, {
      gitIdentity: definition.gitIdentity,
      manifest,
      digest: manifestDigest(manifest),
      services,
    });
  }

  grantFor(id: string): ExtensionGrant | undefined {
    const extension = this.extensions.get(id);
    const permissions = extension?.manifest.permissions.host;
    const permission = permissions?.sshAgent ?? permissions?.gitIdentity;
    if (!extension || !permission) return undefined;
    return {
      extensionId: id,
      version: extension.manifest.metadata.version,
      manifestDigest: extension.digest,
      scope: "application",
      permission,
    };
  }

  async gitIdentityFor(
    target: ResolvedWorkspaceTarget,
    applicationDefault: boolean,
    enabled: (id: string) => Promise<boolean>,
  ) {
    for (const { manifest, gitIdentity } of this.extensions.values()) {
      if (gitIdentity && manifest.compatibility.platforms.some(p => p === currentPlatform())
          && await enabled(manifest.metadata.id)) {
        return gitIdentity(target, applicationDefault);
      }
    }
    return undefined;
  }

  private resolveTargetService(target: ResolvedWorkspaceTarget): {
    extension: RegisteredExtension;
    service: ContainerRuntimeTargetService;
  } | undefined {
    if (!target.target.containerRuntime) {
      return undefined;
    }
    const matches = [...this.extensions.values()].flatMap((extension) =>
      [...extension.services.values()]
        .filter((service) => service.supports(target))
        .map((service) => ({ extension, service })),
    );
    if (matches.length !== 1) {
      throw new Error(
        matches.length === 0
          ? `No bundled extension provides container runtime '${target.target.containerRuntime.provider}'`
          : `Multiple bundled extensions provide container runtime '${target.target.containerRuntime.provider}'`,
      );
    }
    return matches[0];
  }

  async assertTargetEnabled(
    target: ResolvedWorkspaceTarget,
    enabled: (id: string) => Promise<boolean>,
  ): Promise<void> {
    const service = this.resolveTargetService(target);
    if (service && !await enabled(service.extension.manifest.metadata.id)) {
      throw new Error(`${service.extension.manifest.metadata.name} is disabled. Enable it in Settings → Extensions to launch this target.`);
    }
  }

  private context(
    extension: RegisteredExtension,
    activation: ExtensionActivationScope,
  ): ExtensionHostContext {
    // Colima target services use their reviewed, bundled permission set.
    return extensionHostContextSchema.parse({
      apiVersion: extension.manifest.compatibility.hostApi,
      extension: {
        id: extension.manifest.metadata.id,
        version: extension.manifest.metadata.version,
        manifestDigest: extension.digest,
      },
      activation,
      grantedPermissions: extension.manifest.permissions,
    });
  }

  private api(
    extension: RegisteredExtension,
    context: ExtensionHostContext,
    readiness: ExtensionReadinessResult[] = [],
  ): ExtensionHostApiV1Alpha1 {
    const readinessIds = new Set(
      extension.manifest.contributes.readinessChecks.map(({ id }) => id),
    );
    const settingsIds = new Set(
      extension.manifest.contributes.settings.map(({ id }) => id),
    );
    return Object.freeze({
      context,
      readSettings: async (contributionId: string) => {
        if (!settingsIds.has(contributionId)) {
          throw new Error(`Unknown settings contribution '${contributionId}'`);
        }
        return undefined;
      },
      reportReadiness: async (input: ExtensionReadinessResult) => {
        const result = extensionReadinessResultSchema.parse(input);
        if (!readinessIds.has(result.contributionId)) {
          throw new Error(
            `Extension '${extension.manifest.metadata.id}' reported undeclared readiness contribution '${result.contributionId}'`,
          );
        }
        if (readiness.some(({ contributionId }) => contributionId === result.contributionId)) {
          throw new Error(
            `Extension '${extension.manifest.metadata.id}' reported readiness '${result.contributionId}' more than once`,
          );
        }
        readiness.push(result);
      },
    });
  }

  async checkTargetReadiness(
    target: ResolvedWorkspaceTarget,
  ): Promise<TargetReadinessCheck[]> {
    const resolved = this.resolveTargetService(target);
    if (!resolved) {
      return [];
    }
    const key = targetKey(target);
    const results: ExtensionReadinessResult[] = [];
    const context = this.context(resolved.extension, {
      level: "target",
      workspaceId: target.workspace.manifest.metadata.id,
      targetId: target.target.id,
    });
    try {
      await resolved.service.checkReadiness(
        target,
        this.api(resolved.extension, context, results),
      );
      const missing = resolved.extension.manifest.contributes.readinessChecks
        .filter(
          ({ id }) =>
            !results.some(({ contributionId }) => contributionId === id),
        )
        .map(({ id }) => id);
      if (missing.length > 0) {
        throw new Error(
          `Extension '${resolved.extension.manifest.metadata.id}' did not report readiness: ${missing.join(", ")}`,
        );
      }
      this.readiness.set(key, results);
      if (!this.targetPhases.has(key)) {
        this.targetPhases.set(key, "enabled");
      }
      return results.map((result) => {
        const contribution = resolved.extension.manifest.contributes.readinessChecks.find(
          ({ id }) => id === result.contributionId,
        )!;
        return {
          id: `${resolved.extension.manifest.metadata.id}:${result.contributionId}`,
          label: contribution.label,
          status: result.status,
          detail: result.detail,
          ...(result.details.length > 0 ? { details: result.details } : {}),
        };
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const contribution =
        resolved.extension.manifest.contributes.readinessChecks[0];
      const failure: ExtensionReadinessResult = {
        contributionId: contribution?.id ?? "extension-readiness",
        status: "fail",
        detail,
        details: [],
      };
      this.readiness.set(key, [failure]);
      this.targetPhases.set(key, "failed");
      return [
        {
          id: `${resolved.extension.manifest.metadata.id}:${failure.contributionId}`,
          label: contribution?.label ?? resolved.extension.manifest.metadata.name,
          status: "fail",
          detail,
        },
      ];
    }
  }

  async prepareContainerRuntime(
    baseDirectory: string,
    targetState: string,
    sessionId: string,
    target: ResolvedWorkspaceTarget,
    options?: ContainerRuntimePrepareOptions,
  ): Promise<NonNullable<RuntimePaths["containerRuntime"]> | undefined> {
    const resolved = this.resolveTargetService(target);
    if (!resolved) {
      return undefined;
    }
    const activation = {
      level: "capsule" as const,
      workspaceId: target.workspace.manifest.metadata.id,
      targetId: target.target.id,
      sessionId,
    };
    const context = this.context(resolved.extension, activation);
    const record: ActivationRecord = {
      ...resolved,
      context,
      phase: "activating",
    };
    this.activations.set(sessionId, record);
    this.targetPhases.set(targetKey(target), "activating");
    try {
      const preparation = await resolved.service.prepare(
        baseDirectory,
        targetState,
        target,
        this.api(resolved.extension, context),
        options,
      );
      if (preparation.provider !== resolved.service.provider) {
        throw new Error(
          `Target service '${resolved.service.contributionId}' returned provider '${preparation.provider}' instead of '${resolved.service.provider}'`,
        );
      }
      assertRuntimeResources(resolved.extension, preparation);
      return {
        extensionId: resolved.extension.manifest.metadata.id,
        serviceId: resolved.service.contributionId,
        contract: resolved.service.contract,
        activationSessionId: sessionId,
        ...preparation,
      };
    } catch (error) {
      record.phase = "failed";
      this.activations.delete(sessionId);
      this.targetPhases.set(targetKey(target), "failed");
      throw error;
    }
  }

  async startContainerRuntime(
    runtime: RuntimePaths,
    target: ResolvedWorkspaceTarget,
  ): Promise<void> {
    const paths = runtime.containerRuntime;
    if (!paths) {
      return;
    }
    const record = this.activations.get(paths.activationSessionId);
    if (
      !record ||
      record.extension.manifest.metadata.id !== paths.extensionId ||
      record.service.contributionId !== paths.serviceId ||
      record.service.contract !== paths.contract
    ) {
      throw new Error("Container runtime activation is not bound to this session");
    }
    try {
      await record.service.start(
        paths,
        target,
        this.api(record.extension, record.context),
      );
      record.phase = "active";
      this.targetPhases.set(targetKey(target), "active");
    } catch (error) {
      record.phase = "failed";
      this.targetPhases.set(targetKey(target), "failed");
      throw error;
    }
  }

  async stopContainerRuntime(runtime: RuntimePaths): Promise<void> {
    const paths = runtime.containerRuntime;
    if (!paths) {
      return;
    }
    const record = this.activations.get(paths.activationSessionId);
    if (!record) {
      return;
    }
    record.phase = "deactivating";
    const activation = record.context.activation;
    try {
      await record.service.stop(
        paths,
        this.api(record.extension, record.context),
      );
      if (activation.level === "capsule") {
        this.targetPhases.set(
          `${activation.workspaceId}/${activation.targetId}`,
          "enabled",
        );
      }
    } catch {
      // Teardown must continue even when an optional provider has already
      // disappeared. Preserve the failure for the inventory instead.
      record.phase = "failed";
      if (activation.level === "capsule") {
        this.targetPhases.set(
          `${activation.workspaceId}/${activation.targetId}`,
          "failed",
        );
      }
    } finally {
      this.activations.delete(paths.activationSessionId);
    }
  }

  async resetContainerRuntime(
    baseDirectory: string,
    target: ResolvedWorkspaceTarget,
  ): Promise<void> {
    const resolved = this.resolveTargetService(target);
    if (!resolved) {
      throw new Error("This target does not declare a container runtime");
    }
    const sessionId = `reset-${randomUUID()}`;
    const targetState = join(
      baseDirectory,
      "state",
      "workspaces",
      target.workspace.manifest.metadata.id,
      "targets",
      target.target.id,
    );
    const context = this.context(resolved.extension, {
      level: "target",
      workspaceId: target.workspace.manifest.metadata.id,
      targetId: target.target.id,
    });
    this.targetPhases.set(targetKey(target), "activating");
    try {
      const preparation = await resolved.service.prepare(
        baseDirectory,
        targetState,
        target,
        this.api(resolved.extension, context),
      );
      if (preparation.provider !== resolved.service.provider) {
        throw new Error(
          `Target service '${resolved.service.contributionId}' returned provider '${preparation.provider}' instead of '${resolved.service.provider}'`,
        );
      }
      assertRuntimeResources(resolved.extension, preparation);
      const runtime: NonNullable<RuntimePaths["containerRuntime"]> = {
        extensionId: resolved.extension.manifest.metadata.id,
        serviceId: resolved.service.contributionId,
        contract: resolved.service.contract,
        activationSessionId: sessionId,
        ...preparation,
      };
      await resolved.service.reset(
        runtime,
        target,
        this.api(resolved.extension, context),
      );
      this.targetPhases.set(targetKey(target), "enabled");
    } catch (error) {
      this.targetPhases.set(targetKey(target), "failed");
      throw error;
    }
  }

  async hasPersistentData(
    baseDirectory: string,
    target: ResolvedWorkspaceTarget,
  ): Promise<boolean> {
    const resolved = this.resolveTargetService(target);
    return resolved
      ? resolved.service.hasPersistentData(baseDirectory, target)
      : false;
  }

  async paneViews(enabled: (id: string) => Promise<boolean>): Promise<CapsulePaneView[]> {
    const views: CapsulePaneView[] = [];
    for (const {manifest} of this.extensions.values()) {
      if (!manifest.contributes.paneViews.length || !manifest.compatibility.platforms.some(p => p === currentPlatform())) continue;
      const extensionId = manifest.metadata.id;
      if (await enabled(extensionId)) {
        views.push(...manifest.contributes.paneViews.map(view => ({...view, extensionId})));
      }
    }
    return views;
  }

  inventory(targets: ResolvedWorkspaceTarget[]): ExtensionInventoryEntry[] {
    return [...this.extensions.values()].map((extension) => {
      const configuredTargets = targets.flatMap((target) => {
        const service = [...extension.services.values()].find((candidate) =>
          candidate.supports(target),
        );
        if (!service) {
          return [];
        }
        const key = targetKey(target);
        const results = this.readiness.get(key);
        return [{
          workspaceId: target.workspace.manifest.metadata.id,
          workspaceName: target.workspace.manifest.metadata.name,
          targetId: target.target.id,
          targetName: target.target.name,
          phase: this.targetPhases.get(key) ?? "enabled" as const,
          ...(results ? { readiness: readinessStatus(results) } : {}),
        }];
      });
      const phases = configuredTargets.map(({ phase }) => phase);
      const phase: ExtensionLifecyclePhase = phases.includes("active")
        ? "active"
        : phases.includes("activating")
          ? "activating"
          : phases.includes("failed")
            ? "failed"
            : configuredTargets.length > 0
              ? "enabled"
              : "installed";
      return {
        id: extension.manifest.metadata.id,
        name: extension.manifest.metadata.name,
        ...(this.grantFor(extension.manifest.metadata.id) ? { requiresGrant: true } : {}),
        version: extension.manifest.metadata.version,
        publisher: extension.manifest.metadata.publisher,
        ...(extension.manifest.metadata.description
          ? { description: extension.manifest.metadata.description }
          : {}),
        source: "bundled",
        execution: "built-in",
        compatible: extension.manifest.compatibility.platforms.some(
          (platform) => platform === currentPlatform(),
        ),
        phase,
        contributions: contributionSummaries(extension.manifest),
        permissions: requestedPermissionLabels(extension.manifest),
        targets: configuredTargets,
      };
    });
  }
}
