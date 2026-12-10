import { context, reddit, redis } from '@devvit/web/server';
import {
  DISCUSSION_DURATION_MS,
  MAX_PLAYERS,
  MIN_PLAYERS,
  RESULTS_DURATION_MS,
  SECRET_WORD_DURATION_MS,
  VOTING_DURATION_MS,
  WAITING_DURATION_MS,
} from '../shared/gameConfig';
import { isGameState, type GameState } from '../shared/gameState';
import type { CompletedGame, JoinLobbyResult, LeaveLobbyResult, LobbyPlayer, LobbyState, WinningSide } from '../shared/lobby';
import type { PlayerSecretWord } from '../shared/prompt';
import { isRole, type Role } from '../shared/role';
import type { SubmitVoteResult, VotingPlayer, VotingState } from '../shared/voting';
import { getExistingPromptPairForGame, getPromptPairForGame, getSecretWordForPlayer } from './promptService';

// How it fits together
// - Each post has one active game. When a game finishes it is archived and a fresh game replaces it.
// - Phases advance lazily: whichever request notices a phase timer has expired moves the game on.
// - Every phase change is claimed with HSETNX on the game's transition hash, so when several
//   players poll at once exactly one of them performs the change.
// - Players and votes are Redis hashes written with HSETNX, so concurrent joins and votes are never lost.

const KEY_PREFIX = 'village-verdict';
const FINISHED_GAME_TTL_SECONDS = 7 * 24 * 60 * 60;
const ARCHIVE_TTL_SECONDS = 30 * 24 * 60 * 60;

type GameRef = { postId: string; gameId: string };
type GameContext = GameRef & { players: LobbyPlayer[]; gameState: GameState };
type TimerName = 'waiting' | 'secretWord' | 'discussion' | 'voting' | 'results';
type VotingResult = { eliminatedUsername: string | null; winningSide: WinningSide; talliedAt: string };

const activeGameKey = (postId: string): string => `${KEY_PREFIX}:active-game:${postId}`;
const completedGameKey = (postId: string, username: string): string => `${KEY_PREFIX}:completed-game:${postId}:${username}`;
const gameKey = (game: GameRef, name: string): string => `${KEY_PREFIX}:game:${game.postId}:${game.gameId}:${name}`;

// Hash-backed keys use new names so they never collide with the JSON strings older versions stored.
const stateKey = (game: GameRef): string => gameKey(game, 'state');
const playersKey = (game: GameRef): string => gameKey(game, 'player-map');
const rolesKey = (game: GameRef): string => gameKey(game, 'role-map');
const votesKey = (game: GameRef): string => gameKey(game, 'vote-map');
const timersKey = (game: GameRef): string => gameKey(game, 'timer-map');
const transitionsKey = (game: GameRef): string => gameKey(game, 'transition-map');
const resultKey = (game: GameRef): string => gameKey(game, 'result');
const archiveKey = (game: GameRef): string => gameKey(game, 'archive');
const discussionUrlKey = (game: GameRef): string => gameKey(game, 'discussion-url');

// ---------------------------------------------------------------------------
// Public API (called from tRPC procedures)
// ---------------------------------------------------------------------------

export const getCurrentLobby = async (): Promise<LobbyState> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  return toLobbyState(game, username);
};

export const joinCurrentLobby = async (): Promise<JoinLobbyResult> => joinActiveGame();

export const playAgain = async (): Promise<JoinLobbyResult> => joinActiveGame();

export const dismissCompletedGame = async (): Promise<LobbyState> => {
  const username = await getCurrentUsername();
  const postId = getPostId();
  await redis.del(completedGameKey(postId, username));
  return toLobbyState(await loadSyncedGame(), username);
};

export const leaveCurrentLobby = async (): Promise<LeaveLobbyResult> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  if (!isPlayer(game, username)) return { lobby: await toLobbyState(game, username), left: false, reason: 'not_joined' };
  if (game.gameState !== 'WAITING') return { lobby: await toLobbyState(game, username), left: false, reason: 'started' };

  await redis.hDel(playersKey(game), [username]);
  const nextGame: GameContext = { ...game, players: game.players.filter((player) => player.username !== username) };
  await resetWaitingTimer(nextGame);
  return { lobby: await toLobbyState(nextGame, username), left: true };
};

export const continueWaiting = async (): Promise<LobbyState> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  await resetWaitingTimer(game);
  return toLobbyState(game, username);
};

