import http from 'http';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from '../config.js';
import { bus } from '../events.js';
import { readContextState } from '../context/window.js';
import { browseFiles, type FileRoot } from '../files/browse.js';
import { loadSession } from '../session.js';
import { requestAbort, listAborting } from '../abort.js';
import { readMemory } from '../memory/memory.js';
import { loadRoles, saveRole } from '../roles/loader.js';
import type { RolePatch } from '../roles/loader.js';
import { listCodingAgents } from '../coding-agent/index.js';
import { listThreadsSources } from '../threads/index.js';
import { loadBilling, readUsage, summarize, evaluateBudgets } from '../usage/index.js';
import { readThreadsLog, countToday } from '../monitor/threadsLog.js';
import { listRooms, loadRoom, createRoom, deleteRoom, addParticipant, removeParticipant } from '../rooms/store.js';
import { listReports, loadReport } from '../geo/store.js';
import { runGeoDiagnosis, GeoBudgetError } from '../geo/runner.js';
import { isVoiceConfigured, transcribe } from '../voice.js';
import { isVisionConfigured, describeImage } from '../vision.js';
import type { Channel, MessageHandler } from './types.js';
import type { ToolRegistry } from '../tools/types.js';
import { MAX_IMAGE_BYTES, readBody, sendJson, setCors } from './http.js';
import { handleAuthApi } from '../auth/routes.js';
import { assertAuthConfig, authenticate, authenticateUpgrade, describeAuthState, isAuthEnabled, isPublicApiPath } from '../auth/guard.js';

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

async function listSessionKeys(): Promise<string[]> {
  try {
    const files = await fs.readdir(path.join(config.workspaceDir, '.sessions'));
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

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
  if (isAuthEnabled() && !isPublicApiPath(pathname) && !(await authenticate(req))) {
    sendJson(res, 401, { error: 'unauthenticated' }, req);
    return true;
  }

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
    const { killedProcesses } = requestAbort(key);
    sendJson(res, 200, { ok: true, sessionKey: key, killedProcesses, aborting: listAborting() });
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
    void dispatch({ sessionKey, text, roleId: body.roleId, actionMode: body.actionMode }).catch(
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
    const entries = await readUsage();
    const { keys, budgets } = await loadBilling();
    sendJson(res, 200, {
      summary: summarize(entries),
      recent: entries.slice(-100).reverse(),
      keys,
      budgets: await evaluateBudgets(budgets),
    });
    return true;
  }

  // Room channels: list/create rooms, read one room (with transcript), delete a
  // room, edit participants.
  if (pathname === '/api/rooms' && req.method === 'GET') {
    sendJson(res, 200, { rooms: await listRooms() });
    return true;
  }
  if (pathname === '/api/rooms' && req.method === 'POST') {
    try {
      const body = (await readBody(req)).toString('utf8');
      const { name } = (body ? JSON.parse(body) : {}) as { name?: string };
      sendJson(res, 201, { room: await createRoom(name ?? '') });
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
        let room = add ? await addParticipant(roomId, add) : await loadRoom(roomId);
        if (remove) room = await removeParticipant(roomId, remove);
        // null here means the room is gone, not that the edit was a no-op.
        if (room) sendJson(res, 200, { room });
        else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    if (req.method === 'GET') {
      const room = await loadRoom(roomId);
      if (room) sendJson(res, 200, { room });
      else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      return true;
    }
    if (req.method === 'DELETE') {
      const ok = await deleteRoom(roomId);
      if (ok) sendJson(res, 200, { ok: true, roomId });
      else sendJson(res, 404, { error: `unknown room "${roomId}"` });
      return true;
    }
  }

  // Monitor: the threads_trend call log (files-as-truth in .monitor/threads.jsonl).
  if (pathname === '/api/monitor/threads') {
    sendJson(res, 200, { entries: await readThreadsLog(200), todayCount: await countToday() });
    return true;
  }

  // GEO diagnosis (a deliverable job, not a chat role).
  //   GET  /api/geo       → list past reports (newest first)
  //   POST /api/geo       → run a diagnosis { company?, aliases?, vertical?, market? } → the finished report
  //   GET  /api/geo/:id   → one report
  if (pathname === '/api/geo' && req.method === 'GET') {
    sendJson(res, 200, { reports: await listReports() });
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
      const report = await runGeoDiagnosis(opts);
      sendJson(res, 200, { report });
    } catch (err) {
      const status = err instanceof GeoBudgetError ? 402 : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  const geoMatch = pathname.match(/^\/api\/geo\/([^/]+)$/);
  if (geoMatch && req.method === 'GET') {
    const report = await loadReport(decodeURIComponent(geoMatch[1]));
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
    const entries = await browseFiles({
      root,
      q: url.searchParams.get('q') ?? '',
      limit: Number(url.searchParams.get('limit') ?? 40),
    });
    sendJson(res, 200, { entries });
    return true;
  }

  if (pathname === '/api/sessions') {
    sendJson(res, 200, { sessions: await listSessionKeys() });
    return true;
  }

  // /api/sessions/:key  and  /api/sessions/:key/memory  and  /api/sessions/:key/context
  const m = pathname.match(/^\/api\/sessions\/([^/]+)(\/memory|\/context)?$/);
  if (m) {
    const key = decodeURIComponent(m[1]);
    if (m[2] === '/memory') {
      sendJson(res, 200, { sessionKey: key, memory: await readMemory(key) });
    } else if (m[2] === '/context') {
      // The live number arrives over WS as context:update; this is the same reading
      // read back from disk, so a reload or a second tab isn't blank until the next turn.
      sendJson(res, 200, { sessionKey: key, context: await readContextState(key) });
    } else {
      sendJson(res, 200, { sessionKey: key, messages: await loadSession(key) });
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

export function createWebChannel(registry: ToolRegistry): Channel {
  let messageHandler: MessageHandler;
  const clients = new Set<WebSocket>();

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
        if (user) return cb(true);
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

  // Fan every agent event out to all connected browsers.
  bus.onEvent((event) => {
    const data = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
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
          void messageHandler({ sessionKey: msg.sessionKey, text: msg.text, roleId: msg.roleId, actionMode: msg.actionMode }).catch((err) => {
            console.error('[web] handler error:', err);
          });
        } else if (msg.type === 'abort' && msg.sessionKey) {
          // Cancellation is cooperative — the running loop stops at its next safe point,
          // so this returns immediately and the turn ends a moment later with an
          // "aborted" reply. Covers that session's delegates too.
          requestAbort(msg.sessionKey);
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
