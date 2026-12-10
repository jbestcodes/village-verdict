import { showToast } from '@devvit/web/client';
import { Scene } from 'phaser';
import * as Phaser from 'phaser';
import type { CompletedGame } from '../../shared/api';
import { announce, setActions } from '../a11y';
import { addButtonFeedback, fadeSceneIn } from '../animations/uiAnimations';
import { listenForResize } from '../resize';
import { COLORS, PAGE_COLOR, textStyle } from '../theme';
import { trpc } from '../trpc';

type GameOverData = { completedGame?: CompletedGame };

export class GameOver extends Scene {
  private background: Phaser.GameObjects.Image | null = null;
  private titleText: Phaser.GameObjects.Text | null = null;
  private summaryText: Phaser.GameObjects.Text | null = null;
  private playAgainButton: Phaser.GameObjects.Text | null = null;
  private backButton: Phaser.GameObjects.Text | null = null;
  private completedGame: CompletedGame | null = null;
  private isBusy = false;

  constructor() {
    super('GameOver');
  }

  init(data: GameOverData): void {
    this.completedGame = data.completedGame ?? null;
    this.isBusy = false;
  }

  create(): void {
    this.cameras.main.setBackgroundColor(PAGE_COLOR);
    this.background = this.add.image(0, 0, 'background').setOrigin(0).setAlpha(0.38);
    this.titleText = this.add
      .text(0, 0, this.getTitle(), textStyle({ fontFamily: 'Arial Black', fontSize: '54px', color: COLORS.text, stroke: COLORS.page, strokeThickness: 8, align: 'center' }))
      .setOrigin(0.5);
    this.summaryText = this.add
      .text(0, 0, this.getSummary(), textStyle({ fontFamily: 'Arial', fontSize: '26px', color: COLORS.text, align: 'center', lineSpacing: 10, wordWrap: { width: 720 } }))
      .setOrigin(0.5, 0);
    this.playAgainButton = this.makeButton('Play Again', COLORS.primary, () => void this.playAgain());
    this.backButton = this.makeButton('Back to the village', COLORS.secondary, () => void this.backToVillage());
    listenForResize(this, (width, height) => this.updateLayout(width, height));
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => setActions([]));
    this.updateLayout(this.scale.width, this.scale.height);
    announce(`${this.getTitle()}. ${this.getSummary()}`);
    setActions([
      { label: 'Play Again', onPress: () => void this.playAgain() },
      { label: 'Back to the village', onPress: () => void this.backToVillage() },
    ]);
    fadeSceneIn(this);
  }

  private makeButton(label: string, background: string, action: () => void): Phaser.GameObjects.Text {
    const button = this.add
      .text(0, 0, label, textStyle({ fontFamily: 'Arial Black', fontSize: '23px', color: COLORS.onButton, backgroundColor: background, padding: { x: 28, y: 18 } }))
      .setOrigin(0.5);
    addButtonFeedback(this, button, action, () => this.getScaleFactor());
    return button;
  }

  private async playAgain(): Promise<void> {
    if (this.isBusy) return;
    this.isBusy = true;
    this.playAgainButton?.setText('Joining...');
    try {
      const result = await trpc.lobby.playAgain.mutate();
      if (result.joined || result.reason === 'already_joined') {
        this.scene.start('Game');
        return;
      }
      showToast(result.reason === 'full' ? 'The new village is full.' : 'The new game has already started.');
    } catch (error) {
      console.error('Failed to join new game:', error);
      showToast('Could not join the new game. Please try again.');
    } finally {
      this.isBusy = false;
      this.playAgainButton?.setText('Play Again');
    }
  }

  /** Clears this result so the player can watch the village without joining the next game. */
  private async backToVillage(): Promise<void> {
    if (this.isBusy) return;
    this.isBusy = true;
    try {
      await trpc.lobby.dismissCompletedGame.mutate();
      this.scene.start('Game');
    } catch (error) {
      console.error('Failed to leave results:', error);
      showToast('Could not go back to the village. Please try again.');
      this.isBusy = false;
    }
  }

  private getTitle(): string {
    if (!this.completedGame) return 'Game over';
    return this.completedGame.winningSide === 'VILLAGERS' ? 'The villagers win' : 'The odd one out wins';
  }

  private getSummary(): string {
    const game = this.completedGame;
    if (!game) return 'The game has finished.';
    const vote = game.eliminatedUsername === null
      ? 'The vote was tied, so nobody was voted out.'
      : `The village voted out u/${game.eliminatedUsername}.`;
    return `${vote}\n\nThe odd one out was u/${game.differentWordUsername}.\n\nMost players had: ${game.majorityWord}\nThe odd one out had: ${game.differentWord}`;
  }

  /** Never drops below 0.72, which keeps the 64px-tall buttons above the 44px tap minimum. */
  private getScaleFactor(): number {
    return Math.max(0.72, Math.min(this.scale.width / 1024, this.scale.height / 768, 1));
  }

  private updateLayout(width: number, height: number): void {
    this.cameras.resize(width, height);
    const scale = this.getScaleFactor();
    const wrap = Math.min(width * 0.86, 720) / scale;
    this.background?.setDisplaySize(width, height);
    this.titleText?.setPosition(width / 2, height * 0.14).setScale(scale).setWordWrapWidth(wrap);
    const back = this.backButton;
    const play = this.playAgainButton;
    if (!back || !play) return;
    const backHalf = (back.height * scale) / 2;
    const playHalf = (play.height * scale) / 2;
    back.setPosition(width / 2, height - 16 * scale - backHalf).setScale(scale);
    play.setPosition(width / 2, back.y - backHalf - 12 * scale - playHalf).setScale(scale);
    const titleBottom = (this.titleText?.y ?? 0) + ((this.titleText?.height ?? 0) * scale) / 2;
    this.summaryText?.setPosition(width / 2, titleBottom + 24 * scale).setScale(scale).setWordWrapWidth(wrap);
  }
}
