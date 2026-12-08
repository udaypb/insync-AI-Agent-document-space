import { AgentAccessIllustration } from "../illustrations/index.js";
import { WorkflowSteps, type WorkflowStep } from "./WorkflowSteps.js";

export interface AgentAccessWorkflowProps {
  agentName?: string;
  resourceLabel?: string;
  className?: string;
  /** Set only from a service-verified grant that includes direct write scope. */
  verifiedDirectWriteGrant?: boolean;
  steps?: readonly WorkflowStep[];
}

export function AgentAccessWorkflow({
  agentName = "Agent",
  resourceLabel = "this document",
  className = "",
  verifiedDirectWriteGrant = false,
  steps,
}: Readonly<AgentAccessWorkflowProps>) {
  const defaultSteps: readonly WorkflowStep[] = [
    {
      id: "connect",
      title: "Connect and identify",
      description: `${agentName} completes authorization and is paired with a visible agent persona.`,
      status: "upcoming",
    },
    {
      id: "grant",
      title: "Grant an explicit capability",
      description: `Choose read, comment, or propose-edit access scoped to ${resourceLabel}.`,
      status: "upcoming",
      meta: "Propose edits is the recommended review path",
    },
    {
      id: "review",
      title: "Review agent work",
      description: "Comments and proposals retain agent authorship; a human accepts or rejects proposed edits.",
      status: "upcoming",
    },
    {
      id: "direct-write",
      title: "Edit directly",
      description: verifiedDirectWriteGrant
        ? "A verified grant includes explicit write scope for direct editing."
        : "Direct editing remains unavailable until an explicit write scope is granted.",
      status: verifiedDirectWriteGrant ? "complete" : "blocked",
      meta: verifiedDirectWriteGrant ? "Verified write grant" : "Not granted by default",
    },
  ];

  return (
    <WorkflowSteps
      className={className}
      title="Agent Access"
      description="Give a named agent the minimum capability it needs, with clear scope and auditability."
      steps={steps ?? defaultSteps}
      illustration={<AgentAccessIllustration />}
      footer={<span>Agent identity, scope, expiry, and actions remain visible in the audit trail.</span>}
      showStatus={false}
    />
  );
}

