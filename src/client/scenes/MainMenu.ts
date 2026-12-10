import { GameObjects, Scene } from 'phaser';
import * as Phaser from 'phaser';
import { announce, setActions } from '../a11y';
import { addAmbientDrift, addButtonFeedback, fadeSceneIn, fadeToScene } from '../animations/uiAnimations';
import { listenForResize } from '../resize';
import { COLORS, textStyle } from '../theme';

const SUBTITLE = "A social deduction game played in this post's comments";
const PROMPT = 'Tap to view the village';

export class MainMenu extends Scene {
  private background: GameObjects.Image | null = null;
  private title: GameObjects.Text | null = null;
  private subtitle: GameObjects.Text | null = null;
  private prompt: GameObjects.Text | null = null;
  private isLeaving = false;

  constructor() {
    super('MainMenu');
  }

  init(): void {
    this.background = null;
    this.title = null;
    this.subtitle = null;
    this.prompt = null;
    this.isLeaving = false;
  }

  create(): void {
    this.refreshLayout();
    listenForResize(this, () => this.refreshLayout());
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => setActions([]));
    announce(`Village Verdict. ${SUBTITLE}.`);
    setActions([{ label: 'View the village', onPress: () => this.openGame() }]);

    fadeSceneIn(this);
    this.input.once('pointerdown', () => this.openGame());
  }

  /** Text scales with the screen but never below 0.72, so the prompt stays readable and tappable on phones. */
  private scaleFactor(): number {
    return Math.max(0.72, Math.min(this.scale.width / 1024, this.scale.height / 768, 1));
  }

  private refreshLayout(): void {
    const { width, height } = this.scale;
    const scale = this.scaleFactor();
    const wrap = Math.min(width * 0.86, 720) / scale;

    this.cameras.resize(width, height);

    if (!this.background) {
      this.background = this.add.image(0, 0, 'background').setOrigin(0).setAlpha(0.34);
    }
    this.background.setDisplaySize(width, height);

    if (!this.title) {
      this.title = this.add
        .text(0, 0, 'Village Verdict', textStyle({ fontFamily: 'Arial Black', fontSize: '44px', color: COLORS.text, stroke: COLORS.page, strokeThickness: 6, align: 'center' }))
        .setOrigin(0.5);
    }
    this.title.setPosition(width / 2, height * 0.38).setScale(scale).setWordWrapWidth(wrap);

    if (!this.subtitle) {
      this.subtitle = this.add
        .text(0, 0, SUBTITLE, textStyle({ fontFamily: 'Arial', fontSize: '24px', color: COLORS.muted, align: 'center' }))
        .setOrigin(0.5);
    }
    this.subtitle.setPosition(width / 2, height * 0.5).setScale(scale).setWordWrapWidth(wrap);

    if (!this.prompt) {
      this.prompt = this.add
        .text(0, 0, PROMPT, textStyle({ fontFamily: 'Arial Black', fontSize: '26px', color: COLORS.onButton, backgroundColor: COLORS.primary, padding: { x: 24, y: 18 } }))
        .setOrigin(0.5);
      addButtonFeedback(this, this.prompt, () => this.openGame(), () => this.scaleFactor());
    }
    this.prompt.setPosition(width / 2, height * 0.66).setScale(scale);
    if (!this.background.getData('drifting')) {
      this.background.setData('drifting', true);
      addAmbientDrift(this, this.background);
    }
  }

  private openGame(): void {
    if (this.isLeaving) {
      return;
    }

    this.isLeaving = true;
    fadeToScene(this, 'Game');
  }
}
