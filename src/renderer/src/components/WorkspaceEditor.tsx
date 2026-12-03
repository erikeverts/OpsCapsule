import { TrustedHostPicker } from "./TrustedHostPicker";
import { useEffect, useMemo, useRef, useState } from "react";
import { stringify } from "yaml";
import { ZodError } from "zod";
import type {
  AgentConfigurationWarning,
  DirectoryInspection,
  LocalResourceOptions,
  WorkspaceDocument,
} from "../../../shared/contracts";
import type {
  CredentialReference,
  CredentialStatus,
} from "../../../shared/credentials";
import {
  DOCUMENT_LIMIT,
  isLinkValue,
  METADATA_ENTRY_LIMIT,
  type ContextDocument,
  type MetadataEntry,
} from "../../../shared/metadata";
import {
  identifierFromName,
  uniqueIdentifier,
} from "../../../shared/identifiers";
import {
  parseWorkspaceManifest,
  type CloudConnection,
  type KubernetesContext,
  type WorkspaceManifest,
} from "../../../shared/workspace-schema";
import {
  renameAgentProfile as renameAgentProfileDraft,
  renameCloudConnection as renameCloudConnectionDraft,
  renameDirectory as renameDirectoryDraft,
  renameKubernetesContext as renameKubernetesContextDraft,
  renameTarget as renameTargetDraft,
  type RenameResult,
} from "../workspace-draft";

type EditorSection =
  | "general"
  | "directories"
  | "cloud"
  | "kubernetes"
  | "agents"
  | "credentials"
  | "context"
  | "targets";

interface WorkspaceEditorProps {
  initialSection?: EditorSection;
  credentialRevision: number;
  availabilityRevision: number;
  initialTargetId?: string;
  mode: "create" | "edit";
  workspaceId?: string;
  onCancel: () => void;
  onDeleted: (workspaceId: string) => Promise<void> | void;
  onSaved: (workspaceId: string) => Promise<void> | void;
}

interface AwsConfiguration extends Record<string, unknown> {
  authentication: { type: "profile"; profile: string; configFile?: string };
  expectedIdentity: { accountId: string };
  defaults: { region: string };
}

const editorSections: Array<{
  id: EditorSection;
  label: string;
  description: string;
}> = [
  { id: "general", label: "General", description: "Identity and description" },
  { id: "directories", label: "Directories", description: "Filesystem access" },
  { id: "cloud", label: "Cloud", description: "Accounts and identities" },
  { id: "kubernetes", label: "Kubernetes", description: "Cluster contexts" },
  { id: "agents", label: "Agents", description: "Profiles and configuration" },
  {
    id: "credentials",
    label: "Credentials",
    description: "Identities and authentication",
  },
  { id: "context", label: "Context", description: "Facts the agent should know" },
  { id: "targets", label: "Targets", description: "Operational environments" },
];

function blankWorkspace(): WorkspaceManifest {
  return {
    apiVersion: "opscapsule.dev/v1alpha1",
    kind: "Workspace",
    metadata: {
      id: "new-workspace",
      name: "New workspace",
    },
    git: { inheritHostConfig: "default" },
    agentProfiles: [
      {
        id: "agent",
        name: "Agent",
        adapter: "command",
        runtime: { command: "$SHELL", args: [] },
        configuration: { files: [] },
        environment: {},
      },
    ],
    defaultAgentProfile: "agent",
    context: { metadata: [], documents: [] },
    credentials: [],
    cloudConnections: [],
    kubernetesContexts: [],
    directories: [
      {
        id: "workspace",
        name: "Workspace",
        path: "",
        access: "read-write",
        aliases: [],
      },
    ],
    targets: [
      {
        id: "development",
        name: "Development",
        environment: "development",
        risk: "development",
        directories: ["workspace"],
        defaultDirectory: "workspace",
        context: { metadata: [], documents: [] },
        isolation: {
          mode: "enforced",
          network: { mode: "public", allowedDomains: [] },
        },
      },
    ],
  };
}

function describeValidationError(error: unknown): string {
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return issue
      ? `${issue.path.join(".") || "manifest"}: ${issue.message}`
      : "The workspace is invalid";
  }
  return error instanceof Error ? error.message : String(error);
}

function awsConfiguration(connection: CloudConnection): AwsConfiguration {
  const config = connection.config as Partial<AwsConfiguration>;
  return {
    authentication: {
      type: "profile",
      profile: config.authentication?.profile ?? "",
      ...(config.authentication?.configFile
        ? { configFile: config.authentication.configFile }
        : {}),
    },
    expectedIdentity: {
      accountId: config.expectedIdentity?.accountId ?? "",
    },
    defaults: { region: config.defaults?.region ?? "" },
  };
}

function matchesKubernetesOption(
  option: LocalResourceOptions["kubernetesContexts"][number],
  source: KubernetesContext["source"],
): boolean {
  return (
    source.type === "kubeconfig" &&
    option.path === source.path &&
    option.name === source.context
  );
}

function environmentText(environment: Record<string, string>): string {
  return Object.entries(environment)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

function parseEnvironmentText(value: string): Record<string, string> {
  return Object.fromEntries(
    value
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return separator < 0
          ? [line.trim(), ""]
          : [line.slice(0, separator).trim(), line.slice(separator + 1)];
      })
      .filter(([name]) => Boolean(name)),
  );
}

function attachDiscoveredAwsConfigs(
  current: WorkspaceManifest,
  resources: LocalResourceOptions,
): WorkspaceManifest {
  const next = structuredClone(current);
  let changed = false;
  for (const connection of next.cloudConnections) {
    if (connection.provider !== "aws") {
      continue;
    }
    const config = awsConfiguration(connection);
    if (config.authentication.configFile) {
      continue;
    }
    const matches = resources.awsProfiles.filter(
      ({ name }) => name === config.authentication.profile,
    );
    const profile = matches.length === 1 ? matches[0] : undefined;
    if (!profile) {
      continue;
    }
    config.authentication.configFile = profile.configFile;
    config.defaults.region ||= profile.region ?? "";
    config.expectedIdentity.accountId ||= profile.accountId ?? "";
    connection.config = config;
    changed = true;
  }
  return changed ? next : current;
}

function validateDraft(draft: WorkspaceManifest): string | null {
  try {
    parseWorkspaceManifest(draft);
    for (const connection of draft.cloudConnections) {
      if (connection.provider !== "aws") {
        continue;
      }
      const config = awsConfiguration(connection);
      if (!config.authentication.profile) {
        return `Cloud connection '${connection.id}' needs an AWS profile`;
      }
      if (!/^\d{12}$/.test(config.expectedIdentity.accountId)) {
        return `Cloud connection '${connection.id}' needs a 12-digit AWS account id`;
      }
      if (!config.defaults.region) {
        return `Cloud connection '${connection.id}' needs an AWS region`;
      }
    }
    return null;
  } catch (error) {
    return describeValidationError(error);
  }
}

function EditorSectionHeader({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="editor-section-header">
      <div>
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      {action}
    </header>
  );
}

function TargetSection({ title, summary, children }: {
  title: string; summary: string; children: React.ReactNode;
}) {
  return <details className="target-section">
    <summary><strong>{title}</strong><small>{summary}</small></summary>
    <div className="studio-fields">{children}</div>
  </details>;
}

