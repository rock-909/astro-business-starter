import type { Page } from '@playwright/test';

declare global {
  interface Window {
    /** Any CSS colour (the theme tokens are OKLCH) as sRGB 0-255 channels plus 0-255 alpha. */
    rgba(color: string): number[];
  }
}

export type RgbChannels = readonly [number, number, number] | readonly number[];

// Computed styles keep OKLCH as written, so colours are read back through a 1x1 canvas pixel.
export const installColorProbe = (page: Page) =>
  page.addInitScript(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    window.rgba = (color) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
  });

export function relativeLuminance(rgb: RgbChannels): number {
  const [r, g, b] = rgb.slice(0, 3).map((value) => {
    const channel = Number(value) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrastRatio(fg: RgbChannels, bg: RgbChannels): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Measures WCAG 2.1 contrast ratio between two CSS colour strings using the installed probe. */
export async function measureContrast(
  page: Page,
  fgColor: string,
  bgColor: string,
): Promise<number> {
  const [fg, bg] = await page.evaluate(
    ([fgValue, bgValue]) => [window.rgba(fgValue), window.rgba(bgValue)] as const,
    [fgColor, bgColor] as const,
  );
  return contrastRatio(fg, bg);
}
