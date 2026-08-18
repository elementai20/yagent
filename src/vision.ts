import { complete } from './llm.js';
import { config } from './config.js';
import { recordUsage, loadBilling, resolveLlmCost } from './usage/index.js';

/**
 * Image → text, once, at the door.
 *
 * Same move `voice.ts` makes for audio: convert the non-text input to text *before*
 * it enters the agent loop, so nothing downstream has to change. The alternative —
 * threading multimodal content parts through `IncomingMessage`, `RunTurnOptions`,
 * session storage, compaction's renderer and the web store — is a much larger change
 * and only buys one thing: the ability to ask follow-up questions about the same
 * image. Until that's wanted, this keeps the whole pipeline string-shaped.
 *
 * Unlike `voice.ts` this reuses the normal chat client, because a vision model is
 * just another chat model on the same endpoint — there is no separate route to hit.
 */

/** Longest edge we accept. The web client downscales before upload; this is the backstop. */
const MAX_BYTES = 8 * 1024 * 1024;

const SYSTEM_PROMPT = `你在把一張圖片轉成文字，讓一個看不到圖的 agent 能據此工作。

先用一句話說這是什麼（截圖／照片／圖表／手寫…）。然後：
- 有文字就**逐字抄出來**，保留原本的階層與順序；錯誤訊息、路徑、指令、數字一個字都不能改
- 是 UI 截圖就描述版面結構與可互動元素的位置關係
- 是圖表就把座標軸、單位與看得出來的數值講清楚
- 是照片就描述主體與可辨識的細節

只描述看得到的東西。不要猜測意圖，不要給建議，不要說「這張圖看起來像是要…」。
用繁體中文。`;

export function isVisionConfigured(): boolean {
  return Boolean(config.visionModel);
}

/**
 * Describe/OCR an image and return the text. Metered like any other LLM call — this
 * is a real call on a real key, and leaving it out of the ledger would quietly
 * under-report every message that carries a screenshot.
 */
export async function describeImage(opts: {
  image: Buffer;
  mime: string;
  /** What the user actually wants from the image, if they said. Sharpens the transcription. */
  hint?: string;
  sessionKey: string;
  channelName: string;
}): Promise<string> {
  if (opts.image.length > MAX_BYTES) {
    throw new Error(`image too large (${Math.round(opts.image.length / 1024)}KB, cap ${MAX_BYTES / 1024 / 1024}MB)`);
  }
  const model = config.visionModel;
  const dataUrl = `data:${opts.mime || 'image/png'};base64,${opts.image.toString('base64')}`;

  const res = await complete(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: opts.hint ? `使用者想知道的是：${opts.hint}` : '請轉述這張圖。' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    [],
    model,
  );

  if (res.usage) {
    const provider = config.openaiBaseUrl.includes('openrouter') ? 'openrouter' : 'openai';
    const { pricing } = await loadBilling();
    await recordUsage(
      {
        ts: Date.now(),
        sessionKey: opts.sessionKey,
        source: 'llm',
        provider,
        keyId: provider,
        model,
        inputTokens: res.usage.prompt_tokens,
        outputTokens: res.usage.completion_tokens,
        cachedInputTokens: res.usage.prompt_tokens_details?.cached_tokens,
        upstream: (res as unknown as { provider?: string }).provider,
        costUSD: resolveLlmCost(pricing, model, res.usage),
      },
      { channel: opts.channelName },
    );
  }

  return res.choices[0]?.message?.content?.trim() ?? '(圖片無法轉述)';
}