function Field({
  label,
  hint,
  children,
  wide = false,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`studio-field ${wide ? "studio-field-wide" : ""}`}>
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

/**
 * Metadata rows shared by the workspace section and each target, so the two
 * behave identically and a target override looks like what it is: the same
 * kind of row, with the same key.
 */
function MetadataRows({
  entries,
  limit,
  inheritable,
  onChange,
}: {
  entries: MetadataEntry[];
  limit?: number;
  /** Workspace entries this level may override, offered prefilled. */
  inheritable?: MetadataEntry[];
  onChange: (mutate: (next: MetadataEntry[]) => void) => void;
}) {
  const atLimit = limit !== undefined && entries.length >= limit;
  const overridable = (inheritable ?? []).filter(
    (candidate) => !entries.some((entry) => entry.key === candidate.key),
  );
  return (
    <div className="studio-stack">
      {entries.map((entry, index) => (
        <article className="studio-card" key={index}>
          <div className="resource-card-header">
            <div>
              <strong>{entry.label || entry.key || "New entry"}</strong>
              {/* Only say something when there is something to say. A label
                  reading "Text" on every row is noise. */}
              {entry.pinned || isLinkValue(entry.value) ? (
                <div className="field-hint">
                  {[
                    entry.pinned ? "Pinned" : undefined,
                    isLinkValue(entry.value) ? "Opens in your browser" : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              ) : null}
            </div>
            <button
              className="text-button danger"
              onClick={() => onChange((next) => next.splice(index, 1))}
              type="button"
            >
              Remove
            </button>
          </div>

          <Field label="Key" hint="Used by the agent and in context.json.">
            <input
              placeholder="project-code"
              value={entry.key}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.key = event.target.value;
                })
              }
            />
          </Field>

          <Field label="Label">
            <input
              placeholder="Optional display name"
              value={entry.label ?? ""}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.label = event.target.value || undefined;
                })
              }
            />
          </Field>

          <Field
            label="Value"
            hint="An http or https value becomes a link you can open from the sidebar."
          >
            <input
              value={entry.value}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.value = event.target.value;
                })
              }
            />
          </Field>

          <label className="checkbox-field">
            <input
              checked={entry.pinned}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.pinned = event.target.checked;
                })
              }
              type="checkbox"
            />
            <span>
              Pin for quick access
              <span className="field-hint">
                Shows it in the sidebar. The agent receives every entry either
                way.
              </span>
            </span>
          </label>
        </article>
      ))}

      <div className="metadata-actions">
        <button
          className="secondary-button"
          disabled={atLimit}
          onClick={() =>
            onChange((next) => {
              next.push({ key: "", value: "", pinned: false });
            })
          }
          type="button"
        >
          Add entry
        </button>

        {overridable.length > 0 ? (
          <select
            onChange={(event) => {
              const source = overridable.find(
                (candidate) => candidate.key === event.target.value,
              );
              if (!source) {
                return;
              }
              // Prefilled from the workspace entry: an override usually only
              // changes the value, and retyping the label and the pin is
              // exactly the sort of duplication that drifts apart.
              onChange((next) => {
                next.push({ ...source });
              });
            }}
            value=""
          >
            <option value="">Override a workspace entry…</option>
            {overridable.map((candidate) => (
              <option key={candidate.key} value={candidate.key}>
                {candidate.label ?? candidate.key}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {atLimit ? (
        <p className="field-hint">
          A target can resolve at most {limit} entries, because every one of
          them is given to the agent on every turn.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Documents are attached by picking a file, which the workspace then keeps its
 * own copy of. The description is the only part the agent sees on every turn,
 * so it is the field that decides whether a document ever gets opened.
 */
function DocumentRows({
  documents,
  limit,
  onBrowse,
  onChange,
}: {
  documents: ContextDocument[];
  limit?: number;
  onBrowse: (apply: (path: string) => void) => void;
  onChange: (mutate: (next: ContextDocument[]) => void) => void;
}) {
  const atLimit = limit !== undefined && documents.length >= limit;
  return (
    <div className="studio-stack">
      {documents.map((document, index) => (
        <article className="studio-card" key={index}>
          <div className="resource-card-header">
            <div>
              <strong>{document.title || "New document"}</strong>
              <div className="field-hint">
                <code className="path-value">{document.source}</code>
              </div>
            </div>
            <button
              className="text-button danger"
              onClick={() => onChange((next) => next.splice(index, 1))}
              type="button"
            >
              Remove
            </button>
          </div>

          <Field label="Title">
            <input
              placeholder="Incident runbook"
              value={document.title}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.title = event.target.value;
                })
              }
            />
          </Field>

          <Field
            label="Description"
            hint="How the agent decides whether this is worth opening. The contents are never put in the prompt."
          >
            <input
              placeholder="What to do when the ingest pipeline stalls"
              value={document.description ?? ""}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.description = event.target.value || undefined;
                })
              }
            />
          </Field>

          <Field label="Identifier">
            <input
              placeholder="incident-runbook"
              value={document.id}
              onChange={(event) =>
                onChange((next) => {
                  next[index]!.id = event.target.value;
                })
              }
            />
          </Field>

          <button
            className="small-button"
            onClick={() =>
              onBrowse((path) =>
                onChange((next) => {
                  next[index]!.source = path;
                }),
              )
            }
            type="button"
          >
            Replace file…
          </button>
        </article>
      ))}

      <button
        className="secondary-button"
        disabled={atLimit}
        onClick={() =>
          onBrowse((path) =>
            onChange((next) => {
              const name = path.split("/").pop() ?? "document";
              const base = name.replace(/\.[^.]*$/, "");
              next.push({
                // Real runbook filenames carry a document number, a full
                // business unit name and more. The identifier is truncated to
                // fit rather than refused; the title keeps the whole name.
                id: uniqueIdentifier(
                  identifierFromName(base, "document"),
                  next.map((entry) => entry.id),
                ),
                title: base.slice(0, 300),
                source: path,
              });
            }),
          )
        }
        type="button"
      >
        Attach document…
      </button>
      {atLimit ? (
        <p className="field-hint">
          A target can resolve at most {limit} documents, because each one is
          listed to the agent on every turn.
        </p>
      ) : null}
    </div>
  );
}

export function WorkspaceEditor({
  initialSection = "general",
  credentialRevision,
  availabilityRevision,
  initialTargetId,
  mode,
  workspaceId,
  onCancel,
  onDeleted,
  onSaved,
}: WorkspaceEditorProps) {
  const [document, setDocument] = useState<WorkspaceDocument | null>(null);
  const [draft, setDraft] = useState<WorkspaceManifest | null>(
    mode === "create" ? blankWorkspace() : null,
  );
  const [baselineYaml, setBaselineYaml] = useState(
    mode === "create"
      ? stringify(blankWorkspace(), { lineWidth: 0 })
      : "",
  );
  const [section, setSection] = useState<EditorSection>(initialSection);
  const [loading, setLoading] = useState(mode === "edit");
  const yamlDialog = useRef<HTMLDialogElement>(null);
  const [selectedTargetIndex, setSelectedTargetIndex] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localResources, setLocalResources] = useState<LocalResourceOptions>({
    awsProfiles: [],
    kubernetesContexts: [],
    agentConfigurationFiles: [],
    agentLogins: [],
  });
  const [resourceDiscoveryError, setResourceDiscoveryError] = useState<
    string | null
  >(null);
  const [directoryInspections, setDirectoryInspections] = useState<
    Record<string, DirectoryInspection>
  >({});
  const [agentConfigurationWarnings, setAgentConfigurationWarnings] = useState<
    Record<string, AgentConfigurationWarning[]>
  >({});
  const [credentialStatuses, setCredentialStatuses] = useState<
    CredentialStatus[]
  >([]);
  const [sharedCredentials, setSharedCredentials] = useState<
    CredentialReference[]
  >([]);
  const [credentialBusy, setCredentialBusy] = useState<string | null>(null);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [discoveredAliases, setDiscoveredAliases] = useState<
    Record<string, string[]>
  >({});
  const [generatedDirectoryIds, setGeneratedDirectoryIds] = useState<Set<string>>(
    () => (mode === "create" ? new Set(["workspace"]) : new Set()),
  );
  const [generatedCloudConnectionIds, setGeneratedCloudConnectionIds] = useState<
    Set<string>
  >(new Set());
  const [generatedKubernetesContextIds, setGeneratedKubernetesContextIds] =
    useState<Set<string>>(new Set());
  const [generatedTargetIds, setGeneratedTargetIds] = useState<Set<string>>(
    () => (mode === "create" ? new Set(["development"]) : new Set()),
  );
  const [generatedAgentProfileIds, setGeneratedAgentProfileIds] = useState<
    Set<string>
  >(() => (mode === "create" ? new Set(["agent"]) : new Set()));

  useEffect(() => {
    let current = true;
    void window.opsCapsule
      .sharedCredentials()
      .then(entries => { if (current) setSharedCredentials(entries); })
      .catch(() => {
        // Reusing an identity is an offer, not a requirement.
      });
    return () => { current = false; };
  }, [credentialRevision, mode, workspaceId]);

  useEffect(() => {
    if (mode !== "edit" || !workspaceId) return;
    let cancelledStatuses = false;
    window.opsCapsule
      .credentialStatus(workspaceId)
      .then((statuses) => {
        if (!cancelledStatuses) {
          setCredentialStatuses(statuses);
        }
      })
      .catch((statusError: Error) => {
        if (!cancelledStatuses) {
          setCredentialError(statusError.message);
        }
      });
    return () => {
      cancelledStatuses = true;
    };
  }, [mode, workspaceId]);

  useEffect(() => {
    if (mode !== "edit" || !workspaceId) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    window.opsCapsule
      .getWorkspace(workspaceId)
      .then((loaded) => {
        if (!cancelled) {
          setDocument(loaded);
          setDraft(structuredClone(loaded.manifest));
          setBaselineYaml(
            stringify(loaded.manifest, { lineWidth: 0 }),
          );
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(describeValidationError(reason));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mode, workspaceId]);

  useEffect(() => {
    let cancelled = false;
    window.opsCapsule
      .discoverLocalResources()
      .then((resources) => {
        if (!cancelled) {
          setLocalResources(resources);
          setResourceDiscoveryError(null);
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setResourceDiscoveryError(describeValidationError(reason));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [availabilityRevision]);

  useEffect(() => {
    if (localResources.awsProfiles.length === 0) {
      return;
    }
    setDraft((current) =>
      current ? attachDiscoveredAwsConfigs(current, localResources) : current,
    );
  }, [document, localResources]);

  const directoryPathKey = draft?.directories
    .map(({ id, path }) => `${id}\0${path}`)
    .join("\u0001") ?? "";
  useEffect(() => {
    let cancelled = false;
    const directories = draft?.directories.filter(({ path }) => path) ?? [];
    void Promise.all(
      directories.map(async ({ id, path }) => {
        try {
          return [id, await window.opsCapsule.inspectDirectory(path)] as const;
        } catch {
          return [id, { path }] as const;
        }
      }),
    ).then((inspections) => {
      if (!cancelled) {
        setDirectoryInspections(Object.fromEntries(inspections));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [directoryPathKey]);

  const agentConfigurationPathKey = draft?.agentProfiles
    .flatMap(({ configuration }) => configuration.files.map(({ source }) => source))
    .filter(Boolean)
    .join("\u0001") ?? "";
  useEffect(() => {
    let cancelled = false;
    const sources = agentConfigurationPathKey
      ? [...new Set(agentConfigurationPathKey.split("\u0001"))]
      : [];
    void Promise.all(
      sources.map(async (source) => {
        try {
          const inspection = await window.opsCapsule.inspectAgentConfiguration(
            source,
            mode === "edit" ? workspaceId : undefined,
          );
          return [source, inspection.warnings] as const;
        } catch {
          return [source, []] as const;
        }
      }),
    ).then((inspections) => {
      if (!cancelled) {
        setAgentConfigurationWarnings(Object.fromEntries(inspections));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [agentConfigurationPathKey, mode, workspaceId]);

  const yaml = useMemo(
    () => (draft ? stringify(draft, { lineWidth: 0 }) : ""),
    [draft],
  );
  const validationError = useMemo(
    () => (draft ? validateDraft(draft) : null),
    [draft],
  );
  const dirty = draft ? yaml !== baselineYaml : false;

  // Shared identities this workspace has not declared yet.
  const reusableCredentials = sharedCredentials.filter(
    (candidate) =>
      !(draft?.credentials ?? []).some((entry) => entry.id === candidate.id),
  );

  function cancel(): void {
    if (
      !dirty ||
      window.confirm("Discard the unsaved workspace changes?")
    ) {
      onCancel();
    }
  }

  function updateDraft(mutator: (next: WorkspaceManifest) => void): void {
    setDraft((current) => {
      if (!current) {
        return current;
      }
      const next = structuredClone(current);
      mutator(next);
      return next;
    });
    setError(null);
  }

  function renameTrackedResource(
    currentId: string | undefined,
    generatedIds: Set<string>,
    setGeneratedIds: React.Dispatch<React.SetStateAction<Set<string>>>,
    rename: (manifest: WorkspaceManifest, regenerate: boolean) => RenameResult,
  ): void {
    if (!draft || !currentId) {
      return;
    }
    const regenerate = generatedIds.has(currentId);
    const result = rename(structuredClone(draft), regenerate);
    updateDraft((next) => void rename(next, regenerate));
    if (regenerate && result.id !== result.previousId) {
      setGeneratedIds((current) => {
        const next = new Set(current);
        next.delete(result.previousId);
        next.add(result.id);
        return next;
      });
    }
  }

  function renameDirectory(index: number, name: string): void {
    renameTrackedResource(
      draft?.directories[index]?.id,
      generatedDirectoryIds,
      setGeneratedDirectoryIds,
      (manifest, regenerate) =>
        renameDirectoryDraft(manifest, index, name, regenerate),
    );
  }

  function renameCloudConnection(index: number, name: string): void {
    renameTrackedResource(
      draft?.cloudConnections[index]?.id,
      generatedCloudConnectionIds,
      setGeneratedCloudConnectionIds,
      (manifest, regenerate) =>
        renameCloudConnectionDraft(manifest, index, name, regenerate),
    );
  }

  function renameKubernetesContext(index: number, name: string): void {
    renameTrackedResource(
      draft?.kubernetesContexts[index]?.id,
      generatedKubernetesContextIds,
      setGeneratedKubernetesContextIds,
      (manifest, regenerate) =>
        renameKubernetesContextDraft(manifest, index, name, regenerate),
    );
  }

  function renameTarget(index: number, name: string): void {
    renameTrackedResource(
      draft?.targets[index]?.id,
      generatedTargetIds,
      setGeneratedTargetIds,
      (manifest, regenerate) =>
        renameTargetDraft(manifest, index, name, regenerate),
    );
  }

  function renameAgentProfile(index: number, name: string): void {
    renameTrackedResource(
      draft?.agentProfiles[index]?.id,
      generatedAgentProfileIds,
      setGeneratedAgentProfileIds,
      (manifest, regenerate) =>
        renameAgentProfileDraft(manifest, index, name, regenerate),
    );
  }

  async function save(): Promise<void> {
    if (!draft || validationError || saving || deleting) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved =
        mode === "create"
          ? await window.opsCapsule.createWorkspace(draft)
          : await window.opsCapsule.saveWorkspace(
              workspaceId ?? draft.metadata.id,
              document?.revision ?? "",
              draft,
            );
      setDocument(saved);
      setDraft(structuredClone(saved.manifest));
      setBaselineYaml(stringify(saved.manifest, { lineWidth: 0 }));
      setGeneratedDirectoryIds(new Set());
      setGeneratedCloudConnectionIds(new Set());
      setGeneratedKubernetesContextIds(new Set());
      setGeneratedTargetIds(new Set());
      setGeneratedAgentProfileIds(new Set());
      void window.opsCapsule
        .credentialStatus(saved.manifest.metadata.id)
        .then(setCredentialStatuses)
        .catch(() => {
          // Status is refreshed again when the section is next opened.
        });
      await onSaved(saved.manifest.metadata.id);
    } catch (reason) {
      setError(describeValidationError(reason));
    } finally {
      setSaving(false);
    }
  }

  async function deleteWorkspace(): Promise<void> {
    if (
      mode !== "edit" ||
      !workspaceId ||
      !document ||
      saving ||
      deleting
    ) {
      return;
    }
    const confirmed = window.confirm(
      `Delete workspace "${document.manifest.metadata.name}"?\n\n` +
        "This permanently removes its manifest, imported configuration copies, and target-specific OpsCapsule state. Referenced project folders and repositories will not be deleted." +
        (document.manifest.targets.some((target) => target.containerRuntime)
          ? "\n\nDocker images, containers, and volumes are never deleted as a side effect. Reset each target's Docker environment first."
          : ""),
    );
    if (!confirmed) {
      return;
    }

    setDeleting(true);
    setError(null);
    try {
      await window.opsCapsule.deleteWorkspace(workspaceId, document.revision);
      await onDeleted(workspaceId);
    } catch (reason) {
      setError(describeValidationError(reason));
    } finally {
      setDeleting(false);
    }
  }

  async function runCredentialAction(
    referenceId: string,
    action: () => Promise<CredentialStatus[]>,
  ): Promise<void> {
    setCredentialBusy(referenceId);
    setCredentialError(null);
    try {
      setCredentialStatuses(await action());
    } catch (actionError) {
      setCredentialError((actionError as Error).message);
    } finally {
      setCredentialBusy(null);
    }
  }

  async function importCredential(
    referenceId: string,
    fromAgentStore: boolean,
  ): Promise<void> {
    // A provider login is read from the agent's own store on the host; only a
    // credential with no known store needs a file to be chosen.
    const sourcePath = fromAgentStore
      ? undefined
      : await window.opsCapsule.choosePath("file");
    if (!fromAgentStore && !sourcePath) {
      return;
    }
    await runCredentialAction(referenceId, () =>
      window.opsCapsule.importCredential({
        workspaceId: workspaceId!,
        referenceId,
        ...(sourcePath ? { sourcePath } : {}),
      }),
    );
  }

  async function browsePath(
    kind: "directory" | "file",
    apply: (path: string) => void,
  ): Promise<void> {
    const selected = await window.opsCapsule.choosePath(kind);
    if (selected) {
      apply(selected);
    }
  }

  // Directories already configured get the same offer as freshly picked ones,
  // since a workspace written before this existed may well name a folder by
  // its resolved path while its agents use another. Settles after typing
  // stops rather than scanning on every keystroke.
  const directoryPaths = (draft?.directories ?? [])
    .map((directory) => `${directory.id}\u0000${directory.path}`)
    .join("\u0001");
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const entry of directoryPaths.split("\u0001")) {
        const [id, path] = entry.split("\u0000");
        if (id && path) {
          void offerAliases(id, path);
        }
      }
    }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directoryPaths]);

  /**
   * The open panel resolves symbolic links, so a folder picked through one
   * comes back under its real name. Offer the other names it is reachable by
   * rather than leaving an agent refused for using the name it was given.
   */
  async function offerAliases(directoryId: string, path: string): Promise<void> {
    if (!path) {
      setDiscoveredAliases((current) => ({ ...current, [directoryId]: [] }));
      return;
    }
    const found = await window.opsCapsule.discoverPathAliases(path);
    setDiscoveredAliases((current) => ({ ...current, [directoryId]: found }));
  }

  if (loading || !draft) {
    return (
      <section className="studio-loading">
        <span className="live-indicator" /> Loading workspace…
      </section>
    );
  }

  const workspaceSshKeys = draft.credentials.filter(ref => ref.kind === "ssh-agent");
  const targetIndex = Math.min(draft.targets.length - 1, selectedTargetIndex ??
    Math.max(0, draft.targets.findIndex(target => target.id === initialTargetId)));
  return (
    <section className="workspace-studio">
      <header className="studio-header">
        <div>
          <div className="eyebrow">Workspace Studio</div>
          <h1>{mode === "create" ? "Create workspace" : draft.metadata.name}</h1>
          <p>
            {dirty ? "Unsaved changes" : "Saved"} · YAML remains the source of truth
          </p>
        </div>
        <div className="header-actions">
          {section === "targets" && <button type="button" className="secondary-button" onClick={() => yamlDialog.current?.showModal()}>Preview YAML</button>}
          {mode === "edit" ? (
            <button
              className="danger-button"
              disabled={saving || deleting}
              onClick={() => void deleteWorkspace()}
              type="button"
            >
              {deleting ? "Deleting…" : "Delete workspace"}
            </button>
          ) : null}
          <button
            className="secondary-button"
            disabled={saving || deleting}
            onClick={cancel}
            type="button"
          >
            {dirty ? "Cancel" : "Close"}
          </button>
          <button
            className="primary-button"
            disabled={
              Boolean(validationError) ||
              saving ||
              deleting ||
              (!dirty && mode === "edit")
            }
            onClick={() => void save()}
            type="button"
          >
            {saving ? "Saving…" : mode === "create" ? "Create workspace" : "Save changes"}
          </button>
        </div>
      </header>

      {error ? <div className="error-banner">{error}</div> : null}
      {validationError ? (
        <div className="validation-banner">
          <strong>Needs attention</strong>
          <span>{validationError}</span>
        </div>
      ) : null}

      <div className={section === "targets" ? "studio-layout targets-layout" : "studio-layout"}>
        <nav className="studio-navigation" aria-label="Workspace editor sections">
          {editorSections.map((item) => (
            <button
              className={section === item.id ? "selected" : ""}
              key={item.id}
              onClick={() => setSection(item.id)}
              type="button"
            >
              <strong>{item.label}</strong>
              <span>{item.description}</span>
            </button>
          ))}
        </nav>

        <div className="studio-form">
          {section === "general" ? (
            <>
              <EditorSectionHeader
                title="Workspace identity"
                description="Names are for people; the stable id is used in manifests and integrations."
              />
              <div className="studio-card studio-fields">
                <Field label="Name">
                  <input
                    value={draft.metadata.name}
                    onChange={(event) =>
                      updateDraft((next) => {
                        next.metadata.name = event.target.value;
                        if (mode === "create") {
                          next.metadata.id = identifierFromName(
                            event.target.value,
                            "workspace",
                          );
                        }
                      })
                    }
                  />
                </Field>
                <Field
                  label="Stable id"
                  hint={
                    mode === "edit"
                      ? "Generated when the workspace was created and now immutable."
                      : "Generated from the workspace name."
                  }
                >
                  <input
                    disabled
                    value={draft.metadata.id}
                  />
                </Field>
                <Field label="Description" wide>
                  <textarea
                    rows={4}
                    value={draft.metadata.description ?? ""}
                    onChange={(event) =>
                      updateDraft((next) => {
                        const value = event.target.value;
                        if (value) {
                          next.metadata.description = value;
                        } else {
                          delete next.metadata.description;
                        }
                      })
                    }
                  />
                </Field>
                <Field
                  label="Host Git configuration"
                  hint="Applies when Git identity is enabled in Settings → Extensions. Each capsule receives only the effective author name and email."
                  wide
                >
                  <select
                    value={draft.git.inheritHostConfig}
                    onChange={(event) =>
                      updateDraft((next) => {
                        next.git.inheritHostConfig = event.target.value as
                          | "default"
                          | "enabled"
                          | "disabled";
                      })
                    }
                  >
                    <option value="default">Use application preference</option>
                    <option value="enabled">Always inherit safe Git identity</option>
                    <option value="disabled">Do not inherit host Git identity</option>
                  </select>
                </Field>
                {document ? (
                  <Field label="Manifest" wide>
                    <code className="path-value">{document.sourcePath}</code>
                  </Field>
                ) : null}
              </div>
            </>
          ) : null}

          {section === "directories" ? (
            <>
              <EditorSectionHeader
                title="Directories"
                description="Only selected directories are made available to enforced target capsules."
                action={
                  <button
                    className="small-button"
                    onClick={() =>
                      {
                        const id = uniqueIdentifier(
                          "Directory",
                          draft.directories.map((item) => item.id),
                        );
                        setGeneratedDirectoryIds((current) =>
                          new Set(current).add(id),
                        );
                        updateDraft((next) => {
                        next.directories.push({
                          id,
                          name: "Directory",
                          path: "",
                          access: "read-write",
                          aliases: [],
                        });
                        });
                      }
                    }
                    type="button"
                  >
                    + Add directory
                  </button>
                }
              />
              <div className="studio-stack">
                {draft.directories.map((directory, index) => (
                  <article className="studio-card" key={index}>
                    <div className="resource-card-header">
                      <div>
                        <strong>{directory.name || "Untitled directory"}</strong>
                        {directoryInspections[directory.id]?.versionControl ? (
                          <span
                            className="vcs-badge"
                            title={
                              directoryInspections[directory.id]?.versionControl
                                ?.root
                            }
                          >
                            {directoryInspections[
                              directory.id
                            ]?.versionControl?.type.toUpperCase()}
                          </span>
                        ) : null}
                      </div>
                      <button
                        className="text-button danger"
                        disabled={draft.directories.length === 1}
                        onClick={() =>
                          updateDraft((next) => {
                            const removed = next.directories[index]?.id;
                            next.directories.splice(index, 1);
                            for (const target of next.targets) {
                              target.directories = target.directories.filter(
                                (id) => id !== removed,
                              );
                              if (target.defaultDirectory === removed) {
                                target.defaultDirectory = target.directories[0] ?? "";
                              }
                            }
                          })
                        }
                        type="button"
                      >
                        Remove
                      </button>
                    </div>
                    <div className="studio-fields">
                      <Field label="Name">
                        <input
                          value={directory.name}
                          onChange={(event) =>
                            renameDirectory(index, event.target.value)
                          }
                        />
                      </Field>
                      <Field
                        label="Id"
                        hint={
                          generatedDirectoryIds.has(directory.id)
                            ? "Generated from the directory name."
                            : "Stable after the workspace is created."
                        }
                      >
                        <input
                          disabled
                          value={directory.id}
                        />
                      </Field>
                      <Field label="Access">
                        <select
                          value={directory.access}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.directories[index]!.access = event.target.value as
                                | "read-only"
                                | "read-write";
                            })
                          }
                        >
                          <option value="read-write">Read and write</option>
                          <option value="read-only">Read only</option>
                        </select>
                      </Field>
                      <Field label="Path" wide>
                        <div className="path-input">
                          <input
                            value={directory.path}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.directories[index]!.path = event.target.value;
                              })
                            }
                          />
                          <button
                            className="small-button"
                            onClick={() =>
                              void browsePath("directory", (path) => {
                                updateDraft((next) => {
                                  next.directories[index]!.path = path;
                                  // A path chosen afresh carries none of the
                                  // previous folder's other names.
                                  next.directories[index]!.aliases = [];
                                });
                                void offerAliases(directory.id, path);
                              })
                            }
                            type="button"
                          >
                            Browse…
                          </button>
                        </div>
                        {(discoveredAliases[directory.id] ?? []).length > 0 ? (
                          <div className="path-aliases">
                            <p className="path-aliases-lead">
                              Also reachable at. Include a path if an agent is
                              told to use it; otherwise it stays out of reach.
                            </p>
                            {(discoveredAliases[directory.id] ?? []).map(
                              (alias) => (
                                <label className="path-alias" key={alias}>
                                  <input
                                    checked={directory.aliases.includes(alias)}
                                    onChange={(event) =>
                                      updateDraft((next) => {
                                        const entry = next.directories[index]!;
                                        entry.aliases = event.target.checked
                                          ? [...entry.aliases, alias]
                                          : entry.aliases.filter(
                                              (kept) => kept !== alias,
                                            );
                                      })
                                    }
                                    type="checkbox"
                                  />
                                  <code>{alias}</code>
                                </label>
                              ),
                            )}
                          </div>
                        ) : null}
                      </Field>
                    </div>
                  </article>
                ))}
              </div>
            </>
          ) : null}

          {section === "cloud" ? (
            <>
              <EditorSectionHeader
                title="Cloud connections"
                description="Select a local profile to copy its non-secret configuration into this workspace. Credentials are never copied."
                action={
                  <button
                    className="small-button"
                    onClick={() => {
                      const name = "AWS account";
                      const id = uniqueIdentifier(
                        name,
                        draft.cloudConnections.map((item) => item.id),
                      );
                      setGeneratedCloudConnectionIds((current) =>
                        new Set(current).add(id),
                      );
                      updateDraft((next) => {
                        next.cloudConnections.push({
                          id,
                          name,
                          provider: "aws",
                          config: {
                            authentication: { type: "profile", profile: "" },
                            expectedIdentity: { accountId: "" },
                            defaults: { region: "" },
                          },
                        });
                      });
                    }}
                    type="button"
                  >
                    + Add connection
                  </button>
                }
              />
              {resourceDiscoveryError ? (
                <div className="resource-discovery-note">
                  Local profiles could not be read: {resourceDiscoveryError}
                </div>
              ) : null}
              {draft.cloudConnections.length === 0 ? (
                <div className="studio-empty">No cloud connections configured.</div>
              ) : null}
              <div className="studio-stack">
                {draft.cloudConnections.map((connection, index) => {
                  const config = awsConfiguration(connection);
                  const selectedProfileIndex = localResources.awsProfiles.findIndex(
                    (profile) =>
                      profile.name === config.authentication.profile &&
                      profile.configFile === config.authentication.configFile,
                  );
                  const updateConfig = (
                    change: (next: AwsConfiguration) => void,
                  ) =>
                    updateDraft((next) => {
                      const item = next.cloudConnections[index]!;
                      const updated = awsConfiguration(item);
                      change(updated);
                      item.config = updated;
                    });
                  return (
                    <article className="studio-card" key={index}>
                      <div className="resource-card-header">
                        <strong>{connection.name || "Untitled connection"}</strong>
                        <button
                          className="text-button danger"
                          onClick={() =>
                            updateDraft((next) => {
                              const removed = next.cloudConnections[index]?.id;
                              next.cloudConnections.splice(index, 1);
                              for (const target of next.targets) {
                                if (target.cloudConnection === removed) {
                                  delete target.cloudConnection;
                                }
                              }
                            })
                          }
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                      <div className="studio-fields">
                        <Field label="Name">
                          <input
                            value={connection.name}
                            onChange={(event) =>
                              renameCloudConnection(index, event.target.value)
                            }
                          />
                        </Field>
                        <Field
                          label="Id"
                          hint={
                            generatedCloudConnectionIds.has(connection.id)
                              ? "Generated from the connection name."
                              : "Stable after the workspace is saved."
                          }
                        >
                          <input
                            disabled
                            value={connection.id}
                          />
                        </Field>
                        <Field label="Provider">
                          <select disabled value={connection.provider}>
                            <option value={connection.provider}>
                              {connection.provider.toUpperCase()}
                            </option>
                          </select>
                        </Field>
                        {connection.provider === "aws" ? (
                          <>
                            <Field
                              label="AWS profile"
                              hint={
                                config.authentication.configFile
                                  ? `Configuration source: ${config.authentication.configFile}`
                                  : "Choose a local profile so OpsCapsule can import its configuration."
                              }
                            >
                              <select
                                value={
                                  selectedProfileIndex >= 0
                                    ? String(selectedProfileIndex)
                                    : config.authentication.profile
                                      ? "current"
                                      : ""
                                }
                                onChange={(event) => {
                                  const profile =
                                    localResources.awsProfiles[
                                      Number(event.target.value)
                                    ];
                                  if (!profile) {
                                    return;
                                  }
                                  updateConfig((next) => {
                                    next.authentication.profile = profile.name;
                                    next.authentication.configFile =
                                      profile.configFile;
                                    if (profile.region) {
                                      next.defaults.region = profile.region;
                                    }
                                    if (profile.accountId) {
                                      next.expectedIdentity.accountId =
                                        profile.accountId;
                                    }
                                  });
                                }}
                              >
                                <option disabled value="">
                                  Select a local AWS profile…
                                </option>
                                {selectedProfileIndex < 0 &&
                                config.authentication.profile ? (
                                  <option value="current">
                                    {config.authentication.profile} (
                                    {config.authentication.configFile
                                      ? "workspace copy"
                                      : "not imported"}
                                    )
                                  </option>
                                ) : null}
                                {localResources.awsProfiles.map((profile, optionIndex) => (
                                  <option
                                    key={`${profile.configFile}:${profile.name}`}
                                    value={optionIndex}
                                  >
                                    {profile.name}
                                  </option>
                                ))}
                              </select>
                            </Field>
                            <Field label="Expected account id">
                              <input
                                inputMode="numeric"
                                maxLength={12}
                                placeholder="123456789012"
                                value={config.expectedIdentity.accountId}
                                onChange={(event) =>
                                  updateConfig((next) => {
                                    next.expectedIdentity.accountId = event.target.value;
                                  })
                                }
                              />
                            </Field>
                            <Field label="Default region">
                              <input
                                placeholder="eu-west-1"
                                value={config.defaults.region}
                                onChange={(event) =>
                                  updateConfig((next) => {
                                    next.defaults.region = event.target.value;
                                  })
                                }
                              />
                            </Field>
                          </>
                        ) : (
                          <Field
                            label="Provider configuration"
                            hint="This provider does not have a form editor yet; its configuration is preserved unchanged."
                            wide
                          >
                            <pre className="readonly-json">
                              {JSON.stringify(connection.config, null, 2)}
                            </pre>
                          </Field>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </>
          ) : null}

          {section === "kubernetes" ? (
            <>
              <EditorSectionHeader
                title="Kubernetes contexts"
                description="Select a local context to copy only that context and its referenced files into this workspace."
                action={
                  <button
                    className="small-button"
                    onClick={() => {
                      const name = "Kubernetes cluster";
                      const id = uniqueIdentifier(
                        name,
                        draft.kubernetesContexts.map((item) => item.id),
                      );
                      setGeneratedKubernetesContextIds((current) =>
                        new Set(current).add(id),
                      );
                      updateDraft((next) => {
                        next.kubernetesContexts.push({
                          id,
                          name,
                          source: { type: "kubeconfig", path: "", context: "" },
                        });
                      });
                    }}
                    type="button"
                  >
                    + Add context
                  </button>
                }
              />
              {resourceDiscoveryError ? (
                <div className="resource-discovery-note">
                  Local contexts could not be read: {resourceDiscoveryError}
                </div>
              ) : null}
              {draft.kubernetesContexts.length === 0 ? (
                <div className="studio-empty">No Kubernetes contexts configured.</div>
              ) : null}
              <div className="studio-stack">
                {draft.kubernetesContexts.map((context, index) => (
                  <article className="studio-card" key={index}>
                    <div className="resource-card-header">
                      <strong>{context.name || "Untitled context"}</strong>
                      <button
                        className="text-button danger"
                        onClick={() =>
                          updateDraft((next) => {
                            const removed = next.kubernetesContexts[index]?.id;
                            next.kubernetesContexts.splice(index, 1);
                            for (const target of next.targets) {
                              if (target.kubernetesContext === removed) {
                                delete target.kubernetesContext;
                              }
                            }
                          })
                        }
                        type="button"
                      >
                        Remove
                      </button>
                    </div>
                    <div className="studio-fields">
                      <Field label="Name">
                        <input
                          value={context.name}
                          onChange={(event) =>
                            renameKubernetesContext(index, event.target.value)
                          }
                        />
                      </Field>
                      <Field
                        label="Id"
                        hint={
                          generatedKubernetesContextIds.has(context.id)
                            ? "Generated from the context name."
                            : "Stable after the workspace is saved."
                        }
                      >
                        <input
                          disabled
                          value={context.id}
                        />
                      </Field>
                      <Field label="Namespace">
                        <input
                          placeholder="default"
                          value={context.namespace ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const value = event.target.value;
                              if (value) {
                                next.kubernetesContexts[index]!.namespace = value;
                              } else {
                                delete next.kubernetesContexts[index]!.namespace;
                              }
                            })
                          }
                        />
                      </Field>
                      <Field label="Source">
                        <select
                          value={context.source.type}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const item = next.kubernetesContexts[index]!;
                              item.source =
                                event.target.value === "generated"
                                  ? { type: "generated", server: "", context: "" }
                                  : { type: "kubeconfig", path: "", context: "" };
                            })
                          }
                        >
                          <option value="kubeconfig">Existing kubeconfig</option>
                          <option value="generated">Generated context</option>
                        </select>
                      </Field>
                      {context.source.type === "kubeconfig" ? (
                        <>
                          <Field
                            label="Local context"
                            hint={`Configuration source: ${context.source.path || "not selected"}`}
                            wide
                          >
                            <select
                              value={
                                localResources.kubernetesContexts.some(
                                  (option) =>
                                    matchesKubernetesOption(
                                      option,
                                      context.source,
                                    ),
                                )
                                  ? JSON.stringify([
                                      context.source.path,
                                      context.source.context,
                                    ])
                                  : context.source.path && context.source.context
                                    ? "current"
                                    : ""
                              }
                              onChange={(event) => {
                                const option =
                                  localResources.kubernetesContexts.find(
                                    (candidate) =>
                                      JSON.stringify([
                                        candidate.path,
                                        candidate.name,
                                      ]) === event.target.value,
                                  );
                                if (!option) {
                                  return;
                                }
                                updateDraft((next) => {
                                  const item = next.kubernetesContexts[index]!;
                                  item.source = {
                                    type: "kubeconfig",
                                    path: option.path,
                                    context: option.name,
                                  };
                                  if (option.namespace) {
                                    item.namespace = option.namespace;
                                  }
                                });
                              }}
                            >
                              <option disabled value="">
                                Select a local Kubernetes context…
                              </option>
                              {context.source.path &&
                              context.source.context &&
                              !localResources.kubernetesContexts.some(
                                (option) =>
                                  matchesKubernetesOption(
                                    option,
                                    context.source,
                                  ),
                              ) ? (
                                <option value="current">
                                  {context.source.context} (workspace copy)
                                </option>
                              ) : null}
                              {localResources.kubernetesContexts.map((option) => (
                                <option
                                  key={`${option.path}:${option.name}`}
                                  value={JSON.stringify([
                                    option.path,
                                    option.name,
                                  ])}
                                >
                                  {option.name}
                                  {option.current ? " · current" : ""}
                                </option>
                              ))}
                            </select>
                          </Field>
                          <Field
                            label="Other kubeconfig"
                            hint="Fallback for kubeconfig files outside the standard locations."
                            wide
                          >
                            <div className="path-input">
                              <input
                                value={context.source.path}
                                onChange={(event) =>
                                  updateDraft((next) => {
                                    const source =
                                      next.kubernetesContexts[index]!.source;
                                    if (source.type === "kubeconfig") {
                                      source.path = event.target.value;
                                    }
                                  })
                                }
                              />
                              <button
                                className="small-button"
                                onClick={() =>
                                  void browsePath("file", (path) =>
                                    updateDraft((next) => {
                                      const source =
                                        next.kubernetesContexts[index]!.source;
                                      if (source.type === "kubeconfig") {
                                        source.path = path;
                                      }
                                    }),
                                  )
                                }
                                type="button"
                              >
                                Browse…
                              </button>
                            </div>
                          </Field>
                        </>
                      ) : (
                        <Field label="API server" wide>
                          <input
                            placeholder="https://cluster.example.com"
                            value={context.source.server}
                            onChange={(event) =>
                              updateDraft((next) => {
                                const source = next.kubernetesContexts[index]!.source;
                                if (source.type === "generated") {
                                  source.server = event.target.value;
                                }
                              })
                            }
                          />
                        </Field>
                      )}
                      <Field label="Context name" wide>
                        <input
                          value={context.source.context}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.kubernetesContexts[index]!.source.context =
                                event.target.value;
                            })
                          }
                        />
                      </Field>
                    </div>
                  </article>
                ))}
              </div>
            </>
          ) : null}

          {section === "agents" ? (
            <>
              <EditorSectionHeader
                title="Agent profiles"
                description="Configure how the Agent pane starts without exposing your real home directory."
                action={
                  <button
                    className="small-button"
                    onClick={() => {
                      const name = "Agent profile";
                      const id = uniqueIdentifier(
                        name,
                        draft.agentProfiles.map((item) => item.id),
                      );
                      setGeneratedAgentProfileIds((current) =>
                        new Set(current).add(id),
                      );
                      updateDraft((next) => {
                        next.agentProfiles.push({
                          id,
                          name,
                          adapter: "command",
                          runtime: { command: "$SHELL", args: [] },
                          configuration: { files: [] },
                          environment: {},
                        });
                        if (
                          !next.defaultAgentProfile &&
                          next.targets.every((target) => !target.agentRuntime)
                        ) {
                          next.defaultAgentProfile = id;
                        }
                      });
                    }}
                    type="button"
                  >
                    + Add profile
                  </button>
                }
              />
              {resourceDiscoveryError ? (
                <p className="resource-discovery-note">
                  Local agent settings could not be read: {resourceDiscoveryError}
                </p>
              ) : null}
              <div className="studio-stack">
                <div className="studio-card studio-fields">
                  <Field
                    label="Portable workspace instructions"
                    hint="Applied to every target. OpenCode receives AGENTS.md, Claude Code receives CLAUDE.md, and custom commands receive OPSCAPSULE_AGENT_INSTRUCTIONS. Do not put secrets here."
                    wide
                  >
                    <textarea
                      placeholder="Describe the workspace, operating conventions, safe verification steps, and escalation rules…"
                      rows={8}
                      value={draft.agentInstructions ?? ""}
                      onChange={(event) =>
                        updateDraft((next) => {
                          const value = event.target.value;
                          if (value) {
                            next.agentInstructions = value;
                          } else {
                            delete next.agentInstructions;
                          }
                        })
                      }
                    />
                  </Field>
                </div>
                <div className="studio-card studio-fields">
                  <Field
                    label="Workspace default"
                    hint="Targets inherit this profile unless they select an override."
                    wide
                  >
                    <select
                      value={draft.defaultAgentProfile ?? ""}
                      onChange={(event) =>
                        updateDraft((next) => {
                          const value = event.target.value;
                          if (value) {
                            next.defaultAgentProfile = value;
                            for (const target of next.targets) {
                              if (!target.agentProfile) {
                                delete target.agentRuntime;
                              }
                            }
                          } else {
                            delete next.defaultAgentProfile;
                          }
                        })
                      }
                    >
                      <option value="">No workspace default</option>
                      {draft.agentProfiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>

                {draft.agentProfiles.map((profile, index) => {
                  const discoveredFiles =
                    localResources.agentConfigurationFiles.filter(
                      ({ adapter }) => adapter === profile.adapter,
                    );
                  const openCodeDestinations = [
                    ".config/opencode/opencode.json",
                    ".config/opencode/tui.json",
                  ];
                  const claudeCodeDestinations = [".claude/settings.json"];
                  const adapterDestinations = profile.adapter === "opencode"
                    ? openCodeDestinations
                    : profile.adapter === "claude-code"
                      ? claudeCodeDestinations
                      : [];
                  return (
                    <article className="studio-card" key={index}>
                      <div className="resource-card-header">
                        <div>
                          <strong>{profile.name || "Untitled profile"}</strong>
                          <span className="vcs-badge">{profile.adapter}</span>
                          {draft.defaultAgentProfile === profile.id ? (
                            <span className="vcs-badge">default</span>
                          ) : null}
                        </div>
                        <button
                          className="text-button danger"
                          onClick={() =>
                            updateDraft((next) => {
                              const removed = next.agentProfiles[index]?.id;
                              next.agentProfiles.splice(index, 1);
                              if (next.defaultAgentProfile === removed) {
                                const replacement = next.agentProfiles[0]?.id;
                                if (replacement) {
                                  next.defaultAgentProfile = replacement;
                                } else {
                                  delete next.defaultAgentProfile;
                                }
                              }
                              for (const target of next.targets) {
                                if (target.agentProfile === removed) {
                                  delete target.agentProfile;
                                }
                              }
                            })
                          }
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                      <div className="studio-fields">
                        <Field label="Name">
                          <input
                            value={profile.name}
                            onChange={(event) =>
                              renameAgentProfile(index, event.target.value)
                            }
                          />
                        </Field>
                        <Field
                          label="Id"
                          hint={
                            generatedAgentProfileIds.has(profile.id)
                              ? "Generated from the profile name."
                              : "Stable after the workspace is saved."
                          }
                        >
                          <input disabled value={profile.id} />
                        </Field>
                        <Field label="Adapter">
                          <select
                            value={profile.adapter}
                            onChange={(event) =>
                              updateDraft((next) => {
                                const item = next.agentProfiles[index]!;
                                item.adapter = event.target.value;
                                item.configuration.files = [];
                                if (
                                  item.adapter === "opencode" &&
                                  item.runtime.command === "$SHELL"
                                ) {
                                  item.runtime.command = "opencode";
                                }
                                if (
                                  item.adapter === "claude-code" &&
                                  ["$SHELL", "opencode"].includes(item.runtime.command)
                                ) {
                                  item.runtime.command = "claude";
                                }
                              })
                            }
                          >
                            <option value="command">Custom command</option>
                            <option value="opencode">OpenCode</option>
                            <option value="claude-code">Claude Code</option>
                            {!["command", "opencode", "claude-code"].includes(profile.adapter) ? (
                              <option value={profile.adapter}>{profile.adapter}</option>
                            ) : null}
                          </select>
                        </Field>
                        <Field label="Command">
                          <input
                            value={profile.runtime.command}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.agentProfiles[index]!.runtime.command =
                                  event.target.value;
                              })
                            }
                          />
                        </Field>
                        <Field label="Arguments" wide hint="One literal argument per line.">
                          <textarea
                            rows={3}
                            value={profile.runtime.args.join("\n")}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.agentProfiles[index]!.runtime.args =
                                  event.target.value
                                    .split("\n")
                                    .filter((value) => value.length > 0);
                              })
                            }
                          />
                        </Field>
                        <Field
                          label="Environment"
                          wide
                          hint="One NAME=value per line. Values are stored as plaintext; do not enter secrets."
                        >
                          <textarea
                            rows={4}
                            value={environmentText(profile.environment)}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.agentProfiles[index]!.environment =
                                  parseEnvironmentText(event.target.value);
                              })
                            }
                          />
                        </Field>

                        {discoveredFiles.length > 0 ? (
                          <Field
                            label="Discovered configuration"
                            hint="Selected files are copied into this workspace when you save."
                            wide
                          >
                            <div className="choice-grid">
                              {discoveredFiles.map((option) => {
                                const checked = profile.configuration.files.some(
                                  ({ destination }) =>
                                    destination === option.destination,
                                );
                                return (
                                  <label key={option.destination}>
                                    <input
                                      checked={checked}
                                      onChange={(event) =>
                                        updateDraft((next) => {
                                          const files =
                                            next.agentProfiles[index]!.configuration.files;
                                          const filtered = files.filter(
                                            ({ destination }) =>
                                              destination !== option.destination,
                                          );
                                          next.agentProfiles[index]!.configuration.files =
                                            event.target.checked
                                              ? [
                                                  ...filtered,
                                                  {
                                                    source: option.path,
                                                    destination: option.destination,
                                                  },
                                                ]
                                              : filtered;
                                        })
                                      }
                                      type="checkbox"
                                    />
                                    <span>{option.name}</span>
                                    <small>
                                      {option.warnings.length > 0
                                        ? `review ${option.warnings.map(({ category }) => category).join(", ")}`
                                        : "managed"}
                                    </small>
                                  </label>
                                );
                              })}
                            </div>
                          </Field>
                        ) : null}

                        <div className="studio-field studio-field-wide">
                          <span>Managed configuration files</span>
                          <div className="configuration-files">
                            {profile.configuration.files.map((file, fileIndex) => (
                              <div className="configuration-file" key={fileIndex}>
                                <div className="path-input">
                                  <input
                                    aria-label="Configuration source"
                                    value={file.source}
                                    onChange={(event) =>
                                      updateDraft((next) => {
                                        next.agentProfiles[index]!.configuration.files[
                                          fileIndex
                                        ]!.source = event.target.value;
                                      })
                                    }
                                  />
                                  <button
                                    className="small-button"
                                    onClick={() =>
                                      void browsePath("file", (path) =>
                                        updateDraft((next) => {
                                          next.agentProfiles[
                                            index
                                          ]!.configuration.files[fileIndex]!.source = path;
                                        }),
                                      )
                                    }
                                    type="button"
                                  >
                                    Browse…
                                  </button>
                                </div>
                                {adapterDestinations.length > 0 ? (
                                  <select
                                    aria-label="Configuration destination"
                                    value={file.destination}
                                    onChange={(event) =>
                                      updateDraft((next) => {
                                        next.agentProfiles[index]!.configuration.files[
                                          fileIndex
                                        ]!.destination = event.target.value;
                                      })
                                    }
                                  >
                                    {adapterDestinations.map((destination) => (
                                      <option key={destination} value={destination}>
                                        {destination}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    aria-label="Configuration destination"
                                    placeholder=".config/agent/config.json"
                                    value={file.destination}
                                    onChange={(event) =>
                                      updateDraft((next) => {
                                        next.agentProfiles[index]!.configuration.files[
                                          fileIndex
                                        ]!.destination = event.target.value;
                                      })
                                    }
                                  />
                                )}
                                <button
                                  className="text-button danger"
                                  onClick={() =>
                                    updateDraft((next) => {
                                      next.agentProfiles[
                                        index
                                      ]!.configuration.files.splice(fileIndex, 1);
                                    })
                                  }
                                  type="button"
                                >
                                  Remove file
                                </button>
                                {(agentConfigurationWarnings[file.source] ?? []).map(
                                  (warning) => (
                                    <div
                                      className={`configuration-file-warning ${warning.severity}`}
                                      key={warning.category}
                                    >
                                      <strong>{warning.category}</strong>
                                      <span>{warning.message}</span>
                                    </div>
                                  ),
                                )}
                              </div>
                            ))}
                            <button
                              className="small-button"
                              disabled={
                                adapterDestinations.length > 0 &&
                                adapterDestinations.every((destination) =>
                                  profile.configuration.files.some(
                                    (file) => file.destination === destination,
                                  ),
                                )
                              }
                              onClick={() =>
                                updateDraft((next) => {
                                  const item = next.agentProfiles[index]!;
                                  const destination =
                                    adapterDestinations.length > 0
                                      ? adapterDestinations.find(
                                          (candidate) =>
                                            !item.configuration.files.some(
                                              (file) =>
                                                file.destination === candidate,
                                            ),
                                        ) ?? adapterDestinations[0]!
                                      : ".config/agent/config.json";
                                  item.configuration.files.push({
                                    source: "",
                                    destination,
                                  });
                                })
                              }
                              type="button"
                            >
                              + Add configuration file
                            </button>
                          </div>
                          <small>
                            Configuration can contain hooks or tool declarations.
                            Review imported files; credentials and history are not
                            imported automatically.
                          </small>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </>
          ) : null}

          {section === "credentials" ? (
            <>
              <EditorSectionHeader
                title="Credentials"
                description="References are stored in the manifest; secrets are held by the operating system and never written here."
              />
              {reusableCredentials.length > 0 && (
                <Field label="Use a reusable credential">
                  <select value="" onChange={event => {
                    const reference = reusableCredentials.find(entry => entry.id === event.target.value);
                    if (reference) updateDraft(next => { next.credentials.push({ ...reference }); });
                  }}>
                    <option value="">Select a credential to add…</option>
                    {reusableCredentials.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                  </select>
                </Field>
              )}
              {credentialError ? (
                <div className="error-banner">{credentialError}</div>
              ) : null}
              {mode === "create" ? (
                <div className="studio-card">
                  <p className="field-hint">
                    Save the workspace before authenticating, so credentials can
                    be bound to it.
                  </p>
                </div>
              ) : null}
              <div className="studio-stack">
                {draft.credentials.length === 0 ? (
                  <div className="studio-card">
                    <p className="field-hint">
                      No credentials are declared. Add one to give this
                      workspace a brokered identity, then select it on a target
                      or as the inference identity below.
                    </p>
                  </div>
                ) : null}
                {draft.credentials.map((credential, index) => {
                  const targetScopedKey = credential.kind === "ssh-agent" && credential.scope === "target";
                  const assignedTargets = targetScopedKey
                    ? draft.targets.filter(target => target.sshCredentials?.includes(credential.id))
                    : [];
                  const status = credentialStatuses.find(
                    (entry) => entry.id === credential.id,
                  );
                  const busy = credentialBusy === credential.id;
                  // Authentication acts on the saved manifest, which is the
                  // authority for which credentials exist. A credential that is
                  // only in the draft cannot be acted on yet.
                  const saved = document?.manifest.credentials.find(
                    (entry) => entry.id === credential.id,
                  );
                  const unsaved =
                    mode === "create" ||
                    !saved ||
                    saved.kind !== credential.kind ||
                    saved.sourceProfile !== credential.sourceProfile ||
                    saved.scope !== credential.scope;
                  return (
                    <article className="studio-card" key={credential.id}>
                      <div className="resource-card-header">
                        <div>
                          <strong>{credential.name}</strong>
                          <div className="field-hint">
                            <code>{credential.id}</code> · {credential.kind} ·{" "}
                            {credential.scope} scope
                          </div>
                        </div>
                        <button
                          className="text-button danger"
                          onClick={() =>
                            updateDraft((next) => {
                              next.credentials.splice(index, 1);
                              if (next.inferenceCredential === credential.id) {
                                delete next.inferenceCredential;
                              }
                              for (const target of next.targets) {
                                if (target.sshCredentials) target.sshCredentials = target.sshCredentials.filter(id => id !== credential.id);
                                if (
                                  target.operationalCredential === credential.id
                                ) {
                                  delete target.operationalCredential;
                                }
                              }
                            })
                          }
                          type="button"
                        >
                          Remove
                        </button>
                      </div>

                      <Field label="Name">
                        <input
                          value={credential.name}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.credentials[index]!.name =
                                event.target.value;
                            })
                          }
                        />
                      </Field>

                      <Field label="Kind">
                        <select
                          value={credential.kind}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const { id, name, scope } = next.credentials[index]!;
                              const kind = event.target.value as typeof credential.kind;
                              next.credentials[index] = { id, name, scope, kind };
                              if (kind === "ssh-agent" && next.inferenceCredential === id) delete next.inferenceCredential;
                              for (const target of next.targets) {
                                if (kind === "ssh-agent" && target.operationalCredential === id) delete target.operationalCredential;
                                if (kind !== "ssh-agent" && target.sshCredentials) {
                                  target.sshCredentials = target.sshCredentials.filter(key => key !== id);
                                }
                              }
                            })
                          }
                        >
                          {(localResources.sshKeys || credential.kind === "ssh-agent") && <option value="ssh-agent">SSH agent key</option>}
                          <option value="aws-profile">AWS session</option>
                          <option value="provider-oauth">Provider login</option>
                        </select>
                      </Field>

                      <Field label="Scope">
                        <select
                          value={credential.scope}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.credentials[index]!.scope = event.target
                                .value as typeof credential.scope;
                            })
                          }
                        >
                          <option value="user">
                            User · shared by every workspace
                          </option>
                          <option value="workspace">
                            Workspace · shared by its targets
                          </option>
                          <option value="target">
                            Target · never shared between environments
                          </option>
                        </select>
                      </Field>

                      {targetScopedKey && (
                        <Field label="Assigned target">
                          <select
                            value={assignedTargets.length > 1 ? "!" : assignedTargets[0]?.id ?? ""}
                            onChange={event => {
                              const targetId = event.target.value;
                              updateDraft(next => {
                                for (const target of next.targets) {
                                  const assigned = target.sshCredentials?.includes(credential.id);
                                  if (target.id === targetId && !assigned) {
                                    target.sshCredentials = [...(target.sshCredentials ?? []), credential.id];
                                  } else if (target.id !== targetId && assigned) {
                                    target.sshCredentials = target.sshCredentials?.filter(id => id !== credential.id);
                                  }
                                }
                              });
                            }}
                          >
                            {assignedTargets.length > 1 && <option value="!" disabled>Choose one target…</option>}
                            <option value="">Unassigned</option>
                            {draft.targets.map(target => (
                              <option key={target.id} value={target.id}>{target.name}</option>
                            ))}
                          </select>
                        </Field>
                      )}
                      {credential.kind === "ssh-agent" ? (
                        <Field label="Host SSH key" hint={localResources.sshAgentError ?? "Select a loaded key by fingerprint."}>
                          <select value={credential.fingerprint ?? ""} onChange={event => {
                            const value = event.target.value;
                            updateDraft(next => { next.credentials[index]!.fingerprint = value || undefined; });
                          }}>
                            <option value="">Select a key…</option>
                            {credential.fingerprint && !localResources.sshKeys?.some(key => key.fingerprint === credential.fingerprint) &&
                              <option value={credential.fingerprint}>{credential.fingerprint} (saved)</option>}
                            {localResources.sshKeys?.map(key => <option key={key.fingerprint} value={key.fingerprint}>{key.comment} · {key.fingerprint}</option>)}
                          </select>
                        </Field>
                      ) : <>
                      {credential.kind === "provider-oauth" ? (
                        <Field
                          label="Agent login"
                          hint="Only the selected login is imported, not every provider in the agent's credential store. It is written into the capsule for the session and removed on teardown, because the agent reads it from a file. An AWS session is never stored in the capsule at all."
                        >
                          <select
                            value={
                              credential.providerId && credential.sourceProfile
                                ? `${credential.providerId}:${credential.sourceProfile}`
                                : ""
                            }
                            onChange={(event) =>
                              updateDraft((next) => {
                                const [provider, login] =
                                  event.target.value.split(":");
                                next.credentials[index]!.providerId =
                                  provider || undefined;
                                next.credentials[index]!.sourceProfile =
                                  login || undefined;
                              })
                            }
                          >
                            <option value="">Select a login…</option>
                            {localResources.agentLogins.map((login) => (
                              <option
                                key={`${login.provider}:${login.id}`}
                                value={`${login.provider}:${login.id}`}
                              >
                                {login.providerLabel} · {login.id}
                              </option>
                            ))}
                          </select>
                        </Field>
                      ) : null}

                      {credential.kind === "aws-profile" ? (
                        <Field
                          label="AWS profile"
                          hint="Credentials are read from this profile when a capsule asks. OpsCapsule never stores them."
                        >
                          <select
                            value={credential.sourceProfile ?? ""}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.credentials[index]!.sourceProfile =
                                  event.target.value || undefined;
                              })
                            }
                          >
                            <option value="">Select a profile…</option>
                            {localResources.awsProfiles.map((profile) => (
                              <option key={profile.name} value={profile.name}>
                                {profile.name}
                                {profile.accountId
                                  ? ` · ${profile.accountId}`
                                  : ""}
                              </option>
                            ))}
                          </select>
                        </Field>
                      ) : null}

                      <Field
                        label="Model"
                        hint={
                          draft.inferenceCredential === credential.id &&
                          !credential.model
                            ? "Set a model. Without one the agent picks a provider itself, and a target with working AWS credentials will fall back to Bedrock rather than using this identity."
                            : "Sets the model the agent uses with this identity, so starting a target needs no further configuration."
                        }
                      >
                        <input
                          placeholder={
                            credential.kind === "provider-oauth"
                              ? "github-copilot/gpt-5"
                              : "anthropic/claude-sonnet-4"
                          }
                          value={credential.model ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.credentials[index]!.model =
                                event.target.value || undefined;
                            })
                          }
                        />
                      </Field>

                      {credential.kind !== "provider-oauth" ? (
                        <Field label="Region">
                          <input
                            placeholder="eu-west-1"
                            value={credential.region ?? ""}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.credentials[index]!.region =
                                  event.target.value || undefined;
                              })
                            }
                          />
                        </Field>
                      ) : null}

                      <div className="resource-card-header">
                        <div>
                          <strong>
                            {unsaved
                              ? "Not saved"
                              : status?.authenticated
                                ? "Authenticated"
                                : "Not authenticated"}
                          </strong>
                          <div className="field-hint">
                            {unsaved
                              ? "Save the workspace to authenticate this credential."
                              : credential.kind === "aws-profile"
                              ? status?.authenticated
                                ? `Profile '${credential.sourceProfile}' currently resolves credentials.`
                                : credential.sourceProfile
                                  ? `Profile '${credential.sourceProfile}' cannot resolve credentials. Its SSO session may have expired.`
                                  : "Select an AWS profile above."
                              : !credential.sourceProfile
                                ? "Select an agent login above."
                                : status?.authenticated
                                  ? "The login is held in the operating system keychain."
                                  : "This login has not been imported yet."}
                          </div>
                        </div>
                        <div className="header-actions">
                          <button
                            className="secondary-button"
                            disabled={
                              busy ||
                              unsaved ||
                              !credential.sourceProfile
                            }
                            onClick={() =>
                              credential.kind === "aws-profile"
                                ? runCredentialAction(credential.id, () =>
                                    window.opsCapsule.authenticateCredential({
                                      workspaceId: workspaceId!,
                                      referenceId: credential.id,
                                    }),
                                  )
                                : importCredential(
                                    credential.id,
                                    Boolean(credential.sourceProfile),
                                  )
                            }
                            type="button"
                          >
                            {busy
                              ? "Working…"
                              : credential.kind === "aws-profile"
                                ? status?.authenticated
                                  ? "Re-check"
                                  : "Sign in"
                                : status?.authenticated
                                  ? "Re-import login"
                                  : "Import login"}
                          </button>
                          {status?.authenticated &&
                          credential.kind !== "aws-profile" ? (
                            <button
                              className="text-button danger"
                              disabled={busy}
                              onClick={() =>
                                runCredentialAction(credential.id, () =>
                                  window.opsCapsule.forgetCredential({
                                    workspaceId: workspaceId!,
                                    referenceId: credential.id,
                                  }),
                                )
                              }
                              type="button"
                            >
                              Sign out
                            </button>
                          ) : null}
                        </div>
                      </div>
                      </>}
                    </article>
                  );
                })}

                <button
                  className="secondary-button"
                  onClick={() =>
                    updateDraft((next) => {
                      const id = uniqueIdentifier(
                        "credential",
                        next.credentials.map((entry) => entry.id),
                      );
                      next.credentials.push({
                        id,
                        name: "New credential",
                        kind: "aws-profile",
                        scope: "user",
                      });
                    })
                  }
                  type="button"
                >
                  Add credential
                </button>
              </div>

              <EditorSectionHeader
                title="Inference identity"
                description="Used only by the model provider. Keeping it separate from the target identity stops inference being billed to a customer account."
              />
              <div className="studio-card studio-fields">
                <Field
                  label="Inference credential"
                  hint="An identity signed in elsewhere is added to this workspace when selected, and is authenticated already."
                >
                  <select
                    value={draft.inferenceCredential ?? ""}
                    onChange={(event) =>
                      updateDraft((next) => {
                        const selected = event.target.value;
                        if (!selected) {
                          next.inferenceCredential = undefined;
                          return;
                        }
                        // Selecting one signed in elsewhere declares it here
                        // too. The secret is already held against this id at
                        // user scope, so nothing else is needed; the manifest
                        // stays self-contained rather than referring to
                        // another workspace.
                        if (!next.credentials.some((entry) => entry.id === selected)) {
                          const shared = reusableCredentials.find(
                            (candidate) => candidate.id === selected,
                          );
                          if (shared) {
                            next.credentials.push({ ...shared });
                          }
                        }
                        next.inferenceCredential = selected;
                      })
                    }
                  >
                    <option value="">
                      None · agents use the target identity
                    </option>
                    {draft.credentials.filter(ref => ref.kind !== "ssh-agent").map((credential) => (
                      <option key={credential.id} value={credential.id}>
                        {credential.name}
                      </option>
                    ))}
                    {reusableCredentials.length > 0 ? (
                      <optgroup label="Reusable credentials">
                        {reusableCredentials.filter(ref => ref.kind !== "ssh-agent").map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {candidate.name}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                  </select>
                </Field>
              </div>
            </>
          ) : null}

          {section === "context" ? (
            <>
              <EditorSectionHeader
                title="Workspace context"
                description="Non-secret facts shared by every target, given to the agent on every turn and available as JSON inside the capsule."
              />
              <div className="studio-card">
                <p className="field-hint">
                  This is not a secret store. Values are written to the
                  manifest in plain text and handed to the agent, so anything
                  confidential belongs in a credential.
                </p>
              </div>
              <MetadataRows
                entries={draft.context.metadata}
                limit={METADATA_ENTRY_LIMIT}
                onChange={(mutate) =>
                  updateDraft((next) => mutate(next.context.metadata))
                }
              />

              <EditorSectionHeader
                title="Documents"
                description="Runbooks, architecture notes, statements of work. The agent is told what each one covers and reads it when relevant; the contents never go in the prompt."
              />
              <DocumentRows
                documents={draft.context.documents}
                limit={DOCUMENT_LIMIT}
                onBrowse={(apply) => void browsePath("file", apply)}
                onChange={(mutate) =>
                  updateDraft((next) => mutate(next.context.documents))
                }
              />
            </>
          ) : null}

          {section === "targets" ? (
            <>
              <EditorSectionHeader
                title="Targets"
                description="A target binds resources into one operational environment."
                action={
                  <button
                    className="small-button"
                    onClick={() => {
                      setSelectedTargetIndex(draft.targets.length);
                      const name = "Target";
                      const id = uniqueIdentifier(
                        name,
                        draft.targets.map((item) => item.id),
                      );
                      const firstDirectory = draft.directories[0]?.id ?? "";
                      setGeneratedTargetIds((current) =>
                        new Set(current).add(id),
                      );
                      updateDraft((next) => {
                        next.targets.push({
                          id,
                          name,
                          environment: id,
                          risk: "development",
                          directories: firstDirectory ? [firstDirectory] : [],
                          defaultDirectory: firstDirectory,
                          ...(draft.defaultAgentProfile
                            ? {}
                            : draft.agentProfiles[0]
                              ? { agentProfile: draft.agentProfiles[0].id }
                              : {
                                  agentRuntime: {
                                    adapter: "command" as const,
                                    command: "$SHELL",
                                    args: [],
                                  },
                                }),
                          context: { metadata: [], documents: [] },
                          isolation: {
                            mode: "enforced",
                            network: { mode: "public", allowedDomains: [] },
                          },
                        });
                      });
                    }}
                    type="button"
                  >
                    + Add target
                  </button>
                }
              />
              <div className="studio-stack">
                {draft.targets.map((target, index) => index === targetIndex && (
                  <article
                    className={`studio-card target-editor-card risk-border-${target.risk}`}
                    key={index}
                  >
                    <div className="resource-card-header">
                      <div>
                        {draft.targets.length > 1 ? <select aria-label="Target to edit" value={index} onChange={event => setSelectedTargetIndex(Number(event.target.value))}>
                          {draft.targets.map((item, position) => <option key={position} value={position}>{item.name || "Untitled target"}</option>)}
                        </select> : <strong>{target.name || "Untitled target"}</strong>}
                        <span className={`risk-badge risk-${target.risk}`}>
                          {target.risk}
                        </span>
                      </div>
                      <button
                        className="text-button danger"
                        disabled={draft.targets.length === 1}
                        onClick={() =>
                          updateDraft((next) => {
                            next.targets.splice(index, 1);
                          })
                        }
                        type="button"
                      >
                        Remove
                      </button>
                    </div>
                    <div className="studio-fields">
                      <Field label="Name">
                        <input
                          value={target.name}
                          onChange={(event) =>
                            renameTarget(index, event.target.value)
                          }
                        />
                      </Field>
                      <Field
                        label="Id"
                        hint={
                          generatedTargetIds.has(target.id)
                            ? "Generated from the target name."
                            : "Stable after the workspace is saved."
                        }
                      >
                        <input
                          disabled
                          value={target.id}
                        />
                      </Field>
                      <Field label="Environment">
                        <input
                          value={target.environment}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.targets[index]!.environment = event.target.value;
                            })
                          }
                        />
                      </Field>
                      <Field label="Risk">
                        <select
                          value={target.risk}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.targets[index]!.risk = event.target.value as
                                | "development"
                                | "staging"
                                | "production";
                            })
                          }
                        >
                          <option value="development">Development</option>
                          <option value="staging">Staging</option>
                          <option value="production">Production</option>
                        </select>
                      </Field>
                    </div>
                    <TargetSection title="Resources" summary={`${target.directories.length} ${target.directories.length === 1 ? "directory" : "directories"}`}>
                      <Field label="Cloud connection">
                        <select
                          value={target.cloudConnection ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const value = event.target.value;
                              if (value) {
                                next.targets[index]!.cloudConnection = value;
                              } else {
                                delete next.targets[index]!.cloudConnection;
                              }
                            })
                          }
                        >
                          <option value="">None</option>
                          {draft.cloudConnections.map((connection) => (
                            <option key={connection.id} value={connection.id}>
                              {connection.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Operational credential">
                        <select
                          value={target.operationalCredential ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const value = event.target.value;
                              if (value) {
                                next.targets[index]!.operationalCredential =
                                  value;
                              } else {
                                delete next.targets[index]!
                                  .operationalCredential;
                              }
                            })
                          }
                        >
                          <option value="">
                            None · use the cloud connection profile
                          </option>
                          {draft.credentials
                            .filter(
                              (credential) =>
                                credential.kind !== "ssh-agent" && credential.id !== draft.inferenceCredential,
                            )
                            .map((credential) => (
                              <option key={credential.id} value={credential.id}>
                                {credential.name}
                              </option>
                            ))}
                        </select>
                      </Field>
                      <Field label="Kubernetes context">
                        <select
                          value={target.kubernetesContext ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const value = event.target.value;
                              if (value) {
                                next.targets[index]!.kubernetesContext = value;
                              } else {
                                delete next.targets[index]!.kubernetesContext;
                              }
                            })
                          }
                        >
                          <option value="">None</option>
                          {draft.kubernetesContexts.map((context) => (
                            <option key={context.id} value={context.id}>
                              {context.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <fieldset className="target-directories studio-field-wide"><legend>Directories</legend>
                        <div className="choice-grid">
                          {draft.directories.map((directory) => (
                            <label key={directory.id}>
                              <input
                                checked={target.directories.includes(directory.id)}
                                onChange={(event) =>
                                  updateDraft((next) => {
                                    const item = next.targets[index]!;
                                    item.directories = event.target.checked
                                      ? [...item.directories, directory.id]
                                      : item.directories.filter(
                                          (id) => id !== directory.id,
                                        );
                                    if (!item.directories.includes(item.defaultDirectory)) {
                                      item.defaultDirectory = item.directories[0] ?? "";
                                    }
                                  })
                                }
                                type="checkbox"
                              />
                              <span>{directory.name}</span>
                              <small>{directory.access === "read-write" ? "RW" : "RO"}</small>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      <Field label="Default directory">
                        <select
                          value={target.defaultDirectory}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.targets[index]!.defaultDirectory = event.target.value;
                            })
                          }
                        >
                          {target.directories.map((directoryId) => (
                            <option key={directoryId} value={directoryId}>
                              {draft.directories.find(({ id }) => id === directoryId)?.name ?? directoryId}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </TargetSection>
                    <TargetSection title="Agent and isolation" summary={target.isolation.mode === "enforced" ? "Enforced" : "Context only"}>
                      <Field
                        label="Agent profile"
                        hint="Leave inherited to use the workspace default."
                      >
                        <select
                          value={target.agentProfile ?? ""}
                          onChange={(event) =>
                            updateDraft((next) => {
                              const item = next.targets[index]!;
                              const value = event.target.value;
                              if (value) {
                                item.agentProfile = value;
                                delete item.agentRuntime;
                              } else {
                                delete item.agentProfile;
                              }
                            })
                          }
                        >
                          <option value="">
                            {target.agentRuntime && !draft.defaultAgentProfile
                              ? "Legacy target command"
                              : draft.defaultAgentProfile
                                ? `Inherit: ${
                                    draft.agentProfiles.find(
                                      ({ id }) =>
                                        id === draft.defaultAgentProfile,
                                    )?.name ?? draft.defaultAgentProfile
                                  }`
                                : "No workspace default"}
                          </option>
                          {draft.agentProfiles.map((profile) => (
                            <option key={profile.id} value={profile.id}>
                              {profile.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      {target.agentRuntime &&
                      !target.agentProfile &&
                      !draft.defaultAgentProfile ? (
                        <>
                          <Field label="Legacy agent command">
                            <input
                              value={target.agentRuntime.command}
                              onChange={(event) =>
                                updateDraft((next) => {
                                  next.targets[index]!.agentRuntime!.command =
                                    event.target.value;
                                })
                              }
                            />
                          </Field>
                          <Field
                            label="Legacy agent arguments"
                            wide
                            hint="Create an agent profile to replace this compatibility runtime."
                          >
                            <textarea
                              rows={3}
                              value={target.agentRuntime.args.join("\n")}
                              onChange={(event) =>
                                updateDraft((next) => {
                                  next.targets[index]!.agentRuntime!.args =
                                    event.target.value
                                      .split("\n")
                                      .filter((value) => value.length > 0);
                                })
                              }
                            />
                          </Field>
                        </>
                      ) : null}
                      <Field label="Isolation">
                        <select
                          disabled={Boolean(target.containerRuntime)}
                          value={target.isolation.mode}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.targets[index]!.isolation.mode = event.target.value as
                                | "enforced"
                                | "context-only";
                            })
                          }
                        >
                          <option value="enforced">Enforced</option>
                          <option value="context-only">Context only</option>
                        </select>
                      </Field>
                      <Field label="Network">
                        <select
                          disabled={Boolean(target.containerRuntime)}
                          value={target.isolation.network.mode}
                          onChange={(event) =>
                            updateDraft((next) => {
                              next.targets[index]!.isolation.network.mode = event.target.value as
                                | "public"
                                | "deny"
                                | "allowlist";
                            })
                          }
                        >
                          <option value="public">Public destinations</option>
                          <option value="deny">Deny network</option>
                          <option value="allowlist">Allowlist</option>
                        </select>
                      </Field>
                      {target.isolation.network.mode === "allowlist" ? (
                        <Field label="Allowed domains" wide hint="One domain or wildcard per line.">
                          <textarea
                            rows={4}
                            value={target.isolation.network.allowedDomains.join("\n")}
                            onChange={(event) =>
                              updateDraft((next) => {
                                next.targets[index]!.isolation.network.allowedDomains =
                                  event.target.value
                                    .split("\n")
                                    .map((value) => value.trim())
                                    .filter(Boolean);
                              })
                            }
                          />
                        </Field>
                      ) : null}
                    </TargetSection>
                      {(localResources.sshKeys || workspaceSshKeys.length > 0 || target.sshCredentials?.length || target.sshKnownHosts) ? (
                        <TargetSection title="SSH access" summary={`${target.sshCredentials?.length ?? 0} assigned ${target.sshCredentials?.length === 1 ? "key" : "keys"}`}>
                          <div className="studio-field-wide">
                            <strong className="target-subheading">Signing keys</strong>
                            {!workspaceSshKeys.length && (
                              <p className="field-hint">Add an SSH agent key under Workspace Studio → Credentials.</p>
                            )}
                            {workspaceSshKeys.map(ref => {
                              const owner = ref.scope === "target"
                                ? draft.targets.find(other => other.id !== target.id && other.sshCredentials?.includes(ref.id))
                                : undefined;
                              const checked = target.sshCredentials?.includes(ref.id) ?? false;
                              return (
                                <label key={ref.id} className="checkbox-field ssh-key-choice">
                                  <input type="checkbox" checked={checked} disabled={Boolean(owner) && !checked}
                                    onChange={event => {
                                      const include = event.target.checked;
                                      updateDraft(next => {
                                        const item = next.targets[index]!;
                                        const other = (item.sshCredentials ?? []).filter(id => id !== ref.id);
                                        item.sshCredentials = include ? [...other, ref.id] : other;
                                      });
                                    }}
                                  />
                                  <span>{ref.name}
                                    <small title={ref.fingerprint}>{ref.fingerprint}</small>
                                    {owner && <small>Assigned to {owner.name}. Change the assigned target under Credentials.</small>}
                                  </span>
                                </label>
                              );
                            })}
                            {!localResources.sshKeys && workspaceSshKeys.length > 0 && (
                              <p className="field-hint">To use assigned keys, enable SSH agent in Settings → Extensions on macOS.</p>
                            )}
                          </div>
                          <div className="studio-field-wide">
                            <TrustedHostPicker key={target.id} value={target.sshKnownHosts ?? ""} onChange={edit =>
                              updateDraft(next => {
                                const item = next.targets[index]!;
                                item.sshKnownHosts = edit(item.sshKnownHosts ?? "") || undefined;
                              })
                            } />
                          </div>
                        </TargetSection>
                      ) : null}
                    <TargetSection title="Containers" summary={target.containerRuntime ? "Docker enabled" : "Off"}>
                      <div className="studio-field studio-field-wide">
                        <label className="checkbox-field">
                          <input
                            checked={Boolean(target.containerRuntime)}
                            onChange={(event) =>
                              updateDraft((next) => {
                                const item = next.targets[index]!;
                                if (event.target.checked) {
                                  item.containerRuntime = {
                                    mode: "isolated",
                                    provider: "colima",
                                    persistence: "target",
                                    resources: {
                                      cpus: 4,
                                      memoryGiB: 8,
                                      diskGiB: 60,
                                    },
                                  };
                                  item.isolation.mode = "enforced";
                                  item.isolation.network = {
                                    mode: "public",
                                    allowedDomains: [],
                                  };
                                } else {
                                  delete item.containerRuntime;
                                }
                              })
                            }
                            type="checkbox"
                          />
                          <span>
                            Enable isolated Docker
                            <span className="field-hint">
                              Runs a target-owned Colima VM. The shared host
                              Docker socket is never exposed.
                            </span>
                          </span>
                        </label>
                      </div>
                      {target.containerRuntime ? (
                        <>
                          <Field label="Container CPUs">
                            <input
                              min={1}
                              max={32}
                              type="number"
                              value={target.containerRuntime.resources.cpus}
                              onChange={(event) =>
                                updateDraft((next) => {
                                  next.targets[index]!.containerRuntime!.resources.cpus =
                                    Number(event.target.value);
                                })
                              }
                            />
                          </Field>
                          <Field label="Container memory (GiB)">
                            <input
                              min={2}
                              max={128}
                              type="number"
                              value={target.containerRuntime.resources.memoryGiB}
                              onChange={(event) =>
                                updateDraft((next) => {
                                  next.targets[index]!.containerRuntime!.resources.memoryGiB =
                                    Number(event.target.value);
                                })
                              }
                            />
                          </Field>
                          <Field
                            label="Container disk (GiB)"
                            hint="Images, containers, and volumes persist per target."
                          >
                            <input
                              min={20}
                              max={1024}
                              type="number"
                              value={target.containerRuntime.resources.diskGiB}
                              onChange={(event) =>
                                updateDraft((next) => {
                                  next.targets[index]!.containerRuntime!.resources.diskGiB =
                                    Number(event.target.value);
                                })
                              }
                            />
                          </Field>
                          <p className="field-hint studio-field-wide">
                            The capsule filesystem boundary still applies, but
                            container traffic leaves through the VM and is not
                            filtered by OpsCapsule's process network policy.
                            Public network mode is therefore required in this
                            iteration.
                          </p>
                        </>
                      ) : null}
                    </TargetSection>
                    <TargetSection title="Context overrides" summary={`${target.context.metadata.length} fields · ${target.context.documents.length} documents`}>
                      <div className="studio-field-wide target-context">
                        <span className="studio-subsection-label">
                          Metadata
                        </span>
                        <p className="field-hint">
                          An entry with the same key as a workspace entry
                          replaces it for this target, which is how one key
                          holds a different URL per environment. A key that
                          exists only here is added for this target alone.
                        </p>
                        <MetadataRows
                          entries={target.context.metadata}
                          inheritable={draft.context.metadata}
                          onChange={(mutate) =>
                            updateDraft((next) =>
                              mutate(next.targets[index]!.context.metadata),
                            )
                          }
                        />

                        <span className="studio-subsection-label">
                          Documents for this target
                        </span>
                        <p className="field-hint">
                          Added for this target alone. An identifier matching a
                          workspace document replaces it here.
                        </p>
                        <DocumentRows
                          documents={target.context.documents}
                          onBrowse={(apply) => void browsePath("file", apply)}
                          onChange={(mutate) =>
                            updateDraft((next) =>
                              mutate(next.targets[index]!.context.documents),
                            )
                          }
                        />
                      </div>
                    </TargetSection>
                  </article>
                ))}
              </div>
            </>
          ) : null}
        </div>

        {section === "targets" ? (
          <dialog ref={yamlDialog} className="target-yaml-dialog" aria-label="Workspace YAML preview">
            <header><strong>Workspace YAML</strong><button className="small-button" type="button" onClick={() => yamlDialog.current?.close()}>Close preview</button></header>
            <pre>{yaml}</pre>
          </dialog>
        ) : <aside className="yaml-preview">
          <header>
            <div>
              <strong>YAML preview</strong>
              <span>{validationError ? "Invalid draft" : "Valid manifest"}</span>
            </div>
            <span className={`validation-dot ${validationError ? "invalid" : "valid"}`} />
          </header>
          <pre>{yaml}</pre>
        </aside>}
      </div>
    </section>
  );
}
