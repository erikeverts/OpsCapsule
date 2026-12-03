import { z } from "zod";
import type { CapsulePaneView } from "./extensions.js";
import { credentialEditSchema, type CredentialEdit, type CredentialReference, type CredentialStatus, type NewCredentialDefinition, type WorkspaceCredentialDeclaration } from "./credentials.js";
import type { MetadataEntry } from "./metadata.js";
import type { Preferences, ResolvedTheme } from "./preferences.js";
import { extensionIdentifierSchema, type ExtensionInventoryEntry } from "./extensions.js";

export const extensionToggleInput = z.object({ id: extensionIdentifierSchema, enabled: z.boolean() }).strict();
export type InstalledExtension = ExtensionInventoryEntry & { enabled: boolean };

/** Preferences plus what the theme currently resolves to. */
export interface PreferencesState {
  preferences: Preferences;
  resolvedTheme: ResolvedTheme;
}
import type { WorkspaceManifest } from "./workspace-schema.js";

export type PaneKind = "agent" | "shell";
export type DirectoryAccess = "read-only" | "read-write";
export type IsolationMode = "enforced" | "context-only";
export type NetworkMode = "public" | "deny" | "allowlist";

export interface CommandRuntimeDefinition {
  adapter: "command";
  command: string;
  args: string[];
}

export interface AgentProfileSummary {
  id: string;
  name: string;
  adapter: string;
  command: string;
  legacy: boolean;
}

export interface DirectorySummary {
  id: string;
  name: string;
  path: string;
  access: DirectoryAccess;
}

export interface CloudConnectionSummary {
  id: string;
  name: string;
  provider: string;
  identity?: string;
  location?: string;
}

export interface KubernetesContextSummary {
  id: string;
  name: string;
  context: string;
  namespace?: string;
}

export interface ContainerRuntimeSummary {
  mode: "isolated";
  provider: string;
  persistence: "target";
  resources: {
    cpus: number;
    memoryGiB: number;
    diskGiB: number;
  };
}

export interface WorkspaceTargetSummary {
  /** Workspace entries with this target's overrides applied. Non-secret. */
  metadata: MetadataEntry[];
  id: string;
  name: string;
  environment: string;
  risk: "development" | "staging" | "production";
  cloud?: CloudConnectionSummary;
  kubernetes?: KubernetesContextSummary;
  directories: DirectorySummary[];
  defaultDirectory: string;
  agent: AgentProfileSummary;
  containerRuntime?: ContainerRuntimeSummary;
  isolationMode: IsolationMode;
  networkMode: NetworkMode;
}

export interface WorkspaceCatalogEntry {
  id: string;
  name: string;
  description?: string;
  sourcePath: string;
  targets: WorkspaceTargetSummary[];
}

export interface WorkspaceLoadError {
  sourcePath: string;
  message: string;
}

export interface WorkspaceCatalog {
  configDirectory: string;
  workspaces: WorkspaceCatalogEntry[];
  errors: WorkspaceLoadError[];
}

export interface WorkspaceDocument {
  manifest: WorkspaceManifest;
  sourcePath: string;
  revision: string;
  yaml: string;
}

export interface VersionControlSummary {
  type: "git" | "subversion" | "cvs" | "mercurial";
  root: string;
}

export interface DirectoryInspection {
  path: string;
  versionControl?: VersionControlSummary;
}

export interface AwsProfileOption {
  name: string;
  configFile: string;
  region?: string;
  accountId?: string;
}

export interface KubernetesContextOption {
  name: string;
  path: string;
  cluster?: string;
  namespace?: string;
  current: boolean;
}

export interface AgentConfigurationFileOption {
  adapter: "opencode" | "claude-code";
  name: string;
  path: string;
  destination: string;
  warnings: AgentConfigurationWarning[];
}

export type AgentConfigurationWarningCategory =
  | "identity"
  | "credentials"
  | "hooks"
  | "plugins"
  | "mcp"
  | "unparsed";

