import * as Y from "yjs";

export type ColType =
  | "title" | "text" | "number" | "select" | "multi_select"
  | "date" | "checkbox" | "url";

export interface SelectOption {
  id: string;
  label: string;
  color: string;
}

export interface Column {
  id: string;
  name: string;
  type: ColType;
  width?: number;
  hidden?: boolean;
  options: SelectOption[];
}

export type ViewType = "table" | "board" | "gallery" | "list";

export interface Filter {
  colId: string;
  op: "contains" | "is" | "is_not" | "is_empty" | "is_not_empty";
  value: string;
}

export interface Sort {
  colId: string;
  dir: "asc" | "desc";
}

export interface DatabaseView {
  id: string;
  name: string;
  type: ViewType;
  hiddenCols: string[];
  filters: Filter[];
  sorts: Sort[];
  groupBy?: string;
}

export interface Row {
  id: string;
  [colId: string]: any;
}

export interface DbState {
  id: string;
  title: string;
  columns: Array<{ name: string; type: ColType; slug: string; options?: Array<{ label: string; color: string }> }>;
  rows: Array<Record<string, any>>;
}

export const SELECT_COLORS = [
  "#6b7280", "#ef4444", "#f97316", "#eab308",
  "#22c55e", "#3b82f6", "#8b5cf6", "#ec4899",
];

export const DEFAULT_COL_WIDTH = 200;

export function nameToSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

export function getDb(ydoc: Y.Doc, dbId: string): Y.Map<any> {
  return ydoc.getMap(`db-${dbId}`);
}

export function getColumnsArr(db: Y.Map<any>): Y.Array<Y.Map<any>> {
  return db.get("columns") as Y.Array<Y.Map<any>>;
}

export function getRowsArr(db: Y.Map<any>): Y.Array<Y.Map<any>> {
  return db.get("rows") as Y.Array<Y.Map<any>>;
}

export function getViewsArr(db: Y.Map<any>): Y.Array<Y.Map<any>> {
  return db.get("views") as Y.Array<Y.Map<any>>;
}

export function safeJson<T>(s: unknown, fallback: T): T {
  try { return s ? JSON.parse(s as string) : fallback; } catch { return fallback; }
}

export function readColumns(db: Y.Map<any>): Column[] {
  const arr = getColumnsArr(db);
  if (!arr) return [];
  return arr.toArray().map((col) => {
    const optsArr = col.get("options") as Y.Array<Y.Map<any>> | undefined;
    const c: Column = {
      id: col.get("id") as string,
      name: col.get("name") as string,
      type: col.get("type") as ColType,
      options: optsArr
        ? optsArr.toArray().map((o) => ({
            id: o.get("id") as string,
            label: o.get("label") as string,
            color: o.get("color") as string,
          }))
        : [],
    };
    const w = col.get("width") as number | undefined;
    const h = col.get("hidden") as boolean | undefined;
    if (w !== undefined) c.width = w;
    if (h !== undefined) c.hidden = h;
    return c;
  });
}

export function readRows(db: Y.Map<any>): Row[] {
  const arr = getRowsArr(db);
  if (!arr) return [];
  return arr.toArray().map((row) => {
    const r: Row = { id: "" };
    row.forEach((v, k) => { r[k] = v; });
    return r;
  });
}

export function readViews(db: Y.Map<any>): DatabaseView[] {
  const arr = getViewsArr(db);
  if (!arr) return [];
  return arr.toArray().map((v) => {
    const view: DatabaseView = {
      id: v.get("id") as string,
      name: v.get("name") as string,
      type: v.get("type") as ViewType,
      hiddenCols: safeJson<string[]>(v.get("hiddenCols"), []),
      filters: safeJson<Filter[]>(v.get("filters"), []),
      sorts: safeJson<Sort[]>(v.get("sorts"), []),
    };
    const groupBy = v.get("groupBy") as string | undefined;
    if (groupBy !== undefined) view.groupBy = groupBy;
    return view;
  });
}

function resolveAgentColumn(columns: Column[], key: string): Column | null {
  const exactMatches = columns.filter((c) => c.name === key);
  if (exactMatches.length === 1) return exactMatches[0] ?? null;

  const slug = nameToSlug(key);
  const slugMatches = columns.filter((c) => nameToSlug(c.name) === slug);
  if (slugMatches.length > 1) {
    throw new Error(`Ambiguous inline database column key "${key}". Rename duplicate-slug columns before agent writes.`);
  }
  return slugMatches[0] ?? null;
}

