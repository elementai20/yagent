import type { Owner } from '../tasks/types.js';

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
   * signed-in user's `sub`, so a turn started to work on it that defaults to the solo
   * owner reads a different directory and reports the task as missing. Absent for
   * channels with no signed-in user (CLI, Discord), which fall back to the solo owner.
   */
  owner?: Owner;
}

export type MessageHandler = (msg: IncomingMessage) => Promise<void>;

export interface Channel {
  name: string;
  start(onMessage: MessageHandler): Promise<void>;
  sendReply(sessionKey: string, text: string): Promise<void>;
}
