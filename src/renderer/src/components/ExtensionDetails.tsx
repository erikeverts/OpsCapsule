import type { Preferences } from "../../../shared/preferences";
import type { ExtensionInventoryEntry } from "../../../shared/extensions";

function contributionLabel(
  kind: ExtensionInventoryEntry["contributions"][number]["kind"],
): string {
  switch (kind) {
    case "readinessCheck":
      return "Readiness";
    case "targetService":
      return "Target service";
    case "taskSource":
      return "Task source";
    case "contextSource":
      return "Context source";
    case "paneView":
      return "Pane view";
    case "settings":
      return "Settings";
    case "action":
      return "Action";
  }
}

export function ExtensionDetails({
  extension,
  preferences,
  onPreferences,
  onEditWorkspace,
  canEditWorkspace,
}: {
  canEditWorkspace: (workspaceId: string) => boolean;
  extension: ExtensionInventoryEntry;
  preferences?: Preferences;
  onPreferences: (update: Partial<Preferences>) => Promise<void>;
  onEditWorkspace: (workspaceId: string, targetId: string) => void;
}) {
  return (
    <article className="extension-card" key={extension.id}>
      <header>
        <div>
          <code>{extension.id}</code>
        </div>
        <div className="extension-badges">
          <span>{extension.source}</span>
          <span className={`extension-phase phase-${extension.phase}`}>
            {extension.phase}
          </span>
        </div>
      </header>
      <p>{extension.description}</p>
      {extension.contributions.map(({ id, control, label }) => control && (
        <label key={id} className="checkbox-field">
          <input
            type="checkbox"
            disabled={!preferences}
            checked={preferences?.[control.preference] ?? false}
            onChange={(event) => void onPreferences({ [control.preference]: event.target.checked })}
          />
          <span>
            {label}
            <span className="field-hint">{control.description}</span>
          </span>
        </label>
      ))}
      <dl className="extension-metadata">
        <div>
          <dt>Version</dt>
          <dd>{extension.version}</dd>
        </div>
        <div>
          <dt>Publisher</dt>
          <dd>{extension.publisher}</dd>
        </div>
        <div>
          <dt>Execution</dt>
          <dd>Built into OpsCapsule</dd>
        </div>
        <div>
          <dt>Platform</dt>
          <dd>{extension.compatible ? "Compatible" : "Unavailable"}</dd>
        </div>
      </dl>

      <section className="extension-section">
        <h4>Contributions</h4>
        <div className="extension-contributions">
          {extension.contributions.map((contribution) => (
            <span key={`${contribution.kind}/${contribution.id}`}>
              <small>{contributionLabel(contribution.kind)}</small>
              {contribution.label}
            </span>
          ))}
        </div>
      </section>

      <section className="extension-section">
        <h4>Declared authority</h4>
        <div className="extension-permissions">
          <div>
            <strong>Host</strong>
            <span>{extension.permissions.host.join(" · ") || "None"}</span>
          </div>
          <div>
            <strong>Capsule</strong>
            <span>{extension.permissions.capsule.join(" · ") || "None"}</span>
          </div>
        </div>
      </section>

      {extension.contributions.some(
        (entry) => entry.kind === "targetService",
      ) && (
        <section className="extension-section">
          <h4>Configured targets</h4>
          {extension.targets.length > 0 ? (
            <div className="extension-targets">
              {extension.targets.map((target) => (
                <div key={`${target.workspaceId}/${target.targetId}`}>
                  <span>
                    <strong>{target.workspaceName}</strong>
                    {target.targetName}
                  </span>
                  <button
                    type="button"
                    className="text-button"
                    disabled={!canEditWorkspace(target.workspaceId)}
                    title={
                      canEditWorkspace(target.workspaceId)
                        ? undefined
                        : "Finish editing and stop capsules in this workspace to edit target settings"
                    }
                    onClick={() =>
                      onEditWorkspace(target.workspaceId, target.targetId)
                    }
                  >
                    Edit target settings
                  </button>
                  <span>
                    {target.readiness ?? "not checked"} · {target.phase}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="field-hint">Not enabled by any target.</p>
          )}
        </section>
      )}
    </article>
  );
}
