import type { Owner } from '../owner.js';

export interface IncomingMessage {
  sessionKey: string;
  text: string;
  /** Which virtual-company role to answer as (manual switchboard). */
  roleId?: string;
  /** Per-turn override of the role's action mode (like plan/edit mode). */
  actionMode?: 'act' | 'advise';
  /**
   * Whose data this turn acts on.
   *
   * Load-bearing the moment auth is on: a task opened over REST is stored under the
   * signed-in user's `sub`, so a turn started to work on it that runs as the solo
   * owner reads a different directory and reports the task as missing.
   *
   * **Required.** A channel with no signed-in user (CLI, Discord) passes
   * `SOLO_OWNER` itself — the channel is the one place that actually knows nobody is
   * signed in, so that is where it should be written down. Defaulting it further in
   * meant every layer below could omit it and still compile, which is how
   * `delegate_to_role` came to run every delegated turn as `solo`.
   */
  owner: Owner;
}

export type MessageHandler = (msg: IncomingMessage) => Promise<void>;

export interface Channel {
  name: string;
  start(onMessage: MessageHandler): Promise<void>;
  sendReply(sessionKey: string, text: string): Promise<void>;
}
