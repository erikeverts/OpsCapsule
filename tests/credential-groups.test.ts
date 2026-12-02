import { expect, it } from "vitest";
import type {
  CredentialReference,
  WorkspaceCredentialDeclaration,
} from "../src/shared/credentials.js";
import { groupCredentialUsages } from "../src/renderer/src/credential-groups.js";

const login: CredentialReference = {
  id: "shared-login",
  name: "Team login",
  kind: "provider-oauth",
  scope: "user",
  sourceProfile: "copilot",
};
function usage(
  reference: CredentialReference,
  workspaceId: string,
  assignments: string[] = [],
): WorkspaceCredentialDeclaration {
  return {
    reference,
    workspaceId,
    workspaceName: workspaceId,
    revision: "saved",
    assignments,
  };
}

it("shows a definition and three workspace copies once and keeps each assignment", () => {
  const declarations = [
    usage(login, "one", ["workspace inference"]),
    usage({ ...login, name: "Local name" }, "two", ["Staging", "Production"]),
    usage(login, "three"),
  ];
  const [group, ...rest] = groupCredentialUsages([login], declarations);
  expect(rest).toEqual([]);
  expect(group).toMatchObject({
    reference: login,
    definitions: [login],
    declarations,
  });
  expect(groupCredentialUsages([], declarations)).toHaveLength(1);
});

it("distinguishes separately stored logins and groups references to the same AWS profile", () => {
  const aws: CredentialReference = {
    ...login,
    kind: "aws-profile",
    sourceProfile: "team",
  };
  const groups = groupCredentialUsages(
    [aws, login],
    [
      usage({ ...login, id: "another-login" }, "one"),
      usage({ ...aws, id: "local-profile" }, "two"),
      usage({ ...aws, sourceProfile: "production" }, "three"),
    ],
  );
  expect(groups).toHaveLength(4);
  expect(
    groups
      .find((group) => group.reference === aws)
      ?.declarations.map((d) => d.workspaceId),
  ).toEqual(["two"]);
});
