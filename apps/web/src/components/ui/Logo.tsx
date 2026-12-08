import React from "react";

export function Logo({
  className = "",
  width = "100%",
  height = "100%",
}: {
  className?: string;
  width?: number | string;
  height?: number | string;
}) {
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 96 96"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      role="img"
      aria-label="Insync"
    >
      <defs>
        <linearGradient id="insync-edge-react" x1="24" y1="18" x2="78" y2="76" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2dd4bf" />
          <stop offset="0.5" stopColor="#58a6ff" />
          <stop offset="1" stopColor="#f472b6" />
        </linearGradient>
        <radialGradient
          id="insync-dot-react"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(48 42) rotate(90) scale(44)"
        >
          <stop stopColor="#ffffff" />
          <stop offset="0.42" stopColor="#a7f3d0" />
          <stop offset="1" stopColor="#58a6ff" />
        </radialGradient>
        <filter id="insync-glow-react" x="6" y="5" width="84" height="86" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feColorMatrix in="blur" type="matrix" values="0 0 0 0 0.22 0 0 0 0 0.58 0 0 0 0 1 0 0 0 0.45 0" />
          <feBlend in="SourceGraphic" />
        </filter>
      </defs>
      <g filter="url(#insync-glow-react)">
        <path d="M48 19L78 74H18L48 19Z" stroke="url(#insync-edge-react)" strokeWidth="5" strokeLinejoin="round" />
        <path
          d="M48 19L48 74M18 74L78 74M48 19L18 74M48 19L78 74"
          stroke="url(#insync-edge-react)"
          strokeOpacity="0.28"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <circle cx="48" cy="19" r="9" fill="url(#insync-dot-react)" />
        <circle cx="18" cy="74" r="9" fill="url(#insync-dot-react)" />
        <circle cx="78" cy="74" r="9" fill="url(#insync-dot-react)" />
        <circle cx="48" cy="19" r="4" fill="#06101f" />
        <circle cx="18" cy="74" r="4" fill="#06101f" />
        <circle cx="78" cy="74" r="4" fill="#06101f" />
      </g>
    </svg>
  );
}
