import readline from 'readline';
import { SOLO_OWNER } from '../owner.js';
import type { Channel, MessageHandler } from './types.js';

export const cliChannel: Channel = {
  name: 'cli',

  async start(onMessage: MessageHandler) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('[cli] yagent ready. Type a message and press enter (ctrl+c to exit).\n');

    const ask = () => {
      rl.question('you: ', async (line) => {
        const text = line.trim();
        if (text) {
          try {
            // The CLI has no sign-in, so the solo owner is a fact about this
            // channel, not a fallback. Stated here rather than defaulted deeper.
            await onMessage({ sessionKey: 'cli', text, owner: SOLO_OWNER });
          } catch (err) {
            console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
        ask();
      });
    };
    ask();
  },

  async sendReply(_sessionKey: string, text: string) {
    console.log(`\nagent: ${text}\n`);
  },
};
