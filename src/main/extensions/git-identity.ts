import type { TargetReadinessCheck } from "../../shared/contracts.js";
import { EXTENSION_HOST_API_VERSION, extensionPlatformSchema } from "../../shared/extensions.js";
import { resolveHostGitConfigInheritance } from "../../shared/git-config.js";
import {
  completeGitIdentity,
  describeGitIdentity,
  inspectHostGitConfiguration,
  writeHostGitConfiguration,
  type HostGitConfigurationInspector,
} from "../git-config.js";
import type { ResolvedWorkspaceTarget } from "../workspace-registry.js";
import type { BuiltInExtensionDefinition } from "./host.js";

export const GIT_IDENTITY_EXTENSION_ID = "dev.opscapsule.git-identity";

// Only this reviewed manifest may inherit the pre-extension Git policy on upgrade.
export const LEGACY_GIT_IDENTITY_DIGEST =
  "sha256:88b68e4d3c085cab4e47f190c49fde79123a69054541f0afeeeac822fa5930fb";

export interface GitIdentitySession {
  readiness(): Promise<TargetReadinessCheck>;
  prepare(root: string): Promise<{ gitConfig?: string; gitExecutable?: string }>;
}

export function createGitIdentitySession(
  target: ResolvedWorkspaceTarget,
  applicationDefault: boolean,
  inspect: HostGitConfigurationInspector = inspectHostGitConfiguration,
): GitIdentitySession {
  const inherit = resolveHostGitConfigInheritance(
    target.workspace.manifest.git.inheritHostConfig,
    applicationDefault,
  );
  return {
    readiness: () => gitConfigurationCheck(target, inherit, inspect),
    async prepare(root) {
      if (!inherit) return {};
      try {
        const configuration = await inspect(target.directories);
        return {
          gitConfig: await writeHostGitConfiguration(root, configuration),
          gitExecutable: configuration.executable,
        };
      } catch {
        // Readiness reports missing identities. Git is optional at launch.
        return {};
      }
    },
  };
}

export const gitIdentityExtension: BuiltInExtensionDefinition = {
  manifest: {
    apiVersion: "opscapsule.dev/v1alpha1",
    kind: "Extension",
    metadata: {
      id: GIT_IDENTITY_EXTENSION_ID,
      name: "Git identity",
      publisher: "OpsCapsule",
      version: "1.0.0",
      description: "Use your Git author name and email in capsule repositories.",
    },
    compatibility: {
      hostApi: EXTENSION_HOST_API_VERSION,
      opscapsule: ">=0.4.0 <1.0.0",
      platforms: extensionPlatformSchema.options,
    },
    execution: { mode: "built-in" },
    contributes: {
      settings: [{
        id: "inherit-author",
        scope: "application",
        label: "Inherit host Git identity by default",
        schema: {
          type: "boolean",
          preference: "inheritHostGitConfig",
          description: "Workspaces can override this default. Git includeIf rules still select the author for each configured repository.",
        },
      }],
      readinessChecks: [{ id: "git-identity", scope: "target", label: "Git identity" }],
    },
    permissions: { host: { gitIdentity: "read-effective-author" } },
  },
  targetServices: [],
  gitIdentity: createGitIdentitySession,
};

async function gitConfigurationCheck(
  resolvedTarget: ResolvedWorkspaceTarget,
  inheritHostGitConfig: boolean,
  inspect: HostGitConfigurationInspector,
): Promise<TargetReadinessCheck> {
  if (!inheritHostGitConfig) {
    return {
      id: "git-identity",
      label: "Git identity",
      status: "pass",
      detail: "Host Git identity inheritance is disabled for this workspace.",
    };
  }

  try {
    const configuration = await inspect(resolvedTarget.directories);
    const repositoryDetails = configuration.repositories.map(
      ({ repositoryRoot, identity }) =>
        `${repositoryRoot}: ${describeGitIdentity(identity)}`,
    );
    const globalComplete = completeGitIdentity(configuration.global);
    const repositoriesComplete =
      configuration.repositories.length > 0 &&
      configuration.repositories.every(({ identity }) =>
        completeGitIdentity(identity),
      );
    const complete = configuration.repositories.length > 0
      ? repositoriesComplete
      : globalComplete;
    const details = [
      ...(configuration.global.name || configuration.global.email
        ? [`Global default: ${describeGitIdentity(configuration.global)}`]
        : []),
      ...repositoryDetails,
    ];

    return {
      id: "git-identity",
      label: "Git identity",
      status: complete ? "pass" : "warning",
      detail: complete
        ? configuration.repositories.length > 0
          ? `${configuration.repositories.length} Git repositor${configuration.repositories.length === 1 ? "y" : "ies"} will receive an effective host identity.`
          : `Host Git identity ${describeGitIdentity(configuration.global)} will be inherited.`
        : "Host Git configuration does not define both user.name and user.email for the detected repositories or global default.",
      ...(details.length > 0 ? { details } : {}),
    };
  } catch (error) {
    return {
      id: "git-identity",
      label: "Git identity",
      status: "warning",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
