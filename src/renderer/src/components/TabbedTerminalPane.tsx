import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { terminalPaneLayout, type PaneLayout } from "../../../shared/contracts";
import type {
  TerminalDescriptor,
  WorkspaceSession,
} from "../../../shared/contracts";
import type { CapsulePaneView } from "../../../shared/extensions";
import { TargetNote } from "./TargetNote";
import { TerminalPane } from "./TerminalPane";

const terminalKey = terminalPaneLayout.selected;
const keyOf = (view: CapsulePaneView) => view.extensionId + "/" + view.id;

// Presentations are implemented by the app. A manifest can select one, but
// cannot supply renderer code, HTML or a URL.
const presentations = { "plain-text-note": TargetNote } satisfies Record<
  CapsulePaneView["presentation"],
  typeof TargetNote
>;

export function TabbedTerminalPane({
  session,
  terminal,
  active,
}: {
  session: WorkspaceSession;
  terminal: TerminalDescriptor;
  active: boolean;
}) {
  const [layout, setLayout] = useState<PaneLayout | null>(null);
  const [layoutError, setLayoutError] = useState("");
  const writeVersion = useRef(0);

  useEffect(() => {
    let current = true;
    window.opsCapsule
      .readPaneLayout(session.id)
      .then((saved) => {
        if (current) setLayout(saved);
      })
      .catch((reason) => {
        if (current) {
          setLayoutError("Could not restore pane tabs: " + String(reason));
          setLayout(terminalPaneLayout);
        }
      });
    return () => {
      current = false;
      writeVersion.current++;
    };
  }, [session.id]);

  function remember(next: PaneLayout) {
    if (!layout) return;
    setLayout(next);
    setLayoutError("");
    const version = ++writeVersion.current;
    void window.opsCapsule.savePaneLayout(session.id, next).catch((reason) => {
      if (version === writeVersion.current)
        setLayoutError("Could not save pane tabs: " + String(reason));
    });
  }

  const { open: keys, selected } = layout ?? terminalPaneLayout;
  const open = keys.flatMap(
    (key) => session.paneViews.find((v) => keyOf(v) === key) ?? [],
  );
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const prefix = useId();
  const tabs = [
    { key: terminalKey, label: "Terminal" },
    ...open.map((view) => ({ key: keyOf(view), label: view.label })),
  ];
  const tabId = (key: string) => prefix + "-tab-" + key;
  const panelId = (key: string) => prefix + "-panel-" + key;

  function selectView(key: string) {
    const view = session.paneViews.find((v) => keyOf(v) === key);
    if (!view) return;
    remember({
      open: keys.includes(key) ? keys : [...keys, key],
      selected: key,
    });
    requestAnimationFrame(() => document.getElementById(tabId(key))?.focus());
  }

  function navigate(event: KeyboardEvent, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        next = (index - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const key = tabs[next]!.key;
    remember({ open: keys, selected: key });
    document.getElementById(tabId(key))?.focus();
  }

  function close() {
    remember({
      open: keys.filter((key) => key !== selected),
      selected: terminalKey,
    });
    document.getElementById(tabId(terminalKey))?.focus();
  }

  return (
    <article
      className={`terminal-card terminal-card-3 ${layoutError ? "pane-layout-error" : ""}`}
    >
      <div className="pane-tabbar">
        <div
          role="tablist"
          aria-label="Capsule pane views"
          className="pane-tabs"
        >
          {tabs.map(({ key, label }, i) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={tabId(key)}
              aria-controls={panelId(key)}
              aria-selected={selected === key}
              tabIndex={key === selected ? 0 : -1}
              onClick={() => remember({ open: keys, selected: key })}
              onKeyDown={(event) => navigate(event, i)}
            >
              {label}
            </button>
          ))}
        </div>
        {selected !== terminalKey && (
          <button
            className="pane-close"
            type="button"
            aria-label="Close selected view"
            disabled={dirty[selected]}
            onClick={close}
          >
            ×
          </button>
        )}
        {session.paneViews.length > 0 && (
          <select
            className="pane-add"
            aria-label="Open pane view"
            title="Open pane view"
            disabled={!layout}
            value=""
            onChange={(event) => selectView(event.target.value)}
          >
            <option value="" disabled>
              +
            </option>
            {session.paneViews.map((view) => (
              <option key={keyOf(view)} value={keyOf(view)}>
                {view.label}
              </option>
            ))}
          </select>
        )}
      </div>
      {layoutError && (
        <small role="alert">
          {layoutError}{" "}
          <button
            type="button"
            className="text-button"
            onClick={() => layout && remember(layout)}
          >
            Save current tabs
          </button>
        </small>
      )}
      <div
        role="tabpanel"
        className="capsule-tab-panel"
        hidden={selected !== terminalKey}
        id={panelId(terminalKey)}
        aria-labelledby={tabId(terminalKey)}
      >
        <TerminalPane
          sessionId={session.id}
          terminal={terminal}
          active={active && selected === terminalKey}
        />
      </div>
      {open.map((view) => {
        const key = keyOf(view);
        const View = presentations[view.presentation];
        return (
          <div
            role="tabpanel"
            className="capsule-tab-panel"
            key={key}
            hidden={selected !== key}
            id={panelId(key)}
            aria-labelledby={tabId(key)}
          >
            <View
              sessionId={session.id}
              viewKey={key}
              label={view.label}
              targetName={session.target.name}
              onDirtyChange={(id, value) =>
                setDirty((current) =>
                  current[id] === value ? current : { ...current, [id]: value },
                )
              }
            />
          </div>
        );
      })}
    </article>
  );
}
