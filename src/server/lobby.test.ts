import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISCUSSION_DURATION_MS, MAX_PLAYERS, RESULTS_DURATION_MS, SECRET_WORD_DURATION_MS, VOTING_DURATION_MS } from '../shared/gameConfig';

// In-memory stand-ins for Devvit's Redis and Reddit clients, covering only the calls the lobby makes.
const fake = vi.hoisted(() => {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const hash = (key: string): Map<string, string> => {
    const existing = hashes.get(key);
    if (existing) return existing;
    const created = new Map<string, string>();
    hashes.set(key, created);
    return created;
  };
  const state = { user: 'alice', comments: [] as string[] };
  return {
    state,
    reset: (): void => {
      strings.clear();
      hashes.clear();
      state.user = 'alice';
      state.comments = [];
    },
    redis: {
      get: async (key: string) => strings.get(key),
      set: async (key: string, value: string, options?: { nx?: boolean }) => {
        if (options?.nx && strings.has(key)) return '';
        strings.set(key, value);
        return 'OK';
      },
      del: async (...keys: string[]) => {
        keys.forEach((key) => {
          strings.delete(key);
          hashes.delete(key);
        });
      },
      expire: async () => {},
      hGet: async (key: string, field: string) => hash(key).get(field),
      hGetAll: async (key: string) => Object.fromEntries(hash(key)),
      hSet: async (key: string, values: Record<string, string>) => {
        Object.entries(values).forEach(([field, value]) => hash(key).set(field, value));
        return Object.keys(values).length;
      },
      hSetNX: async (key: string, field: string, value: string) => {
        if (hash(key).has(field)) return 0;
        hash(key).set(field, value);
        return 1;
      },
      hDel: async (key: string, fields: string[]) => fields.filter((field) => hash(key).delete(field)).length,
      hLen: async (key: string) => hash(key).size,
    },
  };
});

vi.mock('@devvit/web/server', () => ({
  context: { postId: 't3_test' },
  redis: fake.redis,
  reddit: {
    getCurrentUsername: async () => fake.state.user,
    submitComment: async ({ text }: { text: string }) => {
      fake.state.comments.push(text);
      return { permalink: `/r/test/comments/test/_/c${fake.state.comments.length}/` };
    },
  },
}));

const lobby = await import('./lobby');

const PLAYERS = ['alice', 'bob', 'cara', 'dan', 'eve'];

/** Runs `action` as `username`. The fake reads the user before the first await, so calls can overlap. */
const as = async <T>(username: string, action: () => Promise<T>): Promise<T> => {
  fake.state.user = username;
  return action();
};

/** Starts every call before any finishes, so their Redis reads and writes interleave. */
const concurrently = async <T>(usernames: string[], action: (username: string) => Promise<T>): Promise<T[]> =>
  Promise.all(usernames.map((username) => as(username, () => action(username))));

const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

const joinAll = async (usernames: string[]): Promise<void> => {
  for (const username of usernames) await as(username, () => lobby.joinCurrentLobby());
};

const findDifferentWordPlayer = async (): Promise<string> => {
  const words = new Map<string, string>();
  for (const username of PLAYERS) {
    const prompt = await as(username, () => lobby.getCurrentPlayerPrompt());
    if (prompt.prompt) words.set(username, prompt.prompt.secretWord);
  }
  const counts = new Map<string, number>();
  words.forEach((word) => counts.set(word, (counts.get(word) ?? 0) + 1));
  const odd = [...words.entries()].find(([, word]) => counts.get(word) === 1);
  if (!odd) throw new Error('No different-word player found');
  return odd[0];
};

const reachVoting = async (): Promise<void> => {
  advance(SECRET_WORD_DURATION_MS + 1);
  await as('alice', () => lobby.getCurrentLobby());
  advance(DISCUSSION_DURATION_MS + 1);
  await as('alice', () => lobby.getCurrentLobby());
};

