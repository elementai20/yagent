/**
 * Sending a Web Push notification, and forgetting the ones that bounce.
 *
 * Two properties worth knowing before touching this:
 *
 * **The payload is end-to-end encrypted** (aes128gcm, keyed by the subscription) — the
 * push service (FCM/Mozilla/Apple) relays bytes it cannot read. What it *can* see is
 * timing and size. The lock screen, however, shows whatever is in `title`/`body` to
 * anyone holding the phone, which is why callers send 「任務 #12 等你審核」 and not the
 * content of the task.
 *
 * **A subscription dies silently.** Uninstall the app, clear site data, let the browser
 * rotate the endpoint — the record here stays valid-looking and every send returns 404
 * or 410 forever. Those two codes are the only reliable signal a subscription is gone,
 * so they prune it; anything else (a 5xx, a network blip) is transient and must not.
 */

import webpush from 'web-push';
import { config } from '../config.js';
import type { Owner } from '../tasks/types.js';
import { deleteSub, listSubs } from './store.js';

let configured = false;

export function isPushConfigured(): boolean {
  return Boolean(config.vapidPublicKey && config.vapidPrivateKey);
}

function ensureConfigured(): void {
  if (configured || !isPushConfigured()) return;
  webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
  configured = true;
}

export interface PushPayload {
  title: string;
  body: string;
  /** Deep link path within the app, e.g. `/?task=<id>`. */
  url?: string;
  /** Number for the app icon badge. The service worker sets it; see the SW comment. */
  badge?: number;
  /** Collapses an older notification about the same thing instead of stacking. */
  tag?: string;
}

/** Returns how many devices actually received it. */
export async function sendToOwner(owner: Owner, payload: PushPayload): Promise<number> {
  if (!isPushConfigured()) return 0;
  ensureConfigured();

  const subs = await listSubs(owner);
  let delivered = 0;
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify(payload),
          { TTL: 60 * 60 * 12 },
        );
        delivered++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          // Gone for good — the only two codes that mean that.
          await deleteSub(sub.endpoint, owner);
          console.log(`[push] 訂閱已失效，移除（${status}）`);
        } else {
          console.error(`[push] 送出失敗（${status ?? 'network'}）:`, (err as Error).message);
        }
      }
    }),
  );
  return delivered;
}
