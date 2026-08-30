import { spawn } from 'child_process';
import { config } from '../config.js';
import { track } from './runtime.js';
import type { CodingAgent, CodingResult, NormalizedEvent } from './types.js';

/**
 * pi adapter — the fourth swappable harness, and the one whose engine we already run:
 * `src/llm.ts` sits on `@earendil-works/pi-ai`, and this spawns
 * `@earendil-works/pi-coding-agent`, the CLI built on the same core.
 *
 * Spawns `pi -p --mode json`. Every detail below was read off the real binary
 * (`pi 0.84.4`, driven against OpenRouter), not off its `--help` — which matters,
 * because all three below are traps that documentation would not have shown:
 *
 * ⚠️ **The exit code is 0 even when the run failed.** An unknown model and a rejected
 *    API key both exit 0; the failure is in the stream, as an assistant message with
 *    `stopReason: 'error'` and an `errorMessage` (`400: … is not a valid model ID`,
 *    `401: {"message":"User not found."}`). Trusting `code === 0` would report a
 *    completely failed dispatch as a success with an empty summary. Same shape as
 *    `codex.ts`'s `failure` handling, for the same reason.
 *
 * ⚠️ **`--provider` is advisory.** With no OpenRouter credential in the environment,
 *    `--provider openrouter` is silently ignored: pi falls through to its default
 *    provider and model (`openai`/`gpt-5.5`) and authenticates with whatever
 *    `OPENAI_API_KEY` holds — on this stack a `sk-or-…` key, which api.openai.com
 *    rejects with a 401 the run then exits 0 on. Measured, not read. Hence the
 *    `OPENROUTER_API_KEY` fallback below.
 *
 * ⚠️ **Usage is per turn, not per run.** Each assistant `message_end` carries only that
 *    turn's counts, so a task that called three tools emits four of them. They have to
 *    be summed, and `usage.cost.total` with them — that cost is pi's own, computed from
 *    its model catalog, and it is the only cost figure this harness reports.
 *
 * `-p` runs non-interactively and executes tools without any approval prompt, so there
 * is no `--dangerously-skip-permissions` equivalent to set (and none exists). `--no-session`
 * keeps a dispatch from leaving session files in the target repo — the orchestrator already
 * owns the transcript, and pi's own session store would be a second, divergent one.
 */

/** One line of pi's NDJSON. Only the fields this adapter reads are named. */
interface PiEvent {
  type?: string;
  message?: {
    role?: string;
    content?: { type?: string; text?: string; name?: string }[];
    stopReason?: string;
    errorMessage?: string;
    usage?: { input?: number; output?: number; cost?: { total?: number } };
  };
  assistantMessageEvent?: { type?: string; delta?: string; toolName?: string };
  toolName?: string;
  isError?: boolean;
  result?: { content?: { type?: string; text?: string }[] };
}

export function createPiAdapter(): CodingAgent {
  return {
    name: 'pi',
    run(task, onEvent) {
      const args = ['-p', '--mode', 'json', '--no-session'];
      if (config.piProvider) args.push('--provider', config.piProvider);
      if (config.piModel) args.push('--model', config.piModel);
      if (config.piApiKey) args.push('--api-key', config.piApiKey);
      const prompt = task.context ? `${task.context}\n\n---\n\n${task.prompt}` : task.prompt;
      // `--` so a prompt starting with a dash is never read as a flag, and `@word` is
      // never read as a file to attach.
      args.push('--', prompt);

      // `--provider openrouter` only sticks if pi can find an OpenRouter credential; with
      // none it falls back to `openai`/`gpt-5.5` and offers it our `sk-or-…` key. So hand
      // the provider its own env var — the same move `opencode.ts` makes, and via env
      // rather than a flag so the key never lands in `ps` output.
      const env = { ...process.env };
      if (!config.piApiKey && config.piProvider === 'openrouter' && config.openrouterApiKey) {
        env.OPENROUTER_API_KEY = config.openrouterApiKey;
      }

      return new Promise<CodingResult>((resolve) => {
        const child = spawn(config.piBin, args, { cwd: task.cwd, env });
        track(child, task.sessionKey, task.ownerSub);
        child.stdin?.end();

        let buf = '';
        let lastText = '';
        let failure = '';
        let inputTokens = 0;
        let outputTokens = 0;
        let costUSD = 0;

        const handleLine = (line: string) => {
          if (!line.trim()) return;
          let evt: PiEvent;
          try {
            evt = JSON.parse(line) as PiEvent;
          } catch {
            // Not JSON. Surface it rather than swallowing it — a harness that changed its
            // output format should be visible, not silently empty.
            onEvent({ kind: 'text', text: line });
            return;
          }

          switch (evt.type) {
            // Live deltas, so the UI fills in while the harness works.
            case 'message_update': {
              const inner = evt.assistantMessageEvent;
              if (inner?.type === 'text_delta' && inner.delta) onEvent({ kind: 'text', text: inner.delta });
              else if (inner?.type === 'toolcall_start' && inner.toolName) {
                onEvent({ kind: 'tool', text: inner.toolName });
              }
              return;
            }
            case 'tool_execution_end': {
              const text = evt.result?.content?.map((c) => c.text ?? '').join('') ?? '';
              onEvent({
                kind: evt.isError ? 'error' : 'tool',
                text: `${evt.toolName ?? 'tool'} → ${text.slice(0, 300)}`,
              });
              return;
            }
            case 'message_end': {
              const msg = evt.message;
              if (msg?.role !== 'assistant') return;
              // Per-turn, so accumulate. See the header — this is the second trap.
              inputTokens += msg.usage?.input ?? 0;
              outputTokens += msg.usage?.output ?? 0;
              costUSD += msg.usage?.cost?.total ?? 0;
              if (msg.stopReason === 'error') {
                failure = msg.errorMessage ?? 'pi reported an error with no message';
                onEvent({ kind: 'error', text: failure });
                return;
              }
              const text = (msg.content ?? [])
                .filter((c) => c.type === 'text')
                .map((c) => c.text ?? '')
                .join('');
              // The last assistant text of the run is the summary the orchestrator wants;
              // the intermediate ones are narration between tool calls.
              if (text.trim()) lastText = text;
              return;
            }
            default:
              return;
          }
        };

        child.stdout.on('data', (d: Buffer) => {
          buf += d.toString();
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const l of lines) handleLine(l);
        });
        child.stderr.on('data', (d: Buffer) => {
          const t = d.toString().trim();
          if (t) onEvent({ kind: 'status', text: t });
        });

        const timer = setTimeout(() => {
          onEvent({ kind: 'error', text: 'coding agent timed out' });
          child.kill('SIGKILL');
        }, config.codingAgentTimeoutMs);

        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ summary: `Failed to launch pi: ${err.message}`, isError: true, exitCode: -1 });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (buf.trim()) handleLine(buf);
          resolve({
            summary: lastText.trim() || failure || '(no output)',
            // `code !== 0` alone is not enough: pi exits 0 on a failed run. See the header.
            isError: code !== 0 || Boolean(failure),
            ...(costUSD > 0 ? { costUSD } : {}),
            ...(inputTokens || outputTokens ? { usage: { inputTokens, outputTokens } } : {}),
            exitCode: code ?? -1,
          });
        });
      });
    },
  };
}
