import { requestExpandedMode, showToast } from '@devvit/web/client';
import type { JoinLobbyResult } from '../shared/api';
import { trpc } from './trpc';

const startButton = document.getElementById('start-button');

if (!(startButton instanceof HTMLButtonElement)) {
  throw new Error('Join Game button was not found');
}

startButton.addEventListener('click', (event) => {
  void joinAndOpenGame(event);
});

const joinMessage = (result: JoinLobbyResult): string => {
  if (result.joined) return 'You joined the village.';
  if (result.reason === 'already_joined') return "You're already in this village.";
  if (result.reason === 'full') return 'This village is full. You can watch this round and join the next one.';
  return 'A round is already under way. You can watch it and join the next one.';
};

const joinAndOpenGame = async (event: MouseEvent): Promise<void> => {
  startButton.disabled = true;
  startButton.textContent = 'Joining...';

  try {
    const result = await trpc.lobby.join.mutate();
    showToast(joinMessage(result));
    // Open the game either way: players see their lobby, everyone else can watch.
    requestExpandedMode(event, 'game');
  } catch (error) {
    console.error('Failed to join lobby:', error);
    showToast('Could not join the game. Please try again.');
  } finally {
    startButton.disabled = false;
    startButton.textContent = 'Join Game';
  }
};
