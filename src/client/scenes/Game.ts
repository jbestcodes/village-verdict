import { navigateTo, showToast } from '@devvit/web/client';
import { Scene } from 'phaser';
import * as Phaser from 'phaser';
import type { CompletedGame, JoinLobbyResult, LobbyState, PlayerSecretWord, SubmitVoteResult, VotingPlayer, VotingState } from '../../shared/api';
import { announce, setActions, type AccessibleAction } from '../a11y';
import { addButtonFeedback, fadeSceneIn } from '../animations/uiAnimations';
import { listenForResize } from '../resize';
import { COLORS, MIN_TOUCH_TARGET_PX, PAGE_COLOR, textStyle } from '../theme';
import { trpc } from '../trpc';

/** How often to ask the server for news when nothing is about to change. */
const REFRESH_INTERVAL_MS = 3_000;
const BUTTON_FONT_SIZE = '23px';
/** Vertical padding that keeps buttons at least 44px tall even at the smallest scale. */
const BUTTON_PADDING_Y = 18;
const VOTE_GAP = 12;
const VOTE_PADDING_X = 16;
const EDGE_MARGIN = 16;

type ButtonAction = { label: string; onPress: () => void };
type ScreenOptions = { word?: string; spoken?: string };
type VoteLabel = { prefix: string; name: string; suffix: string };

const joinLabel = (label: VoteLabel | undefined, name = label?.name ?? ''): string => `${label?.prefix ?? ''}${name}${label?.suffix ?? ''}`;

/** Trims the username (never the check mark or "(you)") until the button fits `maxWidth`. */
const shortenToFit = (button: Phaser.GameObjects.Text, label: VoteLabel, maxWidth: number): void => {
  let keep = label.name.length;
  while (button.width > maxWidth && keep > 4) {
    keep -= 1;
    button.setText(joinLabel(label, `${label.name.slice(0, keep)}…`));
  }
};

export class Game extends Scene {
  private title: Phaser.GameObjects.Text | null = null;
  private message: Phaser.GameObjects.Text | null = null;
  private word: Phaser.GameObjects.Text | null = null;
  private detail: Phaser.GameObjects.Text | null = null;
  private primaryButton: Phaser.GameObjects.Text | null = null;
  private secondaryButton: Phaser.GameObjects.Text | null = null;
  private primaryAction: (() => void) | null = null;
  private secondaryAction: (() => void) | null = null;
  private voteButtons: Phaser.GameObjects.Text[] = [];
  private voteLayoutKey = '';
  private voteScale = 1;
  private lobby: LobbyState | null = null;
  private prompt: PlayerSecretWord | null = null;
  private voting: VotingState | null = null;
  private isSubmittingVote = false;
  private isLoading = false;
  private lastLoadedAt = 0;

  constructor() { super('Game'); }

  // Phaser reuses the scene instance, so drop the previous round's state when it restarts.
  init(): void {
    this.voteButtons = [];
    this.voteLayoutKey = '';
    this.lobby = null;
    this.prompt = null;
    this.voting = null;
    this.isSubmittingVote = false;
    this.isLoading = false;
    this.lastLoadedAt = 0;
  }

  create(): void {
    this.cameras.main.setBackgroundColor(PAGE_COLOR);
    this.add.image(0, 0, 'background').setOrigin(0).setAlpha(0.24).setDisplaySize(this.scale.width, this.scale.height);
    this.title = this.add.text(0, 0, 'Village Verdict', textStyle({ fontFamily: 'Arial Black', fontSize: '36px', color: COLORS.text })).setOrigin(0.5);
    this.message = this.add.text(0, 0, '', textStyle({ fontFamily: 'Arial Black', fontSize: '28px', color: COLORS.text, align: 'center', wordWrap: { width: 720 } })).setOrigin(0.5);
    this.word = this.add.text(0, 0, '', textStyle({ fontFamily: 'Arial Black', fontSize: '52px', color: COLORS.text, stroke: COLORS.primary, strokeThickness: 2, align: 'center' })).setOrigin(0.5);
    this.detail = this.add.text(0, 0, '', textStyle({ fontFamily: 'Arial', fontSize: '21px', color: COLORS.muted, align: 'center', lineSpacing: 6, wordWrap: { width: 720 } })).setOrigin(0.5, 0);
    this.primaryButton = this.makeButton('', COLORS.primary, COLORS.onButton, () => this.primaryAction?.(), () => this.scaleFactor());
    this.secondaryButton = this.makeButton('', COLORS.secondary, COLORS.onButton, () => this.secondaryAction?.(), () => this.scaleFactor());
    listenForResize(this, () => this.layout());
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => setActions([]));
    // Scene timers stop automatically when the scene shuts down.
    this.time.addEvent({ delay: 1000, loop: true, callback: () => this.tick() });
    this.layout();
    fadeSceneIn(this);
    void this.loadGameState();
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  /** Redraws countdowns every second, and fetches early when the current phase should be over. */
  private tick(): void {
    const sinceLoad = Date.now() - this.lastLoadedAt;
    if (sinceLoad >= REFRESH_INTERVAL_MS || (this.isPhaseOverdue() && sinceLoad >= 1_000)) void this.loadGameState();
    this.render();
  }

