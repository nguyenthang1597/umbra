import { config } from "@config";
import { createObjectStore } from "@libs/storage";

import { UnavailableError } from "../libs/errors";

export const objectStore = config.storage
  ? createObjectStore(config.storage)
  : undefined;

export const requireObjectStore = () => {
  if (!objectStore) {
    throw new UnavailableError("Object storage is not configured");
  }
  return objectStore;
};
