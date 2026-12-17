import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

// macOS exposes /var through a symlink. Fixtures must use the canonical
// temporary root so link-rejecting storage checks test their own resources.
process.env.TMPDIR = realpathSync(tmpdir())
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./packages/team/src', import.meta.url)) } },
  // Clean-install exports and generated acceptance data are not test sources.
  test: { exclude: [...configDefaults.exclude, '**/test-results/**', '**/postgres.integration.test.ts'] },
})
