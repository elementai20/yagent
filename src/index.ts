import fs from 'fs/promises';
import { config } from './config.js';
import { ToolRegistry } from './tools/types.js';
import { readFileTool } from './tools/readFile.js';
import { writeFileTool } from './tools/writeFile.js';
import { listFilesTool } from './tools/listFiles.js';
import { shellTool } from './tools/shell.js';
import { browseTool } from './tools/browse.js';
import { saveMemoryTool } from './memory/memory.js';
import { loadSkillTool } from './skills/loader.js';
import { searchKnowledgeTool, readDocTool } from './tools/knowledge.js';
import { dispatchCodingTool } from './tools/dispatchCoding.js';
import { createDelegateRoleTool } from './tools/delegateRole.js';
import { threadsTrendTool } from './tools/threadsTrend.js';
import { taskTools } from './tools/tasks.js';
import { listTaskOwners, recoverOrphanedTasks } from './tasks/recover.js';
import { migrateToPerOwner } from './migrate.js';
import { assertSafeForMultipleUsers } from './startupGuard.js';
import { threadsHotTool } from './tools/threadsHot.js';
import { quoteCatalogTool } from './tools/quoteCatalog.js';
import { createQuoteTool } from './tools/createQuote.js';
import {
  listSwProjectsTool,
  getSwProjectTool,
  querySwTasksTool,
  listSwCommentsTool,
} from './tools/swpmRead.js';
import { createSwTaskTool, updateSwTaskTool, addSwCommentTool } from './tools/swpmWrite.js';
import {
  listTodosTool,
  getTodoTool,
  refineTodoTool,
  createTodoTool,
  setTodoStatusTool,
  createOutcomeTool,
  listOutcomesTool,
} from './tools/todoErp.js';
import { smokeCheckTool } from './tools/smokeCheck.js';
import { listProjectFilesTool, readProjectFileTool } from './tools/projectFiles.js';
import { cliChannel } from './channels/cli.js';
import { createDiscordChannel } from './channels/discord.js';
import { createWebChannel } from './channels/web.js';
import { loadPlugins } from './plugins/loader.js';
import { createAgent } from './agent.js';
import { runRoomMessage } from './rooms/orchestrator.js';
import type { Channel } from './channels/types.js';

async function main() {
  await fs.mkdir(config.workspaceDir, { recursive: true });

  // --- Tools ---
  const registry = new ToolRegistry();
  registry.register(readFileTool);
  registry.register(writeFileTool);
  registry.register(listFilesTool);
  registry.register(saveMemoryTool);
  registry.register(loadSkillTool);
  registry.register(searchKnowledgeTool);
  registry.register(readDocTool);
  if (config.allowCodingAgent) registry.register(dispatchCodingTool);
  registry.register(createDelegateRoleTool(registry));
  // The task flow is always available: unlike the ERP tool groups, its default
  // backend (`local`) needs no credential and no external service.
  for (const t of taskTools) registry.register(t);
  if (config.allowShell) registry.register(shellTool);
  if (config.allowBrowser) registry.register(browseTool);
  // Register the Threads tools if any source is available: the metered API (token) or the free browser scrape.
  if (config.ensembledataToken || config.allowBrowser) {
    registry.register(threadsTrendTool);
    registry.register(threadsHotTool);
  }
  // eai-erp quote tools: catalog grounding (read) + create-from-spec (mutating). Self-disable when unset.
  if (config.eaiErpBaseUrl) {
    registry.register(quoteCatalogTool);
    registry.register(createQuoteTool);
  }
  // eai-erp software-project (swpm) tools. Gated on their OWN token, not just the base URL:
  // the swpm module is a separate machine identity (AGENT_SWPM), so having the quote token
  // alone must not light these up.
  if (config.eaiErpBaseUrl && config.eaiErpSwpmToken) {
    registry.register(listSwProjectsTool);
    registry.register(getSwProjectTool);
    registry.register(querySwTasksTool);
    registry.register(listSwCommentsTool);
    registry.register(createSwTaskTool);
    registry.register(updateSwTaskTool);
    registry.register(addSwCommentTool);
  }
  // eai-erp todo + outcome tools. Same gating rule as swpm: their OWN token (AGENT_TODO),
  // so holding the quote or swpm token alone must not light these up.
  if (config.eaiErpBaseUrl && config.eaiErpTodoToken) {
    registry.register(listTodosTool);
    registry.register(getTodoTool);
    registry.register(refineTodoTool);
    registry.register(createTodoTool);
    registry.register(setTodoStatusTool);
    registry.register(createOutcomeTool);
    registry.register(listOutcomesTool);
  }
  // E2E acceptance probe. Registered only once some origin is explicitly allowed —
  // with an empty allowlist every call would be blocked anyway.
  if (config.e2eAllowedOrigins.length) {
    registry.register(smokeCheckTool);
  }
  // Read-only view of the other repos on this machine. Writing to them stays exclusively
  // with dispatch_coding_task, so this widens what roles can *see*, never what they can change.
  if (config.projectsRoot) {
    registry.register(listProjectFilesTool);
    registry.register(readProjectFileTool);
  }

  // --- Channels ---
  const useWeb = config.enableWeb || process.argv.includes('--web');
  // CLI only with an explicit --cli, or as the interactive dev fallback when there's
  // no Discord token AND we're attached to a real terminal. On a server (no TTY) this
  // stays off, so it won't sit at a `you:` prompt reading stdin that never comes.
  const useCli = process.argv.includes('--cli') || (!config.discordToken && process.stdin.isTTY === true);
  const channels: Channel[] = [];
  if (config.discordToken) channels.push(createDiscordChannel());
  if (useWeb) channels.push(createWebChannel(registry));
  if (useCli) channels.push(cliChannel);

  // --- Plugins ---
  await loadPlugins({
    registerTool: (t) => registry.register(t),
    registerChannel: (ch) => channels.push(ch),
  });

  // Before anything is wired: refuse to run with a second person on the allowlist while
  // the agent can still reach this machine. Data isolation is done; execution isolation
  // (期 2) is not, and that gap is not something an ownership check closes.
  assertSafeForMultipleUsers();

  // Sessions/memory/context/rooms moved from flat to per-owner directories. Runs
  // before anything reads them, and is a no-op once there is nothing flat left.
  await migrateToPerOwner();

  // --- Rooms (multi-role meeting channels) ---
  // Not seeded here any more: rooms are per owner, so at boot there is nobody to seed
  // for. `GET /api/rooms` seeds the caller's default room instead — the first time
  // someone looks is their first boot.
  // Tasks the last process left running are orphans — see tasks/recover.ts.
  await recoverOrphanedTasks(await listTaskOwners());

  // --- Start all channels ---
  for (const ch of channels) {
    const agent = createAgent(registry, ch);
    await ch.start((msg) => {
      // Messages addressed to a room (`room:<id>`) go to the meeting
      // orchestrator (moderator picks speakers → each runs its own turn)
      // instead of the single-role agent loop.
      const roomMatch = msg.sessionKey.match(/^room:([^:]+)$/);
      if (roomMatch) return runRoomMessage(registry, roomMatch[1], msg.text, msg.owner);
      return agent.handle(msg.sessionKey, msg.text, msg.owner, msg.roleId, msg.actionMode);
    });
    console.log(`[gateway] channel started: ${ch.name}`);
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
