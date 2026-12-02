import { useEffect, useId, useState, type ReactNode } from "react";
import type {
  InstalledExtension,
  PreferencesState,
} from "../../../shared/contracts";
import type {
  CredentialReference,
  WorkspaceCredentialDeclaration,
  CredentialEdit,
} from "../../../shared/credentials";
import type { Preferences } from "../../../shared/preferences";
import { ExtensionDetails } from "./ExtensionDetails";
import { CredentialDefinitionForm } from "./CredentialDefinitionForm";
import { PreferenceSection } from "./PreferenceSection";
import { groupCredentialUsages } from "../credential-groups";

const sectionIcons = {
  General: (
    <>
      <path d="M3 5h9m4 0h5M3 12h3m4 0h11M3 19h11m4 0h3" />
      <path d="M13 2v6m-6 1v6m9 1v6" />
    </>
  ),
  Credentials: (
    <>
      <path d="M14 13a6 6 0 1 0-3-3L3 18v3h4v-3h3v-2z" />
      <circle cx="16" cy="7" r="1" />
    </>
  ),
  Extensions: (
    <>
      <rect x="3" y="12" width="8" height="9" rx="1.5" />
      <rect x="3" y="4" width="8" height="8" rx="1.5" />
      <rect x="11" y="12" width="9" height="9" rx="1.5" />
      <path d="m13 6 4-4 5 5-4 4z" />
    </>
  ),
  "Version control": (
    <>
      <path d="M6 8v8m0 1c7 0 12-3 12-9" />
      <circle cx="6" cy="5" r="2.5" />
      <circle cx="6" cy="19" r="2.5" />
      <circle cx="18" cy="5" r="2.5" />
    </>
  ),
};

const extensionIcon = (
  <path d="m12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5m-9 5v10" />
);

interface SettingsProps {
  preferences: PreferencesState | null;
  onPreferences(update: Partial<Preferences>): Promise<void>;
  onAvailabilityChange(): void;
  credentialRevision: number;
  onCredentialsChanged(workspaceChanged: boolean): void;
  onEditWorkspace(workspaceId: string, targetId?: string): void;
  canEditWorkspace(workspaceId: string): boolean;
  error: string | null;
}

interface CredentialRow {
  reference: CredentialReference;
  declaration?: WorkspaceCredentialDeclaration;
}

