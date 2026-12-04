import tinify from "tinify";

import { CliError } from "./errors";

/** Checks the key with Tinify before any upload. The request does not count as a compression. */
export async function validateKey(): Promise<void> {
  try {
    await tinify.validate();
  } catch (err) {
    if (err instanceof tinify.AccountError) {
      throw new CliError(`API key rejected by Tinify: ${err.message}`, 1, "key-rejected");
    }
    throw new CliError(
      `could not validate the API key: ${(err as Error).message}`,
      1,
      "key-check-failed",
    );
  }
}
