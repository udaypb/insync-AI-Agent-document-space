"use client";

import useSWR from "swr";
import { authFetch } from "../../lib/api.js";
import { apiUrl } from "./editor-endpoints.js";
import { safeAgentLabel } from "../../lib/agent-label.js";

type ProposalActor = {
  actorType?: "human" | "agent";
  userId?: string;
  displayName?: string;
  agentId?: string;
  agentName?: string;
  modelName?: string;
};

type ApiProposal = {
  proposalId: string;
  workspaceId?: string;
  documentId: string;
  actor?: ProposalActor;
  agentId?: string;
  baseMarkdownHash?: string;
  nextMarkdown?: string;
  markdownPatch?: string;
  patch?: string;
  proposalType?: "block_patches" | "full_replacement";
  patches?: BlockPatch[];
  rationale?: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
  decidedAt?: string;
  decidedByUserId?: string;
};

type ApiProposalsResponse = {
  proposals: ApiProposal[];
};

export type BlockPatch = {
  blockId?: string;
  blockIndex: number;
  beforeMarkdown: string;
  afterMarkdown: string;
  fingerprint?: string;
};

export type ProposalItem = {
  id: string;
  documentId: string;
  workspaceId?: string;
  agentName: string;
  agentId?: string;
  baseMarkdownHash?: string;
  time: string;
  markdownPatch: string;
  proposalType: "block_patches" | "full_replacement";
  patches: BlockPatch[];
  rationale?: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: string;
};

async function fetcher(url: string): Promise<ApiProposalsResponse> {
  const response = await authFetch(url);
  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}`);
  }
  return response.json() as Promise<ApiProposalsResponse>;
}

function actorName(proposal: ApiProposal): string {
  return safeAgentLabel(
    [proposal.actor?.agentName, proposal.actor?.displayName],
    "AI agent", proposal.actor?.agentId, proposal.agentId,
  );
}

function toProposalItem(proposal: ApiProposal): ProposalItem {
  return {
    id: proposal.proposalId,
    documentId: proposal.documentId,
    ...(proposal.workspaceId ? { workspaceId: proposal.workspaceId } : {}),
    agentName: actorName(proposal),
    ...((proposal.actor?.agentId || proposal.agentId) ? { agentId: proposal.actor?.agentId || proposal.agentId } : {}),
    ...(proposal.baseMarkdownHash ? { baseMarkdownHash: proposal.baseMarkdownHash } : {}),
    time: new Date(proposal.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    markdownPatch: proposal.nextMarkdown || proposal.markdownPatch || proposal.patch || "",
    proposalType: proposal.proposalType ?? "full_replacement",
    patches: proposal.patches ?? [],
    ...(proposal.rationale ? { rationale: proposal.rationale } : {}),
    status: proposal.status,
    createdAt: proposal.createdAt,
  };
}

export function useProposals(documentId: string) {
  const { data, error, isLoading, mutate } = useSWR<ApiProposalsResponse>(
    apiUrl(`/api/documents/${documentId}/proposals`),
    fetcher,
    { refreshInterval: 5000 }
  );

  const proposals = (data?.proposals ?? [])
    .map(toProposalItem)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  async function decideProposal(proposalId: string, decision: "accept" | "reject"): Promise<void> {
    const response = await authFetch(
      apiUrl(`/api/documents/${documentId}/proposals/${proposalId}/${decision}`),
      { method: "POST" }
    );

    if (!response.ok) {
      throw new Error(`Proposal ${decision} failed with ${response.status}`);
    }

    await mutate();
  }

  return {
    proposals,
    pendingProposals: proposals.filter((proposal) => proposal.status === "pending"),
    isLoading,
    error,
    acceptProposal: (proposalId: string) => decideProposal(proposalId, "accept"),
    rejectProposal: (proposalId: string) => decideProposal(proposalId, "reject"),
    refreshProposals: mutate,
  };
}
