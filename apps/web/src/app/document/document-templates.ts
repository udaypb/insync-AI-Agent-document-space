export type DocumentTemplateId = "prd" | "design";

export type DocumentTemplate = {
  id: DocumentTemplateId;
  title: string;
  markdown: string;
};

export const DOCUMENT_TEMPLATES: Record<DocumentTemplateId, DocumentTemplate> = {
  prd: {
    id: "prd",
    title: "Product Requirements Document",
    markdown: `# Product Requirements Document

## Summary
Briefly describe the product change, who it is for, and why it matters now.

## Problem
Describe the customer problem, current workflow, and the cost of not solving it.

## Goals
- [ ] Define the primary user outcome
- [ ] Identify the measurable business outcome
- [ ] Clarify what must be true for launch

## Non-Goals
- List work that is intentionally out of scope
- List adjacent requests that should not block this release

## Target Users
| Segment | Need | Current workaround |
| --- | --- | --- |
| Primary users |  |  |
| Secondary users |  |  |

## User Stories
1. As a user, I want to ...
2. As an admin, I want to ...
3. As an agent, I want to ...

## Requirements
### Functional Requirements
- Requirement 1
- Requirement 2
- Requirement 3

### Permission and Audit Requirements
- [ ] Define who can view, edit, comment, and approve
- [ ] Define agent token scopes required
- [ ] Define audit events that must be visible

## Success Metrics
| Metric | Baseline | Target | Measurement source |
| --- | --- | --- | --- |
| Activation |  |  |  |
| Completion rate |  |  |  |
| Support volume |  |  |  |

## Launch Plan
- Alpha:
- Beta:
- General availability:

## Open Questions
- Question 1
- Question 2
`,
  },
  design: {
    id: "design",
    title: "Technical Design Document",
    markdown: `# Technical Design Document

## Overview
Describe the system change, the product requirement it supports, and the intended user experience.

## Architecture
Summarize the main components and how data moves through the system.

\`\`\`mermaid
flowchart LR
  User[User] --> Web[Web App]
  Web --> API[API Service]
  Web --> Sync[Sync Service]
  API --> Store[(Metadata Store)]
  Sync --> Snapshot[(Snapshot Store)]
\`\`\`

## Goals
- [ ] Preserve one canonical document state
- [ ] Keep browser and agent clients eventually convergent
- [ ] Maintain explicit permission checks and audit events

## Non-Goals
- List implementation details intentionally deferred
- List integrations not included in this version

## Data Model
| Entity | Key fields | Notes |
| --- | --- | --- |
| Workspace | workspaceId, ownerId |  |
| Document | documentId, workspaceId, title |  |
| AuditEvent | eventId, actor, eventType, createdAt |  |

## API Changes
| Route | Method | Auth | Purpose |
| --- | --- | --- | --- |
| /api/... | GET/POST | role/scope |  |

## Collaboration and Sync
- Describe how edits enter the CRDT.
- Describe how Markdown projection is generated.
- Describe reconnect and conflict behavior.

## Security and Permissions
- [ ] Viewer/commenter/editor/owner behavior is defined
- [ ] Agent scopes are explicit
- [ ] Sensitive actions emit audit events
- [ ] Cross-workspace access is denied by default

## Failure Modes
| Failure | User impact | Recovery |
| --- | --- | --- |
| Sync service unavailable |  |  |
| Stale proposal hash |  |  |
| Permission check fails |  |  |

## Rollout Plan
- Local verification:
- Staging/prod smoke test:
- Rollback:

## Test Plan
- Unit tests:
- Integration tests:
- E2E tests:
- Manual checks:

## Open Questions
- Question 1
- Question 2
`,
  },
};

export function getDocumentTemplate(templateId?: string | null): DocumentTemplate | null {
  if (templateId === "prd" || templateId === "design") {
    return DOCUMENT_TEMPLATES[templateId];
  }
  return null;
}

export function getDocumentTemplateForTitle(title?: string | null): DocumentTemplate | null {
  if (title === DOCUMENT_TEMPLATES.prd.title) {
    return DOCUMENT_TEMPLATES.prd;
  }
  if (title === DOCUMENT_TEMPLATES.design.title || title === "Engineering Design Doc") {
    return DOCUMENT_TEMPLATES.design;
  }
  return null;
}
