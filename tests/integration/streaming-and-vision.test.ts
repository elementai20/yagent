import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLlm } from '../fakes/index.js';
import { captureEvents, clearWorkspace, loadStack, readLedger } from '../helpers/stack.js';
import { SOLO_OWNER } from '../../src/owner.js';

/**
 * Two paths that both go through `complete()` and are easy to break silently.
 *
 * Streaming: the UI renders text as it arrives from `llm:delta`. The reassembled
 * result must be identical to the non-streaming one — history, metering and the
 * meter all read the same fields either way.
 *
 * Vision: the one place a multimodal content array is sent. `describeImage` converts
 * at the door so nothing downstream ever sees anything but a string — which is
 * exactly the property the pi swap must not quietly break (DESIGN §10).
 */

describe('streaming', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });
  afterEach(async () => {
    await clearWorkspace();
  });

  it('emits llm:delta while streaming and ends with the same text', async () => {
    const { runTurn, bus, ToolRegistry } = await loadStack({ ENABLE_STREAMING: 'true' });
    const cap = captureEvents(bus);
    fakeLlm().enqueue({ text: '這是一段會被切成好幾塊送出來的回答' });

    const out = await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'st-1', text: 'go' });

    const deltas = cap.ofType('llm:delta');
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((d) => d.delta).join('')).toBe('這是一段會被切成好幾塊送出來的回答');
    expect(out).toBe('這是一段會被切成好幾塊送出來的回答');
    cap.stop();
  });

  it('streams tool calls and runs them exactly like the non-streaming path', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_STREAMING: 'true' });
    const registry = new ToolRegistry();
    const seen: unknown[] = [];
    registry.register({
      name: 'read_file',
      description: 'stub',
      parameters: { type: 'object', properties: {} },
      async run(args) {
        seen.push(args);
        return 'contents';
      },
    });

    fakeLlm().enqueue(
      { kind: 'toolCalls', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: '深/路徑/a.md' } }] },
      { text: 'done' },
    );

    const out = await runTurn(registry, { owner: SOLO_OWNER, sessionKey: 'st-2', text: 'go' });

    expect(out).toBe('done');
    expect(seen).toEqual([{ path: '深/路徑/a.md' }]);
  });

  it('meters a streamed turn identically to a non-streamed one', async () => {
    const { runTurn, ToolRegistry } = await loadStack({ ENABLE_STREAMING: 'true' });
    fakeLlm().enqueue({
      text: 'x',
      usage: { prompt_tokens: 250, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 128 } },
      upstream: 'DeepInfra',
    });

    await runTurn(new ToolRegistry(), { owner: SOLO_OWNER, sessionKey: 'st-3', text: 'go' });

    const [entry] = await readLedger();
    expect(entry).toMatchObject({ inputTokens: 250, outputTokens: 40, cachedInputTokens: 128, upstream: 'DeepInfra' });
  });
});

describe('vision — image in, string out', () => {
  beforeEach(async () => {
    fakeLlm().reset();
    await clearWorkspace();
  });

  it('is disabled until a vision model is configured', async () => {
    await loadStack({ VISION_MODEL: '' });
    const { isVisionConfigured } = await import('../../src/vision.js');
    expect(isVisionConfigured()).toBe(false);
  });

  it('sends the image as a data URL alongside the hint and returns text', async () => {
    await loadStack({ VISION_MODEL: 'test/model-vision' });
    const { describeImage } = await import('../../src/vision.js');
    fakeLlm().enqueue({ text: '截圖：終端機顯示 build 失敗' });

    const text = await describeImage({
      image: Buffer.from('fake-png-bytes'),
      mime: 'image/png',
      hint: '為什麼失敗',
      sessionKey: 'vis-1',
      channelName: 'web', ownerSub: 'solo' });

    expect(text).toBe('截圖：終端機顯示 build 失敗');

    const body = fakeLlm().lastRequest()!.body;
    expect(body.model).toBe('test/model-vision');
    const userMsg = body.messages.find((m: any) => m.role === 'user');
    const parts = userMsg.content;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts.find((p: any) => p.type === 'text').text).toContain('為什麼失敗');
    expect(parts.find((p: any) => p.type === 'image_url').image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it('meters the vision call', async () => {
    await loadStack({ VISION_MODEL: 'test/model-vision' });
    const { describeImage } = await import('../../src/vision.js');
    fakeLlm().enqueue({ text: 'ok', usage: { prompt_tokens: 719, completion_tokens: 80 }, upstream: 'DeepInfra' });

    await describeImage({
      image: Buffer.from('x'),
      mime: 'image/png',
      sessionKey: 'vis-2',
      channelName: 'web', ownerSub: 'solo' });

    const [entry] = await readLedger();
    expect(entry).toMatchObject({ model: 'test/model-vision', inputTokens: 719, upstream: 'DeepInfra' });
  });

  it('refuses an oversized image before spending anything', async () => {
    await loadStack({ VISION_MODEL: 'test/model-vision' });
    const { describeImage } = await import('../../src/vision.js');

    await expect(
      describeImage({
        image: Buffer.alloc(9 * 1024 * 1024),
        mime: 'image/png',
        sessionKey: 'vis-3',
        channelName: 'web', ownerSub: 'solo' }),
    ).rejects.toThrow(/too large/i);
    expect(fakeLlm().requests).toHaveLength(0);
  });
});
