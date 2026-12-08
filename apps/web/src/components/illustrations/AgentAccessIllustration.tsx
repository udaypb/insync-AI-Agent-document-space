import { useId } from "react";
import type { IllustrationProps } from "./illustration-types.js";
import "./illustrations.css";

/** Visualizes the permissioned path from agent identity to a reviewed document change. */
export function AgentAccessIllustration({ title, description, className = "", style }: Readonly<IllustrationProps>) {
  const uid = useId().replace(/:/g, "");
  const titleId = `${uid}-agent-title`;
  const descriptionId = `${uid}-agent-description`;
  const markerId = `${uid}-agent-arrow`;
  const labelledBy = title ? [titleId, description ? descriptionId : null].filter(Boolean).join(" ") : undefined;

  return (
    <svg
      viewBox="0 0 560 300"
      className={["insyncIllustration", "insyncIllustration--agent-access", className].filter(Boolean).join(" ")}
      style={style}
      role={title ? "img" : undefined}
      aria-labelledby={labelledBy}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title && <title id={titleId}>{title}</title>}
      {title && description && <desc id={descriptionId}>{description}</desc>}
      <defs>
        <marker id={markerId} markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
          <path d="M0 0l8 4-8 4z" className="insyncIllustration__arrowHead" />
        </marker>
      </defs>

      <rect x="1" y="1" width="558" height="298" rx="24" className="insyncIllustration__backdrop" />
      <path d="M116 150h54M254 150h52M390 150h48" className="insyncIllustration__workflowConnector" markerEnd={`url(#${markerId})`} />

      <g transform="translate(34 105)" className="insyncIllustration__workflowNode insyncIllustration__workflowNode--agent">
        <rect width="82" height="90" rx="18" />
        <rect x="25" y="19" width="32" height="27" rx="7" className="insyncIllustration__botFace" />
        <path d="M41 19v-7m-8 20h.01M49 32h.01M30 53h22" className="insyncIllustration__botLine" />
        <text x="41" y="72" textAnchor="middle">Agent</text>
      </g>

      <g transform="translate(170 105)" className="insyncIllustration__workflowNode">
        <rect width="84" height="90" rx="18" />
        <circle cx="42" cy="32" r="17" className="insyncIllustration__identityRing" />
        <path d="M35 32l5 5 10-11" className="insyncIllustration__check" />
        <text x="42" y="65" textAnchor="middle">Identity</text>
        <text x="42" y="78" textAnchor="middle" className="insyncIllustration__nodeCaption">paired</text>
      </g>

      <g transform="translate(306 105)" className="insyncIllustration__workflowNode">
        <rect width="84" height="90" rx="18" />
        <path d="M42 17l18 7v13c0 12-8 20-18 25-10-5-18-13-18-25V24z" className="insyncIllustration__shield" />
        <path d="M35 38l5 5 10-11" className="insyncIllustration__check" />
        <text x="42" y="75" textAnchor="middle">Grant</text>
      </g>

      <g transform="translate(438 91)" className="insyncIllustration__workflowNode insyncIllustration__workflowNode--document">
        <rect width="88" height="118" rx="18" />
        <path d="M64 1v24h23" className="insyncIllustration__fold" />
        <path d="M20 43h48M20 56h38M20 69h44" className="insyncIllustration__documentLine" />
        <g transform="translate(18 82)" className="insyncIllustration__proposalPill">
          <rect width="52" height="20" rx="10" />
          <text x="26" y="14" textAnchor="middle">Proposal</text>
        </g>
      </g>

      <g transform="translate(187 32)" className="insyncIllustration__scopeTag">
        <rect width="186" height="38" rx="12" />
        <circle cx="22" cy="19" r="6" />
        <text x="105" y="23" textAnchor="middle">Explicit scope + expiry</text>
      </g>
      <g transform="translate(210 232)" className="insyncIllustration__reviewTag">
        <rect width="140" height="36" rx="12" />
        <path d="M18 18l5 5 10-11" />
        <text x="86" y="22" textAnchor="middle">Human review</text>
      </g>
    </svg>
  );
}

