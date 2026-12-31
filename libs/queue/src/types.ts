import type { ZodType } from "zod";

export interface JobQueueOptions {
  redisUrl: string;
  onError: (err: unknown, context: string) => void;
}

export interface JobContract<TData extends ZodType = ZodType> {
  queue: string;
  data: TData;
}

export interface JobWorkerOptions extends JobQueueOptions {
  concurrency?: number;
}
