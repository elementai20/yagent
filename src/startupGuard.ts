import { config } from './config.js';

/**
 * Refuse to start with a second person on the allowlist while the agent can still
 * reach the *host*.
 *
 * Data isolation is done (per-owner sessions/memory/context/rooms/tasks, a filtered
 * event fan-out, per-owner abort). **Execution isolation is not** — that is 期 2 of
 * `stored_design_multi_user.md`, the per-user workspace root. Until it lands, every
 * turn still runs with one shared `workspaceDir`, one machine, one set of credentials.
 * So a second person's agent would:
 *
 * - run arbitrary commands on this machine as you (`shell` on the `host` backend),
 * - read every repository under `PROJECTS_ROOT`,
 * - spawn `claude` / `codex` / `pi` on your subscription, in a directory it chooses,
 * - and read and overwrite files another person's agent wrote in the shared workspace.
 *
 * None of that is fixed by an ownership check, because none of it goes through the
 * stores that have owners.
 *
 * ## Why a hard refusal and not a warning
 *
 * A warning is a line of log output at boot, on a server nobody is watching, and the
 * failure it precedes is silent: nothing looks wrong until someone reads a repo they
 * should not have. The whole point of a gate is that the unsafe configuration cannot
 * be reached by *forgetting* — the same reasoning as `AUTH_ALLOWED_EMAILS` admitting
 * nobody when empty, and as a half-configured auth gate being a startup error.
 *
 * ## Why it keys on the allowlist
 *
 * `AUTH_ALLOWED_EMAILS` is the only statement anywhere of how many people may get in.
 * One entry (or auth off entirely) is the single-operator setup this repo was built
 * as, and nothing here changes for it. Adding the second email is the exact moment the
 * assumption stops holding — so that is the moment to check.
 *
 * Note it does **not** check who is currently signed in. A capability that is unsafe
 * with two people is unsafe from the moment the second one *may* sign in, not from the
 * moment they first do.
 */

export interface HostCapability {
  /** What is on. */
  what: string;
  /** What it lets the other person's agent do. */
  risk: string;
  /** The env change that closes it. */
  fix: string;
}

export function hostReachingCapabilities(): HostCapability[] {
  const found: HostCapability[] = [];

  if (config.allowShell && config.shellBackend === 'host') {
    found.push({
      what: 'ALLOW_SHELL=true 且 SHELL_BACKEND=host',
      risk: '對方的 agent 可以用你的身分在這台機器上跑任意指令',
      fix: 'SHELL_BACKEND=docker（或 e2b），或 ALLOW_SHELL=false',
    });
  }

  if (config.projectsRoot) {
    found.push({
      what: `PROJECTS_ROOT=${config.projectsRoot}`,
      risk: '對方的 agent 可以讀這底下每一個 repo —— 唯讀，但那是你整台機器的原始碼',
      fix: '拿掉 PROJECTS_ROOT（list_project_files / read_project_file 就不會註冊）',
    });
  }

  if (config.allowCodingAgent) {
    found.push({
      what: `ALLOW_CODING_AGENT=true（CODING_AGENT=${config.codingAgent}）`,
      risk: '對方的 agent 可以在它自己選的目錄裡，用你的訂閱／金鑰跑 coding harness 並寫檔',
      fix: 'ALLOW_CODING_AGENT=false（dispatch_coding_task 就不會註冊）',
    });
  }

  return found;
}

/**
 * Called once at startup, before any channel is wired. Throws — the caller's `main()`
 * already exits non-zero on a rejected promise, which is what makes this a gate rather
 * than advice.
 */
export function assertSafeForMultipleUsers(): void {
  if (config.authAllowedEmails.length <= 1) return;
  const found = hostReachingCapabilities();
  if (!found.length) return;

  const lines = found.map((c) => `  ✗ ${c.what}\n      → ${c.risk}\n      → 關掉：${c.fix}`);
  throw new Error(
    `[guard] 拒絕啟動：AUTH_ALLOWED_EMAILS 有 ${config.authAllowedEmails.length} 個人，` +
      `但下面這些能力還通到這台機器本身：\n\n${lines.join('\n\n')}\n\n` +
      `資料隔離已經做好了（sessions / memory / context / rooms / tasks 都按人分目錄，` +
      `WS 只送給該送的人）。**執行隔離還沒有** —— 那是 stored_design_multi_user.md 的期 2，` +
      `每人一個 workspace root。在那之前，上面每一項都不是「檢查一下擁有者」能擋的，` +
      `因為它們根本不經過有擁有者的那些 store。\n` +
      `要嘛把它們關掉、要嘛先做完期 2，再把第二個人加進白名單。`,
  );
}
