import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vitest/config';

/**
 * The source is ESM + `module: node16`, so every relative import inside `src/`
 * carries a `.js` extension while the file on disk is `.ts` (see CLAUDE.md —
 * omitting it breaks the build). Vite resolves the literal path and would 404,
 * so map `./x.js` back to `./x.ts` when that is what actually exists.
 */
const tsExtension = {
  name: 'resolve-ts-behind-js-extension',
  resolveId(source: string, importer: string | undefined) {
    if (!importer || !source.startsWith('.') || !source.endsWith('.js')) return null;
    const candidate = path.resolve(path.dirname(importer), source.replace(/\.js$/, '.ts'));
    return fs.existsSync(candidate) ? candidate : null;
  },
};

export default defineConfig({
  plugins: [tsExtension],
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // Each file gets its own module registry, so `config.ts` (which freezes env at
    // import time) can be pointed at a per-file workspace and fake LLM.
    isolate: true,
    pool: 'forks',
    poolOptions: { forks: { singleFork: false } },
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // The loop is chatty by design (`[loop] ...`). Keep it for failures only.
    silent: 'passed-only',
    reporters: ['default'],
  },
});
