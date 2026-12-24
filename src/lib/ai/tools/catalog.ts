/**
 * Client-safe catalog of every assistant tool. The server registry must match
 * this exactly (validated at module load in server-only `registry.ts`).
 */
export const TOOL_CATALOG = [
  {
    name: "search_articles",
    kind: "read",
    label: "Search articles",
    description: "Search the library by keywords, feed, category, tag, date, read state and bookmarks.",
  },
  {
    name: "read_article",
    kind: "read",
    label: "Read article",
    description: "Read an article's text, fetching full text on demand and paging long articles.",
  },
  {
    name: "fetch_url",
    kind: "read",
    label: "Fetch URL",
    description: "Fetch readable text and feed addresses from a web page. Unknown URLs need approval.",
  },
  {
    name: "list_feeds",
    kind: "read",
    label: "List feeds",
    description: "List subscribed feeds with IDs, categories and unread counts.",
  },
  {
    name: "list_categories",
    kind: "read",
    label: "List categories",
    description: "List feed categories with IDs, parents and feed counts.",
  },
  {
    name: "list_tags",
    kind: "read",
    label: "List tags",
    description: "List tags with IDs, colors and article counts.",
  },
  {
    name: "list_highlights",
    kind: "read",
    label: "List highlights",
    description: "List saved highlights and notes, paged and filterable.",
  },
  {
    name: "tag_articles",
    kind: "action",
    label: "Tag articles",
    description: "Add or remove one tag on up to 50 explicit article IDs.",
  },
  {
    name: "bookmark_articles",
    kind: "action",
    label: "Bookmark articles",
    description: "Bookmark or unbookmark up to 50 explicit article IDs.",
  },
  {
    name: "mark_articles_read",
    kind: "action",
    label: "Mark articles read",
    description: "Mark up to 50 explicit article IDs read or unread.",
  },
  {
    name: "subscribe_feed",
    kind: "action",
    label: "Subscribe to feed",
    description: "Subscribe to a feed URL, optionally under existing categories.",
  },
  {
    name: "create_alert_rule",
    kind: "action",
    label: "Create alert rule",
    description: "Create a notification-only keyword alert rule.",
  },
] as const;

export type ToolKind = (typeof TOOL_CATALOG)[number]["kind"];
export type ToolName = (typeof TOOL_CATALOG)[number]["name"];
export type ToolCatalogEntry = (typeof TOOL_CATALOG)[number];

export const ALL_TOOL_NAMES: readonly ToolName[] = TOOL_CATALOG.map(
  (tool) => tool.name
);

const TOOL_BY_NAME = new Map<string, ToolCatalogEntry>(
  TOOL_CATALOG.map((tool) => [tool.name, tool])
);

export function isCatalogToolName(name: string): name is ToolName {
  return TOOL_BY_NAME.has(name);
}

export function getCatalogTool(name: string): ToolCatalogEntry | null {
  return TOOL_BY_NAME.get(name) ?? null;
}
