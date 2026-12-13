// Runs before JASSUB's worker modules (imported first by jassub-local-worker.ts),
// so util.js captures this fetch. Offline, Firefox fails every fetch made from a
// worker (even blob: URLs), so the page posts the wasm bytes and this answers
// the worker's request for them; anything else still goes to the network.
const realFetch = globalThis.fetch;
let deliver!: (files: Record<string, ArrayBuffer> | null) => void;
const files = new Promise<Record<string, ArrayBuffer> | null>((r) => (deliver = r));
const abs = (u: string) => new URL(u, self.location.href).href;

self.addEventListener("message", (e: MessageEvent) => {
  if (!e.data || typeof e.data !== "object" || !("hokagoFiles" in e.data)) return;
  e.stopImmediatePropagation(); // not one of JASSUB's own messages
  const got = e.data.hokagoFiles as Record<string, ArrayBuffer> | null;
  deliver(got && Object.fromEntries(Object.entries(got).map(([k, v]) => [abs(k), v])));
});

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = abs(input instanceof Request ? input.url : String(input));
  const bytes = (await files)?.[url];
  return bytes ? new Response(bytes, { headers: { "Content-Type": "application/wasm" } }) : realFetch(input, init);
};
