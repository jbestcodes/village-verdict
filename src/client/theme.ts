import type * as Phaser from 'phaser';

/**
 * The game's palette. splash.css and game.css repeat these values as CSS custom properties,
 * so change both places together.
 */
export const COLORS = {
  page: '#17151f',
  text: '#f8f2df',
  muted: '#d8d1c2',
  onButton: '#ffffff',
  primary: '#d93900',
  secondary: '#3b324b',
  chosen: '#2e7d32',
  disabledButton: '#2a2436',
  disabledText: '#b8b0c6',
};

export const PAGE_COLOR = 0x17151f;

/** Smallest comfortable tap size, in CSS pixels. */
export const MIN_TOUCH_TARGET_PX = 44;

/** Draw text at the screen's pixel density so it stays sharp on phones. */
const TEXT_RESOLUTION = Math.min(Math.max(globalThis.devicePixelRatio || 1, 1), 3);

export const textStyle = (style: Phaser.Types.GameObjects.Text.TextStyle): Phaser.Types.GameObjects.Text.TextStyle => ({
  resolution: TEXT_RESOLUTION,
  ...style,
});

export const prefersReducedMotion = (): boolean => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
