import { describe, expect, it } from 'vitest';
import { classifyFailure, describeUnusable } from '../../src/coding-agent/failures.js';
import type { CodingResult } from '../../src/coding-agent/types.js';

/**
 * The distinction this file exists for: "the harness cannot run" is an operator
 * problem, "the build broke" is the model's problem, and sending the first down the
 * second's path is what produced an improvised "here, run this script yourself"
 * answer that ended a turn looking successful.
 */

const result = (over: Partial<CodingResult>): CodingResult => ({
  summary: '',
  isError: true,
  exitCode: 1,
  ...over,
});

describe('classifyFailure', () => {
  it('leaves an ordinary task failure alone', () => {
    // This must keep flowing back to the model untouched — it is fixable by the model.
    expect(classifyFailure('claude', result({ summary: "TypeError: x is not a function\n  at foo.ts:12" }))).toBeNull();
    expect(classifyFailure('claude', result({ summary: '2 tests failed', exitCode: 1 }))).toBeNull();
  });

  it('never classifies a success', () => {
    expect(classifyFailure('claude', result({ isError: false, summary: 'not logged in', exitCode: 0 }))).toBeNull();
  });

  it('catches both strings the same broken login produced', () => {
    // Measured on one machine, same underlying state (empty credentials), two spawn
    // environments, two messages. Matching one of them would have missed the other.
    for (const msg of [
      'Failed to authenticate: OAuth session expired and could not be refreshed',
      'Not logged in · Please run /login',
    ]) {
      const u = classifyFailure('claude', result({ summary: msg, exitCode: 0 }));
      expect(u?.kind).toBe('auth');
      // The remedy must not be a bare "run claude": a session opened from inside
      // Claude Code carries its host's auth and looks fine while the CLI's own
      // credentials stay empty — which is exactly how this was first misdiagnosed.
      expect(u?.remedy).toMatch(/不是從 Claude Code 開出來/);
    }
  });

  it('treats a harness that never launched as unusable even when it said nothing', () => {
    const u = classifyFailure('opencode', result({ summary: '(no result returned)', exitCode: -1 }));
    expect(u?.kind).toBe('missing');
  });

  it('recognises missing binaries, bad models and billing', () => {
    expect(classifyFailure("codex", result({ summary: "spawn codex ENOENT" }))?.kind).toBe("missing");
    expect(classifyFailure('pi', result({ summary: 'unknown model: gpt-9' }))?.kind).toBe('model');
    expect(classifyFailure('opencode', result({ summary: 'insufficient credit' }))?.kind).toBe('quota');
  });

  it('gives each harness its own remedy', () => {
    const auth = (h: string) => classifyFailure(h, result({ summary: 'Unauthorized', exitCode: 0 }))!.remedy;
    expect(auth('codex')).toMatch(/codex login/);
    expect(auth('opencode')).toMatch(/OPENROUTER_API_KEY/);
    expect(auth('pi')).toMatch(/OPENAI_API_KEY/);
  });
});

describe('describeUnusable', () => {
  it('tells the model to stop rather than to try another harness', () => {
    const u = classifyFailure('claude', result({ summary: 'Not logged in', exitCode: 0 }))!;
    const text = describeUnusable('claude', u);
    expect(text).toMatch(/環境問題，不是任務失敗/);
    expect(text).toMatch(/不要.*換另一個 harness/);
    // The operator's instruction has to survive into the model's own reply.
    expect(text).toContain(u.remedy);
  });
});
