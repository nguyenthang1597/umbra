// oxlint-disable no-console
import { parseSmeeDataEvent } from "./lib/github-setup";

const RECONNECT_DELAY_MS = 3000;

const forwardWebhook = async (targetUrl: string, rawData: string) => {
  const webhook = parseSmeeDataEvent(rawData);
  if (!webhook) {
    return;
  }

  try {
    const response = await fetch(targetUrl, {
      body: webhook.body,
      headers: webhook.headers,
      method: "POST",
    });
    const text = await response.text();
    console.log(
      `[smee] ${webhook.eventName} (${webhook.deliveryId}) -> ${response.status} ${text.slice(0, 160)}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[smee] failed forwarding ${webhook.eventName} (${webhook.deliveryId}) to ${targetUrl}: ${message}`,
    );
  }
};

const consumeSseStream = async (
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
        await forwardWebhook(targetUrl, dataLines.join("\n"));
      }
    }
  }
};

const main = async (): Promise<void> => {
  const proxyUrl = process.env.GITHUB_WEBHOOK_PROXY_URL?.trim();
  if (!proxyUrl) {
    console.error(
      "GITHUB_WEBHOOK_PROXY_URL is not set. Run `bun run github:setup` first or set it in .env.",
    );
    process.exit(1);
  }

  const serverBase = (
    process.env.BETTER_AUTH_URL ?? "http://localhost:3000"
  ).replace(/\/+$/, "");
  const targetUrl = `${serverBase}/webhooks/github`;

  console.log(`Forwarding ${proxyUrl} -> ${targetUrl}`);

  const controller = new AbortController();
  const stop = (): void => {
    console.log("Stopping webhook forwarder...");
    controller.abort();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  for (;;) {
    try {
      const response = await fetch(proxyUrl, {
        headers: {
          accept: "text/event-stream",
          "user-agent": "umbra-local-webhooks",
        },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`smee.io returned HTTP ${response.status}`);
      }
      console.log("[smee] connected, waiting for GitHub webhooks...");
      await consumeSseStream(response.body, targetUrl);
    } catch (error) {
      if (controller.signal.aborted) {
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[smee] stream error: ${message}`);
    }
    console.log(`[smee] reconnecting in ${RECONNECT_DELAY_MS}ms...`);
    await Bun.sleep(RECONNECT_DELAY_MS);
  }
};

await main();
