/**
 * Jellyfin /Items query → hokago /catalog/items query. Pure: the library id
 * set is passed in (a ParentId may name a library view or an item).
 */
import { queryParam } from "./auth-header.js";
import { ITEM_KIND } from "./dto.js";
import { toUuid } from "./ids.js";

type Kind = "MOVIE" | "SERIES" | "SEASON" | "EPISODE";
type Sort = "name" | "dateAdded" | "premiered" | "year" | "rating" | "runtime" | "episode";

export interface CatalogQuery {
  libraryId?: string;
  parentId?: string;
  recursive?: "true" | "false";
  kinds?: string;
  ids?: string;
  search?: string;
  genre?: string;
  filter?: "resumable" | "played" | "unplayed";
  sort: Sort;
  order: "asc" | "desc";
  offset: number;
  limit: number;
  sources?: "true" | "false";
}

export interface MappedItemsQuery {
  /** The request can't match anything we have (e.g. only MusicAlbum asked). */
  empty: boolean;
  query: CatalogQuery;
}

const ALL: Kind[] = ["MOVIE", "SERIES", "SEASON", "EPISODE"];

const SORTS: Record<string, Sort> = {
  sortname: "name",
  name: "name",
  datecreated: "dateAdded",
  premieredate: "premiered",
  productionyear: "year",
  communityrating: "rating",
  criticrating: "rating",
  runtime: "runtime",
  indexnumber: "episode",
  parentindexnumber: "episode",
  airedepisodeorder: "episode",
};

function list(v: string | undefined, sep = /[,|]/): string[] {
  return v ? v.split(sep).map((s) => s.trim()).filter(Boolean) : [];
}

function bool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  return v.toLowerCase() === "true";
}

export function parseKinds(include: string | undefined, exclude?: string | undefined): { kinds: Kind[]; empty: boolean } {
  const inc = list(include);
  const exc = new Set(list(exclude).map((t) => ITEM_KIND[t.toLowerCase()]).filter(Boolean));
  let kinds: Kind[];
  if (inc.length > 0) {
    kinds = inc.map((t) => ITEM_KIND[t.toLowerCase()]).filter((k): k is Kind => k !== undefined);
    if (kinds.length === 0) return { kinds: [], empty: true };
  } else {
    kinds = exc.size > 0 ? [...ALL] : [];
  }
  kinds = kinds.filter((k) => !exc.has(k));
  if (inc.length > 0 || exc.size > 0) {
    if (kinds.length === 0) return { kinds: [], empty: true };
  }
  return { kinds, empty: false };
}

export function mapItemsQuery(q: unknown, libraryIds: ReadonlySet<string>, maxPage: number): MappedItemsQuery {
  const p = (name: string) => queryParam(q, name);
  const { kinds, empty } = parseKinds(p("IncludeItemTypes"), p("ExcludeItemTypes"));

  const parent = toUuid(p("ParentId"));
  const recursive = bool(p("Recursive")) ?? false;
  const ids = list(p("Ids")).map(toUuid).filter((x): x is string => x !== null);
  if (p("Ids") && ids.length === 0) return { empty: true, query: base(maxPage) };

  const filters = new Set(list(p("Filters")).map((f) => f.toLowerCase()));
  const isPlayed = bool(p("IsPlayed"));
  let filter: CatalogQuery["filter"];
  if (filters.has("isresumable")) filter = "resumable";
  else if (filters.has("isplayed") || isPlayed === true) filter = "played";
  else if (filters.has("isunplayed") || isPlayed === false) filter = "unplayed";
  // Favorites/likes don't exist in hokago — nothing is a favorite.
  if (filters.has("isfavorite") || filters.has("isfavoriteorlikes") || bool(p("IsFavorite")) === true) {
    return { empty: true, query: base(maxPage) };
  }

  let sort: Sort = "name";
  for (const s of list(p("SortBy"), /,/)) {
    const mapped = SORTS[s.toLowerCase()];
    if (mapped) {
      sort = mapped;
      break;
    }
  }
  const order = (p("SortOrder") ?? "").toLowerCase().startsWith("desc") ? "desc" : "asc";

  const start = Math.max(0, Number(p("StartIndex") ?? 0) || 0);
  const askedLimit = Number(p("Limit"));
  const limit = Number.isFinite(askedLimit) && askedLimit > 0 ? Math.min(askedLimit, maxPage) : maxPage;

  const fields = list(p("Fields")).map((f) => f.toLowerCase());
  const sources = fields.includes("mediasources") || fields.includes("mediastreams");

  const query: CatalogQuery = {
    ...(parent && libraryIds.has(parent) ? { libraryId: parent } : parent ? { parentId: parent } : {}),
    recursive: recursive ? "true" : "false",
    ...(kinds.length ? { kinds: kinds.join(",") } : {}),
    ...(ids.length ? { ids: ids.join(",") } : {}),
    ...(p("SearchTerm") ? { search: p("SearchTerm")!.slice(0, 200) } : {}),
    ...(list(p("Genres"))[0] ? { genre: list(p("Genres"))[0] } : {}),
    ...(filter ? { filter } : {}),
    sort,
    order,
    offset: start,
    limit,
    ...(sources ? { sources: "true" as const } : {}),
  };
  return { empty, query };
}

function base(maxPage: number): CatalogQuery {
  return { sort: "name", order: "asc", offset: 0, limit: maxPage };
}
