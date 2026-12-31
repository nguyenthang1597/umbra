import { defaultRoles } from "better-auth/plugins/organization/access";
import { describe, expect, test } from "bun:test";

import { roles, statements } from "./permissions";

type Resource = keyof typeof statements;
type RoleName = keyof typeof roles;

const CI_RESOURCES = ["pipeline", "project", "runner", "secret"] as const;

const EXPECTED: Record<RoleName, string[]> = {
  admin: [
    "pipeline:cancel",
    "pipeline:read",
    "pipeline:trigger",
    "project:create",
    "project:read",
    "project:update",
    "runner:read",
    "runner:register",
    "runner:revoke",
    "secret:create",
    "secret:read-meta",
    "secret:rotate",
  ],
  member: [
    "pipeline:cancel",
    "pipeline:read",
    "pipeline:trigger",
    "project:read",
    "runner:read",
    "secret:read-meta",
  ],
  owner: CI_RESOURCES.flatMap((resource) =>
    statements[resource].map((action) => `${resource}:${action}`),
  ).toSorted(),
};

const allows = (role: RoleName, resource: Resource, action: string) =>
  roles[role].authorize({ [resource]: [action] }).success;

describe.each(Object.keys(EXPECTED) as RoleName[])("%s", (role) => {
  test("has exactly the expected CI permissions", () => {
    const granted = CI_RESOURCES.flatMap((resource) =>
      statements[resource]
        .filter((action) => allows(role, resource, action))
        .map((action) => `${resource}:${action}`),
    ).toSorted();

    expect(granted).toEqual(EXPECTED[role]);
  });

  test("keeps Better Auth's default organization permissions", () => {
    for (const [resource, actions] of Object.entries(
      defaultRoles[role].statements,
    )) {
      expect(roles[role].statements).toHaveProperty(resource, actions);
    }
  });
});
