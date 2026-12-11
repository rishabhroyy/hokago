/**
 * hokago API shapes as they arrive over HTTP (dates are ISO strings), taken
 * from the generated contract — not the zod output types, which carry Dates.
 */
import type { paths } from "@hokago/contract/client";

type JsonOf<T> = T extends { content: { "application/json": infer J } } ? J : never;

export type CatalogItemsWire = JsonOf<paths["/catalog/items"]["get"]["responses"][200]>;
export type CatalogItem = CatalogItemsWire["items"][number];
export type CatalogItemDetail = JsonOf<paths["/catalog/items/{id}"]["get"]["responses"][200]>;
export type CatalogMediaSource = CatalogItemDetail["sources"][number];
export type CatalogStream = CatalogMediaSource["streams"][number];
export type CatalogArtwork = CatalogItem["artwork"][number];
export type CatalogUserData = NonNullable<CatalogItem["userData"]>;
export type LibrarySummary = JsonOf<paths["/libraries"]["get"]["responses"][200]>[number];
