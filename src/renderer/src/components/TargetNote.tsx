import { useEffect, useRef, useState } from "react";
import { PANE_NOTE_LIMIT } from "../../../shared/contracts";

interface Props {
  sessionId: string;
  viewKey: string;
  label: string;
  targetName: string;
  onDirtyChange(viewKey: string, dirty: boolean): void;
}

export function TargetNote({
  sessionId,
  viewKey,
  label,
  targetName,
  onDirtyChange,
}: Props) {
  const [text, setText] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const revision = useRef(0);

  useEffect(() => {
    let current = true;
    setError("");
    window.opsCapsule
      .readPaneNote(sessionId, viewKey)
      .then((value) => {
        if (current) setText(value);
      })
      .catch((reason) => {
        if (current) setError(String(reason));
      });
    return () => {
      current = false;
      revision.current++;
    };
  }, [sessionId, viewKey, attempt]);

  async function save(value: string) {
    const current = ++revision.current;
    setText(value);
    setError("");
    setStatus("Saving…");
    onDirtyChange(viewKey, true);
    try {
      await window.opsCapsule.savePaneNote(sessionId, viewKey, value);
      if (current === revision.current) {
        setStatus("Saved");
        onDirtyChange(viewKey, false);
      }
    } catch (reason) {
      if (current === revision.current) {
        setError(String(reason));
        setStatus("Unsaved");
      }
    }
  }

  return (
    <div className="target-note">
      <div className="note-caption">
        <span>Target · {targetName}</span>
        <span role="status">{status}</span>
      </div>
      {text !== null && (
        <textarea
          aria-label={label + " for " + targetName}
          value={text}
          maxLength={PANE_NOTE_LIMIT}
          placeholder="Write a note for this target…"
          onChange={(event) => void save(event.target.value)}
        />
      )}
      {text === null && !error && <span>Loading note…</span>}
      {error && (
        <div role="alert">
          {error}{" "}
          <button
            type="button"
            className="text-button"
            onClick={() =>
              text === null ? setAttempt((n) => n + 1) : void save(text)
            }
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
}
