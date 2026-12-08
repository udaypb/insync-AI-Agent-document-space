# Artifact sharing

## Current Share behavior

The Share modal uses the same access roster as Access Control. Owners can change direct human roles and agent capabilities in its compact table. Inherited access remains labeled and must be changed at its source. The human sharing box links the artifact and Access Control and searches registered Insync humans by name or email; an invitation requires selecting a search result. Organization filtering awaits the organization model. The interim DynamoDB search scans at most four pages, so a user beyond those pages may not appear until a user directory index is added.

The agent box provides the MCP URL and artifact link. Copying either link does not grant access. Owners should use Access Control to pair agents and manage grants.

Both share cards use the same title layout: a linked artifact name, audience, and contextual Manage access link. The AI agent icon uses the pink agent color. In the compact collaborators table, owners can edit direct grants and add a direct grant for a person or agent who has inherited or no access. An inherited grant remains in force; adding a lower direct role cannot reduce stronger inherited access.

Open Share on a document, folder, or workspace to see the same collaborators table used by Access Control, in a compact view. Access Control shows one table containing every collaborator in the workspace; its access column refers to the resource selected in the left tree. Share uses that same table logic for the artifact being shared. Inherited grants, expiry, connection and persona identity, and unavailable access must be handled consistently in both views. Historical quick-link sessions are activity records and are not presented as current OAuth grants.

Show more opens Access Control with the same workspace and artifact selected. Manage persona grants, pairing, and revocation there.

The new-agent box has two steps:

1. Copy the MCP URL into the agent's connector setup. This is optional for an agent already authenticated with InSync.
2. Copy the artifact share link into the agent conversation to identify the target document, folder, or workspace.

Share no longer creates, rotates, or disables document quick-link credentials. A successful human invitation or access change refreshes the collaborator list.

## Local verification

Run `pnpm dev:web` and open a resource's Share modal. Verify people and agents align in one table, including one persona with an applicable grant and another without. Repeat for document, nested folder, and workspace; Show more must select the exact resource, including a folder in a non-default workspace. Verify the two copy buttons produce the MCP endpoint and artifact URL, respectively. Invite a person and confirm the table refreshes. Narrow the browser to a phone width and confirm URLs truncate while copy buttons and access status remain visible.

Automated checks:

- `pnpm --filter @insync/web test -- src/app/components/share-modal.test.tsx`
- `pnpm --filter @insync/web typecheck`

The focused tests cover inherited and expired grants, workspace and persona isolation, artifact deep links, copy payloads, unchanged invite requests, unavailable access, missing folder context, and refreshing preloaded people after a mutation.
