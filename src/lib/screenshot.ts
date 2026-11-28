import type { Box, RegionInfo } from './types';

export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * Clips viewport-relative boxes against `[0, 0, width, height]` and discards
 * boxes that lie outside the viewport or collapse below 2px in either dimension.
 */
export function visibleBoxesInViewport(boxes: Box[], viewport: ViewportSize): Box[] {
  if (viewport.width <= 0 || viewport.height <= 0) return [];
  const visible: Box[] = [];
  for (const [x, y, width, height] of boxes) {
    if (width <= 1 || height <= 1) continue;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(viewport.width, x + width);
    const bottom = Math.min(viewport.height, y + height);
    const clippedWidth = right - left;
    const clippedHeight = bottom - top;
    if (clippedWidth <= 1 || clippedHeight <= 1) continue;
    visible.push([left, top, clippedWidth, clippedHeight]);
  }
  return visible;
}

export function hasVisibleRegionBoxes(regions: RegionInfo[], viewport: ViewportSize): boolean {
  return regions.some((region) => visibleBoxesInViewport(region.boxes, viewport).length > 0);
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Decodes, downscales, and annotates a single visible-tab screenshot off the page's
 * main thread using `OffscreenCanvas` and `createImageBitmap`, avoiding any scroll
 * hijacking or layout thrashing on the target page.
 */
export async function annotateViewportScreenshot(
  dataUrl: string,
  viewport: ViewportSize,
  regions: RegionInfo[],
): Promise<string | undefined> {
  if (viewport.width <= 0 || viewport.height <= 0) return undefined;
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return undefined;
  }

  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const maxWidth = 1_280;
    const ratio = Math.min(1, maxWidth / Math.max(1, bitmap.width));
    const outWidth = Math.max(1, Math.round(bitmap.width * ratio));
    const outHeight = Math.max(1, Math.round(bitmap.height * ratio));

    const canvas = new OffscreenCanvas(outWidth, outHeight);
    const context = canvas.getContext('2d');
    if (!context) return undefined;

    context.drawImage(bitmap, 0, 0, outWidth, outHeight);

    const scaleX = outWidth / viewport.width;
    const scaleY = outHeight / viewport.height;
    const scale = Math.min(scaleX, scaleY);

    context.lineWidth = Math.max(2, Math.round(2 * scale));
    context.strokeStyle = '#e11d48';
    const fontSize = Math.max(11, Math.round(14 * scale));
    context.font = `${fontSize}px sans-serif`;
    context.textBaseline = 'top';
    const labelHeight = Math.max(16, Math.round(20 * scale));
    const labelPadding = Math.max(4, Math.round(4 * scale));

    for (const region of regions) {
      const visible = visibleBoxesInViewport(region.boxes, viewport);
      if (visible.length === 0) continue;
      const label = region.id.toUpperCase();
      const labelWidth = Math.ceil(context.measureText(label).width + labelPadding * 2);
      for (const [x, y, width, height] of visible) {
        const left = x * scaleX;
        const top = y * scaleY;
        const boxWidth = width * scaleX;
        const boxHeight = height * scaleY;
        context.strokeRect(left, top, boxWidth, boxHeight);

        const badgeLeft = Math.max(0, Math.min(outWidth - labelWidth, left + boxWidth - labelWidth));
        const badgeTop = Math.max(0, Math.min(outHeight - labelHeight, top));
        context.fillStyle = '#e11d48';
        context.fillRect(badgeLeft, badgeTop, labelWidth, labelHeight);
        context.fillStyle = '#fff';
        context.fillText(label, badgeLeft + labelPadding, badgeTop + Math.max(1, Math.round(2 * scale)));
      }
    }

    const encoded = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    const buffer = await encoded.arrayBuffer();
    const base64 = uint8ToBase64(new Uint8Array(buffer));
    return `data:image/jpeg;base64,${base64}`;
  } finally {
    bitmap.close();
  }
}
