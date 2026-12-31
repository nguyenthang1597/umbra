import { config } from "@config";
import { createGitHub } from "@libs/github";

import { UnavailableError } from "../libs/errors";

const client = config.github && createGitHub(config.github);

export const requireGitHub = () => {
  if (!client || !config.github) {
    throw new UnavailableError("The GitHub App is not configured");
  }
  return { client, config: config.github };
};
