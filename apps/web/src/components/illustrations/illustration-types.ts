import type { CSSProperties } from "react";

export interface IllustrationProps {
  /** Accessible name. Omit when the illustration repeats nearby copy. */
  title?: string;
  /** Optional longer accessible description for meaningful illustrations. */
  description?: string;
  className?: string;
  style?: CSSProperties;
}

