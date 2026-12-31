import { Elysia } from "elysia";

export const CLIENT_IP_HEADER = "x-client-ip";

// Only a reverse proxy on this machine may say who it is forwarding for.
const TRUSTED_PROXIES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export const clientIp = () =>
  new Elysia({ name: "client-ip" }).onRequest(({ request, server }) => {
    // Never keep a value sent by the client.
    request.headers.delete(CLIENT_IP_HEADER);

    const peer = server?.requestIP(request)?.address;
    if (!peer) {
      return;
    }

    // The proxy appends to this header, so earlier entries can be forged.
    const forwarded = TRUSTED_PROXIES.has(peer)
      ? request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
      : undefined;

    request.headers.set(CLIENT_IP_HEADER, forwarded || peer);
  });