  private isPhaseOverdue(): boolean {
    const endsAt = this.currentPhaseEndsAt();
    return endsAt !== null && new Date(endsAt).getTime() <= Date.now();
  }

  private currentPhaseEndsAt(): string | null {
    const lobby = this.lobby;
    if (!lobby) return null;
    if (lobby.gameState === 'SECRET_WORD') return lobby.wordRevealEndsAt;
    if (lobby.gameState === 'DISCUSSION') return lobby.discussionEndsAt;
    if (lobby.gameState === 'VOTING') return this.voting?.votingEndsAt ?? null;
    if (lobby.gameState === 'RESULTS') return this.voting?.resultsEndsAt ?? null;
    return null;
  }

  private async loadGameState(): Promise<void> {
    if (this.isLoading) return;
    this.isLoading = true;
    this.lastLoadedAt = Date.now();
    try {
      const currentLobby = await trpc.lobby.get.query();
      if (currentLobby.completedGame) return this.startGameOver(currentLobby.completedGame);
      if (currentLobby.gameId !== this.lobby?.gameId) this.prompt = null;
      this.lobby = currentLobby;

      if (currentLobby.gameState === 'SECRET_WORD' || currentLobby.gameState === 'DISCUSSION') {
        const prompt = await trpc.prompt.current.query();
        this.prompt = prompt.prompt ?? this.prompt;
      }

      if (currentLobby.gameState === 'VOTING' || currentLobby.gameState === 'RESULTS') {
        const voting = await trpc.voting.getVotingState.query();
        this.voting = voting.gameState === currentLobby.gameState ? voting : null;
      }

      this.render();
    } catch (error) {
      console.error('Failed to load game:', error);
    } finally {
      this.isLoading = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Screens
  // ---------------------------------------------------------------------------

  private render(): void {
    if (!this.lobby) return;
    const state = this.lobby.gameState;
    if (state !== 'VOTING') this.clearVoteButtons();
    if (state === 'WAITING') return this.renderWaiting();
    if (state === 'READY') return this.renderReady();
    if (state === 'SECRET_WORD') return this.renderSecretWord();
    if (state === 'DISCUSSION') return this.renderDiscussion();
    if (state === 'VOTING') return this.renderVoting();
    if (state === 'RESULTS') return this.renderResults();
    if (state === 'PLAY_AGAIN') return this.renderPlayAgain();
  }

  private renderWaiting(): void {
    const lobby = this.lobby;
    if (!lobby) return;
    const heading = 'Waiting for more players';
    const count = `${lobby.players.length} of ${lobby.minPlayers} players needed to start`;

    if (!lobby.hasJoined) {
      this.showScreen(heading, `${count}\n\nJoin to be dealt a secret word when the round starts.`);
      this.setButtons(lobby.players.length >= lobby.maxPlayers ? null : { label: 'Join Game', onPress: () => void this.join() }, null);
      return;
    }

    const leave: ButtonAction = { label: 'Leave Game', onPress: () => void this.leave() };
    if (this.isWaitingExpired()) {
      this.showScreen(heading, `${count}\n\nNobody else has joined yet. Keep waiting, or share the post to find more players.`);
      this.setButtons({ label: 'Keep Waiting', onPress: () => void this.keepWaiting() }, leave);
      return;
    }

    const stable = `${count}\n\nYou're in. The round starts as soon as enough players join.`;
    const timer = lobby.waitingEndsAt ? `\nChecking again ${this.countdown(lobby.waitingEndsAt)}` : '';
    this.showScreen(heading, `${stable}${timer}`, { spoken: `${heading}. ${stable}` });
    this.setButtons(null, leave);
  }

  private renderReady(): void {
    this.showScreen('Round starting', 'Dealing out the secret words...');
    this.setButtons(null, null);
  }

  private renderSecretWord(): void {
    const lobby = this.lobby;
    if (!lobby?.hasJoined) return this.renderSpectating('A round is starting');
    const word = this.prompt?.secretWord ?? 'Dealing your word...';
    const stable = 'Describe it in the discussion thread without saying it.\nOne player has a slightly different word. Work out who.';
    this.showScreen('Your secret word', `${stable}\n\nDiscussion opens ${this.countdown(lobby.wordRevealEndsAt)}`, {
      word,
      spoken: `Your secret word is ${word}. ${stable}`,
    });
    this.setButtons({ label: 'Open Discussion', onPress: () => this.openDiscussion() }, null);
  }

  private renderDiscussion(): void {
    const lobby = this.lobby;
    if (!lobby?.hasJoined) return this.renderSpectating('The village is discussing');
    const word = this.prompt?.secretWord ?? 'Dealing your word...';
    const stable = "Reply to the round's comment thread.";
    this.showScreen('Discussion', `${stable}\nVoting starts ${this.countdown(lobby.discussionEndsAt)}`, {
      word,
      spoken: `Discussion has started. Your word is ${word}. ${stable}`,
    });
    this.setButtons({ label: 'Open Discussion', onPress: () => this.openDiscussion() }, null);
  }

  private renderSpectating(status: string): void {
    this.showScreen(status, 'This round is already under way.\nYou can follow along in the comments and join the next one.');
    this.setButtons({ label: 'Open Discussion', onPress: () => this.openDiscussion() }, null);
  }

  private renderVoting(): void {
    const voting = this.voting;
    if (!voting) {
      this.showScreen('Voting is starting...', '');
      this.setButtons(null, null);
      return;
    }
    const submitted = voting.selectedTarget !== null;
    const stable = !voting.canVote
      ? 'The players are voting.'
      : submitted
        ? `You voted for u/${voting.selectedTarget}. Waiting for the other players.`
        : 'Pick the player you think got the different word.';
    const timer = submitted && voting.canVote ? '' : `\n${voting.canVote ? 'Voting ends' : 'Results'} ${this.countdown(voting.votingEndsAt)}`;
    this.showScreen('Who had the different word?', `${stable}${timer}`, { spoken: `Voting. ${stable}` });
    this.setButtons(null, null);
    this.syncVoteButtons(voting);
  }

  private renderResults(): void {
    const eliminated = this.voting?.gameState === 'RESULTS' ? this.voting.eliminatedUsername : null;
    const outcome = eliminated === null ? 'The vote was tied. Nobody was voted out.' : `The village voted out u/${eliminated}.`;
    this.showScreen('The votes are in', `${outcome}\n\nRevealing the words...`);
    this.setButtons(null, null);
  }

  private renderPlayAgain(): void {
    this.showScreen('Round complete', 'Setting up the next village...');
    this.setButtons(null, null);
  }

  // ---------------------------------------------------------------------------
  // Drawing helpers
  // ---------------------------------------------------------------------------

  /** Places heading, optional big word, and body so they never overlap, and mirrors them for screen readers. */
  private showScreen(heading: string, body: string, options: ScreenOptions = {}): void {
    const { width, height } = this.scale;
    const scale = this.scaleFactor();
    this.message?.setText(heading).setVisible(true).setPosition(width / 2, height * 0.21);
    let bodyTop = height * 0.29;
    if (options.word !== undefined && this.word) {
      this.word.setText(options.word).setVisible(true).setPosition(width / 2, height * 0.34);
      bodyTop = this.word.y + (this.word.height * scale) / 2 + 20 * scale;
    } else {
      this.word?.setVisible(false);
    }
    this.detail?.setText(body).setVisible(body.length > 0).setPosition(width / 2, bodyTop);
    announce(options.spoken ?? (body ? `${heading}. ${body}` : heading));
  }

  /** Shows up to two canvas buttons and the matching keyboard buttons. */
  private setButtons(primary: ButtonAction | null, secondary: ButtonAction | null): void {
    this.primaryAction = primary?.onPress ?? null;
    this.secondaryAction = secondary?.onPress ?? null;
    this.primaryButton?.setText(primary?.label ?? '').setVisible(primary !== null);
    this.secondaryButton?.setText(secondary?.label ?? '').setVisible(secondary !== null);
    this.positionActionButtons();
    if (this.lobby?.gameState !== 'VOTING') setActions([primary, secondary].filter((action): action is ButtonAction => action !== null));
  }

  private positionActionButtons(): void {
    const { width, height } = this.scale;
    const scale = this.scaleFactor();
    const primary = this.primaryButton;
    const secondary = this.secondaryButton;
    if (!primary || !secondary) return;
    const primaryHalf = (primary.height * scale) / 2;
    const secondaryHalf = (secondary.height * scale) / 2;
    const bottom = height - EDGE_MARGIN * scale;
    primary.setPosition(width / 2, bottom - primaryHalf).setScale(scale);
    const secondaryBottom = primary.visible ? primary.y - primaryHalf - 12 * scale : bottom;
    secondary.setPosition(width / 2, secondaryBottom - secondaryHalf).setScale(scale);
  }

  private makeButton(label: string, background: string, color: string, action: () => void, getScale: () => number, paddingX = 28): Phaser.GameObjects.Text {
    const button = this.add
      .text(0, 0, label, textStyle({ fontFamily: 'Arial Black', fontSize: BUTTON_FONT_SIZE, color, backgroundColor: background, align: 'center', padding: { x: paddingX, y: BUTTON_PADDING_Y } }))
      .setOrigin(0.5);
    addButtonFeedback(this, button, action, getScale);
    return button;
  }

  // ---------------------------------------------------------------------------
  // Vote grid
  // ---------------------------------------------------------------------------

  /** Rebuilds the vote buttons only when the choices or screen size change, so taps aren't lost mid-press. */
  private syncVoteButtons(voting: VotingState): void {
    setActions(voting.candidates.map((player): AccessibleAction => ({
      label: `Vote for u/${player.username}${this.voteSuffix(voting, player)}`,
      onPress: () => void this.submitVote(player.username),
      disabled: this.isVoteDisabled(voting, player),
    })));

    const key = JSON.stringify([voting.candidates, voting.selectedTarget, voting.canVote, this.isSubmittingVote, this.scale.width, this.scale.height]);
    if (key === this.voteLayoutKey) return;
    this.voteLayoutKey = key;
    this.clearVoteButtons(false);

    const labels = voting.candidates.map((player): VoteLabel => ({
      prefix: voting.selectedTarget === player.username ? '✓ ' : '',
      name: `u/${player.username}`,
      // The check mark already marks your vote, so the canvas only adds "(you)" to save width.
      suffix: player.isCurrentUser ? ' (you)' : '',
    }));
    this.voteButtons = voting.candidates.map((player, index) => {
      const chosen = voting.selectedTarget === player.username;
      const disabled = this.isVoteDisabled(voting, player);
      const background = chosen ? COLORS.chosen : disabled ? COLORS.disabledButton : COLORS.secondary;
      const color = chosen || !disabled ? COLORS.onButton : COLORS.disabledText;
      const button = this.makeButton(joinLabel(labels[index]), background, color, () => void this.submitVote(player.username), () => this.voteScale, VOTE_PADDING_X);
      if (disabled) button.disableInteractive();
      return button;
    });
    this.layoutVoteGrid(labels);
  }

  /**
   * Fits every candidate on screen without shrinking buttons below the 44px tap size: it adds
   * columns (up to three) before it scales down, and shortens long usernames to fit a column.
   * Screen readers still get the full names from the keyboard buttons.
   */
  private layoutVoteGrid(labels: VoteLabel[]): void {
    const buttons = this.voteButtons;
    if (buttons.length === 0) return;
    const { width, height } = this.scale;
    const baseScale = this.scaleFactor();
    const cellHeight = Math.max(...buttons.map((button) => button.height));
    const naturalWidth = Math.max(...buttons.map((button) => button.width));
    const minScale = Math.min(baseScale, MIN_TOUCH_TARGET_PX / cellHeight);
    const detailBottom = this.detail?.visible ? this.detail.y + this.detail.height * baseScale : height * 0.3;
    const top = detailBottom + 16 * baseScale;
    const availableHeight = height - EDGE_MARGIN * baseScale - top;
    const availableWidth = width - EDGE_MARGIN * 2;
    const rowsFor = (cols: number): number => Math.ceil(buttons.length / cols);
    const heightFits = (cols: number, scale: number): boolean => rowsFor(cols) * (cellHeight + VOTE_GAP) * scale <= availableHeight;
    const widthFits = (cols: number, scale: number): boolean => cols * (naturalWidth + VOTE_GAP) * scale <= availableWidth;
    const options = [1, 2, 3];

    // Prefer: no shortening at full size, then shortened names at full size, then smaller buttons.
    let scale = baseScale;
    let cols = options.find((count) => heightFits(count, baseScale) && widthFits(count, baseScale)) ?? options.find((count) => heightFits(count, baseScale));
    if (cols === undefined) {
      cols = options.find((count) => heightFits(count, minScale)) ?? 3;
      scale = Math.max(minScale, Math.min(baseScale, availableHeight / (rowsFor(cols) * (cellHeight + VOTE_GAP))));
    }
    const columns = cols;
    this.voteScale = scale;

    const columnWidth = Math.min(naturalWidth, (availableWidth / columns - VOTE_GAP * scale) / scale);
    buttons.forEach((button, index) => {
      const label = labels[index];
      if (label) shortenToFit(button, label, columnWidth);
      button.setFixedSize(columnWidth, 0);
    });

    buttons.forEach((button, index) => {
      const row = Math.floor(index / columns);
      const col = index % columns;
      const x = width / 2 + (col - (columns - 1) / 2) * (columnWidth + VOTE_GAP) * scale;
      const y = top + (row + 0.5) * (cellHeight + VOTE_GAP) * scale;
      button.setPosition(x, y).setScale(scale);
    });
  }

  private clearVoteButtons(resetKey = true): void {
    this.voteButtons.forEach((button) => button.destroy());
    this.voteButtons = [];
    if (resetKey) this.voteLayoutKey = '';
  }

  private isVoteDisabled(voting: VotingState, player: VotingPlayer): boolean {
    return voting.selectedTarget !== null || this.isSubmittingVote || !voting.canVote || player.isCurrentUser;
  }

  private voteSuffix(voting: VotingState, player: VotingPlayer): string {
    if (voting.selectedTarget === player.username) return ' (your vote)';
    if (player.isCurrentUser) return ' (you)';
    return '';
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  private isWaitingExpired(): boolean {
    const endsAt = this.lobby?.waitingEndsAt;
    return endsAt !== null && endsAt !== undefined && new Date(endsAt).getTime() <= Date.now();
  }

  private async join(): Promise<void> {
    await this.updateLobby(async () => {
      const result = await trpc.lobby.join.mutate();
      if (!result.joined && result.reason !== 'already_joined') showToast(this.joinError(result));
      return result.lobby;
    });
  }

  private async keepWaiting(): Promise<void> {
    await this.updateLobby(() => trpc.lobby.continueWaiting.mutate());
  }

  private async leave(): Promise<void> {
    await this.updateLobby(async () => {
      const result = await trpc.lobby.leave.mutate();
      if (!result.left && result.reason === 'started') showToast('The round has already started.');
      return result.lobby;
    });
  }

  private async updateLobby(request: () => Promise<LobbyState>): Promise<void> {
    try {
      this.lobby = await request();
    } catch (error) {
      console.error('Failed to update lobby:', error);
      showToast('Something went wrong. Please try again.');
    }
    this.render();
  }

  private async submitVote(username: string): Promise<void> {
    if (this.isSubmittingVote) return;
    this.isSubmittingVote = true;
    this.render();
    try {
      const result = await trpc.voting.submitVote.mutate(username);
      this.voting = result.votingState;
      if (!result.accepted) showToast(this.voteError(result));
    } catch (error) {
      console.error('Failed to submit vote:', error);
      showToast('Could not submit your vote.');
    } finally {
      this.isSubmittingVote = false;
      this.render();
    }
  }

  private joinError(result: JoinLobbyResult): string {
    if (result.reason === 'full') return 'This village is full.';
    if (result.reason === 'started') return 'The round has already started. Join the next one.';
    return 'Could not join the game.';
  }

  private voteError(result: SubmitVoteResult): string {
    if (result.reason === 'already_submitted') return 'You already voted.';
    if (result.reason === 'self_vote') return 'You cannot vote for yourself.';
    return 'Voting is not available.';
  }

  private openDiscussion(): void {
    if (!this.lobby) return;
    navigateTo(this.lobby.discussionUrl ?? `https://www.reddit.com/comments/${this.lobby.postId.replace('t3_', '')}`);
  }

  private countdown(endsAt: string | null | undefined): string {
    return endsAt ? `in ${Math.max(0, Math.ceil((new Date(endsAt).getTime() - Date.now()) / 1000))}s` : 'soon';
  }

  private scaleFactor(): number { return Math.max(0.72, Math.min(this.scale.width / 1024, this.scale.height / 768, 1)); }

  private layout(): void {
    const { width, height } = this.scale;
    this.cameras.resize(width, height);
    const scale = this.scaleFactor();
    const wrap = Math.min(width * 0.86, 720) / scale;
    this.title?.setPosition(width / 2, height * 0.09).setScale(scale);
    this.message?.setScale(scale).setWordWrapWidth(wrap);
    this.word?.setScale(scale).setWordWrapWidth(wrap);
    this.detail?.setScale(scale).setWordWrapWidth(wrap);
    this.voteLayoutKey = '';
    this.render();
    this.positionActionButtons();
  }

  private startGameOver(completedGame: CompletedGame): void { this.scene.start('GameOver', { completedGame }); }
}
