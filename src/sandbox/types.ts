/**
 * Shell execution is pluggable behind this interface so the dangerous
 * "run a command" capability can be confined by a real sandbox. Backends:
 *   - host   : runs on the host, NO isolation — dev only
 *   - docker : per-session hardened container (free, local, needs Docker)
 *   - e2b    : per-session Firecracker microVM (managed; works without Docker)
 *
 * Sandboxes are keyed by **owner + sessionKey** and reused across commands within a
 * chat, so `cd`, installed packages, and files persist — the realistic agent pattern.
 * The owner is half of that key rather than a detail: session keys are only unique
 * within an owner (everybody has a `cli`), so keying on the key alone would hand the
 * second person the first person's live container, with the first person's workspace
 * already mounted inside it.
 */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** true if output was clipped to the size cap */
  truncated: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
}

/**
 * Which sandbox a command belongs to, and what it may see.
 *
 * `workspaceDir` is passed in rather than read from config because it is now
 * per-owner: the shell's working directory has to be the same directory
 * `write_file` writes to, and that is decided per turn, not per process.
 */
export interface SandboxScope {
  ownerSub: string;
  sessionKey: string;
  /** The owner's tool workspace — cwd for `host`, the bind mount for `docker`. */
  workspaceDir: string;
}

/**
 * Stable, collision-free id for one sandbox.
 *
 * `.` is the separator on purpose: `ownerSegment` validates a sub against
 * `[a-zA-Z0-9_-]`, so a sub can never contain a dot and the first one always ends it.
 * A separator the sub *could* contain (or one the container-name sanitizer rewrites to
 * something the sub could contain) makes `owner "a_" + key "b"` and
 * `owner "a" + key "_b"` the same sandbox.
 */
export function sandboxKey(scope: SandboxScope): string {
  return `${scope.ownerSub}.${scope.sessionKey}`;
}

export interface Executor {
  /** Backend id, for logging. */
  readonly name: string;
  /** Run a shell command in this scope's sandbox (lazily created). */
  exec(scope: SandboxScope, command: string, opts: ExecOptions): Promise<ExecResult>;
  /** Tear down one sandbox. */
  dispose(scope: SandboxScope): Promise<void>;
  /** Tear down every sandbox (process shutdown). */
  disposeAll(): Promise<void>;
}
