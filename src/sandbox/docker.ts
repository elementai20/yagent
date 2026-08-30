import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { config } from '../config.js';
import { sandboxKey, type Executor, type ExecOptions, type ExecResult, type SandboxScope } from './types.js';

const execFileAsync = promisify(execFile);

function containerName(scope: SandboxScope): string {
  const safe = sandboxKey(scope).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 200);
  return `yagent-sbx-${safe}`;
}

let dockerCheck: Promise<void> | null = null;
function ensureDockerAvailable(): Promise<void> {
  if (!dockerCheck) {
    dockerCheck = execFileAsync('docker', ['version', '--format', '{{.Server.Version}}'])
      .then(() => undefined)
      .catch(() => {
        throw new Error(
          'SHELL_BACKEND=docker but Docker is not available (is the daemon running?). ' +
            'Install/start Docker, or set SHELL_BACKEND=e2b (managed sandbox) or =host (dev only).',
        );
      });
  }
  return dockerCheck;
}

/**
 * Runs a `docker` CLI invocation, capturing output and enforcing a timeout by
 * killing the CLI process if it overruns.
 */
function runDocker(args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn('docker', args);
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + String(err), exitCode: 1, truncated: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) stderr += `\n[sandbox] command timed out after ${timeoutMs}ms`;
      resolve({ stdout, stderr, exitCode: timedOut ? 124 : code ?? 1, truncated: false });
    });
  });
}

export function createDockerExecutor(): Executor {
  // Dedupe concurrent container creation per session.
  const starting = new Map<string, Promise<void>>();
  // key → scope, not a bare Set: `disposeAll` has to rebuild a container name at
  // shutdown, and the name is derived from the whole scope.
  const live = new Map<string, SandboxScope>();

  async function ensureContainer(scope: SandboxScope): Promise<void> {
    await ensureDockerAvailable();
    const key = sandboxKey(scope);
    if (live.has(key)) return;
    let p = starting.get(key);
    if (!p) {
      p = (async () => {
        const name = containerName(scope);
        // Remove any stale container with the same name, then start a hardened one.
        await execFileAsync('docker', ['rm', '-f', name]).catch(() => {});
        await execFileAsync('docker', [
          'run',
          '-d',
          '--rm',
          '--name', name,
          '--network', config.sandboxNetwork,
          '--memory', config.sandboxMemory,
          '--cpus', String(config.sandboxCpus),
          '--pids-limit', '256',
          '--cap-drop', 'ALL',
          '--security-opt', 'no-new-privileges',
          '--read-only',
          '--tmpfs', '/tmp:rw,size=64m',
          // The owner's tool workspace, not the shared root — mounting the root would
          // put every other owner's files inside this container.
          '-v', `${scope.workspaceDir}:/workspace`,
          '-w', '/workspace',
          config.sandboxImage,
          'sleep', 'infinity',
        ]);
        live.set(key, scope);
      })().finally(() => starting.delete(key));
      starting.set(key, p);
    }
    await p;
  }

  return {
    name: 'docker',

    async exec(scope, command, opts: ExecOptions): Promise<ExecResult> {
      await ensureContainer(scope);
      const name = containerName(scope);
      const result = await runDocker(['exec', name, 'sh', '-c', command], opts.timeoutMs);
      // If the container died (e.g. OOM-killed), reset so the next call rebuilds it.
      if (/is not running|No such container/i.test(result.stderr)) live.delete(sandboxKey(scope));
      return result;
    },

    async dispose(scope) {
      const key = sandboxKey(scope);
      if (!live.has(key)) return;
      live.delete(key);
      await execFileAsync('docker', ['rm', '-f', containerName(scope)]).catch(() => {});
    },

    async disposeAll() {
      await Promise.all([...live.values()].map((scope) => this.dispose(scope)));
    },
  };
}
