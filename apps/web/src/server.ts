import handler, { createServerEntry } from '@tanstack/react-start/server-entry';

const PROXY_PREFIXES = ['/v1/', '/metrics'];

const shouldProxy = (pathname: string): boolean =>
  pathname === '/v1' ||
  pathname === '/metrics' ||
  PROXY_PREFIXES.some((prefix) => pathname.startsWith(prefix));

const getUpstreamOrigin = (): string => {
  const configured =
    process.env.API_ORIGIN ??
    process.env.VITE_API_ORIGIN ??
    process.env.VITE_API_URL ??
    'http://localhost:3000';
  return configured.trim().replace(/\/+$/, '');
};

const proxyToApi = async (request: Request): Promise<Response> => {
  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(
    `${incomingUrl.pathname}${incomingUrl.search}`,
    `${getUpstreamOrigin()}/`,
  );

  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('connection');
  headers.set('x-forwarded-host', incomingUrl.host);
  headers.set('x-forwarded-proto', incomingUrl.protocol.replace(/:$/, ''));

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const upstreamResponse = await fetch(upstreamUrl, {
    body: hasBody ? request.body : undefined,
    headers,
    method: request.method,
    redirect: 'manual',
  });

  const responseHeaders = new Headers(upstreamResponse.headers);
  responseHeaders.delete('content-encoding');
  responseHeaders.delete('content-length');

  return new Response(upstreamResponse.body, {
    headers: responseHeaders,
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
  });
};

export default createServerEntry({
  fetch(request, options) {
    const { pathname } = new URL(request.url);
    if (shouldProxy(pathname)) {
      return proxyToApi(request);
    }
    return handler.fetch(request, options);
  },
});
