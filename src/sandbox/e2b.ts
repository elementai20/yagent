import { config } from '../config.js';
import { sandboxKey, type Executor, type ExecOptions, type ExecResult, type SandboxScope } from './types.js';

// The e2b SDK is an optional dependency loaded only when this backend is used,
// and typed loosely so we don't couple the build to a specific SDK version.
interface E2BCommandResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}
interface E2BSandbox {
  commands: { run(cmd: string, opts?: { timeoutMs?: number }): Promise<E2BCommandResult> };
  kill(): Promise<void>;
}
interface E2BModule {
  Sandbox: { create(opts?: { apiKey?: string }): Promise<E2BSandbox> };
}

export function createE2BExecutor(): Executor {
  const sandboxes = new Map<string, Promise<E2BSandbox>>();
  // Remembered so shutdown can dispose by scope; the map above is keyed by `sandboxKey`.
  const scopes = new Map<string, SandboxScope>();

  async function loadSdk(): Promise<E2BModule> {
    try {
      return (await import('e2b')) as unknown as E2BModule;
    } catch {
      throw new Error("SHELL_BACKEND=e2b but the 'e2b' package is not installed. Run `npm install e2b`.");
    }
  }

  function getSandbox(sessionKey: string): Promise<E2BSandbox> {
    let sb = sandboxes.get(sessionKey);
    if (!sb) {
      if (!config.e2bApiKey) {
        return Promise.reject(new Error('SHELL_BACKEND=e2b requires E2B_API_KEY to be set.'));
      }
      sb = loadSdk().then((m) => m.Sandbox.create({ apiKey: config.e2bApiKey }));
      sandboxes.set(sessionKey, sb);
    }
    return sb;
  }

  return {
    name: 'e2b',

    async exec(scope, command, opts: ExecOptions): Promise<ExecResult> {
      try {
        // Keyed by owner+session like the other backends. e2b sandboxes are remote, so
        // there is no host directory to mount — the workspace in `scope` is not used here,
        // which also means files written in an e2b shell never reach `write_file`'s view.
        scopes.set(sandboxKey(scope), scope);
        const sandbox = await getSandbox(sandboxKey(scope));
        const r = await sandbox.commands.run(command, { timeoutMs: opts.timeoutMs });
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.exitCode ?? 0, truncated: false };
      } catch (err) {
        return { stdout: '', stderr: err instanceof Error ? err.message : String(err), exitCode: 1, truncated: false };
      }
    },

    async dispose(scope) {
      const key = sandboxKey(scope);
      scopes.delete(key);
      const sb = sandboxes.get(key);
      if (!sb) return;
      sandboxes.delete(key);
      await sb.then((s) => s.kill()).catch(() => {});
    },

    async disposeAll() {
      // The map is keyed by `sandboxKey`, and killing needs only that key — so this
      // reconstructs a minimal scope rather than storing every scope for shutdown.
      await Promise.all(
        [...scopes.values()].map((scope) => this.dispose(scope)),
      );
    },
  };
}
