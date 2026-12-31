import type Redis from "ioredis";

import type { ObjectStore } from "./s3";

export const LOG_STREAM_MAXLEN = 10_000;
export const LIVE_LOG_TTL_SECONDS = 60 * 60 * 24;
export const DONE_LOG_TTL_SECONDS = 60 * 60;
export const MAX_LOG_CHUNK_BYTES = 64 * 1024;

export interface AttemptRef {
  organizationId: string;
  projectId: string;
  jobId: string;
  attempt: number;
}

export interface LogChunkRecord {
  seq: number;
  step: string;
  ts: number;
  data: string;
}

export type StreamEvent =
  | { id: string; done: true; status: string }
  | { id: string; done: false; record: LogChunkRecord };

export const logStreamKey = (jobId: string, attempt: number) =>
  `ci:logs:${jobId}:${attempt}`;

const logSeqsKey = (jobId: string, attempt: number) =>
  `ci:logs:${jobId}:${attempt}:seqs`;

const logBytesKey = (jobId: string, attempt: number) =>
  `ci:logs:${jobId}:${attempt}:bytes`;

export const logChunkPrefix = ({
  organizationId,
  projectId,
  jobId,
  attempt,
}: AttemptRef) =>
  `${organizationId}/${projectId}/logs/${jobId}/${attempt}/chunks/`;

export const logChunkObjectKey = (ref: AttemptRef, seq: number) =>
  `${logChunkPrefix(ref)}${String(seq).padStart(12, "0")}.jsonl`;

export const logArchiveObjectKey = ({
  organizationId,
  projectId,
  jobId,
  attempt,
}: AttemptRef) =>
  `${organizationId}/${projectId}/logs/${jobId}/${attempt}/archive.jsonl`;

// Atomic deduplication + quota check + capped XADD in one Redis round-trip.
const APPEND_LOG_LUA = `
local streamKey = KEYS[1]
local seqsKey = KEYS[2]
local bytesKey = KEYS[3]

local seq = ARGV[1]
local chunkBytes = tonumber(ARGV[2])
local maxBytes = tonumber(ARGV[3])
local maxLen = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])
local step = ARGV[6]
local ts = ARGV[7]
local data = ARGV[8]

local current = tonumber(redis.call("GET", bytesKey) or "0")
if redis.call("SISMEMBER", seqsKey, seq) == 1 then
  return {1, current, 0}
end
if current + chunkBytes > maxBytes then
  return {0, current, 1}
end

redis.call("SADD", seqsKey, seq)
local updated = redis.call("INCRBY", bytesKey, chunkBytes)
redis.call("XADD", streamKey, "MAXLEN", "~", maxLen, "*", "seq", seq, "step", step, "ts", ts, "data", data)
redis.call("EXPIRE", streamKey, ttl)
redis.call("EXPIRE", seqsKey, ttl)
redis.call("EXPIRE", bytesKey, ttl)
return {0, updated, 0}
`;

export interface AppendLogInput extends AttemptRef {
  seq: number;
  data: Uint8Array;
  stepName: string;
  timestampMs: number;
  maxLogBytes: number;
}

export interface AppendLogOutcome {
  acceptedBytes: number;
  duplicate: boolean;
  truncated: boolean;
}

const decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Ingests one idempotent log chunk into object storage and the live Redis
 * Stream, enforcing the organization's per-attempt log byte limit.
 */
