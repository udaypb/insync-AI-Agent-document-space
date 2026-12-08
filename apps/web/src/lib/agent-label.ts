/** Opaque connector identifiers are useful for authorization, never as names. */
export function isOpaqueAgentLabel(label: string | null | undefined, ...knownIds: Array<string | null | undefined>): boolean {
  const value = label?.trim();
  if (!value) return true;
  if (knownIds.some((id) => id && value === id)) return true;
  if (/^(?:insync_client_|insync_conn_|conn-|prof-)/i.test(value)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  if (!/\s/.test(value) && value.length >= 20 && /^[a-zA-Z0-9]+$/.test(value)) return true;
  return false;
}

export function safeAgentLabel(
  candidates: Array<string | null | undefined>,
  fallback = "AI agent",
  ...knownIds: Array<string | null | undefined>
): string {
  return candidates.find((candidate) => !isOpaqueAgentLabel(candidate, ...knownIds))?.trim() || fallback;
}
