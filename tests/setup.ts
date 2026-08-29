import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll } from 'vitest';
import { startFakeLlm, type FakeLlm } from './fakes/openai-server.js';

/**
 * Runs before every test file, and — this is the part that matters — before the
 * test file's own imports. `src/config.ts` freezes `process.env` into a const at
 * module load, so the environment has to be complete *here*, not in a `beforeAll`.
 *
 * Each test file gets its own workspace directory and its own fake LLM, because
 * vitest gives each file its own module registry: two files would otherwise share
 * `.sessions/`, `.usage/ledger.jsonl` and a session lock map.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

// Isolate from the developer's real `.env` — see tests/.env.test.
process.env.DOTENV_CONFIG_PATH = path.join(here, '.env.test');

const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yagent-test-'));
const fakeLlm: FakeLlm = await startFakeLlm();

const baseline: Record<string, string> = {
  WORKSPACE_DIR: workspaceDir,
  OPENAI_API_KEY: 'test-key',
  OPENAI_BASE_URL: fakeLlm.url,
  OPENAI_MODEL: 'test/model-a',
  // Pin the context-meter denominator so `getContextWindow` never reaches for
  // openrouter.ai over the real network.
  MODEL_CONTEXT_TOKENS: '100000',
  // Off by default: a turn should cost exactly the LLM calls the test enqueued.
  ENABLE_TRIAGE: 'false',
  ENABLE_STREAMING: 'false',
  // Nothing that shells out, opens a browser, or reaches a real ERP.
  ALLOW_SHELL: 'false',
  ALLOW_BROWSER: 'false',
  MAX_ITERATIONS: '6',
  // Room defaults, pinned here rather than left to config.ts's own defaults: `freshEnv`
  // only restores keys that appear in this baseline, so a test that overrides one of
  // these would otherwise leak it into every test that runs after it.
  ROOM_MAX_ROUNDS: '3',
  ROOM_AUTO_INVITE: 'true',
  LLM_MAX_RETRIES: '0',
  COMPACT_AT_PCT: '0.7',
  OPENROUTER_PROVIDER_ONLY: '',
  // Known prices and a budget that never trips, so cost assertions are arithmetic
  // rather than a reading of the developer's real billing.json.
  BILLING_FILE: path.join(here, 'fixtures', 'billing.json'),
};
for (const [k, v] of Object.entries(baseline)) process.env[k] = v;

declare global {
  // eslint-disable-next-line no-var
  var __fakeLlm: FakeLlm;
  // eslint-disable-next-line no-var
  var __workspaceDir: string;
  // eslint-disable-next-line no-var
  var __baselineEnv: Record<string, string>;
}

globalThis.__fakeLlm = fakeLlm;
globalThis.__workspaceDir = workspaceDir;
globalThis.__baselineEnv = baseline;

afterAll(async () => {
  await fakeLlm.close();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});
