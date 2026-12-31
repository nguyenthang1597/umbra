import { describe, expect, test } from 'bun:test';

import { apiUrl, resolveApiOrigin } from './api';

describe('API host resolution', () => {
  test('uses configured origin and trims trailing slashes', () => {
    expect(
      resolveApiOrigin({
        configuredOrigin: 'https://api.umbra.example.com///',
        isDev: false,
      }),
    ).toBe('https://api.umbra.example.com');
    expect(
      apiUrl('/v1/projects', {
        configuredOrigin: 'http://localhost:4000/',
        isDev: true,
      }),
    ).toBe('http://localhost:4000/v1/projects');
  });

  test('defaults to port 3000 on current browser hostname in development', () => {
    expect(
      resolveApiOrigin({
        configuredOrigin: '',
        isDev: true,
        location: { hostname: 'localhost', protocol: 'http:' },
      }),
    ).toBe('http://localhost:3000');

    expect(
      resolveApiOrigin({
        configuredOrigin: '',
        isDev: true,
        location: { hostname: '127.0.0.1', protocol: 'http:' },
      }),
    ).toBe('http://127.0.0.1:3000');
  });

  test('uses same-origin relative paths in production when unconfigured', () => {
    expect(
      resolveApiOrigin({
        configuredOrigin: '',
        isDev: false,
        location: { hostname: 'ci.example.com', protocol: 'https:' },
      }),
    ).toBe('');
    expect(
      apiUrl('v1/auth/get-session', {
        configuredOrigin: '',
        isDev: false,
      }),
    ).toBe('/v1/auth/get-session');
  });
});
