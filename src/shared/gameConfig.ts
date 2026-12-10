export const MIN_PLAYERS = 5;
export const MAX_PLAYERS = 12;

/** Time to read your word before discussion opens. */
export const SECRET_WORD_DURATION_MS = 10_000;
/** Reddit comments are slow compared with chat, so discussion gets a few minutes. */
export const DISCUSSION_DURATION_MS = 3 * 60_000;
/** Voting ends early once every player has voted. */
export const VOTING_DURATION_MS = 60_000;
export const RESULTS_DURATION_MS = 10_000;
/** How long the lobby waits before offering "Keep Waiting". Joining or leaving restarts it. */
export const WAITING_DURATION_MS = 60_000;