export const getCurrentPlayerPrompt = async (): Promise<{ prompt: PlayerSecretWord | null }> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  if (!isRoleVisibleState(game.gameState) || !isPlayer(game, username)) return { prompt: null };
  const role = (await readRoles(game))[username];
  if (!role) return { prompt: null };
  return { prompt: await getSecretWordForPlayer(game.postId, game.gameId, role) };
};

export const getVotingState = async (): Promise<VotingState> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  return buildVotingState(game, username);
};

export const submitCurrentVote = async (targetPlayer: string): Promise<SubmitVoteResult> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  const rejected = async (reason: NonNullable<SubmitVoteResult['reason']>): Promise<SubmitVoteResult> => ({
    votingState: await buildVotingState(game, username),
    accepted: false,
    reason,
  });

  if (game.gameState !== 'VOTING') return rejected('not_voting');
  if (!isPlayer(game, username)) return rejected('not_joined');
  if (targetPlayer === username) return rejected('self_vote');
  if (!isPlayer(game, targetPlayer)) return rejected('target_not_alive');

  const added = await redis.hSetNX(votesKey(game), username, targetPlayer);
  if (added !== 1) return rejected('already_submitted');

  // Ends voting early if this was the last vote.
  const nextGame = await syncGameState(game);
  return { votingState: await buildVotingState(nextGame, username), accepted: true };
};

// ---------------------------------------------------------------------------
// Joining
// ---------------------------------------------------------------------------

const joinActiveGame = async (): Promise<JoinLobbyResult> => {
  const username = await getCurrentUsername();
  const game = await loadSyncedGame();
  const reject = async (reason: NonNullable<JoinLobbyResult['reason']>, current: GameContext = game): Promise<JoinLobbyResult> => ({
    lobby: await toLobbyState(current, username),
    joined: false,
    reason,
  });

  if (isPlayer(game, username)) return reject('already_joined');
  if (game.gameState !== 'WAITING') return reject('started');
  if (game.players.length >= MAX_PLAYERS) return reject('full');

  const added = await redis.hSetNX(playersKey(game), username, new Date().toISOString());
  if (added !== 1) return reject('already_joined');

  // Several players may have taken the last seats in the same instant. Everyone ranks the roster
  // the same way, so only the latest arrivals step back out.
  const roster = await readPlayers(game);
  if (roster.findIndex((player) => player.username === username) >= MAX_PLAYERS) {
    await redis.hDel(playersKey(game), [username]);
    return reject('full');
  }

  const joinedGame = await loadGame(game.postId);
  // The round may have started between our checks and our write; if we weren't dealt in, back out.
  if (!isPlayer(joinedGame, username)) {
    await redis.hDel(playersKey(game), [username]);
    return reject('started', joinedGame);
  }

  await redis.del(completedGameKey(game.postId, username));
  await resetWaitingTimer(joinedGame);
  // Starts the round straight away if this player reached the minimum.
  const nextGame = await syncGameState(joinedGame);
  return { lobby: await toLobbyState(nextGame, username), joined: true };
};

// ---------------------------------------------------------------------------
// Loading and phase progression
// ---------------------------------------------------------------------------

const loadSyncedGame = async (): Promise<GameContext> => syncGameState(await loadGame(getPostId()));

const loadGame = async (postId: string): Promise<GameContext> => {
  const gameId = (await redis.get(activeGameKey(postId))) ?? (await createFirstGame(postId));
  const ref: GameRef = { postId, gameId };
  const [players, gameState] = await Promise.all([readPlayers(ref), readGameState(ref)]);
  if (gameState === 'WAITING') return { ...ref, players, gameState };

  // Once the round has started, the roster is whoever received a role.
  const roles = await readRoles(ref);
  return { ...ref, gameState, players: players.filter((player) => roles[player.username] !== undefined) };
};

const createFirstGame = async (postId: string): Promise<string> => {
  await redis.set(activeGameKey(postId), newGameId(), { nx: true });
  const gameId = await redis.get(activeGameKey(postId));
  if (!gameId) throw new Error('Failed to create game');
  return gameId;
};

const newGameId = (): string => `game-${globalThis.crypto.randomUUID()}`;

