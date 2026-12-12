import { configDefaults, defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config'

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
      // hidden folders at the top (tool settings, nested git worktrees) hold no tests of this project
      exclude: [...configDefaults.exclude, '.*/**'],
    },
  })
)
