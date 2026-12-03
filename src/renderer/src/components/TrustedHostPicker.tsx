import { useEffect, useRef, useState } from "react";
import {
  parseHostEntry,
  savedHostGroups,
} from "../../../shared/ssh-known-hosts";

interface Props {
  value: string;
  onChange: (edit: (current: string) => string) => void;
}

export function TrustedHostPicker({ value, onChange }: Props) {
  const [adding, setAdding] = useState(false);
  const [names, setNames] = useState<string[]>([]);
  const [manual, setManual] = useState(false);
  const [host, setHost] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const groups = savedHostGroups(value);

  async function begin() {
    setAdding(true);
    setNames([]);
    setBusy(true);
    setMessage("");
    setHost("");
    try {
      const result = await window.opsCapsule.sshHostLookup({});
      if (!active.current) return;
      const available = result?.names ?? [];
      setNames(available);
      setManual(!available.length);
    } catch (error) {
      if (active.current) {
        setManual(true);
        setMessage(String(error));
      }
    } finally {
      if (active.current) setBusy(false);
    }
  }

  async function add(chooseFile = false) {
    setBusy(true);
    setMessage("");
    try {
      const found = await window.opsCapsule.sshHostLookup({
        host: host.trim(),
        chooseFile,
      });
      if (!active.current || !found) return;
      if (!found.entries.length) {
        setMessage(
          "No saved key for this host. Verify it in your usual SSH client, or choose a trusted known_hosts file.",
        );
        return;
      }
      onChange((current) => {
        const existing = new Set(
          current.split(/\r?\n/).map((line) => {
            const pin = parseHostEntry(line);
            return pin && [pin.hosts, pin.type, pin.key].join(" ");
          }),
        );
        const additions = found.entries.filter((entry) => !existing.has(entry));
        if (!additions.length) return current;
        return [current.trimEnd(), ...additions].filter(Boolean).join("\n");
      });
      setAdding(false);
    } catch (error) {
      if (active.current) setMessage(String(error));
    } finally {
      if (active.current) setBusy(false);
    }
  }

  return (
    <section className="trusted-hosts">
      <div className="target-subheading">
        <strong>Trusted servers</strong>
        {!adding && (
          <button
            type="button"
            className="small-button"
            onClick={() => void begin()}
          >
            Add host
          </button>
        )}
      </div>
      {!groups.size && !adding && (
        <p className="field-hint">
          Add a server you already trust on this Mac.
        </p>
      )}
      {[...groups].map(([name, types]) => (
        <div className="trusted-host-row" key={name}>
          <span title={name}>
            {name.startsWith("|1|") ? "Saved hashed host" : name}
            <small>{[...types].join(" · ")}</small>
          </span>
          <button
            type="button"
            className="text-button"
            aria-label={`Remove ${name} from trusted servers`}
            onClick={() =>
              onChange((current) =>
                current
                  .split(/\r?\n/)
                  .filter((line) => parseHostEntry(line)?.hosts !== name)
                  .join("\n"),
              )
            }
          >
            Remove
          </button>
        </div>
      ))}
      {adding && (
        <div className="host-picker">
          {names.length > 0 && (
            <label className="studio-field">
              <span>Saved host on this Mac</span>
              <select
                disabled={busy}
                value={manual ? "*" : host}
                onChange={(event) => {
                  setManual(event.target.value === "*");
                  setHost(event.target.value === "*" ? "" : event.target.value);
                  setMessage("");
                }}
              >
                <option value="">Select a host…</option>
                {names.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
                <option value="*">Enter a hostname…</option>
              </select>
            </label>
          )}
          {manual && (
            <label className="studio-field">
              <span>Hostname</span>
              <input
                disabled={busy}
                placeholder="git.example.com or git.example.com:2222"
                value={host}
                onChange={(event) => {
                  setHost(event.target.value);
                  setMessage("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && host.trim() && !busy) {
                    event.preventDefault();
                    void add();
                  }
                }}
              />
            </label>
          )}
          {busy && <small role="status">Reading host keys…</small>}
          {message && <small role="status">{message}</small>}
          <div className="host-picker-actions">
            <button
              type="button"
              className="small-button"
              disabled={busy || !host.trim()}
              onClick={() => void add()}
            >
              Trust saved keys
            </button>
            {(manual || message) && (
              <button
                type="button"
                className="text-button"
                disabled={busy || !host.trim()}
                onClick={() => void add(true)}
              >
                Choose trusted file…
              </button>
            )}
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => setAdding(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
