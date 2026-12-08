# Access Control UI verification

Start the web app with `pnpm dev:web`, sign in, and open `/dashboard/access` with a workspace containing a document and collaborators.

1. Confirm the Agent access box, resource tree, and one All collaborators table remain on Access Control. There is no separate collaborators page.
2. Search the agent catalog, copy a setup command or URL, and clear the search. Follow the selected agent’s sign-in prompts to approve the connection in the browser.
3. Activate **See your connected agents** with the keyboard. It should move to **All collaborators** on the same page; connecting an agent alone does not grant resource access.
4. Select a workspace, folder, and document. Confirm the single table keeps every collaborator listed once while its access column updates for the selected resource, including inherited and no-access states. Confirm filters and grant controls still work.
5. Inspect at 390px, 768px, and desktop widths in both themes. The setup box and catalog should use their available width, cards should contain their text, and narrow catalogs should stack the copy control below the value.
6. Confirm the **Added** column shows the full date, time to the second, and time-zone abbreviation for access to the selected resource. Switch **Times shown in** between local time, UTC, Los Angeles, New York, London, and Tokyo; the instant must remain the same. A connected agent without a resource grant shows its connection time marked **Connected**. An owner or legacy record without a recorded time shows **Unavailable**; do not infer a time.
7. Expand a human and an agent row with the chevron. Human details list resource grants and their added times. Agent details distinguish connection time from each resource grant and its expiry. Repeat in the compact Share table. The chevrons must work with keyboard activation.
8. Scroll the collaborators table horizontally at a narrow width. Only the table should scroll; the page should not overflow horizontally. Confirm all seven columns remain readable. Open Share for the same resource and confirm its compact table uses the same collaborator and access results.

Automated coverage: `pnpm --filter @insync/web test -- src/app/dashboard/access/access-page.test.tsx` verifies the setup copy/search interactions, single-page anchor, and existing resource/collaborator flows. Use browser inspection for responsive layout and theme verification.
