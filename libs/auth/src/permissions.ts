import { createAccessControl } from "better-auth/plugins/access";
import {
  adminAc,
  defaultStatements,
  memberAc,
  ownerAc,
} from "better-auth/plugins/organization/access";

export const statements = {
  ...defaultStatements,
  audit: ["read"],
  notification: ["read", "manage"],
  pipeline: ["trigger", "cancel", "read"],
  project: ["create", "read", "update", "delete"],
  runner: ["register", "revoke", "read"],
  secret: ["create", "read-meta", "rotate", "delete"],
} as const;

export const ac = createAccessControl(statements);

export const roles = {
  admin: ac.newRole({
    ...adminAc.statements,
    audit: ["read"],
    notification: ["read", "manage"],
    pipeline: ["trigger", "cancel", "read"],
    project: ["create", "read", "update"],
    runner: ["register", "revoke", "read"],
    secret: ["create", "read-meta", "rotate"],
  }),
  member: ac.newRole({
    ...memberAc.statements,
    notification: ["read"],
    pipeline: ["trigger", "cancel", "read"],
    project: ["read"],
    runner: ["read"],
    secret: ["read-meta"],
  }),
  owner: ac.newRole({
    ...ownerAc.statements,
    audit: ["read"],
    notification: ["read", "manage"],
    pipeline: ["trigger", "cancel", "read"],
    project: ["create", "read", "update", "delete"],
    runner: ["register", "revoke", "read"],
    secret: ["create", "read-meta", "rotate", "delete"],
  }),
};
