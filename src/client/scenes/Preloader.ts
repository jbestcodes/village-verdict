import { Scene } from 'phaser';
import { fadeToScene } from '../animations/uiAnimations';

/** Boot already loaded the only asset (the background), so this just hands over to the menu. */
export class Preloader extends Scene {
  constructor() {
    super('Preloader');
  }

  create(): void {
    fadeToScene(this, 'MainMenu');
  }
}
