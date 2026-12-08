import { AccessControlIllustration } from "../illustrations/index.js";
import { WorkflowSteps, type WorkflowStep } from "./WorkflowSteps.js";

export interface AccessControlWorkflowProps {
  resourceLabel?: string;
  resourceType?: "workspace" | "folder" | "document";
  className?: string;
  steps?: readonly WorkflowStep[];
}

export function AccessControlWorkflow({
  resourceLabel = "this resource",
  resourceType = "document",
  className = "",
  steps,
}: Readonly<AccessControlWorkflowProps>) {
  const defaultSteps: readonly WorkflowStep[] = [
    {
      id: "select-resource",
      title: "Choose the resource",
      description: `Select the ${resourceType} whose access you want to inspect.`,
      status: "upcoming",
      meta: resourceLabel,
    },
    {
      id: "assign-role",
      title: "Assign a human role",
      description: "Grant editor, commenter, or viewer access. Ownership is managed separately.",
      status: "upcoming",
    },
    {
      id: "verify-access",
      title: "Verify effective access",
      description: "Confirm inherited and direct permissions, then review the audit trail.",
      status: "upcoming",
    },
  ];

  return (
    <WorkflowSteps
      className={["insyncWorkflow--accessGuide", className].filter(Boolean).join(" ")}
      title="How access works"
      description="Choose a resource, assign the minimum human role, and verify the resulting access."
      steps={steps ?? defaultSteps}
      illustration={<AccessControlIllustration />}
      footer={<span>Permission changes are enforced by the access service and recorded for review.</span>}
      showStatus={false}
    />
  );
}

