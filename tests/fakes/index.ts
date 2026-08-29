import type { FakeLlm } from './openai-server.js';

/** The fake LLM endpoint this test file's `OPENAI_BASE_URL` points at. */
export function fakeLlm(): FakeLlm {
  return globalThis.__fakeLlm;
}

/** The throwaway `WORKSPACE_DIR` for this test file. */
export function workspaceDir(): string {
  return globalThis.__workspaceDir;
}

/** The env `tests/setup.ts` installed, so a reload helper can restore it. */
export function baselineEnv(): Record<string, string> {
  return globalThis.__baselineEnv;
}
