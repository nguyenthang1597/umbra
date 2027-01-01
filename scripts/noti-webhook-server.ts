// oxlint-disable no-console
import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_PORT = 4100;
const RECONNECT_DELAY_MS = 3000;
const MAX_HISTORY = 50;

const SKIP_FORWARD_HEADERS = new Set([
  "body",
  "connection",
  "content-length",
  "host",
  "query",
  "timestamp",
  "transfer-encoding",
]);

interface ReceivedDelivery {
  body: unknown;
  deliveryId: string | null;
  event: string | null;
  receivedAt: string;
  signatureStatus: "missing" | "unchecked" | "valid" | "invalid";
  source: "direct" | "smee";
}

const verifyHmac = (
  secret: string,
  rawBody: string,
  header: string | null,
): "missing" | "valid" | "invalid" => {
  if (!header) {
    return "missing";
  }
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
  );
  const actual = Buffer.from(header);
  if (actual.length !== expected.length) {
    return "invalid";
  }
  return timingSafeEqual(actual, expected) ? "valid" : "invalid";
};

const parseSmeePayload = (
  rawData: string,
): { body: string; headers: Record<string, string> } | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (!("body" in record)) {
    return null;
  }
  const body =
    typeof record.body === "string"
      ? record.body
      : JSON.stringify(record.body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-umbra-forwarded-via": "smee",
  };
  for (const [key, value] of Object.entries(record)) {
    const lower = key.toLowerCase();
    if (SKIP_FORWARD_HEADERS.has(lower)) {
      continue;
    }
    if (typeof value === "string") {
      headers[lower] = value;
    }
  }
  return { body, headers };
};

const mintSmeeChannel = async (): Promise<string> => {
  const response = await fetch("https://smee.io/new", { redirect: "manual" });
  const location = response.headers.get("location");
  if (!location) {
    throw new Error(`smee.io/new did not return a Location header (HTTP ${response.status})`);
  }
  return location;
};

const consumeSmeeStream = async (
  stream: ReadableStream<Uint8Array>,
  targetUrl: string,
): Promise<void> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");

      let eventType = "message";
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (
        (eventType === "message" || eventType === "webhook") &&
        dataLines.length > 0
      ) {
        const forwarded = parseSmeePayload(dataLines.join("\n"));
        if (!forwarded) {
          continue;
        }
        try {
          const res = await fetch(targetUrl, {
            body: forwarded.body,
            headers: forwarded.headers,
            method: "POST",
          });
          if (!res.ok) {
            console.error(`[smee] local receiver returned HTTP ${res.status}`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[smee] failed forwarding to ${targetUrl}: ${msg}`);
        }
      }
    }
  }
};

const runSmeeForwarder = async (
  smeeUrl: string,
  targetUrl: string,
  signal: AbortSignal,
): Promise<void> => {
  for (;;) {
    if (signal.aborted) {
      return;
    }
    try {
      const response = await fetch(smeeUrl, {
        headers: {
          accept: "text/event-stream",
          "user-agent": "umbra-noti-test-server",
        },
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`smee.io returned HTTP ${response.status}`);
      }
      console.log(`[smee] connected -> forwarding ${smeeUrl} to ${targetUrl}`);
      await consumeSmeeStream(response.body, targetUrl);
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[smee] stream error: ${msg}`);
    }
    console.log(`[smee] reconnecting in ${RECONNECT_DELAY_MS}ms...`);
    await Bun.sleep(RECONNECT_DELAY_MS);
  }
};

const main = async (): Promise<void> => {
  const port = Number(process.env.NOTI_TEST_PORT ?? DEFAULT_PORT);
  const secret = process.env.NOTI_TEST_SECRET?.trim() || undefined;
  const cliArg = process.argv[2]?.trim();
  const disableSmee = cliArg === "--no-smee";

  const history: ReceivedDelivery[] = [];

  const server = Bun.serve({
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/healthz") {
        return new Response("ok");
      }
      if (request.method === "GET" && url.pathname === "/") {
        return Response.json({
          count: history.length,
          deliveries: history,
        });
      }
      if (request.method === "POST") {
        const rawBody = await request.text();
        let parsedBody: unknown = rawBody;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          // Keep raw string if non-JSON.
        }
        const event = request.headers.get("x-umbra-event");
        const deliveryId = request.headers.get("x-umbra-delivery");
        const sigHeader = request.headers.get("x-umbra-signature-256");
        const source =
          request.headers.get("x-umbra-forwarded-via") === "smee"
            ? "smee"
            : "direct";
        const signatureStatus = secret
          ? verifyHmac(secret, rawBody, sigHeader)
          : "unchecked";

        const record: ReceivedDelivery = {
          body: parsedBody,
          deliveryId,
          event,
          receivedAt: new Date().toISOString(),
          signatureStatus,
          source,
        };
        history.unshift(record);
        if (history.length > MAX_HISTORY) {
          history.pop();
        }

        console.log("\n==================================================");
        console.log(
          `[${record.receivedAt}] ${event ?? "unknown"} (${source}) delivery=${deliveryId ?? "-"} sig=${signatureStatus}`,
        );
        console.log(JSON.stringify(parsedBody, null, 2));
        console.log("==================================================\n");

        return Response.json({ ok: true, signatureStatus });
      }
      return new Response("Not Found", { status: 404 });
    },
    port,
  });

  const targetUrl = `http://localhost:${server.port}/webhook`;
  console.log(`Notification test receiver listening on ${targetUrl}`);
  console.log(`Inspect recent deliveries at http://localhost:${server.port}/`);
  if (secret) {
    console.log("HMAC verification enabled via NOTI_TEST_SECRET");
  }

  const controller = new AbortController();
  const stop = (): void => {
    console.log("Stopping notification test server...");
    controller.abort();
    server.stop().catch(() => null);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  if (disableSmee) {
    console.log("Smee forwarding disabled (--no-smee).");
    return;
  }

  let smeeUrl =
    (cliArg && cliArg.startsWith("http") ? cliArg : undefined) ??
    process.env.NOTI_SMEE_URL?.trim();
  if (!smeeUrl) {
    smeeUrl = await mintSmeeChannel();
    console.log(`\nMinted public Smee channel URL (paste into Umbra /notifications):`);
    console.log(`  ${smeeUrl}\n`);
  }

  await runSmeeForwarder(smeeUrl, targetUrl, controller.signal);
};

await main();