function SharedCredentials({
  onEditWorkspace,
  canEditWorkspace,
  credentialRevision,
  onCredentialsChanged,
}: Pick<
  SettingsProps,
  | "onEditWorkspace"
  | "canEditWorkspace"
  | "credentialRevision"
  | "onCredentialsChanged"
>) {
  const [inventory, setInventory] = useState<Awaited<
    ReturnType<typeof window.opsCapsule.credentialSettings>
  > | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const listId = useId();
  const [form, setForm] = useState<CredentialRow | "new" | null>(null);
  const [deleting, setDeleting] = useState<CredentialRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    window.opsCapsule
      .credentialSettings()
      .then((result) => {
        if (current) setInventory(result);
      })
      .catch((reason) => {
        if (current) setError(String(reason));
      });
    return () => {
      current = false;
    };
  }, [credentialRevision]);

  function finish(text: string, workspaceChanged: boolean) {
    setForm(null);
    setDeleting(null);
    setMessage(text);
    setError("");
    onCredentialsChanged(workspaceChanged);
  }

  function changeDeclaration(
    declaration: WorkspaceCredentialDeclaration,
    edit: CredentialEdit | null,
  ) {
    return window.opsCapsule.changeWorkspaceCredential({
      workspaceId: declaration.workspaceId,
      revision: declaration.revision,
      referenceId: declaration.reference.id,
      edit,
    });
  }

  async function save(edit: CredentialEdit) {
    if (!form) return;
    if (form === "new") {
      if (!("kind" in edit)) throw new Error("Select a credential source.");
      await window.opsCapsule.createCredentialDefinition(edit);
    } else if (form.declaration) {
      await changeDeclaration(form.declaration, edit);
    } else {
      await window.opsCapsule.updateCredentialDefinition(form.reference, edit);
    }
    finish(edit.name + " saved.", form !== "new" && !!form.declaration);
  }

  async function remove(row: CredentialRow) {
    setBusy(true);
    setError("");
    try {
      if (row.declaration) await changeDeclaration(row.declaration, null);
      else await window.opsCapsule.deleteCredentialDefinition(row.reference);
      finish(
        row.reference.name +
          " removed from " +
          (row.declaration?.workspaceName ?? "reusable definitions") +
          ".",
        !!row.declaration,
      );
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }

  const editing = !!form || !!deleting;
  function renderUsage(row: CredentialRow, groupName: string) {
    const { reference, declaration } = row;
    const locked = declaration && !canEditWorkspace(declaration.workspaceId);
    const confirming =
      deleting?.reference.id === reference.id &&
      deleting.declaration?.workspaceId === declaration?.workspaceId;
    return (
      <div
        key={JSON.stringify([declaration?.workspaceId, reference.id])}
        className="settings-row"
      >
        <div>
          {declaration ? (
            <button
              type="button"
              className="text-button"
              disabled={editing || locked}
              title="Open workspace credentials"
              onClick={() => onEditWorkspace(declaration.workspaceId)}
            >
              {declaration.workspaceName}
            </button>
          ) : (
            <strong>Reusable definition</strong>
          )}
          {reference.name !== groupName && <small>{reference.name}</small>}
          {declaration && (
            <>
              <small>
                {declaration.assignments.length
                  ? declaration.assignments.join(" · ")
                  : "No assignments"}
              </small>
              {declaration.status && <small>{declaration.status}</small>}
            </>
          )}
          {locked && (
            <small>
              Finish editing and stop capsules in this workspace to make
              changes.
            </small>
          )}
        </div>
        {confirming ? (
          <div>
            <p>
              {declaration ? (
                <>
                  Remove <strong>{reference.name}</strong> from{" "}
                  <strong>{declaration.workspaceName}</strong>?{" "}
                  {declaration.assignments.length > 0 &&
                    "This clears its assignments for " +
                      declaration.assignments.join(", ") +
                      "."}
                </>
              ) : (
                <>
                  Delete the reusable definition for{" "}
                  <strong>{reference.name}</strong>? Existing workspace copies
                  and sign-ins are kept.
                </>
              )}
            </p>
            <div className="settings-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => setDeleting(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="secondary-button danger"
                disabled={busy || locked}
                onClick={() => void remove(row)}
              >
                Confirm delete
              </button>
            </div>
          </div>
        ) : (
          <div className="settings-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={editing || locked}
              onClick={() => {
                setMessage("");
                setError("");
                setForm(row);
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={editing || locked}
              onClick={() => {
                setMessage("");
                setError("");
                setDeleting(row);
              }}
            >
              Delete
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <section className="studio-card">
      <h3>Reusable identities</h3>
      <p className="field-hint">
        Expand a credential to see its workspace assignments and manage its
        copies.
      </p>
      {!editing && (
        <div className="credential-settings-toolbar">
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setMessage("");
              setError("");
              setForm("new");
            }}
          >
            Add credential
          </button>
        </div>
      )}
      {form && (
        <>
          {form !== "new" && form.declaration && (
            <p>
              Editing <strong>{form.reference.name}</strong> in{" "}
              <strong>{form.declaration.workspaceName}</strong>.
            </p>
          )}
          <CredentialDefinitionForm
            initial={form === "new" ? undefined : form.reference}
            onSave={save}
            onCancel={() => setForm(null)}
          />
        </>
      )}
      {error && (
        <p className="dialog-error" role="alert">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {!inventory && !error && <p>Loading identities…</p>}
      {inventory &&
        !inventory.definitions.length &&
        !inventory.declarations.length && (
          <p>No user-scoped identities configured.</p>
        )}
      {inventory &&
        groupCredentialUsages(
          inventory.definitions,
          inventory.declarations,
        ).map((group) => {
          const { reference } = group;
          const open = expanded === group.key;
          const panelId = listId + "-" + encodeURIComponent(group.key);
          const workspaceCount = new Set(
            group.declarations.map((d) => d.workspaceId),
          ).size;
          return (
            <div key={group.key} className="credential-group">
              <button
                type="button"
                className="credential-summary"
                aria-expanded={open}
                aria-controls={panelId}
                disabled={editing}
                onClick={() => setExpanded(open ? null : group.key)}
              >
                <svg
                  aria-hidden="true"
                  focusable="false"
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                >
                  <path d="m6 3 5 5-5 5" />
                </svg>
                <span className="credential-label">
                  <strong>{reference.name}</strong>
                  <small>
                    {reference.kind === "aws-profile"
                      ? "AWS profile"
                      : "Provider login"}
                    {reference.sourceProfile && " · " + reference.sourceProfile}
                  </small>
                </span>
                <span className="credential-workspace-count">
                  {workspaceCount}{" "}
                  {workspaceCount === 1 ? "workspace" : "workspaces"}
                </span>
              </button>
              <div id={panelId} className="credential-usages" hidden={!open}>
                {open && (
                  <>
                    {group.definitions.map((definition) =>
                      renderUsage({ reference: definition }, reference.name),
                    )}
                    {group.declarations.map((declaration) =>
                      renderUsage(
                        { reference: declaration.reference, declaration },
                        reference.name,
                      ),
                    )}
                    {!workspaceCount && (
                      <p className="field-hint">
                        Available to add in Workspace Studio.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
    </section>
  );
}

export function ApplicationSettings(props: SettingsProps) {
  const [section, setSection] = useState<string>("General");
  const [extensions, setExtensions] = useState<InstalledExtension[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    window.opsCapsule
      .listExtensions()
      .then((entries) => {
        if (current) setExtensions(entries);
      })
      .catch((reason) => {
        if (current) setError(String(reason));
      });
    return () => {
      current = false;
    };
  }, []);

  async function toggle(entry: InstalledExtension) {
    setSaving(true);
    setError(null);
    try {
      await window.opsCapsule.setExtensionEnabled(entry.id, !entry.enabled);
      setExtensions(
        (current) =>
          current?.map((item) =>
            item.id === entry.id ? { ...item, enabled: !entry.enabled } : item,
          ) ?? null,
      );
      props.onAvailabilityChange();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  }

  const enabled =
    extensions?.filter((entry) => entry.enabled && entry.compatible) ?? [];
  const selected = enabled.find((entry) => entry.id === section);
  const link = (id: string, name: string, icon: ReactNode) => (
    <button
      key={id}
      type="button"
      aria-current={section === id ? "page" : undefined}
      onClick={() => setSection(id)}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {icon}
      </svg>
      {name}
    </button>
  );
  return (
    <>
      <aside className="sidebar settings-sidebar">
        <nav className="settings-links" aria-label="Settings sections">
          <p className="section-label">Application settings</p>
          {Object.entries(sectionIcons).map(([name, icon]) =>
            link(name, name, icon),
          )}
          {enabled.length > 0 && (
            <p className="section-label">Extension settings</p>
          )}
          {enabled.map((entry) => link(entry.id, entry.name, extensionIcon))}
        </nav>
      </aside>
      <section className="settings-page" aria-label="Application settings">
        <header>
          <span className="eyebrow">Settings</span>
          <h1>{selected?.name ?? section}</h1>
        </header>
        {(error || props.error) && (
          <p role="alert" className="dialog-error">
            {error || props.error}
          </p>
        )}
        {(section === "General" || section === "Version control") &&
          (props.preferences ? (
            <PreferenceSection
              section={section}
              state={props.preferences}
              onThemeChange={(theme) => void props.onPreferences({ theme })}
              onGitConfigInheritanceChange={(inheritHostGitConfig) =>
                void props.onPreferences({ inheritHostGitConfig })
              }
            />
          ) : (
            !props.error && <p>Loading preferences…</p>
          ))}
        {section === "Credentials" && <SharedCredentials {...props} />}
        {section === "Extensions" && (
          <section className="studio-card">
            <h3>Bundled extensions</h3>
            <p className="field-hint">
              Choose which extensions targets can use on their next launch.
              Running capsules keep their current configuration.
            </p>
            {!extensions && !error && <p>Loading extensions…</p>}
            {extensions?.map((entry) => (
              <div className="settings-row" key={entry.id}>
                <div>
                  <strong>{entry.name}</strong>
                  <small>
                    {entry.publisher} · {entry.version} ·{" "}
                    {entry.compatible
                      ? entry.enabled
                        ? "Enabled"
                        : "Disabled"
                      : "Unavailable on this platform"}
                  </small>
                </div>
                <div className="settings-actions">
                  {entry.enabled && entry.compatible && (
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={() => setSection(entry.id)}
                    >
                      Configure
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={saving || !entry.compatible}
                    onClick={() => void toggle(entry)}
                  >
                    {entry.enabled ? "Disable" : "Enable"}
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}
        {selected && (
          <ExtensionDetails
            extension={selected}
            onEditWorkspace={props.onEditWorkspace}
            canEditWorkspace={props.canEditWorkspace}
          />
        )}
      </section>
    </>
  );
}
