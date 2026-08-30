import { describe, expect, it } from 'vitest';
import { freshEnv } from '../helpers/stack.js';

/**
 * The credential a spawned harness CLI gets, and the one it must not get.
 *
 * `opencode` and `pi` are separate processes with their own provider resolution, so
 * they cannot see `OPENAI_BASE_URL` — they only see env vars they already know by name.
 * On this stack `OPENAI_API_KEY` *is* an OpenRouter key (that is what `OPENAI_BASE_URL`
 * pointing at openrouter.ai means), and nothing spelled it out under OpenRouter's own
 * name. Measured consequence, pi 0.84.4: `--provider openrouter` was **silently
 * ignored**, pi fell through to its default `openai`/`gpt-5.5`, offered `sk-or-v1…` to
 * api.openai.com, got `401 Incorrect API key provided` — and still exited 0.
 *
 * The other direction is the reason this is conditional rather than a plain `??`:
 * handing a genuine OpenAI (or Azure, or llama.cpp) key to a CLI told to talk to
 * OpenRouter sends a live credential to a third party that was never meant to hold it.
 */
async function resolve(env: Record<string, string | undefined>): Promise<string> {
  await freshEnv(env);
  const { config } = await import('../../src/config.js');
  return config.openrouterApiKey;
}

describe('openrouterApiKey — what a spawned harness CLI is handed', () => {
  it('prefers OPENROUTER_API_KEY when it is spelled out', async () => {
    expect(
      await resolve({
        OPENROUTER_API_KEY: 'sk-or-explicit',
        OPENAI_API_KEY: 'sk-or-fallback',
        OPENAI_BASE_URL: 'https://openrouter.ai/api/v1',
      }),
    ).toBe('sk-or-explicit');
  });

  it('falls back to OPENAI_API_KEY when the base URL is already OpenRouter', async () => {
    expect(
      await resolve({
        OPENROUTER_API_KEY: undefined,
        OPENAI_API_KEY: 'sk-or-v1-the-only-key-there-is',
        OPENAI_BASE_URL: 'https://openrouter.ai/api/v1',
      }),
    ).toBe('sk-or-v1-the-only-key-there-is');
  });

  it('never leaks a non-OpenRouter key to an OpenRouter-bound CLI', async () => {
    // The fake LLM endpoint the rest of the suite runs against is a localhost URL,
    // so this is also what every other test file resolves to: empty.
    for (const baseUrl of ['https://api.openai.com/v1', 'http://127.0.0.1:8080/v1', '']) {
      expect(await resolve({ OPENROUTER_API_KEY: undefined, OPENAI_API_KEY: 'sk-proj-real-openai', OPENAI_BASE_URL: baseUrl })).toBe('');
    }
  });

  it('stays empty when there is no key at all', async () => {
    expect(
      await resolve({
        OPENROUTER_API_KEY: undefined,
        OPENAI_API_KEY: '',
        OPENAI_BASE_URL: 'https://openrouter.ai/api/v1',
      }),
    ).toBe('');
  });
});
