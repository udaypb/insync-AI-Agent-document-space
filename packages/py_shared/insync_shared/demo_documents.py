from __future__ import annotations

from dataclasses import dataclass


@dataclass
class DemoDocument:
    workspace_id: str
    document_id: str
    title: str
    created_at: str
    updated_at: str
    markdown: str
    folder_id: str | None = None
    is_archived: bool = False


DEMO_DOCUMENTS: tuple[DemoDocument, ...] = (
    DemoDocument(
        workspace_id="demo-workspace",
        document_id="launch-plan",
        title="Launch Plan",
        created_at="2026-06-12",
        updated_at="2026-06-14",
        markdown="# Launch Plan\n\n- Define beta users\n- Create onboarding flow\n- Connect MCP agent",
    ),
    DemoDocument(
        workspace_id="demo-workspace",
        document_id="agent-review-checklist",
        title="Agent Review Checklist",
        created_at="2026-06-12",
        updated_at="2026-06-14",
        markdown="# Agent Review Checklist\n\n- Confirm permissions\n- Confirm audit events\n- Confirm proposal review",
    ),
    DemoDocument(
        workspace_id="demo-workspace",
        document_id="engineering-design-notes",
        title="Engineering Design Notes",
        created_at="2026-06-10",
        updated_at="2026-06-13",
        markdown="# Engineering Design Notes\n\n## Architecture\n- Use CRDT for document state\n- Store snapshots in S3\n- Rely on Yjs for multi-client synchronization",
    ),
    DemoDocument(
        workspace_id="demo-workspace",
        document_id="meeting-minutes",
        title="Weekly Sync Minutes",
        created_at="2026-06-15",
        updated_at="2026-06-15",
        markdown="# Weekly Sync Minutes\n\n**Date:** June 15, 2026\n**Attendees:** Uday, Alex, Sam\n\n## Action Items\n- [ ] Uday to review PR #42\n- [ ] Alex to draft marketing copy\n- [ ] Sam to deploy staging environment",
    ),
    DemoDocument(
        workspace_id="demo-workspace",
        document_id="product-requirements",
        title="Product Requirements Document",
        created_at="2026-06-01",
        updated_at="2026-06-18",
        markdown="# Product Requirements Document\n\n## Overview\nInsync is a collaborative document workspace where human editors and AI agents work together seamlessly.\n\n## Core Features\n1. Real-time rich text and markdown synchronization\n2. Agent-authored proposals and comments\n3. Comprehensive audit logging",
    ),
)


def list_document_metadata(workspace_id: str = "demo-workspace") -> list[dict[str, str]]:
    return [
        {
            "workspaceId": document.workspace_id,
            "documentId": document.document_id,
            "title": document.title,
            "createdAt": document.created_at,
            "updatedAt": document.updated_at,
            "isArchived": document.is_archived,
            "folderId": document.folder_id,
        }
        for document in DEMO_DOCUMENTS
        if document.workspace_id == workspace_id
    ]


def read_document_markdown(document_id: str, workspace_id: str = "demo-workspace") -> str:
    for document in DEMO_DOCUMENTS:
        if document.workspace_id == workspace_id and document.document_id == document_id:
            return document.markdown
    raise KeyError(f"Document {document_id} is not visible in workspace {workspace_id}.")
