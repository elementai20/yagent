/**
 * Feedback from finished tasks, fed back into the next run.
 *
 * The obvious implementation — append every note a user ever wrote into the system
 * prompt — is the standard way this fails. After fifty tasks it is a wall of
 * corrections that contradict one another, the model follows whichever came last, and
 * there is no way to tell which line is causing the behaviour you dislike. The
 * feedback stops being a signal and becomes noise you are paying tokens for.
 *
 * So feedback is treated as **data, not instructions**, on three rules:
 *   1. **Scoped** — retrieved by role, and narrowed further by task kind (`tag`) when
 *      the turn is running a task. A note about writing reports has nothing to say to
 *      a coding task.
 *   2. **Capped** — the most recent few, not all of them. Recency is the cheapest
 *      proxy for relevance that does not require a vector store, and this repo
 *      deliberately has none.
 *   3. **Presented as observations, not rules** — see the header text below. A note is
 *      what one person thought after one run; it can be stale or simply wrong, and a
 *      model told to obey it will obey it long after it stopped being true.
 */

import { config } from '../config.js';
import { getTaskStore } from './index.js';
import type { Owner } from '../owner.js';

export interface FeedbackScope {
  roleId?: string;
  /** Kind of task. Known when the turn is executing one; absent for ordinary chat. */
  tag?: string;
}

/** The notes themselves, newest first. Empty when there is nothing worth injecting. */
export async function recentFeedback(owner: Owner, scope: FeedbackScope): Promise<string[]> {
  const limit = config.taskFeedbackLimit;
  if (limit <= 0) return [];
  try {
    const tasks = await getTaskStore().list({ status: ['archived'], tag: scope.tag }, owner);
    return tasks
      .filter((t) => t.feedback && (!scope.roleId || t.roleId === scope.roleId))
      .slice(0, limit)
      .map((t) => `- ${t.feedback!.trim()}（來自任務「${t.title}」）`);
  } catch {
    // Feedback is an enhancement; a store that cannot be read must not stop a turn.
    return [];
  }
}

/** The prompt section, or '' when there is nothing to say. */
export async function feedbackSection(owner: Owner, scope: FeedbackScope): Promise<string> {
  const notes = await recentFeedback(owner, scope);
  if (!notes.length) return '';
  return (
    `\n## 過去任務的回饋（最近 ${notes.length} 則）\n` +
    `這些是使用者在先前任務結束後留下的觀察，**不是規則**。它們可能已經過時、` +
    `或只適用於當時那件事。跟這次的狀況相符就採納，不相符就忽略，不要為了套用它們而扭曲做法。\n` +
    `${notes.join('\n')}\n`
  );
}
