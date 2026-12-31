import { describe, expect, test } from 'bun:test';

import {
  hasOrgPermission,
  isPlatformAdminRole,
  parseOrgRoles,
} from './permissions';

describe('organization and platform permissions', () => {
  test('parses single and comma-separated organization roles', () => {
    expect(parseOrgRoles('owner')).toEqual(['owner']);
    expect(parseOrgRoles('admin, member')).toEqual(['admin', 'member']);
    expect(parseOrgRoles('unknown')).toEqual([]);
    expect(parseOrgRoles(null)).toEqual([]);
  });

  test('enforces member permissions accurately', () => {
    expect(hasOrgPermission('member', { project: ['read'] })).toBe(true);
    expect(hasOrgPermission('member', { pipeline: ['trigger'] })).toBe(true);
    expect(hasOrgPermission('member', { pipeline: ['cancel'] })).toBe(true);
    expect(hasOrgPermission('member', { secret: ['read-meta'] })).toBe(true);
    expect(hasOrgPermission('member', { runner: ['read'] })).toBe(true);

    expect(hasOrgPermission('member', { organization: ['update'] })).toBe(false);
    expect(hasOrgPermission('member', { project: ['create'] })).toBe(false);
    expect(hasOrgPermission('member', { project: ['update'] })).toBe(false);
    expect(hasOrgPermission('member', { project: ['delete'] })).toBe(false);
    expect(hasOrgPermission('member', { secret: ['create'] })).toBe(false);
    expect(hasOrgPermission('member', { secret: ['rotate'] })).toBe(false);
    expect(hasOrgPermission('member', { secret: ['delete'] })).toBe(false);
    expect(hasOrgPermission('member', { runner: ['register'] })).toBe(false);
    expect(hasOrgPermission('member', { runner: ['revoke'] })).toBe(false);
    expect(hasOrgPermission('member', { invitation: ['create'] })).toBe(false);
    expect(hasOrgPermission('member', { member: ['update'] })).toBe(false);
  });

  test('enforces admin vs owner boundaries', () => {
    expect(hasOrgPermission('admin', { organization: ['update'] })).toBe(true);
    expect(hasOrgPermission('admin', { project: ['create'] })).toBe(true);
    expect(hasOrgPermission('admin', { project: ['update'] })).toBe(true);
    expect(hasOrgPermission('admin', { secret: ['create'] })).toBe(true);
    expect(hasOrgPermission('admin', { secret: ['rotate'] })).toBe(true);
    expect(hasOrgPermission('admin', { runner: ['register'] })).toBe(true);
    expect(hasOrgPermission('admin', { runner: ['revoke'] })).toBe(true);
    expect(hasOrgPermission('admin', { invitation: ['create'] })).toBe(true);
    expect(hasOrgPermission('admin', { member: ['delete'] })).toBe(true);

    expect(hasOrgPermission('admin', { project: ['delete'] })).toBe(false);
    expect(hasOrgPermission('admin', { secret: ['delete'] })).toBe(false);

    expect(hasOrgPermission('owner', { project: ['delete'] })).toBe(true);
    expect(hasOrgPermission('owner', { secret: ['delete'] })).toBe(true);
  });

  test('detects platform admin from single or comma-separated roles', () => {
    expect(isPlatformAdminRole('admin')).toBe(true);
    expect(isPlatformAdminRole('user,admin')).toBe(true);
    expect(isPlatformAdminRole('user')).toBe(false);
    expect(isPlatformAdminRole(null)).toBe(false);
  });
});