const syncGameState = async (game: GameContext): Promise<GameContext> => {
  switch (game.gameState) {
    case 'WAITING':
      return game.players.length >= MIN_PLAYERS ? advance(game, 'SECRET_WORD', () => startRound(game)) : game;
    case 'READY':
      // Not used any more; kept so games saved by older versions still move on.
      return advance(game, 'SECRET_WORD', () => startRound(game));
    case 'SECRET_WORD':
      return (await hasTimerEnded(game, 'secretWord'))
        ? advance(game, 'DISCUSSION', () => startTimer(game, 'discussion', DISCUSSION_DURATION_MS))
        : game;
    case 'DISCUSSION':
      return (await hasTimerEnded(game, 'discussion'))
        ? advance(game, 'VOTING', () => startTimer(game, 'voting', VOTING_DURATION_MS))
        : game;
    case 'VOTING':
      return (await isVotingOver(game))
        ? advance(game, 'RESULTS', async () => {
            await tallyVotes(game);
            await startTimer(game, 'results', RESULTS_DURATION_MS);
          })
        : game;
    case 'RESULTS':
      return (await hasTimerEnded(game, 'results')) ? finishGame(game) : game;
    case 'PLAY_AGAIN':
      // Not used any more; older versions left finished games parked here.
      return finishGame(game);
  }
};

/** Moves the game to `nextState` if this request wins the claim; otherwise leaves it for the winner. */
const advance = async (game: GameContext, nextState: GameState, work: () => Promise<void>): Promise<GameContext> => {
  const claimed = await redis.hSetNX(transitionsKey(game), game.gameState, new Date().toISOString());
  if (claimed !== 1) return game;
  try {
    await work();
  } catch (error) {
    // Release the claim so the next request can retry instead of the game stalling forever.
    await redis.hDel(transitionsKey(game), [game.gameState]);
    throw error;
  }
  await redis.set(stateKey(game), nextState);
  return { ...game, gameState: nextState };
};

const startRound = async (game: GameContext): Promise<void> => {
  await Promise.all([
    assignRoles(game),
    getPromptPairForGame(game.postId, game.gameId),
    startTimer(game, 'secretWord', SECRET_WORD_DURATION_MS),
    redis.hDel(timersKey(game), ['waiting']),
    postDiscussionThread(game),
  ]);
};

/** Posts one comment per round for players to reply under, so each round's discussion stays together. */
const postDiscussionThread = async (game: GameContext): Promise<void> => {
  const players = game.players.map((player) => `u/${player.username}`).join(', ');
  const text = [
    'A new Village Verdict round has started.',
    '',
    `Players: ${players}`,
    '',
    "Reply here and describe your secret word without saying it. One of you has a slightly different word, so read the other replies and work out who before the vote.",
  ].join('\n');
  try {
    const comment = await reddit.submitComment({ id: toPostId(game.postId), text });
    const url = comment.permalink.startsWith('http') ? comment.permalink : `https://www.reddit.com${comment.permalink}`;
    await redis.set(discussionUrlKey(game), url);
  } catch (error) {
    // The round still works without the thread; players fall back to the post's comments.
    console.error('Failed to post discussion comment:', error);
  }
};

/** Reddit post id, e.g. t3_abc123. */
type PostId = `t3_${string}`;

const toPostId = (postId: string): PostId => {
  if (!isPostId(postId)) throw new Error(`Unexpected post id: ${postId}`);
  return postId;
};

const isPostId = (value: string): value is PostId => value.startsWith('t3_');

const assignRoles = async (game: GameContext): Promise<void> => {
  const impostorIndex = Math.floor(Math.random() * game.players.length);
  const roles: Record<string, Role> = {};
  game.players.forEach((player, index) => {
    roles[player.username] = index === impostorIndex ? 'IMPOSTOR' : 'VILLAGER';
  });
  await redis.hSet(rolesKey(game), roles);
};

const isVotingOver = async (game: GameContext): Promise<boolean> => {
  if (await hasTimerEnded(game, 'voting')) return true;
  const votes = await readVotes(game);
  return game.players.length > 0 && game.players.every((player) => votes[player.username] !== undefined);
};

