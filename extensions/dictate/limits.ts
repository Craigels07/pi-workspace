export const limits = {
  recordingMs: 2 * 60_000, // then the recording ends by itself
  idleMs: 5 * 60_000, // the speech model leaves memory after so long without dictation
  heldMs: 2000, // Pi has not said for so long that the key is still down: it hangs, and the recording ends
  enterMs: 10_000, // Enter waits at most so long for the words
  previewMs: 350, // between two looks at what was said so far
  callCheckMs: 400, // between two looks whether a live call has started
  pieceSeconds: 20, // longer speech is transcribed in pieces, because the model loses words in long ones
  quietMs: 700, // the owner has stopped typing: text may be inserted
};
