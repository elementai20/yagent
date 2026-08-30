import http from 'http';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from '../config.js';
import { bus } from '../events.js';
import { readContextState } from '../context/window.js';
import { browseFiles, type FileRoot } from '../files/browse.js';
import { describeOperators, isOperator } from '../capabilities.js';
import { listSessionKeys, loadSession } from '../session.js';
import { requestAbort, listAborting } from '../abort.js';
import { readMemory } from '../memory/memory.js';
import { loadRoles, saveRole } from '../roles/loader.js';
import type { RolePatch } from '../roles/loader.js';
import { listCodingAgents } from '../coding-agent/index.js';
import { probeAll } from '../coding-agent/health.js';
import { listThreadsSources } from '../threads/index.js';
import { loadBilling, readUsage, summarize, evaluateBudgets } from '../usage/index.js';
import { readThreadsLog, countToday } from '../monitor/threadsLog.js';
import { listRooms, loadRoom, createRoom, deleteRoom, ensureDefaultRoom, addParticipant, removeParticipant } from '../rooms/store.js';
import { listReports, loadReport } from '../geo/store.js';
import { runGeoDiagnosis, GeoBudgetError } from '../geo/runner.js';
import { isVoiceConfigured, transcribe } from '../voice.js';
import { isVisionConfigured, describeImage } from '../vision.js';
import type { Channel, MessageHandler } from './types.js';
import type { ToolRegistry } from '../tools/types.js';
import { MAX_IMAGE_BYTES, readBody, sendJson, setCors } from './http.js';
import { handleAuthApi } from '../auth/routes.js';
import { assertAuthConfig, authenticate, authenticateUpgrade, describeAuthState, isAuthEnabled, isPublicApiPath } from '../auth/guard.js';
import type { AuthUser } from '../auth/types.js';
import { getTaskStore, listTaskStores } from '../tasks/index.js';
import { act, emitTaskUpdate, note } from '../tasks/service.js';
import { awaitsHuman } from '../tasks/flow.js';
import { resolveOwner } from '../owner.js';
import { listUnusableFor } from '../coding-agent/unusable.js';
import { recordTurn, takeLastText } from '../tasks/turnlog.js';
import { listLive, isLive, markDone, markLive } from '../tasks/live.js';
import { deleteSub, listSubs, saveSub } from '../push/store.js';
import { isPushConfigured, sendToOwner } from '../push/send.js';
import type { Owner } from '../owner.js';
import type { Task, TaskStatus } from '../tasks/types.js';
import type { TaskAction } from '../tasks/flow.js';

/**
 * Listen on `startPort`, scanning upward on EADDRINUSE up to `maxExtra` times.
 * Resolves with the port actually bound. maxExtra=0 → try exactly one port
 * (used on a PaaS, where the injected PORT must be honoured).
 */
