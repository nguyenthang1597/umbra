import { Elysia } from "elysia";

interface MetaDataOptions {
  requestIdHeader: string;
}

const DEFAULT_OPTIONS: MetaDataOptions = {
  requestIdHeader: "x-request-id",
};

export const metadata = (options: MetaDataOptions = DEFAULT_OPTIONS) =>
  new Elysia({ name: "request-metadata", seed: options })
    .derive(({ request }) => ({
      requestId:
        request.headers.get(options.requestIdHeader) ?? Bun.randomUUIDv7(),
    }))
    .onAfterHandle(({ requestId, set }) => {
      set.headers[options.requestIdHeader] = requestId;
    });
