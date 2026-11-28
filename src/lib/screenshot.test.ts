import { describe, expect, it } from 'vitest';
import { visibleBoxesInViewport } from './screenshot';
import type { Box } from './types';

describe('visibleBoxesInViewport', () => {
  const viewport = { width: 1200, height: 800 };

  it('keeps boxes that lie fully inside the viewport', () => {
    const boxes: Box[] = [[10, 20, 300, 100]];
    expect(visibleBoxesInViewport(boxes, viewport)).toEqual([[10, 20, 300, 100]]);
  });

  it('clips boxes partially extending past any edge of the viewport', () => {
    const boxes: Box[] = [
      [-50, -20, 200, 120],
      [1100, 750, 200, 150],
    ];
    expect(visibleBoxesInViewport(boxes, viewport)).toEqual([
      [0, 0, 150, 100],
      [1100, 750, 100, 50],
    ]);
  });

  it('drops boxes completely outside the viewport', () => {
    const boxes: Box[] = [
      [0, -200, 400, 150],
      [0, 850, 400, 150],
      [-300, 100, 200, 100],
      [1300, 100, 200, 100],
    ];
    expect(visibleBoxesInViewport(boxes, viewport)).toEqual([]);
  });

  it('drops degenerate or nearly invisible boxes', () => {
    const boxes: Box[] = [
      [10, 10, 1, 50],
      [10, 10, 50, 1],
      [1199, 10, 20, 50],
      [10, 799, 50, 20],
    ];
    expect(visibleBoxesInViewport(boxes, viewport)).toEqual([]);
  });
});
