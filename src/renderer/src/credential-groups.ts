import type {
  CredentialReference,
  WorkspaceCredentialDeclaration,
} from "../../shared/credentials";

interface CredentialGroup {
  key: string;
  reference: CredentialReference;
  definitions: CredentialReference[];
  declarations: WorkspaceCredentialDeclaration[];
}

export function groupCredentialUsages(
  definitions: CredentialReference[],
  declarations: WorkspaceCredentialDeclaration[],
) {
  const groups = new Map<string, CredentialGroup>();

  function groupFor(reference: CredentialReference) {
    // AWS sessions are resolved from a host profile. Provider logins are stored
    // under the reference ID, even when two logins have the same provider label.
    const key =
      reference.kind === "ssh-agent" ? JSON.stringify([reference.kind, reference.fingerprint]) :
      reference.kind === "aws-profile" && reference.sourceProfile
        ? JSON.stringify([reference.kind, "profile", reference.sourceProfile])
        : JSON.stringify([reference.kind, "reference", reference.id]);
    let group = groups.get(key);
    if (!group) {
      group = { key, reference, definitions: [], declarations: [] };
      groups.set(key, group);
    }
    return group;
  }

  for (const reference of definitions)
    groupFor(reference).definitions.push(reference);
  for (const declaration of declarations)
    groupFor(declaration.reference).declarations.push(declaration);
  return [...groups.values()].sort((a, b) =>
    a.reference.name.localeCompare(b.reference.name),
  );
}
