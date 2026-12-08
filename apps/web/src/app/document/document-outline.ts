export interface OutlineHeading {
  id: string;
  level: number;
  depth: number;
  text: string;
}

export interface OutlineSidebarPositionInput {
  canvasLeft: number;
  viewportWidth: number;
  expandedWidth?: number;
  collapsedWidth?: number;
  canvasGap?: number;
  viewportGap?: number;
}

const DEFAULT_OUTLINE_EXPANDED_WIDTH = 228;
const DEFAULT_OUTLINE_COLLAPSED_WIDTH = 36;
const DEFAULT_OUTLINE_CANVAS_GAP = 72;
const DEFAULT_OUTLINE_VIEWPORT_GAP = 32;

export function getDocumentOutlineLeft({
  canvasLeft,
  viewportWidth,
  expandedWidth = DEFAULT_OUTLINE_EXPANDED_WIDTH,
  collapsedWidth = DEFAULT_OUTLINE_COLLAPSED_WIDTH,
  canvasGap = DEFAULT_OUTLINE_CANVAS_GAP,
  viewportGap = DEFAULT_OUTLINE_VIEWPORT_GAP,
}: OutlineSidebarPositionInput): number | null {
  const minLeft = 0;
  const maxLeft = Math.max(minLeft, viewportWidth - expandedWidth - viewportGap);
  const desiredLeft = canvasLeft - collapsedWidth - canvasGap;

  // A clamped rail crowds the canvas in wide-page and tablet layouts.
  // Hide it until the entire collapsed control and its reading gutter fit.
  if (desiredLeft < minLeft) return null;
  return Math.min(maxLeft, desiredLeft);
}

export function buildOutlineHeadings(
  headings: Array<{ level: number; text: string }>,
): OutlineHeading[] {
  const ancestorLevels: number[] = [];

  return headings.map((heading, index) => {
    while (
      ancestorLevels.length > 0 &&
      ancestorLevels[ancestorLevels.length - 1]! >= heading.level
    ) {
      ancestorLevels.pop();
    }

    const depth = ancestorLevels.length + 1;
    ancestorLevels.push(heading.level);

    return {
      id: `outline-h-${index}`,
      level: heading.level,
      depth,
      text: heading.text,
    };
  });
}
