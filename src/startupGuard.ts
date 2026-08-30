import { config } from './config.js';
import { operatorEmails } from './capabilities.js';

/**
 * Refuse to start when **more than one person** can reach the *host*.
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
 * ## Why it now keys on the operator roster, not the allowlist
 *
 * It used to refuse whenever `AUTH_ALLOWED_EMAILS` had a second entry, because there
 * was no way to say "this person signs in, that person also gets the host" separately
 * — so the only way to let a second person in was to turn these capabilities off for
 * *everyone*, the operator included. `src/capabilities.ts` splits those two statements
 * apart: a non-operator never sees these tools, so a second **allowed** person is no
 * longer the dangerous thing.
 *
 * A second **operator** still is. Two people with `shell` on the host backend is two
 * people running arbitrary code as you on one machine, and no filter in this process
 * changes that. So the trigger moved rather than disappeared, and it still fires on
 * configuration rather than on who happens to be signed in: a capability that is
 * unsafe with two operators is unsafe from the moment the second one *may* sign in.
 *
 * The default keeps this from being a widening. With `AUTH_OPERATOR_EMAILS` unset and
 * two or more allowed emails, `operatorEmails()` resolves to **nobody** — the same
 * amount of host access the old refuse-to-boot produced, reached by booting instead of
 * by failing. You opt back in by naming the operator, which is one name in one place.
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
  const operators = operatorEmails();
  if (operators.length <= 1) return;
  const found = hostReachingCapabilities();
  if (!found.length) return;

  const lines = found.map((c) => `  ✗ ${c.what}\n      → ${c.risk}\n      → 關掉：${c.fix}`);
  throw new Error(
    `[guard] 拒絕啟動：AUTH_OPERATOR_EMAILS 有 ${operators.length} 個人` +
      `（${operators.join('、')}），而下面這些能力通到這台機器本身：\n\n${lines.join('\n\n')}\n\n` +
      `這幾項不是「檢查一下擁有者」或「換一個目錄」擋得住的，因為它們根本不經過那兩者 ——` +
      `兩個 operator 就是兩個人用你的身分在同一台機器上跑任意程式。\n\n` +
      `**注意這擋的是 operator 的人數，不是可以登入的人數。** 允許名單要放幾個人都行：` +
      `非 operator 根本看不到這些工具（src/capabilities.ts），也讀不到 PROJECTS_ROOT。` +
      `所以想讓第二個人進來測試，把 AUTH_OPERATOR_EMAILS 留一個人就好，` +
      `你自己的工具一個都不用關。`,
  );
}
