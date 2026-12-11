import createClient from "openapi-fetch";
import type { paths } from "../generated/schema.js";

/** Wire types (dates as ISO strings) of every route, for clients that consume JSON rather than zod outputs. */
export type { paths };

export function createHokagoClient(
  baseUrl: string,
  options?: { fetch?: typeof globalThis.fetch },
) {
  return createClient<paths>({ baseUrl, ...options });
}
