import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: 'test', testMatch: '*.spec.ts', timeout: 40_000, fullyParallel: true, workers: 3, reporter: 'list',
  use: {
    actionTimeout: 8000, baseURL: 'http://localhost:3500', viewport: { width: 1360, height: 820 }, permissions: ['clipboard-read', 'clipboard-write'], trace: 'retain-on-failure',
    // Optional: use a Chromium that is already installed instead of Playwright's own.
    launchOptions: {
      // GitHub's Linux VMs have no hardware GPU. Use Chromium's CPU compositor
      // instead of emulating a GPU in software for every frame.
      args: process.env.CI && process.platform === 'linux' ? ['--disable-gpu'] : [],
      executablePath: process.env.PW_CHROMIUM || undefined } },
  webServer: {
    command: 'node scripts/stack.ts', url: 'http://localhost:3500/api/health', timeout: 90_000, gracefulShutdown: { signal: 'SIGTERM', timeout: 8000 },
    env: { PORT: '3500', EVAL_HOOKS: '1', AI_STUB: '1', DATA_DIR: `${process.env.TMPDIR ?? '/tmp'}/mirro-e2e-${process.pid}`, DATABASE_URL: '', REDIS_URL: '' },
  },
})
