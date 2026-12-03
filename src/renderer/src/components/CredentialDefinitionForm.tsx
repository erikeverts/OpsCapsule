import { useEffect, useState, type FormEvent } from "react";
import type { LocalResourceOptions } from "../../../shared/contracts";
import type {
  CredentialKind,
  CredentialEdit,
  CredentialReference,
} from "../../../shared/credentials";

export function CredentialDefinitionForm({
  initial,
  onSave,
  onCancel,
}: {
  initial?: CredentialReference;
  onSave(input: CredentialEdit): Promise<void>;
  onCancel(): void;
}) {
  const [resources, setResources] = useState<LocalResourceOptions | null>(null);
  const [kind, setKind] = useState<CredentialKind>(
    initial?.kind ?? "aws-profile",
  );
  const [name, setName] = useState(initial?.name ?? "");
  const [source, setSource] = useState(initial ? "current" : "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    window.opsCapsule
      .discoverLocalResources()
      .then((result) => {
        if (current) setResources(result);
      })
      .catch((reason) => {
        if (current) setError(String(reason));
      });
    return () => {
      current = false;
    };
  }, []);

  const aws = kind === "aws-profile";
  const ssh = kind === "ssh-agent";
  const options = ssh
    ? resources?.sshKeys
    : aws
      ? resources?.awsProfiles
      : resources?.agentLogins;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || !name.trim() || !source) return;
    const current = source === "current" ? initial : undefined;
    const profile =
      current?.sourceProfile && current.kind === "aws-profile"
        ? {
            name: current.sourceProfile,
            accountId: current.expectedAccountId,
            region: current.region,
          }
        : resources?.awsProfiles[Number(source)];
    const login =
      current?.sourceProfile &&
      current.providerId &&
      current.kind === "provider-oauth"
        ? { id: current.sourceProfile, provider: current.providerId }
        : resources?.agentLogins[Number(source)];
    const selection =
      ssh && resources?.sshKeys?.some((key) => key.fingerprint === source)
        ? { kind: "ssh-agent" as const, fingerprint: source }
        : aws && profile
          ? {
              kind: "aws-profile" as const,
              sourceProfile: profile.name,
              expectedAccountId: profile.accountId,
              region: profile.region,
            }
          : kind === "provider-oauth" && login
            ? {
                kind: "provider-oauth" as const,
                sourceProfile: login.id,
                providerId: login.provider,
              }
            : undefined;
    if (!selection && !current) return;
    setSaving(true);
    setError("");
    try {
      const metadata = {
        name: name.trim(),
        ...(ssh ? {} : { model: model.trim() || undefined }),
      };
      await onSave(current ? metadata : { ...selection!, ...metadata });
    } catch (reason) {
      setError(String(reason));
      setSaving(false);
    }
  }

  return (
    <form
      className="studio-card studio-fields"
      onSubmit={submit}
      aria-label={initial ? "Edit credential" : "New credential"}
    >
      <label className="studio-field">
        <span>Name</span>
        <input
          autoFocus
          required
          maxLength={120}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label className="studio-field">
        <span>Credential type</span>
        <select
          value={kind}
          onChange={(event) => {
            setKind(event.target.value as CredentialKind);
            setSource(event.target.value === initial?.kind ? "current" : "");
          }}
        >
          {(resources?.sshKeys || initial?.kind === "ssh-agent") && (
            <option value="ssh-agent">SSH agent key</option>
          )}
          <option value="aws-profile">AWS profile</option>
          <option value="provider-oauth">Provider login</option>
        </select>
      </label>
      <label className="studio-field">
        <span>
          {ssh ? "Host SSH key" : aws ? "AWS profile" : "Agent login"}
        </span>
        <select
          required
          disabled={!options?.length && kind !== initial?.kind}
          value={source}
          onChange={(event) => setSource(event.target.value)}
        >
          <option value="">
            {!resources
              ? "Loading available sources…"
              : ssh
                ? "Select a loaded SSH key…"
                : aws
                  ? "Select a profile…"
                  : "Select a login…"}
          </option>
          {initial && kind === initial.kind && (
            <option value="current">
              {initial.providerId && initial.providerId + " · "}
              {initial.fingerprint ??
                initial.sourceProfile ??
                "Keep existing source"}{" "}
              (saved)
            </option>
          )}
          {ssh
            ? resources?.sshKeys?.map((key) => (
                <option key={key.fingerprint} value={key.fingerprint}>
                  {key.comment} · {key.fingerprint}
                </option>
              ))
            : aws
              ? resources?.awsProfiles.map((p, i) => (
                  <option key={i} value={i}>
                    {p.name}
                    {p.accountId && " · " + p.accountId}
                  </option>
                ))
              : resources?.agentLogins.map((l, i) => (
                  <option key={i} value={i}>
                    {l.providerLabel} · {l.id}
                  </option>
                ))}
        </select>
        {options?.length === 0 && kind !== initial?.kind && (
          <small>
            {ssh
              ? (resources?.sshAgentError ??
                "Load a key in the host SSH agent, then reopen this form.")
              : aws
                ? "Configure an AWS profile on this host, then reopen this form."
                : "Sign in with a supported agent on this host, then reopen this form."}
          </small>
        )}
      </label>
      {!ssh && (
        <label className="studio-field">
          <span>Model (optional)</span>
          <input
            maxLength={200}
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
      )}
      {error && (
        <p className="dialog-error" role="alert">
          {error}
        </p>
      )}
      <div className="settings-actions studio-field-wide">
        <button
          className="primary-button"
          type="submit"
          disabled={saving || !name.trim() || !source}
        >
          {saving ? "Saving…" : "Save credential"}
        </button>
        <button
          className="secondary-button"
          type="button"
          disabled={saving}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