function listenWithRetry(server: http.Server, startPort: number, maxExtra: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = startPort;
    let tries = 0;
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && tries < maxExtra) {
        tries++;
        port++;
        console.warn(`[web] port ${port - 1} in use, trying ${port}…`);
        server.listen(port);
      } else {
        server.off('error', onError);
        reject(err);
      }
    };
    server.on('error', onError);
    server.listen(port, () => {
      server.off('error', onError);
      resolve(port);
    });
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The frontend is a *sibling repo* (star-map-y/yagent-web), not a subdirectory:
// from dist/channels/ (prod) or src/channels/ (dev), '../../' is this repo's root.
const WEB_DIST = path.resolve(__dirname, '../../../yagent-web/dist');
// Are we the compiled build (dist/channels/) or tsx running the sources (src/channels/)?
// Under tsx this port is the API only — see serveStatic.
const IS_BUILT = path.basename(path.resolve(__dirname, '..')) === 'dist';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function handleApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  registry: ToolRegistry,
  dispatch: MessageHandler | null,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith('/api/')) return false;

  // CORS preflight (e.g. the audio/webm POST to /api/transcribe is non-simple).
  // Answered before the gate: a preflight carries no credentials by design, so
  // rejecting it would only turn every guarded call into an opaque CORS error.
  if (req.method === 'OPTIONS') {
    setCors(res, req);
    res.writeHead(204);
    res.end();
    return true;
  }

  // The gate. /api/auth/* answers for itself; everything else needs a valid access
  // token. The allowlist lives in guard.ts so that a route added below this line is
  // guarded by default rather than by whoever remembers to guard it.
  if (await handleAuthApi(req, res, url)) return true;
  const user = await authenticate(req);
  if (isAuthEnabled() && !isPublicApiPath(pathname) && !user) {
    sendJson(res, 401, { error: 'unauthenticated' }, req);
    return true;
  }
  // Whose data this request acts on. With the gate off there is no user and every
  // request is the solo owner — the same value the agent loop uses — so the per-owner
  // storage layout is exercised in single-user mode too, rather than being a branch
  // that only runs the day a second person arrives.
  const owner = resolveOwner(user);

  // Image → text, so a pasted screenshot can enter the loop without the whole
  // pipeline becoming multimodal. Mirrors /api/transcribe: convert at the door,
  // hand the loop a string. `hint` is the message the user was already typing.
  if (pathname === '/api/describe' && req.method === 'POST') {
    if (!isVisionConfigured()) {
      sendJson(res, 503, { error: 'vision not configured (set VISION_MODEL to an image-capable model)' });
      return true;
    }
    try {
      const body = await readBody(req, MAX_IMAGE_BYTES);
      const text = await describeImage({
        image: body,
        mime: req.headers['content-type'] ?? 'image/png',
        hint: url.searchParams.get('hint') ?? undefined,
        sessionKey: url.searchParams.get('sessionKey') ?? 'web',
        channelName: 'web',
        ownerSub: owner.sub,
      });
      sendJson(res, 200, { text });
    } catch (err) {
      // Separate "your image was unusable" from "the model call failed". Folding both
      // into 400 sent me hunting for a bug in the request when the real problem was one
      // flaky upstream response — the same mistake this repo already avoids in
      // resolveInProjects, for the same reason.
      const msg = err instanceof Error ? err.message : String(err);
      const badInput = msg.includes('too large');
      sendJson(res, badInput ? 413 : 502, { error: msg });
    }
    return true;
  }

  // Speech-to-text fallback for browsers without the Web Speech API.
  if (pathname === '/api/transcribe' && req.method === 'POST') {
    if (!isVoiceConfigured()) {
      sendJson(res, 503, { error: 'voice transcription not configured (set VOICE_API_KEY)' });
      return true;
    }
    try {
      const audio = await readBody(req);
      const text = await transcribe(audio, req.headers['content-type'] ?? 'audio/webm');
      sendJson(res, 200, { text });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  // Stop a running turn. Same cooperative cancellation as the WS `abort` frame — offered
  // over REST too so it works from curl / a client that isn't holding the socket.
  const abortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
  if (abortMatch && req.method === 'POST') {
    const key = decodeURIComponent(abortMatch[1]);
    console.log(`[web] abort requested for session=${key}`);
    const { killedProcesses } = requestAbort(key, owner);
    sendJson(res, 200, { ok: true, sessionKey: key, killedProcesses, aborting: listAborting(owner) });
    return true;
  }

  // Hand a task to a role from outside the browser (the coding session dispatching a
  // todo to Yale, a cron, a script). Same thing the UI's WebSocket `send` frame does —
  // exposed over REST so a caller that isn't holding a socket can do it.
  //
  // ⚠️ No auth, exactly like the WS path: this endpoint grants nothing the socket didn't
  //    already grant, so it adds no privilege on a localhost-only server. But it does mean
  //    "reachable port ⇒ can spend model budget", so if this ever binds a public interface,
  //    the auth has to go on BOTH /ws and here — locking down only one is theatre.
  //
  // Returns 202 immediately and lets the turn run: a real turn takes minutes, and the
  // caller watches progress on the bus/WS (or re-reads the todo afterwards).
  if (pathname === '/api/dispatch' && req.method === 'POST') {
    if (!dispatch) {
      sendJson(res, 503, { error: 'channel not started yet' });
      return true;
    }
    let body: { roleId?: string; text?: string; sessionKey?: string; actionMode?: 'act' | 'advise' };
    try {
      body = JSON.parse((await readBody(req)).toString() || '{}');
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const text = body.text?.trim();
    if (!body.roleId || !text) {
      sendJson(res, 400, { error: 'roleId and text are required' });
      return true;
    }
    const roles = await loadRoles();
    if (!roles.some((r) => r.id === body.roleId)) {
      sendJson(res, 404, { error: `unknown role "${body.roleId}"` });
      return true;
    }
    // Default key is per-dispatch, not per-role: two different tasks sharing a session key
    // would make the second one inherit the first one's history. Callers that DO want a
    // continuing thread (e.g. one session per todo) should pass sessionKey explicitly.
    const sessionKey = body.sessionKey?.trim() || `dispatch:${body.roleId}:${Date.now()}`;
    console.log(`[web] dispatch → role=${body.roleId} session=${sessionKey} (${text.length} chars)`);
    void dispatch({ sessionKey, text, roleId: body.roleId, actionMode: body.actionMode, owner }).catch(
      (err) => console.error('[web] dispatch handler error:', err),
    );
    sendJson(res, 202, { ok: true, sessionKey, roleId: body.roleId });
    return true;
  }

  if (pathname === '/api/roles' && req.method === 'GET') {
    sendJson(res, 200, { roles: await loadRoles() });
    return true;
  }

  // Available tool names (for the settings UI tool allowlist).
  if (pathname === '/api/tools') {
    sendJson(res, 200, { tools: registry.getAll().map((t) => ({ name: t.name, description: t.description })) });
    return true;
  }

  // Available coding harnesses (the swappable-harness registry).
  if (pathname === '/api/agents') {
    // Probing spawns one child per harness and can cost a few cents, so it is opt-in
    // rather than something a page load does. See coding-agent/health.ts for why a
    // cheaper check (which claude / read the credentials file) would be worthless.
    if (url.searchParams.get('probe') === 'true') {
      sendJson(res, 200, { agents: listCodingAgents(), active: config.codingAgent, health: await probeAll() });
      return true;
    }
    sendJson(res, 200, { agents: listCodingAgents() });
    return true;
  }

  // Available Threads data sources (for the role settings toggle).
  if (pathname === '/api/threads-sources') {
    sendJson(res, 200, { sources: listThreadsSources() });
    return true;
  }

  // Persist a role config edit: POST /api/roles/:id  { model?, codingAgent?, tools?, skills?, knowledge?, actionMode? }
  const roleMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
  if (roleMatch && req.method === 'POST') {
    const id = decodeURIComponent(roleMatch[1]);
    // Reading the roster stays open — everyone needs it to talk to a role, and the
    // system prompt lists it anyway. Writing does not, and this is the first time
    // anyone has actually decided that rather than inheriting it.
    //
    // `saveRole` writes `roles/roles.json`, a repo file with no owner directory
    // anywhere in its path: it is company configuration, the same class of thing as
    // `PROJECTS_ROOT` — shared by construction, not per-person data that someone
    // forgot to partition. So a guest editing it changes the *operator's* turns:
    // every role's model, coding harness and tool allowlist, for everyone.
    //
    // It is not a privilege-escalation route — `agent.ts` applies the operator filter
    // *after* `role.tools`, so adding `shell` to a role's allowlist still gets it
    // stripped for a non-operator. The reason is plainer: shared config that one
    // person can rewrite for everyone belongs with the other things only the operator
    // holds. Making it per-person instead is a real feature (per-owner role
    // overrides), not a one-line change, and nobody has asked for it.
    if (!isOperator(owner)) {
      sendJson(res, 403, { error: 'role settings are shared company config — operator only' });
      return true;
    }
    try {
      const body = (await readBody(req)).toString('utf8');
      const patch = (body ? JSON.parse(body) : {}) as RolePatch;
      const updated = await saveRole(id, patch);
      sendJson(res, 200, { role: updated });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === '/api/usage') {
    // **The ledger stays one file; the *view* splits.** Splitting the file would break
    // every budget, because `budgetGate` sums the whole thing — a per-owner ledger means
    // a global cap that two people can each spend in full.
    //
    // So: itemised spend is filtered to the caller (their sessions, their models, their
    // money), while `budgets` stays global on purpose. A shared cap is a constraint you
    // are subject to, and hiding it makes 「預算已用盡」 arrive with no explanation
    // anywhere on the page. Entries with no `ownerSub` predate attribution and belong to
    // nobody's view rather than to whoever asks first.
    const mine = (await readUsage()).filter((e) => e.ownerSub === owner.sub);
    const { keys, budgets } = await loadBilling();
    sendJson(res, 200, {
      summary: summarize(mine),
      recent: mine.slice(-100).reverse(),
      keys,
      budgets: await evaluateBudgets(budgets),
    });
    return true;
  }

  // Room channels: list/create rooms, read one room (with transcript), delete a
  // room, edit participants.
  if (pathname === '/api/rooms' && req.method === 'GET') {
    // Seeded here rather than at startup: with rooms per owner there is no single
    // owner to seed for at boot, and the first time someone looks *is* their first boot.
    await ensureDefaultRoom(owner);
    sendJson(res, 200, { rooms: await listRooms(owner) });
    return true;
  }
  if (pathname === '/api/rooms' && req.method === 'POST') {
    try {
      const body = (await readBody(req)).toString('utf8');
      const { name } = (body ? JSON.parse(body) : {}) as { name?: string };
      sendJson(res, 201, { room: await createRoom(name ?? '', owner) });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(\/participants)?$/);
  if (roomMatch) {
    const roomId = decodeURIComponent(roomMatch[1]);
    if (roomMatch[2] && req.method === 'POST') {
      try {
        const body = (await readBody(req)).toString('utf8');
        const { add, remove } = (body ? JSON.parse(body) : {}) as { add?: string; remove?: string };
        let room = add ? await addParticipant(roomId, add, owner) : await loadRoom(roomId, owner);
        if (remove) room = await removeParticipant(roomId, remove, owner);
        // null here means the room is gone, not that the edit was a no-op.
        if (room) sendJson(res, 200, { room });
        else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    if (req.method === 'GET') {
      const room = await loadRoom(roomId, owner);
      if (room) sendJson(res, 200, { room });
      else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      return true;
    }
    if (req.method === 'DELETE') {
      const ok = await deleteRoom(roomId, owner);
      if (ok) sendJson(res, 200, { ok: true, roomId });
      else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      return true;
    }
  }

  // Monitor: the threads_trend call log (files-as-truth in .monitor/threads.jsonl).
  if (pathname === '/api/monitor/threads') {
    // The list is yours; the count is the shared token's — see threadsLog.ts.
    sendJson(res, 200, { entries: await readThreadsLog(200, owner), todayCount: await countToday() });
    return true;
  }

  // GEO diagnosis (a deliverable job, not a chat role).
  //   GET  /api/geo       → list past reports (newest first)
  //   POST /api/geo       → run a diagnosis { company?, aliases?, vertical?, market? } → the finished report
  //   GET  /api/geo/:id   → one report
  if (pathname === '/api/geo' && req.method === 'GET') {
    sendJson(res, 200, { reports: await listReports(owner) });
    return true;
  }
  if (pathname === '/api/geo' && req.method === 'POST') {
    try {
      const body = (await readBody(req)).toString('utf8');
      const opts = (body ? JSON.parse(body) : {}) as {
        company?: string;
        aliases?: string[];
        vertical?: string;
        market?: string;
      };
      // Blocks until the batch finishes (tens of seconds); v1 accepts a sync POST.
      const report = await runGeoDiagnosis(opts, owner);
      sendJson(res, 200, { report });
    } catch (err) {
      const status = err instanceof GeoBudgetError ? 402 : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  const geoMatch = pathname.match(/^\/api\/geo\/([^/]+)$/);
  if (geoMatch && req.method === 'GET') {
    const report = await loadReport(decodeURIComponent(geoMatch[1]), owner);
    if (report) sendJson(res, 200, { report });
    else sendJson(res, 404, { error: `unknown report "${geoMatch[1]}"` });
    return true;
  }

  // Backs the composer's `@` file mention. Read-only and path-guarded by construction:
  // it only ever walks the two roots the read tools already guard, and returns absolute
  // paths because both resolvers accept those — so a picked file is unambiguous about
  // which root it came from.
  if (pathname === '/api/files' && req.method === 'GET') {
    const rootParam = url.searchParams.get('root');
    const root = rootParam === 'workspace' || rootParam === 'projects' ? (rootParam as FileRoot) : undefined;
    if (rootParam && !root) {
      sendJson(res, 400, { error: 'root must be "workspace" or "projects"' });
      return true;
    }
    // The picker is the one place `PROJECTS_ROOT` is reachable without going through
    // a tool, so the operator check has to be repeated here — filtering the tools
    // alone would still hand a guest the machine's directory tree, and the picker
    // returns absolute paths precisely so they can be read afterwards.
    if (root === 'projects' && !isOperator(owner)) {
      sendJson(res, 403, { error: 'projects root is operator-only' });
      return true;
    }
    const entries = await browseFiles({
      owner,
      root,
      q: url.searchParams.get('q') ?? '',
      limit: Number(url.searchParams.get('limit') ?? 40),
    });
    sendJson(res, 200, { entries });
    return true;
  }

  if (pathname === '/api/task-stores') {
    sendJson(res, 200, { sources: listTaskStores(), active: config.taskStore });
    return true;
  }

  // 內容 — a request entering the flow from outside a chat turn. This is the mobile
  // app's "I need something" button: the person types (or dictates) what they want,
  // and a role drafts the spec for them to approve. The agent-side `create_task` tool
  // covers the other entry point, where the request came up mid-conversation.
  if (pathname === '/api/tasks' && req.method === 'POST') {
    let body: { title?: string; content?: string; tag?: string; roleId?: string; draft?: boolean };
    try {
      body = JSON.parse((await readBody(req)).toString() || '{}');
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const content = body.content?.trim();
    if (!content) {
      sendJson(res, 400, { error: 'content is required' });
      return true;
    }
    const task = await getTaskStore().create(
      {
        // A request usually arrives without a name; the first line is a better
        // placeholder than "未命名任務" and the agent renames it when it drafts.
        title: body.title?.trim() || content.split('\n')[0].slice(0, 40),
        content,
        tag: body.tag,
        roleId: body.roleId,
      },
      owner,
    );
    emitTaskUpdate(task, { channel: 'web' });
    // Recording is no longer dispatching. A note lands in the backlog and waits for a
    // routing decision — otherwise every thing you write down costs a drafting turn,
    // and it presumes an agent will do it, which is not knowable at intake.
    sendJson(res, 201, { task: { ...task, gate: awaitsHuman(task) } });
    return true;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    const status = url.searchParams.get('status');
    const tasks = await getTaskStore().list(
      {
        awaitingHuman: url.searchParams.get('awaitingHuman') === 'true' || undefined,
        status: status ? (status.split(',') as TaskStatus[]) : undefined,
        limit: Number(url.searchParams.get('limit') ?? 100),
      },
      owner,
    );
    // `gate` is derived once here so the badge count and the list ordering agree with
    // the task:update events, instead of each re-deriving the rule.
    sendJson(res, 200, { tasks: tasks.map((t) => ({ ...t, gate: awaitsHuman(t) })) });
    return true;
  }

  // The browser needs the VAPID public key before it can subscribe. Public by design —
  // it identifies who may send, not who may receive.
  if (pathname === '/api/push/config' && req.method === 'GET') {
    sendJson(res, 200, { enabled: isPushConfigured(), publicKey: config.vapidPublicKey });
    return true;
  }

  if (pathname === '/api/push/subscribe') {
    if (!isPushConfigured()) {
      sendJson(res, 503, { error: 'push not configured (set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY)' });
      return true;
    }
    let body: { endpoint?: string; keys?: { p256dh: string; auth: string } };
    try {
      body = JSON.parse((await readBody(req)).toString() || '{}');
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    if (!body.endpoint) {
      sendJson(res, 400, { error: 'endpoint is required' });
      return true;
    }
    if (req.method === 'DELETE') {
      await deleteSub(body.endpoint, owner);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'POST') {
      if (!body.keys?.p256dh || !body.keys?.auth) {
        sendJson(res, 400, { error: 'keys.p256dh and keys.auth are required' });
        return true;
      }
      await saveSub(
        { endpoint: body.endpoint, keys: body.keys, userAgent: req.headers['user-agent'] },
        owner,
      );
      sendJson(res, 201, { ok: true, devices: (await listSubs(owner)).length });
      return true;
    }
  }

  // Send a test notification to this user's devices — the only way to tell a working
  // subscription from a stored one, since a dead endpoint looks identical until you use it.
  if (pathname === '/api/push/test' && req.method === 'POST') {
    const delivered = await sendToOwner(owner, {
      title: '推播測試',
      body: '看得到這則，表示這台裝置收得到通知。',
      url: '/',
      tag: 'push-test',
    });
    sendJson(res, 200, { delivered, devices: (await listSubs(owner)).length });
    return true;
  }

  // 任務監控 — what is actually happening right now, across every task.
  //
  // The one thing that makes this worth opening: `stale` marks a task the *store* calls
  // running while this process holds no turn for it. That combination is an orphan, and
  // reporting it as "executing" is how a monitor becomes a dashboard that lies.
  if (pathname === '/api/tasks-monitor' && req.method === 'GET') {
    const all = await getTaskStore().list({}, owner);
    const live = listLive();
    sendJson(res, 200, {
      live,
      tasks: all.map((t) => {
        const turn = isLive(t.id);
        return {
          ...t,
          gate: awaitsHuman(t),
          livePhase: turn?.phase ?? null,
          liveSince: turn?.since ?? null,
          stale: (t.status === 'running' || t.status === 'draft') && !turn,
        };
      }),
    });
    return true;
  }

  // 成果列表 — every deliverable across every task, newest first.
  if (pathname === '/api/results' && req.method === 'GET') {
    const store = getTaskStore();
    const tasks = await store.list({}, owner);
    const rows = (
      await Promise.all(
        tasks.map(async (t) =>
          (await store.listResults(t.id, owner)).map((r) => ({ ...r, taskTitle: t.title, taskStatus: t.status })),
        ),
      )
    ).flat();
    rows.sort((a, b) => b.createdAt - a.createdAt);
    sendJson(res, 200, { results: rows });
    return true;
  }

  // /api/tasks/:id  and  /api/tasks/:id/<action>
  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([a-z_]+))?$/);
  if (taskMatch) {
    const taskId = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2];
    const store = getTaskStore();

    if (!action && req.method === 'GET') {
      const task = await store.get(taskId, owner);
      if (!task) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      sendJson(res, 200, {
        task: { ...task, gate: awaitsHuman(task) },
        results: await store.listResults(taskId, owner),
      });
      return true;
    }

    if (action && req.method === 'POST') {
      let body: {
        reason?: string;
        feedback?: string;
        answer?: string;
        roleId?: string;
        results?: { id: string; title?: string; body?: string; url?: string }[];
      };
      try {
        body = JSON.parse((await readBody(req)).toString() || '{}');
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return true;
      }

      // The review gate is an *edit* gate: whatever the human changed is saved before
      // the task is archived, so the archived deliverable is the one they approved
      // rather than the one the agent produced.
      if (action === 'accept' && body.results?.length) {
        for (const edit of body.results) {
          await store.updateResult(
            taskId,
            edit.id,
            { title: edit.title, body: edit.body, url: edit.url, editedByHuman: true },
            owner,
          );
        }
      }

      // Re-run the drafting turn without changing state. Not a transition — there is
      // nothing to transition *to* — but a task whose drafting turn died leaves the
      // task sitting in `draft` forever with no affordance anywhere, which is exactly
      // what happened the first time someone used this for real.
      if (action === 'redraft') {
        const task = await store.get(taskId, owner);
        if (!task) {
          sendJson(res, 404, { error: 'not found' });
          return true;
        }
        if (task.status !== 'draft') {
          sendJson(res, 409, { error: `只有擬稿中的任務可以重擬（現在是 ${task.status}）` });
          return true;
        }
        if (dispatch) void startSpecDrafting(task, dispatch, owner);
        sendJson(res, 200, { task: { ...task, gate: awaitsHuman(task) } });
        return true;
      }

      const flowAction = {
        approve: 'approve',
        reject: 'reject',
        accept: 'accept',
        feedback: 'give_feedback',
        retry: 'retry',
        route: body.roleId ? 'route_to_agent' : 'route_to_manual',
        answer: 'answer',
        complete: 'complete_manual',
        drop: 'drop',
      }[action] as TaskAction | undefined;
      if (!flowAction) {
        sendJson(res, 404, { error: `unknown task action "${action}"` });
        return true;
      }

      // Don't start work while a turn for this task is still finishing. Two reasons:
      // the drafting turn may still be writing its final text, and — visible in the
      // phase log from the first full run — its bus listener is still attached, so the
      // execution turn's iterations and cost smear across both entries. A log that is
      // only approximately right about which phase spent what is one you stop trusting.
      if (flowAction === 'approve' && isLive(taskId)) {
        sendJson(res, 409, { error: '上一個回合還在收尾，等幾秒再核准。' });
        return true;
      }

      // Same rule the agent's submit_for_review follows: a review gate with nothing
      // behind it wastes the one interaction this design spends a person's attention on.
      if (flowAction === 'complete_manual' && (await store.listResults(taskId, owner)).length === 0) {
        sendJson(res, 409, { error: '還沒有任何成果 —— 先記錄你做出了什麼，再標記完成。' });
        return true;
      }

      // The phase the answer resumes into, read before the transition clears it.
      const resumeInto = flowAction === 'answer' ? (await store.get(taskId, owner))?.questionFrom : undefined;
      const out = await act(
        taskId,
        flowAction,
        { reason: body.reason, feedback: body.feedback, answer: body.answer, roleId: body.roleId },
        owner,
        'web',
      );
      if (!out.ok || !out.task) {
        // A guard rejection is the client's fault (a stale card, a double tap), not a
        // server error — 409 so the UI can just refetch instead of showing a crash.
        sendJson(res, out.error?.startsWith('unknown task') ? 404 : 409, { error: out.error });
        return true;
      }

      // The two actions that hand work back to the agent. Everything else is bookkeeping.
      if (flowAction === 'approve') void startTaskExecution(out.task, dispatch, owner);
      // A rejection has to *restart the drafting*, not just record itself. Measured on
      // the first real run: rejecting left the task sitting in `draft` with a reason
      // nobody would ever read, because nothing dispatches a turn — so 退回 was a
      // button that recorded an opinion and stopped the flow dead.
      if (flowAction === 'reject' && dispatch) void startSpecDrafting(out.task, dispatch, owner);
      // Routing to an agent is the moment work actually starts — the drafting turn
      // that used to fire at intake now fires here, once someone has decided.
      if (flowAction === 'route_to_agent' && dispatch) void startSpecDrafting(out.task, dispatch, owner);
      // An answer resumes the phase that asked, carrying the answer into the prompt.
      if (flowAction === 'answer' && dispatch) {
        const answered = { ...out.task, answer: body.answer ?? '' };
        if (resumeInto === 'running') void startTaskExecution(answered, dispatch, owner, body.answer);
        else void startSpecDrafting(answered, dispatch, owner, body.answer);
      }

      sendJson(res, 200, { task: { ...out.task, gate: awaitsHuman(out.task) } });
      return true;
    }
  }

  if (pathname === '/api/sessions') {
    sendJson(res, 200, { sessions: await listSessionKeys(owner) });
    return true;
  }

  // /api/sessions/:key  and  /api/sessions/:key/memory  and  /api/sessions/:key/context
  const m = pathname.match(/^\/api\/sessions\/([^/]+)(\/memory|\/context)?$/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    if (m[2] === '/memory') {
      sendJson(res, 200, { sessionKey: key, memory: await readMemory(key, owner) });
    } else if (m[2] === '/context') {
      // The live number arrives over WS as context:update; this is the same reading
      // read back from disk, so a reload or a second tab isn't blank until the next turn.
      sendJson(res, 200, { sessionKey: key, context: await readContextState(key, owner) });
    } else {
      sendJson(res, 200, { sessionKey: key, messages: await loadSession(key, owner) });
    }
    return true;
  }

  sendJson(res, 404, { error: 'not found' });
  return true;
}

/**
 * Under tsx (dev) `web/dist` is a *production* export: stale by however long since the last
 * `web:build`, and — worse — its NEXT_PUBLIC_API_BASE is baked to the deployed backend. Serving
 * it here means opening this port gives you an old UI silently wired to prod, where a typed
 * message runs a real turn on real budget. Send people to the Next dev server instead.
 */
function serveDevNotice(res: http.ServerResponse) {
  res.writeHead(421, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>yagent — wrong port</title>` +
      `<body style="font:16px/1.6 system-ui;max-width:34rem;margin:12vh auto;padding:0 1.5rem">` +
      `<h1 style="font-size:1.3rem">This port is the API, not the UI</h1>` +
      `<p>The backend is running from source, so the built <code>../yagent-web/dist</code> is not served here — ` +
      `it is a production bundle pointing at the deployed backend, not this one.</p>` +
      `<p>Open the Next dev server: <a href="http://localhost:3000">http://localhost:3000</a> ` +
      `(<code>npm --prefix ../yagent-web run dev</code>, or <code>npm run dev:all</code> to start both).</p></body>`,
  );
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (!IS_BUILT) return serveDevNotice(res);

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  let filePath = path.resolve(WEB_DIST, rel);
  // Prevent path traversal outside the dist dir.
  if (!filePath.startsWith(WEB_DIST)) filePath = path.join(WEB_DIST, 'index.html');

  try {
    let data = await fs.readFile(filePath).catch(async () => {
      // SPA fallback: unknown route → index.html
      return fs.readFile(path.join(WEB_DIST, 'index.html'));
    });
    const ext = path.extname(filePath) || '.html';
    res.writeHead(200, { 'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found. Run `npm run web:build` to build the UI, or use the Vite dev server.');
  }
}

/**
 * Log a rejected upgrade once per origin per minute, with who it was.
 *
 * A rejected client reconnects on a timer, so the un-throttled version of this line
 * filled the console at 40 lines a minute and still didn't say *which* client — which is
 * the only thing you need to know. In practice it is a browser tab left open on a bundle
 * from before auth existed, and the origin says so at a glance.
 */
const rejectedUpgrades = new Map<string, { at: number; suppressed: number }>();

function noteRejectedUpgrade(req: http.IncomingMessage): void {
  const who = req.headers.origin ?? req.socket.remoteAddress ?? 'unknown';
  const now = Date.now();
  const seen = rejectedUpgrades.get(who);
  if (seen && now - seen.at < 60_000) {
    seen.suppressed++;
    return;
  }
  const extra = seen?.suppressed ? ` (+${seen.suppressed} more in the last minute)` : '';
  console.warn(
    `[web] rejected unauthenticated /ws upgrade from ${who}${extra} — ` +
      `a client with no access token, usually a stale tab: reload it.`,
  );
  rejectedUpgrades.set(who, { at: now, suppressed: 0 });
}


/**
 * A turn that ended without moving the task is a failure, and has to be recorded as one.
 *
 * The alternative — leaving it where it was — renders as "still working on it" forever,
 * which is the exact ambiguity the gates exist to remove, and it buries the reason. The
 * reason is usually actionable: measured, the first real failure of this kind was a
 * coding harness with no credentials, and the person looking at the task saw only
 * 「正在擬架構」 while the agent's explanation sat in a session nobody would open.
 */
async function failIfStuck(taskId: string, stuckIn: TaskStatus, owner: Owner, what: string): Promise<void> {
  const store = getTaskStore();
  const task = await store.get(taskId, owner);
  const said = takeLastText(taskId);

  // Whatever happens next, do not lose what it said. It is usually a question that
  // should have gone through `ask_user` — measured twice, once after producing nothing
  // and once after producing three deliverables, so the prompt rule is not enough by
  // itself. The phase log is where a person will actually find it.
  if (said) {
    await note(taskId, owner, { kind: 'note', actor: 'agent', detail: `回合最後說的話：\n${said.slice(0, 1200)}` });
  }

  if (!task || task.status !== stuckIn) return; // it advanced; nothing to do

  // It recorded deliverables and then forgot to open the gate. Failing would be both
  // wrong and wasteful: the work is on the task, and the message would read 「沒有交出
  // 任何東西」 with three finished reports sitting right under it — which is exactly
  // what happened. Open the review gate instead; if the questions it left unanswered
  // matter, the human rejects and their answer becomes the reason.
  if (stuckIn === 'running' && (await store.listResults(taskId, owner)).length > 0) {
    await act(taskId, 'submit_result', {}, owner, 'web');
    await note(taskId, owner, {
      kind: 'note',
      actor: 'system',
      detail: '執行的回合記錄了成果卻沒有呼叫 submit_for_review —— 已代為送審。',
    });
    return;
  }

  // When a harness reported itself unusable during that turn, its remedy is the most
  // useful thing to put in front of a person, so it leads.
  const unusable = listUnusableFor(`task:${taskId}`);
  const detail = unusable.length
    ? unusable.map(([harness, u]) => `coding harness「${harness}」不可用（${u.kind}）：${u.remedy}`).join('\n')
    : `${what}的回合結束了，沒有交出成果，也沒有用 ask_user 提問。` +
      (said ? `\n\n它最後說的是：\n${said.slice(0, 1200)}` : '按「看執行過程」可以看到它做了什麼。');
  await act(taskId, 'fail', { error: detail }, owner, 'web');
}

/**
 * Run an approved task.
 *
 * The turn is started and *not* awaited — a real task takes minutes and the caller is
 * a phone waiting on an HTTP response. Progress arrives on the bus like any other
 * turn; the outcome is read back from the task itself.
 *
 * The failure path matters as much as the happy one: a turn that throws would
 * otherwise leave the task sitting in `running` forever, which renders identically to
 * "still working" — the exact ambiguity the four gates exist to remove. So a crash is
 * written back as the fourth gate, `failed`, with the reason attached.
 */
async function startTaskExecution(task: Task, dispatch: MessageHandler | null, owner: Owner, answer?: string): Promise<void> {
  if (!dispatch) {
    await act(task.id, 'fail', { error: 'channel not started yet' }, owner, 'web');
    return;
  }
  const text =
    `以下任務已經人工核准，開始執行。\n\n` +
    `# 任務 ${task.id}：${task.title}\n\n` +
    `## 使用者原始需求\n${task.content}\n\n` +
    `## 已核准的任務架構\n${task.spec}\n\n` +
    (answer ? `## 你問的問題，使用者回答了\n${answer}\n\n` : '') +
    `完成後：每一份交付物用 add_task_result 記錄，全部記錄完再呼叫 submit_for_review。` +
    `不要自己判定驗收通過 —— 那是人的工作。` +
    `\n\n## 這個回合只有三種合法的結束方式\n` +
    `1. 呼叫 submit_for_review（成果都記錄完了）\n` +
    `2. 呼叫 ask_user（少了只有使用者知道的東西）\n` +
    `3. 明確說「做不出來」並說明卡在哪\n` +
    `**用純文字問問題不算** —— 那段話不會有人看到，任務會被判定成沒交東西。要問就用 ask_user。`;
  markLive(task.id, 'executing');
  try {
    await recordTurn(task.id, 'executing', owner, () =>
      dispatch({ sessionKey: `task:${task.id}`, text, roleId: task.roleId, owner }),
    );
    await failIfStuck(task.id, 'running', owner, '執行');
  } catch (err) {
    await act(task.id, 'fail', { error: err instanceof Error ? err.message : String(err) }, owner, 'web');
  } finally {
    markDone(task.id);
  }
}


/** When this task was last sent back, so a redraft can tell repeats from the first try. */
function lastRejectAt(task: Task): number | undefined {
  const rejects = (task.log ?? []).filter((e) => e.action === 'reject');
  return rejects.length ? rejects[rejects.length - 1].ts : undefined;
}

/**
 * Ask a role to turn a raw request into a spec a human can approve.
 *
 * Not awaited, and failures are written back as `failed` for the same reason as
 * `startTaskExecution`: a task left in `draft` after the drafting turn died looks
 * exactly like a task nobody has started yet.
 */
async function startSpecDrafting(task: Task, dispatch: MessageHandler, owner: Owner, answer?: string): Promise<void> {
  // An answered question is not a redraft: replaying the old rejection reason on top
  // of a fresh answer is how the same stale 「取消」 came back seven times.
  const redraft = task.rejectCount > 0 && !answer;
  // How many drafting turns have already run against this same rejection. Replaying an
  // unchanged reason is how one two-word 「取消」 came back seven times, each turn
  // producing another spec nobody asked for. Counting them lets the prompt say so.
  const priorAttempts = (task.log ?? []).filter(
    (e) => e.kind === 'turn:start' && e.detail === '擬稿' && e.ts > (lastRejectAt(task) ?? 0),
  ).length;
  const text =
    (redraft
      ? `任務 ${task.id} 的架構被退回了（第 ${task.rejectCount} 次），重擬一版。\n\n` +
        `## 退回理由（先回答這一點，不要重複同樣的做法）\n${task.rejectReason ?? '(未提供)'}\n\n` +
        (priorAttempts > 0
          ? `⚠️ 這是針對**同一個退回理由**的第 ${priorAttempts + 1} 次重擬，理由一個字都沒有變。\n` +
            `再擬一版新的 spec 幾乎不會改變結果。如果你看不出對方要什麼，用 \`ask_user\` 把問題正式交出去，` +
            `不要再猜一版。\n\n`
          : '')
      : `使用者提了一個新需求，幫他擬成可以送審的任務架構。\n\n`) +
    `# 任務 ${task.id}：${task.title}\n\n## 使用者原始需求（原話，不要改寫）\n${task.content}\n\n` +
    `先用 get_task 讀完整內容，擬好之後用 submit_task_spec 送審。` +
    `spec 要寫清楚做什麼、順序、會碰到什麼、以及你做了哪些假設 —— 假設是審核最常擋下來的地方。` +
    (answer ? `\n## 你問的問題，使用者回答了\n${answer}\n` : '') +
    `送審之後停下來，不要自己往下執行。` +
    `\n\n## 這個回合只有兩種合法的結束方式\n` +
    `1. 呼叫 submit_task_spec（架構擬好了）\n` +
    `2. 呼叫 ask_user（需求模稜兩可，猜錯會浪費一整趟執行）\n` +
    `**用純文字問問題不算** —— 那段話不會有人看到，任務會被判定成沒交東西。要問就用 ask_user。`;
  markLive(task.id, 'drafting');
  try {
    await recordTurn(task.id, 'drafting', owner, () =>
      dispatch({ sessionKey: `task:${task.id}`, text, roleId: task.roleId, owner }),
    );
    await failIfStuck(task.id, 'draft', owner, '擬稿');
  } catch (err) {
    await act(task.id, 'fail', { error: err instanceof Error ? err.message : String(err) }, owner, 'web');
  } finally {
    markDone(task.id);
  }
}

export function createWebChannel(registry: ToolRegistry): Channel {
  let messageHandler: MessageHandler;
  // Owner per socket, not a bare Set: the fan-out below has to decide who each event
  // is for, and the only moment a socket's identity is ever established is its
  // handshake. Holding it here is what turns the broadcast into a delivery.
  const clients = new Map<WebSocket, Owner>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    // messageHandler is assigned in start(); pass it lazily (null until then) so
    // /api/dispatch can reach it without hoisting the whole route into this closure.
    handleApi(req, res, url, registry, messageHandler ?? null).then((handled) => {
      if (!handled) void serveStatic(req, res, url);
    });
  });

  // The socket is the other half of the gate, and locking only the REST side would be
  // theatre: a `send` frame starts a real, billable turn with exactly the privileges
  // /api/dispatch has. Browsers cannot set headers on a WebSocket handshake, so the
  // access token rides in the query string — rejected here, before the upgrade
  // completes, rather than by closing a socket that already exists.
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info, cb) => {
      if (!isAuthEnabled()) return cb(true);
      void authenticateUpgrade(info.req).then((user) => {
        if (user) {
          // Keep who this is. The handshake is the only place the socket's identity
          // is ever checked, so discarding it here means every `send` frame after it
          // runs as the solo owner — and a task opened by a signed-in user then
          // reads back as missing, because it lives under a different directory.
          (info.req as http.IncomingMessage & { authUser?: AuthUser }).authUser = user;
          return cb(true);
        }
        noteRejectedUpgrade(info.req);
        cb(false, 401, 'Unauthorized');
      });
    },
  });
  // In `{ server }` mode the WSS re-emits the http server's listen errors; without
  // a handler an EADDRINUSE during port-scanning would crash as an unhandled
  // 'error'. Swallow it here — listenWithRetry drives the actual retry/reject.
  wss.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EADDRINUSE') console.error('[web] websocket server error:', err);
  });

  /**
   * Fan every agent event out to that owner's browsers — and to nobody else's.
   *
   * This loop used to send every event to every socket. Not a subtle leak: with two
   * people signed in, the second one's `llm:delta` streamed into your tab token by
   * token, and no key had to be guessed for it to happen. It stayed that way for a
   * plain reason — there was nothing on an event to filter *by*, which is why
   * `BaseEvent.ownerSub` had to be added first and made required.
   *
   * Compared by `sub` rather than by object identity: the socket's `Owner` is built
   * once at the handshake and the event's is built per turn, so they are never the
   * same object.
   */
  bus.onEvent((event) => {
    const data = JSON.stringify(event);
    for (const [ws, owner] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (event.ownerSub !== owner.sub) continue;
      ws.send(data);
    }
  });

  wss.on('connection', (ws, req: http.IncomingMessage & { authUser?: AuthUser }) => {
    // Resolved once per socket rather than per frame: the token was verified at the
    // handshake and cannot change without a reconnect.
    const socketOwner = resolveOwner(req.authUser);
    clients.set(ws, socketOwner);
    ws.on('close', () => clients.delete(ws));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          sessionKey?: string;
          text?: string;
          roleId?: string;
          actionMode?: 'act' | 'advise';
        };
        if (msg.type === 'send' && msg.sessionKey && msg.text && messageHandler) {
          // Catch so a failing turn can't become an unhandled rejection (which
          // would crash the whole process and drop every WebSocket).
          void messageHandler({ sessionKey: msg.sessionKey, text: msg.text, roleId: msg.roleId, actionMode: msg.actionMode, owner: socketOwner }).catch((err) => {
            console.error('[web] handler error:', err);
          });
        } else if (msg.type === 'abort' && msg.sessionKey) {
          // Cancellation is cooperative — the running loop stops at its next safe point,
          // so this returns immediately and the turn ends a moment later with an
          // "aborted" reply. Covers that session's delegates too.
          requestAbort(msg.sessionKey, socketOwner);
          console.log(`[web] abort requested for session=${msg.sessionKey}`);
        }
      } catch {
        /* ignore malformed frames */
      }
    });
  });

  return {
    name: 'web',

    async start(onMessage: MessageHandler) {
      messageHandler = onMessage;
      // Fail loudly on a half-configured gate, and say out loud when there isn't one.
      assertAuthConfig();
      console.log(describeAuthState());
      // Who holds shell / the coding harness / PROJECTS_ROOT is now a separate answer
      // from who may sign in, so it needs its own line — an operator roster that
      // resolved to nobody looks identical at boot to one that resolved to you.
      console.log(describeOperators());
      // On a PaaS (PORT injected) bind exactly; locally scan upward if busy.
      const port = await listenWithRetry(server, config.webPort, config.portFromPaaS ? 0 : 10);
      console.log(`[web] UI server on http://localhost:${port} (ws: /ws)`);
      if (!IS_BUILT) {
        console.log(`[web] dev: :${port} serves the API only — open the UI at http://localhost:3000`);
      }
    },

    // No-op: the browser renders replies from the `turn:end` event on the bus,
    // which already carries finalText for every channel.
    async sendReply() {},
  };
}