beforeEach(() => {
  fake.reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('lobby', () => {
  it('keeps every player when five join at the same moment, and starts the round', async () => {
    const results = await concurrently(PLAYERS, () => lobby.joinCurrentLobby());
    expect(results.every((result) => result.joined)).toBe(true);

    const state = await as('alice', () => lobby.getCurrentLobby());
    expect(state.players).toHaveLength(5);
    expect(state.gameState).toBe('SECRET_WORD');
    expect(state.discussionUrl).toBe('https://www.reddit.com/r/test/comments/test/_/c1/');
    expect(fake.state.comments).toHaveLength(1);
  });

  it('deals two words, with exactly one player getting the different one', async () => {
    await joinAll(PLAYERS);
    const words = await Promise.all(PLAYERS.map((username) => as(username, () => lobby.getCurrentPlayerPrompt())));
    const unique = new Set(words.map((word) => word.prompt?.secretWord));
    expect(unique.size).toBe(2);
    await expect(findDifferentWordPlayer()).resolves.toBeTypeOf('string');
  });

  it('turns away late joiners once the round has started', async () => {
    await joinAll(PLAYERS);
    const result = await as('zed', () => lobby.joinCurrentLobby());
    expect(result).toMatchObject({ joined: false, reason: 'started' });
  });

  it('never seats more than the maximum, even when the last seats are taken at once', async () => {
    // More players than seats all join at once; the round starts mid-rush.
    const crowd = Array.from({ length: MAX_PLAYERS + 3 }, (_, index) => `player${index}`);
    const results = await concurrently(crowd, () => lobby.joinCurrentLobby());
    const state = await as('player0', () => lobby.getCurrentLobby());
    expect(state.players.length).toBeLessThanOrEqual(MAX_PLAYERS);
    expect(results.filter((result) => result.joined).length).toBe(state.players.length);
  });

  it('accepts each vote once, ends voting early, and the villagers win when they catch the odd one out', async () => {
    await joinAll(PLAYERS);
    const oddOneOut = await findDifferentWordPlayer();
    await reachVoting();
    expect((await as('alice', () => lobby.getCurrentLobby())).gameState).toBe('VOTING');

    const votes = await concurrently(PLAYERS, (username) =>
      lobby.submitCurrentVote(username === oddOneOut ? PLAYERS.find((other) => other !== username) ?? '' : oddOneOut)
    );
    expect(votes.every((vote) => vote.accepted)).toBe(true);

    const state = await as('alice', () => lobby.getCurrentLobby());
    expect(state.gameState).toBe('RESULTS');
    expect((await as('alice', () => lobby.getVotingState())).eliminatedUsername).toBe(oddOneOut);

    advance(RESULTS_DURATION_MS + 1);
    await concurrently(PLAYERS, () => lobby.getCurrentLobby());
    const next = await as('alice', () => lobby.getCurrentLobby());
    expect(next).toMatchObject({ gameState: 'WAITING', players: [] });
    expect(next.completedGame).toMatchObject({ winningSide: 'VILLAGERS', differentWordUsername: oddOneOut, eliminatedUsername: oddOneOut });
  });

  it('rejects a second vote from the same player', async () => {
    await joinAll(PLAYERS);
    await reachVoting();
    await as('alice', () => lobby.submitCurrentVote('bob'));
    const second = await as('alice', () => lobby.submitCurrentVote('cara'));
    expect(second).toMatchObject({ accepted: false, reason: 'already_submitted' });
    expect(second.votingState.selectedTarget).toBe('bob');
  });

  it('gives the win to the odd one out when the vote ties', async () => {
    await joinAll(PLAYERS);
    await reachVoting();
    await as('alice', () => lobby.submitCurrentVote('bob'));
    await as('bob', () => lobby.submitCurrentVote('alice'));
    advance(VOTING_DURATION_MS + 1);
    await as('alice', () => lobby.getCurrentLobby());
    expect((await as('alice', () => lobby.getVotingState())).eliminatedUsername).toBeNull();

    advance(RESULTS_DURATION_MS + 1);
    const next = await as('alice', () => lobby.getCurrentLobby());
    expect(next.completedGame).toMatchObject({ winningSide: 'IMPOSTOR', eliminatedUsername: null });
  });

  it('shows results only to players, and lets them dismiss it or play again', async () => {
    await joinAll(PLAYERS);
    await reachVoting();
    advance(VOTING_DURATION_MS + 1);
    await as('alice', () => lobby.getCurrentLobby());
    advance(RESULTS_DURATION_MS + 1);
    await as('alice', () => lobby.getCurrentLobby());

    expect((await as('zed', () => lobby.getCurrentLobby())).completedGame).toBeNull();
    expect((await as('bob', () => lobby.dismissCompletedGame())).completedGame).toBeNull();

    const again = await as('alice', () => lobby.playAgain());
    expect(again.joined).toBe(true);
    expect(again.lobby.completedGame).toBeNull();
    expect(again.lobby.players.map((player) => player.username)).toEqual(['alice']);
  });

  it('hides words from people who are not playing', async () => {
    await joinAll(PLAYERS);
    expect((await as('zed', () => lobby.getCurrentPlayerPrompt())).prompt).toBeNull();
  });
});
