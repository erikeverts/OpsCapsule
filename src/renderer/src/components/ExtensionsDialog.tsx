import type { ExtensionInventoryEntry } from "../../../shared/extensions";

interface ExtensionsDialogProps {
  extensions: ExtensionInventoryEntry[] | null;
  error: string | null;
  onClose: () => void;
}

function contributionLabel(kind: ExtensionInventoryEntry["contributions"][number]["kind"]): string {
  switch (kind) {
    case "readinessCheck":
      return "Readiness";
    case "targetService":
      return "Target service";
    case "taskSource":
      return "Task source";
    case "contextSource":
      return "Context source";
    case "settings":
      return "Settings";
    case "action":
      return "Action";
  }
}

/** Read-only inventory for the compile-time built-ins supported in slice 2. */
export function ExtensionsDialog({
  extensions,
  error,
  onClose,
}: ExtensionsDialogProps) {
  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      role="presentation"
    >
      <section
        aria-label="Extensions"
        className="dialog extensions-dialog"
        role="dialog"
      >
        <header className="dialog-header">
          <div>
            <div className="eyebrow">Extensions</div>
            <h2>Bundled capabilities</h2>
          </div>
          <button className="text-button" onClick={onClose} type="button">
            Close
          </button>
        </header>

        <p className="field-hint extensions-intro">
          These extensions are trusted code shipped with OpsCapsule. External
          package installation and execution are not available yet; the
          displayed authority is the reviewed built-in grant.
        </p>

        {error ? <div className="dialog-error">{error}</div> : null}
        {!extensions && !error ? (
          <div className="extensions-loading">Loading bundled extensions…</div>
        ) : null}
        {extensions?.map((extension) => (
          <article className="extension-card" key={extension.id}>
            <header>
              <div>
                <h3>{extension.name}</h3>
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
                  <span>
                    {extension.permissions.capsule.join(" · ") || "None"}
                  </span>
                </div>
              </div>
            </section>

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
          </article>
        ))}
      </section>
    </div>
  );
}
