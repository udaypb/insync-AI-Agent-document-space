import { useId } from "react";
import type { IllustrationProps } from "./illustration-types.js";
import "./illustrations.css";

function PersonNode({ x, y, agent = false }: { x: number; y: number; agent?: boolean }) {
  return (
    <g transform={`translate(${x} ${y})`} className={agent ? "insyncIllustration__agent" : "insyncIllustration__human"}>
      <circle cx="18" cy="18" r="17" className="insyncIllustration__nodeSurface" />
      {agent ? (
        <>
          <rect x="9.5" y="11" width="17" height="14" rx="4" className="insyncIllustration__glyph" />
          <path d="M18 8V5m-5 13h.01M23 18h.01M13 28v3m10-3v3" className="insyncIllustration__glyphLine" />
        </>
      ) : (
        <>
          <circle cx="18" cy="13" r="5" className="insyncIllustration__glyph" />
          <path d="M9.5 27c1.2-5 4-7.5 8.5-7.5s7.3 2.5 8.5 7.5" className="insyncIllustration__glyphLine" />
        </>
      )}
    </g>
  );
}

/** Visualizes inherited human and agent access flowing to a scoped resource. */
export function AccessControlIllustration({ title, description, className = "", style }: Readonly<IllustrationProps>) {
  const uid = useId().replace(/:/g, "");
  const titleId = `${uid}-access-title`;
  const descriptionId = `${uid}-access-description`;
  const gradientId = `${uid}-access-gradient`;
  const labelledBy = title ? [titleId, description ? descriptionId : null].filter(Boolean).join(" ") : undefined;

  return (
    <svg
      viewBox="0 0 480 300"
      className={["insyncIllustration", "insyncIllustration--access", className].filter(Boolean).join(" ")}
      style={style}
      role={title ? "img" : undefined}
      aria-labelledby={labelledBy}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title && <title id={titleId}>{title}</title>}
      {title && description && <desc id={descriptionId}>{description}</desc>}
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--accent-color, #58a6ff)" stopOpacity=".24" />
          <stop offset="1" stopColor="var(--color-agent, #a78bfa)" stopOpacity=".08" />
        </linearGradient>
      </defs>

      <rect x="1" y="1" width="478" height="298" rx="24" className="insyncIllustration__backdrop" />
      <circle cx="240" cy="150" r="112" fill={`url(#${gradientId})`} className="insyncIllustration__halo" />

      <path d="M113 78C170 78 170 118 207 127M113 218c55 0 61-36 94-45M367 78c-57 0-57 40-94 49M367 218c-55 0-61-36-94-45" className="insyncIllustration__connector" />
      <path d="M240 105V78" className="insyncIllustration__connector insyncIllustration__connector--strong" />

      <g transform="translate(196 106)">
        <rect width="88" height="104" rx="14" className="insyncIllustration__document" />
        <path d="M62 1v23h25" className="insyncIllustration__fold" />
        <path d="M18 43h52M18 57h42M18 71h47" className="insyncIllustration__documentLine" />
        <rect x="18" y="83" width="31" height="8" rx="4" className="insyncIllustration__scopeBar" />
      </g>

      <g transform="translate(204 36)">
        <rect width="72" height="35" rx="17.5" className="insyncIllustration__permissionPill" />
        <path d="M23 18l7 7 16-17" className="insyncIllustration__check" />
        <text x="52" y="22" textAnchor="middle" className="insyncIllustration__pillText">Scoped</text>
      </g>

      <PersonNode x={77} y={60} />
      <PersonNode x={77} y={200} />
      <PersonNode x={367} y={60} agent />
      <PersonNode x={367} y={200} agent />

      <g transform="translate(44 105)" className="insyncIllustration__labelGroup">
        <rect width="102" height="29" rx="8" />
        <text x="51" y="19" textAnchor="middle">Human roles</text>
      </g>
      <g transform="translate(334 105)" className="insyncIllustration__labelGroup insyncIllustration__labelGroup--agent">
        <rect width="102" height="29" rx="8" />
        <text x="51" y="19" textAnchor="middle">Agent scopes</text>
      </g>

      <g transform="translate(190 235)" className="insyncIllustration__audit">
        <rect width="100" height="35" rx="10" />
        <circle cx="21" cy="17.5" r="8" />
        <path d="M21 13v5l3 2" />
        <text x="63" y="21">Audited</text>
      </g>
    </svg>
  );
}

