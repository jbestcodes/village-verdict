import * as Phaser from 'phaser';

/**
 * Calls `onResize` whenever the game canvas changes size, and stops when the scene shuts down.
 * Phaser's scale manager outlives scenes, so a plain `scale.on('resize')` keeps firing into a
 * stopped scene and piles up a new listener each time the scene restarts.
 */
export const listenForResize = (scene: Phaser.Scene, onResize: (width: number, height: number) => void): void => {
  const handler = (size: Phaser.Structs.Size): void => onResize(size.width, size.height);
  scene.scale.on('resize', handler);
  scene.events.once(Phaser.Scenes.Events.SHUTDOWN, () => scene.scale.off('resize', handler));
};