function assertUniqueAgentColumnSlug(columns: Column[], name: string): void {
  const slug = nameToSlug(name);
  if (!slug) throw new Error("Inline database column names must contain at least one alphanumeric character.");
  const collision = columns.find((c) => nameToSlug(c.name) === slug);
  if (collision) {
    throw new Error(`Inline database column "${name}" collides with existing column "${collision.name}" for agent key "${slug}".`);
  }
}

export function initDatabase(ydoc: Y.Doc, dbId: string): void {
  const db = getDb(ydoc, dbId);
  if (db.get("columns")) return;

  const titleColId = "col-title";
  const statusColId = `col-${Math.random().toString(36).slice(2, 7)}`;
  const tagsColId = `col-${Math.random().toString(36).slice(2, 7)}`;
  const viewId = `view-${Math.random().toString(36).slice(2, 7)}`;

  ydoc.transact(() => {
    db.set("title", "Untitled database");
    db.set("activeViewId", viewId);

    const columnsArr = new Y.Array<Y.Map<any>>();

    const titleCol = new Y.Map<any>();
    titleCol.set("id", titleColId);
    titleCol.set("name", "Name");
    titleCol.set("type", "title");
    titleCol.set("width", 260);
    columnsArr.push([titleCol]);

    const statusCol = new Y.Map<any>();
    statusCol.set("id", statusColId);
    statusCol.set("name", "Status");
    statusCol.set("type", "select");
    statusCol.set("width", 160);
    const statusOpts = new Y.Array<Y.Map<any>>();
    for (const [label, color] of [
      ["Not started", "#6b7280"],
      ["In progress", "#3b82f6"],
      ["Done", "#22c55e"],
    ] as [string, string][]) {
      const o = new Y.Map<any>();
      o.set("id", `opt-${Math.random().toString(36).slice(2, 7)}`);
      o.set("label", label);
      o.set("color", color);
      statusOpts.push([o]);
    }
    statusCol.set("options", statusOpts);
    columnsArr.push([statusCol]);

    const tagsCol = new Y.Map<any>();
    tagsCol.set("id", tagsColId);
    tagsCol.set("name", "Tags");
    tagsCol.set("type", "multi_select");
    tagsCol.set("width", 200);
    tagsCol.set("options", new Y.Array<Y.Map<any>>());
    columnsArr.push([tagsCol]);

    db.set("columns", columnsArr);

    const rowsArr = new Y.Array<Y.Map<any>>();
    for (let i = 0; i < 3; i++) {
      const row = new Y.Map<any>();
      row.set("id", `row-${Math.random().toString(36).slice(2, 9)}`);
      row.set(titleColId, "");
      rowsArr.push([row]);
    }
    db.set("rows", rowsArr);

    const viewsArr = new Y.Array<Y.Map<any>>();
    const defaultView = new Y.Map<any>();
    defaultView.set("id", viewId);
    defaultView.set("name", "Default View");
    defaultView.set("type", "table");
    defaultView.set("hiddenCols", "[]");
    defaultView.set("filters", "[]");
    defaultView.set("sorts", "[]");
    viewsArr.push([defaultView]);
    db.set("views", viewsArr);
  });
}

export function dbGetState(ydoc: Y.Doc, dbId: string): DbState {
  const db = getDb(ydoc, dbId);
  const columns = readColumns(db);
  const rows = readRows(db);
  return {
    id: dbId,
    title: (db.get("title") as string) ?? "Untitled database",
    columns: columns.map((c) => ({
      name: c.name,
      type: c.type,
      slug: nameToSlug(c.name),
      ...((c.type === "select" || c.type === "multi_select")
        ? { options: c.options.map((o) => ({ label: o.label, color: o.color })) }
        : {}),
    })),
    rows: rows.map((r) => {
      const out: Record<string, any> = { _id: r.id };
      for (const col of columns) {
        const raw = r[col.id];
        if (col.type === "multi_select") {
          out[nameToSlug(col.name)] = safeJson<string[]>(raw, []).map(
            (id: string) => col.options.find((o) => o.id === id)?.label ?? id,
          );
        } else if (col.type === "select") {
          out[nameToSlug(col.name)] = col.options.find((o) => o.id === raw)?.label ?? raw ?? null;
        } else {
          out[nameToSlug(col.name)] = raw ?? null;
        }
      }
      return out;
    }),
  };
}

