import { describe, expect, it } from 'vitest';
import {
  ABOVE_VIEWPORT_PENALTY,
  postViewportPriority,
  tooltipContentMaxHeight,
  tooltipHorizontalPosition,
  tooltipVerticalPosition,
} from '../../src/content/geometry.js';

describe('postViewportPriority', () => {
  it('prioritizes posts just below the fold over posts at the top', () => {
    const top = postViewportPriority({ top: 0, bottom: 200, height: 200 }, 800);
    const belowFold = postViewportPriority({ top: 780, bottom: 980, height: 200 }, 800);
    expect(belowFold).toBeLessThan(top);
  });

  it('heavily penalizes posts already scrolled above the viewport', () => {
    expect(postViewportPriority({ top: -300, bottom: -100, height: 200 }, 800))
      .toBe(ABOVE_VIEWPORT_PENALTY + 100);
  });
});

describe('tooltipHorizontalPosition', () => {
  it('right-aligns when the tooltip fits to the button left', () => {
    expect(tooltipHorizontalPosition({ left: 700, right: 730, width: 30 }, 260, 800))
      .toEqual({ right: 70 });
  });

  it('left-aligns when only the button right side has room', () => {
    expect(tooltipHorizontalPosition({ left: 20, right: 50, width: 30 }, 260, 800))
      .toEqual({ left: 20 });
  });

  it('centers inside the window when neither side fits', () => {
    expect(tooltipHorizontalPosition({ left: 145, right: 175, width: 30 }, 300, 320)).toEqual({ left: 10 });
    expect(tooltipHorizontalPosition({ left: 70, right: 100, width: 30 }, 220, 180)).toEqual({ left: 8 });
  });
});

describe('tooltipVerticalPosition', () => {
  it('opens below, leaving the post readable', () => {
    expect(tooltipVerticalPosition({ top: 400, bottom: 430 }, 200, 800)).toBe(434);
  });

  it('opens above when the bottom edge would clip', () => {
    expect(tooltipVerticalPosition({ top: 700, bottom: 730 }, 200, 800)).toBe(496);
  });

  it('keeps an oversized menu inside a short window', () => {
    expect(tooltipVerticalPosition({ top: 140, bottom: 170 }, 500, 300)).toBe(8);
  });

  it('bounds scrollable tooltip content inside both viewport margins', () => {
    expect(tooltipContentMaxHeight(300)).toBe(282);
    expect(tooltipContentMaxHeight(10)).toBe(0);
  });
});
