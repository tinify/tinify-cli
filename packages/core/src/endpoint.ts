import tinify from "tinify";

import { CliError } from "./errors";

/**
 * Points the tinify client at another API, from TINIFY_API_ENDPOINT. The e2e tests use
 * it to talk to a fake Tinify API; it isn't documented for users. The client only speaks
 * HTTPS, so anything else is refused here rather than failing later with a TypeError.
 *
 * `API_ENDPOINT` is internal to tinify-nodejs and missing from its types.
 */
export function setApiEndpoint(
  value: string | undefined,
  client: { API_ENDPOINT: string } = tinify.Client as unknown as { API_ENDPOINT: string },
): void {
  if (!value) return;
  checkApiEndpoint(value);
  client.API_ENDPOINT = value;
}

/** Throws unless `value` is an https:// URL: the key is never sent without TLS. */
export function checkApiEndpoint(value: string): void {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {}
  if (url?.protocol !== "https:") {
    throw new CliError(`TINIFY_API_ENDPOINT must be an https:// URL, got: ${value}`);
  }
}
