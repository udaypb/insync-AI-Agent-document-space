import { describe, expect, it } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { findDocumentSearchMatches, findTextRanges } from "../search-extension.js";

describe("findTextRanges", () => {
  it("finds case-insensitive non-overlapping plain text ranges", () => {
    expect(findTextRanges("Alpha alpha ALPHA", "alpha")).toEqual([
      { from: 0, to: 5 },
      { from: 6, to: 11 },
      { from: 12, to: 17 },
    ]);
  });

  it("does not return overlapping ranges", () => {
    expect(findTextRanges("aaaa", "aa")).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
  });

  it("returns no ranges for an empty query", () => {
    expect(findTextRanges("hello", " ")).toEqual([]);
  });
});

describe("findDocumentSearchMatches", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: {
        content: "text*",
        group: "block",
        toDOM: () => ["p", 0],
      },
      text: { group: "inline" },
    },
  });

  it("maps text-node matches to ProseMirror document positions", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("Alpha beta")]),
      schema.node("paragraph", null, [schema.text("beta")]),
    ]);

    expect(findDocumentSearchMatches(doc, "beta")).toEqual([
      { from: 7, to: 11 },
      { from: 13, to: 17 },
    ]);
  });
});