export interface AgentConfigurationWarning {
  category: AgentConfigurationWarningCategory;
  severity: "warning" | "danger";
  message: string;
}

export interface AgentConfigurationInspection {
  path: string;
  warnings: AgentConfigurationWarning[];
}

/** A provider login an agent already holds on this host. Identifiers only. */
export interface AgentLoginOption {
  provider: string;
  providerLabel: string;
  id: string;
  type: string;
}

export interface LocalResourceOptions {
  sshKeys?: Array<{ fingerprint: string; comment: string }>;
  sshAgentError?: string;
  awsProfiles: AwsProfileOption[];
  kubernetesContexts: KubernetesContextOption[];
  agentConfigurationFiles: AgentConfigurationFileOption[];
  agentLogins: AgentLoginOption[];
}

export interface RuntimePaths {
  root: string;
  home: string;
  temp: string;
  kubeconfig: string;
  sandboxConfig: string;
  targetState: string;
  agentState: string;
  agentInstructions?: string;
  /** Generated allowlisted host Git configuration, when inheritance is on. */
  gitConfig?: string;
  /** Direct host Git binary selected outside the sandbox. */
  gitExecutable?: string;
  /** Session-local command shims placed before the inherited PATH. */
  toolShimDirectory?: string;
  /**
   * Present only when this capsule brokers credentials. Paths only; no
   * credential value ever crosses the IPC boundary.
   */
  sshAgentSocket?: string;
  brokerSocket?: string;
  brokerHelper?: string;
  /** Directory holding the workspace context the agent may read. */
  context?: string;
  /**
   * Resources prepared by a versioned extension target service. Provider
   * state remains opaque to the core; only declared capsule resources are
   * copied into the sandbox and process environment.
   */
  containerRuntime?: {
    extensionId: string;
    serviceId: string;
    contract: string;
    activationSessionId: string;
    provider: string;
    stateDirectory: string;
    capsule: {
      sockets: Array<{ permissionId: string; path: string }>;
      environment: Record<string, string>;
    };
    providerState: Record<string, string>;
  };
}

export type ReadinessCheckStatus = "pass" | "warning" | "fail";

export interface TargetReadinessCheck {
  id: string;
  label: string;
  status: ReadinessCheckStatus;
  detail: string;
  details?: string[];
}

export interface TargetReadinessReport {
  status: "ready" | "attention" | "blocked";
  checks: TargetReadinessCheck[];
}

export interface EffectiveIsolation {
  mode: IsolationMode;
  backend: "sandbox-runtime" | "none";
  readOnlyPaths: string[];
  readWritePaths: string[];
  networkMode: NetworkMode;
}

export interface TerminalDescriptor {
  id: string;
  title: string;
  kind: PaneKind;
}

export interface WorkspaceSession {
  id: string;
  workspace: Pick<WorkspaceCatalogEntry, "id" | "name">;
  target: WorkspaceTargetSummary;
  runtime: RuntimePaths;
  isolation: EffectiveIsolation;
  terminals: TerminalDescriptor[];
  paneViews: CapsulePaneView[];
}

export interface TerminalDataEvent {
  sessionId: string;
  terminalId: string;
  data: string;
}

export interface TerminalExitEvent {
  sessionId: string;
  terminalId: string;
  exitCode: number;
}

export const startWorkspaceInput = z.object({
  workspaceId: z.string().min(1),
  targetId: z.string().min(1),
});

export const workspaceDocumentInput = z.object({
  workspaceId: z.string().min(1),
});

export const createWorkspaceInput = z.object({
  manifest: z.unknown(),
});

export const saveWorkspaceInput = z.object({
  workspaceId: z.string().min(1),
  revision: z.string().min(1),
  manifest: z.unknown(),
});

export const deleteWorkspaceInput = z.object({
  workspaceId: z.string().min(1),
  revision: z.string().min(1),
});

export const sshHostLookupInput = z.object({
  host: z.string().trim().min(1).max(300).optional(),
  chooseFile: z.boolean().optional(),
}).strict();

