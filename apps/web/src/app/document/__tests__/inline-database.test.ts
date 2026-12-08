import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  dbAddColumn,
  dbAddRow,
  dbDeleteRow,
  dbGetState,
  dbUpdateRow,
  initDatabase,
} from "@insync/shared/document/inline-database";

const DB_ID = "tasks";

function syncDocs(left: Y.Doc, right: Y.Doc): void {
  Y.applyUpdate(right, Y.encodeStateAsUpdate(left));
  Y.applyUpdate(left, Y.encodeStateAsUpdate(right));
}

function getDb(ydoc: Y.Doc): Y.Map<unknown> {
  return ydoc.getMap(`db-${DB_ID}`);
}

function getArray(db: Y.Map<unknown>, key: string): Y.Array<Y.Map<unknown>> {
  return db.get(key) as Y.Array<Y.Map<unknown>>;
}

describe("inline database CRDT agent API", () => {
  it("initializes structural data as Y.Array<Y.Map> with nested select option arrays", () => {
    const ydoc = new Y.Doc();
    initDatabase(ydoc, DB_ID);

    const db = getDb(ydoc);
    const columns = getArray(db, "columns");
    const rows = getArray(db, "rows");
    const views = getArray(db, "views");

    expect(columns).toBeInstanceOf(Y.Array);
    expect(rows).toBeInstanceOf(Y.Array);
    expect(views).toBeInstanceOf(Y.Array);
    expect(columns.get(0)).toBeInstanceOf(Y.Map);
    expect(rows.get(0)).toBeInstanceOf(Y.Map);
    expect(views.get(0)).toBeInstanceOf(Y.Map);

    const statusCol = columns.toArray().find((col) => col.get("name") === "Status");
    expect(statusCol?.get("options")).toBeInstanceOf(Y.Array);
    expect((statusCol?.get("options") as Y.Array<Y.Map<unknown>>).get(0)).toBeInstanceOf(Y.Map);
  });

  it("converges concurrent agent column additions", () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    initDatabase(left, DB_ID);
    syncDocs(left, right);

    dbAddColumn(left, DB_ID, { name: "Priority", type: "select", options: [{ label: "High", color: "#ef4444" }] });
    dbAddColumn(right, DB_ID, { name: "Due Date", type: "date" });
    syncDocs(left, right);

    const leftColumns = dbGetState(left, DB_ID).columns.map((col) => col.slug).sort();
    const rightColumns = dbGetState(right, DB_ID).columns.map((col) => col.slug).sort();
    expect(leftColumns).toEqual(rightColumns);
    expect(leftColumns).toContain("priority");
    expect(leftColumns).toContain("due_date");
    expect(dbGetState(left, DB_ID).columns.find((col) => col.slug === "priority")?.options).toEqual([
      { label: "High", color: "#ef4444" },
    ]);
  });

  it("converges concurrent agent row additions", () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    initDatabase(left, DB_ID);
    syncDocs(left, right);

    dbAddRow(left, DB_ID, { Name: "Left row" });
    dbAddRow(right, DB_ID, { name: "Right row" });
    syncDocs(left, right);

    const leftRows = dbGetState(left, DB_ID).rows.map((row) => row.name).filter(Boolean).sort();
    const rightRows = dbGetState(right, DB_ID).rows.map((row) => row.name).filter(Boolean).sort();
    expect(leftRows).toEqual(["Left row", "Right row"]);
    expect(rightRows).toEqual(leftRows);
  });

  it("converges concurrent select-option additions on the same column", () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    initDatabase(left, DB_ID);
    syncDocs(left, right);

    for (const [ydoc, label, color] of [
      [left, "Blocked", "#ef4444"],
      [right, "Review", "#8b5cf6"],
    ] as const) {
      const columns = getArray(getDb(ydoc), "columns");
      const statusCol = columns.toArray().find((col) => col.get("name") === "Status");
      const options = statusCol?.get("options") as Y.Array<Y.Map<unknown>>;
      const option = new Y.Map<unknown>();
      option.set("id", `opt-${label.toLowerCase()}`);
      option.set("label", label);
      option.set("color", color);
      ydoc.transact(() => options.push([option]), "user");
    }

    syncDocs(left, right);

    const status = dbGetState(left, DB_ID).columns.find((col) => col.slug === "status");
    expect(status?.options?.map((option) => option.label).sort()).toEqual([
      "Blocked",
      "Done",
      "In progress",
      "Not started",
      "Review",
    ]);
  });

  it("rejects agent-added columns whose names collide after slug normalization", () => {
    const ydoc = new Y.Doc();
    initDatabase(ydoc, DB_ID);

    dbAddColumn(ydoc, DB_ID, { name: "My Col", type: "text" });

    expect(() => dbAddColumn(ydoc, DB_ID, { name: "my_col", type: "text" })).toThrow(/collides/);
  });

  it("tags exported agent mutations with agent transaction origin by default", () => {
    const ydoc = new Y.Doc();
    initDatabase(ydoc, DB_ID);
    const origins: unknown[] = [];
    ydoc.on("afterTransaction", (transaction) => {
      origins.push(transaction.origin);
    });

    dbAddColumn(ydoc, DB_ID, { name: "Notes", type: "text" });
    const rowId = dbAddRow(ydoc, DB_ID, { Name: "Origin test", Notes: "Draft" });
    dbUpdateRow(ydoc, DB_ID, rowId, { Notes: "Updated" });
    dbDeleteRow(ydoc, DB_ID, rowId);

    expect(origins).toEqual(["agent", "agent", "agent", "agent"]);
  });
});
