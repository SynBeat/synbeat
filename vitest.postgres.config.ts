import { defineConfig } from 'vitest/config'

export default defineConfig({ test: {
  include: ['packages/**/postgres.integration.test.ts'],
  maxWorkers: 1, testTimeout: 15_000, hookTimeout: 60_000,
} })
