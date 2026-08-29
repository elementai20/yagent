import fs from 'fs/promises';
import path from 'path';
import { vi } from 'vitest';
import { baselineEnv, workspaceDir } from '../fakes/index.js';
import type { AgentEvent } from '../../src/events.js';
import type { UsageEntry } from '../../src/usage/types.js';

/**
 * Re-import `src/` with a specific environment.
 *
 * `src/config.ts` reads `process.env` once, at module load, into a frozen const —
 * which is the right design for the app and an awkward one for tests. So a test that
 * needs different config resets the module registry and re-imports. Everything
 * downstream of `config.ts` (the bus, the ledger, the session lock map) is rebuilt
 * with it, which is why `loadStack()` hands back the *matching* instances: importing
 * `bus` statically at the top of a test file would subscribe to the wrong bus.
 *
 * Env not named in `env` is restored to the baseline `tests/setup.ts` installed, so
 * one test's override cannot leak into the next.
 *
 * "Restored to the baseline" has to cover keys the baseline never had, which is the
 * subtle half: a test that sets `ROOM_MAX_ROUNDS=1` used to leave it set for every test
 * that ran afterwards, because restoring the baseline only rewrites keys the baseline
 * lists. Both times that bit, the symptom was a *later* test failing on a value it never
 * mentioned. So overrides introduced here are remembered and cleared on the next call.
 */
let extraKeys: string[] = [];

export async function freshEnv(env: Record<string, string | undefined> = {}): Promise<void> {
  const baseline = baselineEnv();
  for (const k of extraKeys) if (!(k in baseline)) delete process.env[k];
  for (const [k, v] of Object.entries(baseline)) process.env[k] = v;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  extraKeys = Object.keys(env).filter((k) => !(k in baseline));
  vi.resetModules();
}

export interface Stack {
  config: typeof import('../../src/config.js')['config'];
  bus: typeof import('../../src/events.js')['bus'];
  runTurn: typeof import('../../src/agent.js')['runTurn'];
  ToolRegistry: typeof import('../../src/tools/types.js')['ToolRegistry'];
  llm: typeof import('../../src/llm.js');
  loadSession: typeof import('../../src/session.js')['loadSession'];
  readUsage: typeof import('../../src/usage/ledger.js')['readUsage'];
  readContextState: typeof import('../../src/context/window.js')['readContextState'];
  runRoomMessage: typeof import('../../src/rooms/orchestrator.js')['runRoomMessage'];
  rooms: typeof import('../../src/rooms/store.js');
  abort: typeof import('../../src/abort.js');
}

/** `freshEnv()` plus the modules a loop test usually needs, all from one registry. */
export async function loadStack(env: Record<string, string | undefined> = {}): Promise<Stack> {
  await freshEnv(env);
  const [configMod, eventsMod, agentMod, toolsMod, llmMod, sessionMod, ledgerMod, windowMod, roomsMod, roomStoreMod, abortMod] =
    await Promise.all([
      import('../../src/config.js'),
      import('../../src/events.js'),
      import('../../src/agent.js'),
      import('../../src/tools/types.js'),
      import('../../src/llm.js'),
      import('../../src/session.js'),
      import('../../src/usage/ledger.js'),
      import('../../src/context/window.js'),
      import('../../src/rooms/orchestrator.js'),
      import('../../src/rooms/store.js'),
      import('../../src/abort.js'),
    ]);
  return {
    config: configMod.config,
    bus: eventsMod.bus,
    runTurn: agentMod.runTurn,
    ToolRegistry: toolsMod.ToolRegistry,
    llm: llmMod,
    loadSession: sessionMod.loadSession,
    readUsage: ledgerMod.readUsage,
    readContextState: windowMod.readContextState,
    runRoomMessage: roomsMod.runRoomMessage,
    rooms: roomStoreMod,
    abort: abortMod,
  };
}

/** Record every `AgentEvent` a turn emits, in order. */
export function captureEvents(bus: { onEvent(l: (e: AgentEvent) => void): () => void }) {
  const seen: AgentEvent[] = [];
  const off = bus.onEvent((e) => seen.push(e));
  return {
    events: seen,
    types: () => seen.map((e) => e.type),
    ofType: <T extends AgentEvent['type']>(type: T) =>
      seen.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type),
    stop: off,
  };
}

/** Read the usage ledger straight off disk, without going through a module. */
export async function readLedger(): Promise<UsageEntry[]> {
  const p = path.join(workspaceDir(), '.usage', 'ledger.jsonl');
  let raw: string;
  try {
    raw = await fs.readFile(p, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as UsageEntry);
}

/** Remove the ledger, so a test can assert on "the entries this turn wrote". */
export async function clearLedger(): Promise<void> {
  await fs.rm(path.join(workspaceDir(), '.usage', 'ledger.jsonl'), { force: true });
}

/** Wipe persisted state between tests in the same file. */
export async function clearWorkspace(): Promise<void> {
  for (const dir of ['.sessions', '.usage', '.context', '.memory', '.rooms']) {
    await fs.rm(path.join(workspaceDir(), dir), { recursive: true, force: true });
  }
}
