import { defineConfig } from 'vitest/config';

// Tests that build a whole round (scores, ending it, the leaderboards and the recap) take a few seconds against the
// emulator, so the default 5 seconds is too tight. Pure unit tests finish in milliseconds either way.
export default defineConfig({ test: { testTimeout: 20_000 } });