const tallyVotes = async (game: GameContext): Promise<VotingResult> => {
  const [votes, roles] = await Promise.all([readVotes(game), readRoles(game)]);
  const counts = new Map<string, number>();
  for (const [voter, target] of Object.entries(votes)) {
    if (voter === target || !isPlayer(game, voter) || !isPlayer(game, target)) continue;
    counts.set(target, (counts.get(target) ?? 0) + 1);
  }

  const mostVotes = Math.max(0, ...counts.values());
  const leaders = [...counts.entries()].filter(([, count]) => count === mostVotes).map(([username]) => username);
  const eliminatedUsername = mostVotes > 0 && leaders.length === 1 ? (leaders[0] ?? null) : null;
  const winningSide: WinningSide = eliminatedUsername !== null && roles[eliminatedUsername] === 'IMPOSTOR' ? 'VILLAGERS' : 'IMPOSTOR';

  const result: VotingResult = { eliminatedUsername, winningSide, talliedAt: new Date().toISOString() };
  await redis.set(resultKey(game), JSON.stringify(result));
  return result;
};

/** Archives the finished game, shows it to everyone who played, and opens a fresh lobby on the post. */
const finishGame = async (game: GameContext): Promise<GameContext> => {
  const claimed = await redis.hSetNX(transitionsKey(game), 'FINISHED', new Date().toISOString());
  if (claimed !== 1) return game;

  const completedGame = await buildCompletedGame(game);
  if (completedGame) {
    await redis.set(archiveKey(game), JSON.stringify(completedGame));
    await redis.expire(archiveKey(game), ARCHIVE_TTL_SECONDS);
    await Promise.all(
      game.players.map(async (player) => {
        const key = completedGameKey(game.postId, player.username);
        await redis.set(key, game.gameId);
        await redis.expire(key, ARCHIVE_TTL_SECONDS);
      })
    );
  }

  const nextGame: GameContext = { postId: game.postId, gameId: newGameId(), players: [], gameState: 'WAITING' };
  await redis.set(activeGameKey(game.postId), nextGame.gameId);
  await expireGameKeys(game);
  return nextGame;
};

const buildCompletedGame = async (game: GameContext): Promise<CompletedGame | null> => {
  if (game.players.length === 0) return null;
  const [roles, storedResult, pair] = await Promise.all([
    readRoles(game),
    readVotingResult(game),
    getExistingPromptPairForGame(game.postId, game.gameId),
  ]);
  const impostor = game.players.find((player) => roles[player.username] === 'IMPOSTOR');
  if (!impostor || !pair) return null;
  const result = storedResult ?? (await tallyVotes(game));
  return {
    gameId: game.gameId,
    majorityWord: pair.villagerWord,
    differentWord: pair.impostorWord,
    differentWordUsername: impostor.username,
    eliminatedUsername: result.eliminatedUsername,
    winningSide: result.winningSide,
    finishedAt: new Date().toISOString(),
  };
};

const expireGameKeys = async (game: GameRef): Promise<void> => {
  const keys = [stateKey, playersKey, rolesKey, votesKey, timersKey, transitionsKey, resultKey, discussionUrlKey].map((key) => key(game));
  await Promise.all(keys.map((key) => redis.expire(key, FINISHED_GAME_TTL_SECONDS)));
};

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

const startTimer = async (game: GameRef, name: TimerName, durationMs: number): Promise<void> => {
  await redis.hSet(timersKey(game), { [name]: new Date(Date.now() + durationMs).toISOString() });
};

/** A missing timer counts as ended, so a game can never stall waiting for one. */
const hasTimerEnded = async (game: GameRef, name: TimerName): Promise<boolean> => {
  const endsAt = await redis.hGet(timersKey(game), name);
  return !endsAt || new Date(endsAt).getTime() <= Date.now();
};

const resetWaitingTimer = async (game: GameContext): Promise<void> => {
  if (game.gameState !== 'WAITING' || game.players.length === 0 || game.players.length >= MIN_PLAYERS) return;
  await startTimer(game, 'waiting', WAITING_DURATION_MS);
};

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const buildVotingState = async (game: GameContext, currentUsername: string): Promise<VotingState> => {
  const [votes, timers, result] = await Promise.all([readVotes(game), readTimers(game), readVotingResult(game)]);
  return {
    gameState: game.gameState,
    candidates: game.players.map((player): VotingPlayer => ({ username: player.username, isCurrentUser: player.username === currentUsername })),
    selectedTarget: votes[currentUsername] ?? null,
    votingEndsAt: game.gameState === 'VOTING' ? (timers.voting ?? null) : null,
    resultsEndsAt: game.gameState === 'RESULTS' ? (timers.results ?? null) : null,
    eliminatedUsername: game.gameState === 'RESULTS' ? (result?.eliminatedUsername ?? null) : null,
    canVote: game.gameState === 'VOTING' && isPlayer(game, currentUsername),
  };
};