export const appendLogChunk = async (
  redis: Redis,
  store: ObjectStore,
  input: AppendLogInput,
): Promise<AppendLogOutcome> => {
  const chunkBytes = input.data.byteLength;
  const seqStr = String(input.seq);
  const streamKey = logStreamKey(input.jobId, input.attempt);
  const seqsKey = logSeqsKey(input.jobId, input.attempt);
  const bytesKey = logBytesKey(input.jobId, input.attempt);

  const [seen, usedRaw] = await Promise.all([
    redis.sismember(seqsKey, seqStr),
    redis.get(bytesKey),
  ]);
  const used = Number(usedRaw ?? 0);
  if (seen === 1) {
    return { acceptedBytes: used, duplicate: true, truncated: false };
  }
  if (used + chunkBytes > input.maxLogBytes) {
    return { acceptedBytes: used, duplicate: false, truncated: true };
  }

  const text = decoder.decode(input.data);
  const record: LogChunkRecord = {
    data: text,
    seq: input.seq,
    step: input.stepName,
    ts: input.timestampMs || Date.now(),
  };
  const chunkKey = logChunkObjectKey(input, input.seq);
  await store.putObject(
    chunkKey,
    `${JSON.stringify(record)}\n`,
    "application/x-ndjson",
  );

  const result = (await redis.eval(
    APPEND_LOG_LUA,
    3,
    streamKey,
    seqsKey,
    bytesKey,
    seqStr,
    String(chunkBytes),
    String(input.maxLogBytes),
    String(LOG_STREAM_MAXLEN),
    String(LIVE_LOG_TTL_SECONDS),
    record.step,
    String(record.ts),
    record.data,
  )) as [number, number, number];

  const [isDup, acceptedBytes, isTruncated] = result;
  if (isTruncated === 1) {
    await store.deleteObject(chunkKey).catch(() => null);
    return { acceptedBytes, duplicate: false, truncated: true };
  }
  return {
    acceptedBytes,
    duplicate: isDup === 1,
    truncated: false,
  };
};

/** Emits a completion sentinel on the live Redis Stream so SSE listeners close cleanly. */
export const markLogStreamDone = async (
  redis: Redis,
  input: { jobId: string; attempt: number; status: string },
) => {
  const streamKey = logStreamKey(input.jobId, input.attempt);
  const seqsKey = logSeqsKey(input.jobId, input.attempt);
  const bytesKey = logBytesKey(input.jobId, input.attempt);
  await redis
    .multi()
    .xadd(
      streamKey,
      "MAXLEN",
      "~",
      String(LOG_STREAM_MAXLEN),
      "*",
      "done",
      "1",
      "status",
      input.status,
    )
    .expire(streamKey, DONE_LOG_TTL_SECONDS)
    .expire(seqsKey, DONE_LOG_TTL_SECONDS)
    .expire(bytesKey, DONE_LOG_TTL_SECONDS)
    .exec();
};

/** Compacts all chunk objects for an attempt into one immutable archive object. */
export const archiveAttemptLogs = async (
  store: ObjectStore,
  ref: AttemptRef,
): Promise<string> => {
  await store.ensureBucket();
  const chunkKeys = await store.listKeys(logChunkPrefix(ref));
  const parts: string[] = [];
  for (const key of chunkKeys) {
    const content = await store.getObjectText(key);
    if (content) {
      parts.push(content);
    }
  }
  const archiveKey = logArchiveObjectKey(ref);
  await store.putObject(archiveKey, parts.join(""), "application/x-ndjson");

  await Promise.all(
    chunkKeys.map((key) => store.deleteObject(key).catch(() => null)),
  );
  return archiveKey;
};

/** Reads all archived log chunk records from an immutable archive object. */
export const readArchivedLogs = async (
  store: ObjectStore,
  logUri: string,
): Promise<LogChunkRecord[]> => {
  const content = await store.getObjectText(logUri);
  if (!content) {
    return [];
  }
  const records: LogChunkRecord[] = [];
  for (const line of content.split("\n")) {
    if (!line) {
      continue;
    }
    records.push(JSON.parse(line) as LogChunkRecord);
  }
  return records;
};

/** Parses one Redis Stream entry returned by XREAD / XRANGE. */
export const parseStreamEntry = (
  id: string,
  fields: string[],
): StreamEvent => {
  const map = new Map<string, string>();
  for (let idx = 0; idx + 1 < fields.length; idx += 2) {
    map.set(fields[idx]!, fields[idx + 1]!);
  }
  if (map.get("done") === "1") {
    return { done: true, id, status: map.get("status") ?? "FINISHED" };
  }
  return {
    done: false,
    id,
    record: {
      data: map.get("data") ?? "",
      seq: Number(map.get("seq") ?? 0),
      step: map.get("step") ?? "",
      ts: Number(map.get("ts") ?? 0),
    },
  };
};
