import { useId, type ReactNode } from "react";
import "./workflows.css";

export type WorkflowStepStatus = "upcoming" | "current" | "complete" | "blocked";

export interface WorkflowStep {
  id: string;
  title: string;
  description: string;
  status?: WorkflowStepStatus;
  meta?: string;
  icon?: ReactNode;
}

export interface WorkflowStepsProps {
  title: string;
  description?: string;
  steps: readonly WorkflowStep[];
  className?: string;
  illustration?: ReactNode;
  footer?: ReactNode;
  /** Status badges are useful for live progress, but can be omitted for static guidance. */
  showStatus?: boolean;
}

const STATUS_LABEL: Record<WorkflowStepStatus, string> = {
  upcoming: "Upcoming",
  current: "Current",
  complete: "Complete",
  blocked: "Blocked",
};

function DefaultStepIcon({ status, number }: { status: WorkflowStepStatus; number: number }) {
  if (status === "complete") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <path d="M4 10.5l3.5 3.5L16 5.5" />
      </svg>
    );
  }
  if (status === "blocked") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <path d="M5 5l10 10M15 5L5 15" />
      </svg>
    );
  }
  return <span aria-hidden="true">{number}</span>;
}

/** Static, semantic workflow explainer. It deliberately exposes no permission-changing controls. */
export function WorkflowSteps({
  title,
  description,
  steps,
  className = "",
  illustration,
  footer,
  showStatus = true,
}: Readonly<WorkflowStepsProps>) {
  const headingId = `${useId().replace(/:/g, "")}-workflow-title`;

  return (
    <section className={["insyncWorkflow", className].filter(Boolean).join(" ")} aria-labelledby={headingId}>
      <div className="insyncWorkflow__header">
        <div>
          <h2 id={headingId}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {illustration && <div className="insyncWorkflow__illustration">{illustration}</div>}
      </div>

      <ol className="insyncWorkflow__steps">
        {steps.map((step, index) => {
          const status = step.status ?? "upcoming";
          return (
            <li key={step.id} className={`insyncWorkflow__step insyncWorkflow__step--${status}`}>
              <div className="insyncWorkflow__marker">
                {step.icon ?? <DefaultStepIcon status={status} number={index + 1} />}
              </div>
              <div className="insyncWorkflow__stepBody">
                <div className="insyncWorkflow__stepHeading">
                  <h3>{step.title}</h3>
                  {showStatus && <span className="insyncWorkflow__status">{STATUS_LABEL[status]}</span>}
                </div>
                <p>{step.description}</p>
                {step.meta && <span className="insyncWorkflow__meta">{step.meta}</span>}
              </div>
            </li>
          );
        })}
      </ol>
      {footer && <div className="insyncWorkflow__footer">{footer}</div>}
    </section>
  );
}

