import type { DocumentMetadata } from "./types/document.js";
import type { RichTextNode } from "./types/rich-text.js";

export interface DemoDocument {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  author?: string;
  avatar?: string;
  tone?: "green" | "red";
  content: RichTextNode;
}

const workspaceId = "demo-workspace";
const createdByUserId = "demo-user";

export const demoDocuments: DemoDocument[] = [
  {
    id: "product-requirements-draft",
    title: "Product Requirements Draft",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Product Requirements Draft" }] },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Use this document to outline the customer problem, target users, and launch scope."
            }
          ]
        },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Define the primary user story" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Capture non-goals for the first release" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "List open product risks" }] }] }
          ]
        }
      ]
    }
  },
  {
    id: "launch-plan",
    title: "Launch Plan",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Launch Plan" }] },
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Define beta users" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Create onboarding flow" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Connect MCP agent" }] }] }
          ]
        }
      ]
    }
  },
  {
    id: "engineering-design-notes",
    title: "Engineering Design Notes",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Engineering Design Notes" }] },
        {
          type: "paragraph",
          content: [{ type: "text", text: "Document the architecture decisions, tradeoffs, and follow-up risks." }]
        },
        {
          type: "orderedList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Canonical document state" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Projection boundaries" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Permission checks" }] }] }
          ]
        }
      ]
    }
  },
  {
    id: "weekly-team-update",
    title: "Weekly Team Update",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Weekly Team Update" }] },
        { type: "paragraph", content: [{ type: "text", text: "Summarize progress, blockers, and next steps." }] }
      ]
    }
  },
  {
    id: "customer-research-summary",
    title: "Customer Research Summary",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Customer Research Summary" }] },
        { type: "paragraph", content: [{ type: "text", text: "Capture key insights and unresolved questions." }] }
      ]
    }
  },
  {
    id: "agent-review-checklist",
    title: "Agent Review Checklist",
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago",
    content: {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Agent Review Checklist" }] },
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Confirm MCP token scopes" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Confirm agent identity is visible" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Confirm audit events exist" }] }] }
          ]
        }
      ]
    }
  }
];

const defaultDocument = demoDocuments[0] as DemoDocument;
const launchPlanDocument = demoDocuments[1] as DemoDocument;
const agentChecklistDocument = demoDocuments[5] as DemoDocument;

const fallbackTitles = ["Project Planning Template", "Security Review Notes", "Roadmap Brainstorm", "Meeting Notes"];

export const dashboardDocuments = [
  ...demoDocuments,
  ...fallbackTitles.map((title) => ({
    id: title.toLowerCase().replaceAll(" ", "-"),
    title,
    createdAt: "Jun 12, 2026",
    updatedAt: "1 day ago"
  }))
];

export const sharedDemoDocuments: DemoDocument[] = [
  {
    ...launchPlanDocument,
    id: "collaborative-editing-demo",
    title: "Collaborative Editing Demo",
    author: "teammate@",
    avatar: "T",
    tone: "green"
  },
  {
    ...agentChecklistDocument,
    id: "agent-workflow-proposal",
    title: "Agent Workflow Proposal",
    author: "agent-owner@",
    avatar: "A",
    tone: "red"
  }
];

export function getDemoDocument(documentId: string): DemoDocument {
  return (
    demoDocuments.find((document) => document.id === documentId) ??
    sharedDemoDocuments.find((document) => document.id === documentId) ??
    createBlankDocument(documentId)
  );
}

export function createBlankDocument(documentId: string): DemoDocument {
  const now = new Date().toISOString().split("T")[0] as string;
  return {
    id: documentId,
    title: "Untitled Document",
    createdAt: now,
    updatedAt: now,
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: []
        }
      ]
    } as RichTextNode,
  };
}

export function listDemoDocumentMetadata(): DocumentMetadata[] {
  return [...demoDocuments, ...sharedDemoDocuments].map((document) => ({
    workspaceId,
    documentId: document.id,
    title: document.title,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    createdByUserId,
    snapshotVersion: "demo-seed-v1"
  }));
}