const toLobbyState = async (game: GameContext, username: string): Promise<LobbyState> => {
  const hasDiscussion = game.gameState === 'SECRET_WORD' || game.gameState === 'DISCUSSION';
  const [timers, completedGame, discussionUrl] = await Promise.all([
    readTimers(game),
    getCompletedGame(game.postId, username),
    hasDiscussion ? redis.get(discussionUrlKey(game)) : Promise.resolve(undefined),
  ]);
  return {
    postId: game.postId,
    gameId: game.gameId,
    players: game.players,
    gameState: game.gameState,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    currentUsername: username,
    hasJoined: isPlayer(game, username),
    waitingEndsAt: game.gameState === 'WAITING' ? (timers.waiting ?? null) : null,
    wordRevealEndsAt: game.gameState === 'SECRET_WORD' ? (timers.secretWord ?? null) : null,
    discussionEndsAt: game.gameState === 'DISCUSSION' ? (timers.discussion ?? null) : null,
    completedGame,
    discussionUrl: discussionUrl ?? null,
  };
};

const getCompletedGame = async (postId: string, username: string): Promise<CompletedGame | null> => {
  const gameId = await redis.get(completedGameKey(postId, username));
  if (!gameId) return null;
  const parsed = parseJson(await redis.get(archiveKey({ postId, gameId })));
  return isCompletedGame(parsed) ? parsed : null;
};

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

const readPlayers = async (game: GameRef): Promise<LobbyPlayer[]> => {
  const stored = await redis.hGetAll(playersKey(game));
  return Object.entries(stored)
    .map(([username, joinedAt]) => ({ username, joinedAt }))
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.username.localeCompare(b.username));
};

const readGameState = async (game: GameRef): Promise<GameState> => {
  const value = await redis.get(stateKey(game));
  return isGameState(value) ? value : 'WAITING';
};

const readRoles = async (game: GameRef): Promise<Record<string, Role>> => {
  const stored = await redis.hGetAll(rolesKey(game));
  const roles: Record<string, Role> = {};
  for (const [username, role] of Object.entries(stored)) {
    if (isRole(role)) roles[username] = role;
  }
  return roles;
};

const readVotes = async (game: GameRef): Promise<Record<string, string>> => redis.hGetAll(votesKey(game));

const readTimers = async (game: GameRef): Promise<Partial<Record<TimerName, string>>> => redis.hGetAll(timersKey(game));

const readVotingResult = async (game: GameRef): Promise<VotingResult | null> => {
  const parsed = parseJson(await redis.get(resultKey(game)));
  return isVotingResult(parsed) ? parsed : null;
};

const getPostId = (): string => {
  if (!context.postId) throw new Error('Missing Devvit post context');
  return context.postId;
};

const getCurrentUsername = async (): Promise<string> => {
  const username = await reddit.getCurrentUsername();
  if (!username) throw new Error('Missing Reddit user context');
  return username;
};

const isPlayer = (game: GameContext, username: string): boolean => game.players.some((player) => player.username === username);

const isRoleVisibleState = (state: GameState): boolean => state === 'SECRET_WORD' || state === 'DISCUSSION' || state === 'VOTING';

const parseJson = (value: string | null | undefined): unknown => {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const isWinningSide = (value: unknown): value is WinningSide => value === 'VILLAGERS' || value === 'IMPOSTOR';

const isVotingResult = (value: unknown): value is VotingResult =>
  typeof value === 'object' &&
  value !== null &&
  'eliminatedUsername' in value &&
  'winningSide' in value &&
  'talliedAt' in value &&
  (typeof value.eliminatedUsername === 'string' || value.eliminatedUsername === null) &&
  isWinningSide(value.winningSide) &&
  typeof value.talliedAt === 'string';

const isCompletedGame = (value: unknown): value is CompletedGame =>
  typeof value === 'object' &&
  value !== null &&
  'gameId' in value &&
  'majorityWord' in value &&
  'differentWord' in value &&
  'differentWordUsername' in value &&
  'eliminatedUsername' in value &&
  'winningSide' in value &&
  'finishedAt' in value &&
  typeof value.gameId === 'string' &&
  typeof value.majorityWord === 'string' &&
  typeof value.differentWord === 'string' &&
  typeof value.differentWordUsername === 'string' &&
  (typeof value.eliminatedUsername === 'string' || value.eliminatedUsername === null) &&
  isWinningSide(value.winningSide) &&
  typeof value.finishedAt === 'string';
