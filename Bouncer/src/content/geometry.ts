export const ABOVE_VIEWPORT_PENALTY = 1_000_000;

export function postViewportPriority(
  rect: Pick<DOMRect, 'top' | 'bottom' | 'height'>,
  viewportHeight: number,
): number {
  if (rect.bottom <= 0) {
    return ABOVE_VIEWPORT_PENALTY + (-rect.bottom);
  }
  const postCenter = rect.top + rect.height / 2;
  return Math.abs(postCenter - viewportHeight);
}

export interface TooltipHorizontalPosition {
  left?: number;
  right?: number;
}

export function tooltipHorizontalPosition(
  button: Pick<DOMRect, 'left' | 'right' | 'width'>,
  tooltipWidth: number,
  viewportWidth: number,
  edgeMargin = 8,
): TooltipHorizontalPosition {
  const margin = Math.min(edgeMargin, Math.max(0, viewportWidth / 2));
  const availableWidth = Math.max(0, viewportWidth - margin * 2);
  const effectiveTooltipWidth = Math.min(Math.max(0, tooltipWidth), availableWidth);

  if (button.right - effectiveTooltipWidth >= margin) {
    return { right: Math.max(margin, viewportWidth - button.right) };
  }
  if (button.left + effectiveTooltipWidth <= viewportWidth - margin) {
    return { left: Math.max(margin, button.left) };
  }

  const buttonCenter = button.left + button.width / 2;
  const idealLeft = buttonCenter - effectiveTooltipWidth / 2;
  const maxLeft = Math.max(margin, viewportWidth - margin - effectiveTooltipWidth);
  return { left: Math.min(Math.max(margin, idealLeft), maxLeft) };
}

export function tooltipContentMaxHeight(
  viewportHeight: number,
  edgeMargin = 8,
  outerBorder = 2,
): number {
  return Math.max(0, viewportHeight - edgeMargin * 2 - outerBorder);
}

/** Below the button, so the post stays readable, unless only above has room. */
export function tooltipVerticalPosition(
  button: Pick<DOMRect, 'top' | 'bottom'>,
  tooltipHeight: number,
  viewportHeight: number,
  gap = 4,
  edgeMargin = 8,
): number {
  const margin = Math.min(edgeMargin, Math.max(0, viewportHeight / 2));
  const height = Math.max(0, tooltipHeight);
  const above = button.top - gap - height;
  const below = button.bottom + gap;
  if (below + height <= viewportHeight - margin) return below;
  if (above >= margin) return above;
  const roomAbove = button.top - gap - margin;
  const roomBelow = viewportHeight - margin - gap - button.bottom;
  const maxTop = Math.max(margin, viewportHeight - margin - height);
  return Math.min(Math.max(margin, roomBelow >= roomAbove ? below : above), maxTop);
}
