import { config } from './config.js';

/**
 * Refuse to start with a second person on the allowlist while the agent can still
 * reach the *host*.
 *
 * Data isolation is done, and so is the workspace: sessions, memory, context, rooms,
 * tasks and the **tool workspace** are all per owner, the event fan-out is filtered,
 * and the shell sandbox is keyed by owner. What remains are the three capabilities
 * that reach *past* a workspace entirely:
 *
 * - `shell` on the `host` backend runs unsandboxed. Its cwd is now the caller's own
 *   directory, which is not the point: `cd /` still works, so it is arbitrary code
 *   execution on this machine as you. (`docker` and `e2b` are fine — the container is
 *   keyed by owner and only that owner's workspace is mounted, which is why they pass.)
 * - `PROJECTS_ROOT` is the machine's disk. It cannot be made per-person, because it
 *   isn't per-person data.
 * - `dispatch_coding_task` spawns `claude` / `codex` / `pi` on this machine, on your
 *   subscription, in a directory the model picks.
 *
 * None of that is fixed by an ownership check or by a per-owner directory, because
 * none of it goes through either.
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
      risk: '對方的 agent 可以用你的身分在這台機器上跑任意指令（cwd 已經是他自己的目錄，但 host 後端沒有沙箱，`cd /` 照樣能跑）',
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
      `資料隔離與工作區隔離都做好了（sessions / memory / context / rooms / tasks / ` +
      `**檔案** 全部按人分目錄，WS 只送給該送的人，shell 沙箱按 owner 分）。\n` +
      `剩下的是**繞過工作區**的那幾項 —— 它們不是「檢查一下擁有者」或「換一個目錄」` +
      `擋得住的，因為它們根本不經過那兩者。把它們關掉，第二個人就可以進來（能做的事會` +
      `少一些）；要讓他也能用，得先有真正的沙箱（SHELL_BACKEND=docker 已經可以）` +
      `或每人自己帶憑證。`,
  );
}
