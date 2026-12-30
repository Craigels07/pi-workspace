// Every limit and price of the voice, in one place.
export const LIMITS = {
  dailyUsd: 5, // a day, over all calls and restarts
  minToStartUsd: 0.1,
  stopMarginUsd: 0.03, // left for the seconds OpenAI takes to close a call
  standbySeconds: 30, // quiet time before the cheaper standby
  idleMs: 10 * 60_000, // no words from either side
  callMs: 60 * 60_000,
  // The page's sign of life. Longer while Edge is still opening.
  heartbeatMs: 10_000,
  openingMs: 90_000,
  // One update to GPT-Live may hold 500 tokens. A token is at least one byte, so 480 bytes always fit.
  updateBytes: 480,
  updatesPerResult: 3,
  progressMs: 15_000, // between two quiet progress notes
};

// Prices in US dollars a second, from OpenAI's price list in December 2026.
export const AUDIO_PER_S = 0.05 / 60;
export const VIDEO_PER_S = 0.02 / 60;
export const ACTIVE_PER_S = AUDIO_PER_S + VIDEO_PER_S;
export const STANDBY_PER_S = 0.02 / 60;
export const MIN_SECONDS = 15; // billed for each session created