export const choosePathInput = z.object({
  kind: z.enum(["directory", "file"]),
});

export const inspectDirectoryInput = z.object({
  path: z.string().min(1),
});

export const discoverPathAliasesInput = z.object({
  path: z.string().min(1),
});

export const inspectAgentConfigurationInput = z.object({
  path: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
});

export const terminalWriteInput = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  data: z.string(),
});

export const terminalAttachmentInput = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
});

export const terminalResizeInput = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
});

export const paneLayoutSchema = z.object({
  open: z.array(z.string().min(1).max(250)).max(256),
  selected: z.string().min(1).max(250),
}).strict();
export type PaneLayout = z.infer<typeof paneLayoutSchema>;
export const terminalPaneLayout: PaneLayout = {open: [], selected: "terminal"};
export const savePaneLayoutInput = z.object({sessionId: z.string().uuid(), layout: paneLayoutSchema}).strict();
export const PANE_NOTE_LIMIT = 65536;
export const paneNoteInput = z.object({sessionId: z.string().uuid(), viewKey: z.string().min(1).max(250)}).strict();
export const savePaneNoteInput = paneNoteInput.extend({text: z.string().max(PANE_NOTE_LIMIT)});

export const stopWorkspaceInput = z.object({
  sessionId: z.string().min(1),
});

export const resetContainerRuntimeInput = z.object({
  workspaceId: z.string().min(1),
  targetId: z.string().min(1),
});

export const changeWorkspaceCredentialInput = z.object({
  workspaceId: z.string().min(1), revision: z.string().min(1), referenceId: z.string().min(1),
  edit: credentialEditSchema.nullable(),
}).strict();

export const credentialStatusInput = z.object({
  workspaceId: z.string().min(1),
});

export const credentialImportInput = z.object({
  workspaceId: z.string().min(1),
  referenceId: z.string().min(1),
  targetId: z.string().min(1).optional(),
  /** Absolute path of a file to import. Chosen by the user, read in main. */
  sourcePath: z.string().min(1).optional(),
  /** Pasted secret. Never logged and never returned to the renderer. */
  secret: z.string().min(1).max(200_000).optional(),
});

export const savePreferencesInput = z.object({
  preferences: z.unknown(),
});

export const openExternalInput = z.object({
  url: z.string().min(1).max(2048),
});

export const credentialOverviewInput = z.object({
  workspaceId: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
});

export const credentialAuthenticateInput = z.object({
  workspaceId: z.string().min(1),
  referenceId: z.string().min(1),
});

export const credentialForgetInput = z.object({
  workspaceId: z.string().min(1),
  referenceId: z.string().min(1),
  targetId: z.string().min(1).optional(),
});