export function dbAddRow(
  ydoc: Y.Doc, dbId: string,
  values: Record<string, any> = {},
  origin: unknown = "agent",
): string {
  const db = getDb(ydoc, dbId);
  const columns = readColumns(db);
  const rowsArr = getRowsArr(db);
  const rowId = `row-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const row = new Y.Map<any>();
  row.set("id", rowId);
  for (const [key, value] of Object.entries(values)) {
    const col = resolveAgentColumn(columns, key);
    if (!col) continue;
    if (col.type === "select") {
      const opt = col.options.find((o) => o.label === value || o.id === value);
      row.set(col.id, opt?.id ?? value);
    } else if (col.type === "multi_select") {
      const ids = (Array.isArray(value) ? value : [value]).map(
        (v) => col.options.find((o) => o.label === v || o.id === v)?.id ?? v,
      );
      row.set(col.id, JSON.stringify(ids));
    } else {
      row.set(col.id, value);
    }
  }
  ydoc.transact(() => rowsArr.push([row]), origin);
  return rowId;
}

export function dbUpdateRow(
  ydoc: Y.Doc, dbId: string, rowId: string,
  values: Record<string, any>,
  origin: unknown = "agent",
): boolean {
  const db = getDb(ydoc, dbId);
  const columns = readColumns(db);
  const rowsArr = getRowsArr(db);
  const idx = rowsArr.toArray().findIndex((r) => r.get("id") === rowId);
  if (idx < 0) return false;
  const row = rowsArr.get(idx);
  ydoc.transact(() => {
    for (const [key, value] of Object.entries(values)) {
      const col = resolveAgentColumn(columns, key);
      if (!col) continue;
      if (col.type === "select") {
        const opt = col.options.find((o) => o.label === value || o.id === value);
        row.set(col.id, opt?.id ?? value);
      } else if (col.type === "multi_select") {
        const ids = (Array.isArray(value) ? value : [value]).map(
          (v) => col.options.find((o) => o.label === v || o.id === v)?.id ?? v,
        );
        row.set(col.id, JSON.stringify(ids));
      } else {
        row.set(col.id, value);
      }
    }
  }, origin);
  return true;
}

export function dbDeleteRow(
  ydoc: Y.Doc, dbId: string, rowId: string,
  origin: unknown = "agent",
): boolean {
  const db = getDb(ydoc, dbId);
  const rowsArr = getRowsArr(db);
  const idx = rowsArr.toArray().findIndex((r) => r.get("id") === rowId);
  if (idx < 0) return false;
  ydoc.transact(() => rowsArr.delete(idx, 1), origin);
  return true;
}

export function dbAddColumn(
  ydoc: Y.Doc, dbId: string,
  col: { name: string; type: ColType; options?: Array<{ label: string; color?: string }> },
  origin: unknown = "agent",
): string {
  const db = getDb(ydoc, dbId);
  assertUniqueAgentColumnSlug(readColumns(db), col.name);
  const colId = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const yCol = new Y.Map<any>();
  yCol.set("id", colId);
  yCol.set("name", col.name);
  yCol.set("type", col.type);
  yCol.set("width", DEFAULT_COL_WIDTH);
  if (col.type === "select" || col.type === "multi_select") {
    const optsArr = new Y.Array<Y.Map<any>>();
    for (const opt of col.options ?? []) {
      const o = new Y.Map<any>();
      o.set("id", `opt-${Math.random().toString(36).slice(2, 7)}`);
      o.set("label", opt.label);
      o.set("color", opt.color ?? SELECT_COLORS[Math.floor(Math.random() * SELECT_COLORS.length)]);
      optsArr.push([o]);
    }
    yCol.set("options", optsArr);
  }
  ydoc.transact(() => getColumnsArr(db).push([yCol]), origin);
  return colId;
}

export function dbQuery(
  ydoc: Y.Doc, dbId: string,
  opts?: {
    filter?: { column: string; op: string; value: string };
    sort?: { column: string; dir: "asc" | "desc" };
    limit?: number;
  },
): Record<string, any>[] {
  let rows = dbGetState(ydoc, dbId).rows;
  if (opts?.filter) {
    const { column, op, value } = opts.filter;
    const slug = nameToSlug(column);
    rows = rows.filter((r) => {
      const cell = String(r[slug] ?? "");
      if (op === "contains") return cell.toLowerCase().includes(value.toLowerCase());
      if (op === "is") return cell === value;
      if (op === "is_not") return cell !== value;
      if (op === "is_empty") return !cell;
      if (op === "is_not_empty") return !!cell;
      return true;
    });
  }
  if (opts?.sort) {
    const slug = nameToSlug(opts.sort.column);
    const dir = opts.sort.dir;
    rows = [...rows].sort((a, b) =>
      dir === "asc"
        ? String(a[slug] ?? "").localeCompare(String(b[slug] ?? ""))
        : String(b[slug] ?? "").localeCompare(String(a[slug] ?? "")),
    );
  }
  if (opts?.limit) rows = rows.slice(0, opts.limit);
  return rows;
}
