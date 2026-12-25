import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: '*.spec.ts',
  use: {
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.MANAGER_CHROMIUM },
    colorScheme: 'dark',
    contextOptions: { reducedMotion: 'reduce' },
  },
});