export interface OpsCapsuleApi {
  readPaneLayout(sessionId: string): Promise<PaneLayout>;
  savePaneLayout(sessionId: string, layout: PaneLayout): Promise<void>;
  readPaneNote(sessionId: string, viewKey: string): Promise<string>;
  savePaneNote(sessionId: string, viewKey: string, text: string): Promise<void>;
  /** Bundled extensions and the targets on which they are configured. */
  listExtensions(): Promise<InstalledExtension[]>;
  setExtensionEnabled(id: string, enabled: boolean): Promise<void>;
  listWorkspaces(): Promise<WorkspaceCatalog>;
  getWorkspace(workspaceId: string): Promise<WorkspaceDocument>;
  createWorkspace(manifest: WorkspaceManifest): Promise<WorkspaceDocument>;
  saveWorkspace(
    workspaceId: string,
    revision: string,
    manifest: WorkspaceManifest,
  ): Promise<WorkspaceDocument>;
  deleteWorkspace(workspaceId: string, revision: string): Promise<void>;
  choosePath(kind: "directory" | "file"): Promise<string | null>;
  inspectDirectory(path: string): Promise<DirectoryInspection>;
  /**
   * Other paths that reach the same directory through a symbolic link. The
   * open panel resolves links before returning a path, so a folder picked
   * through one arrives under a name an agent may not be told to use.
   */
  discoverPathAliases(path: string): Promise<string[]>;
  inspectAgentConfiguration(
    path: string,
    workspaceId?: string,
  ): Promise<AgentConfigurationInspection>;
  sshHostLookup(input: z.infer<typeof sshHostLookupInput>): Promise<{ names: string[]; entries: string[] } | null>;
  discoverLocalResources(): Promise<LocalResourceOptions>;
  /** Authentication status for every credential the workspace declares. */
  credentialStatus(workspaceId: string): Promise<CredentialStatus[]>;
  /**
   * Credentials grouped by sharing scope, for the sidebar. User-scoped
   * entries are global and do not change with selection.
   */
  credentialOverview(input: {
    workspaceId?: string;
    targetId?: string;
  }): Promise<{
    user: CredentialStatus[];
    workspace: CredentialStatus[];
    target: CredentialStatus[];
  }>;
  /**
   * Stores a secret for a declared reference. Either a file the user picked or
   * a pasted value; the secret itself never travels back to the renderer.
   */
  importCredential(input: {
    workspaceId: string;
    referenceId: string;
    targetId?: string;
    sourcePath?: string;
    secret?: string;
  }): Promise<CredentialStatus[]>;
  /**
   * User-scoped credential references declared in any workspace, offered so a
   * new workspace can reuse an identity rather than redeclaring it by hand.
   */
  sharedCredentials(): Promise<CredentialReference[]>;
  createCredentialDefinition(input: NewCredentialDefinition): Promise<CredentialReference>;
  credentialSettings(): Promise<{definitions: CredentialReference[]; declarations: WorkspaceCredentialDeclaration[]}>;
  changeWorkspaceCredential(input: z.infer<typeof changeWorkspaceCredentialInput>): Promise<void>;
  updateCredentialDefinition(expected: CredentialReference, input: CredentialEdit): Promise<CredentialReference>;
  deleteCredentialDefinition(expected: CredentialReference): Promise<void>;
  /**
   * Runs the provider's interactive sign-in in the main process. Used by
   * AWS profiles, whose credentials are never stored by OpsCapsule.
   */
  authenticateCredential(input: {
    workspaceId: string;
    referenceId: string;
  }): Promise<CredentialStatus[]>;
  /** Sign out. Removes the stored secret, keeping the reference. */
  forgetCredential(input: {
    workspaceId: string;
    referenceId: string;
    targetId?: string;
  }): Promise<CredentialStatus[]>;
  /** Opens a pinned link in the user's browser. Refuses anything but http(s). */
  openExternal(url: string): Promise<void>;
  getPreferences(): Promise<PreferencesState>;
  savePreferences(preferences: Preferences): Promise<PreferencesState>;
  /** Fires when the menu asks for preferences, or the OS appearance changes. */
  onOpenPreferences(listener: () => void): () => void;
  onThemeChanged(listener: (state: PreferencesState) => void): () => void;
  checkTargetReadiness(
    workspaceId: string,
    targetId: string,
  ): Promise<TargetReadinessReport>;
  startWorkspace(
    workspaceId: string,
    targetId: string,
  ): Promise<WorkspaceSession>;
  attachTerminal(sessionId: string, terminalId: string): Promise<void>;
  writeTerminal(sessionId: string, terminalId: string, data: string): Promise<void>;
  resizeTerminal(
    sessionId: string,
    terminalId: string,
    cols: number,
    rows: number,
  ): Promise<void>;
  stopWorkspace(sessionId: string): Promise<void>;
  /** Deletes the target VM, its images, containers, and volumes. */
  resetContainerRuntime(workspaceId: string, targetId: string): Promise<void>;
  onTerminalData(listener: (event: TerminalDataEvent) => void): () => void;
  onTerminalExit(listener: (event: TerminalExitEvent) => void): () => void;
}
