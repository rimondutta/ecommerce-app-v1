import type { AIProvider, GenerateOptions } from './types';

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

const DEFAULT_FREE_MODEL = 'openrouter/free';

const DEPRECATED_SLUGS = new Set([
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemini-2.0-flash-exp:free',
  'deepseek/deepseek-chat:free',
  'openrouter/auto:free',
  'google/gemini-flash-1.5',
  'baidu/ernie-5.5-flash-preview:free',
  'nvidia/nemotron-3.5-lightning:free',
]);

/** Extracts a valid JSON object snippet containing "reply" from raw text/reasoning. */
function extractJsonFromText(text: string): string {
  if (!text) return '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(i, j + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && 'reply' in parsed) {
              return candidate;
            }
          } catch {
            // Try next opening brace
          }
          break;
        }
      }
    }
  }
  return '';
}

export class OpenRouterProvider implements AIProvider {
  private apiKey: string;
  private model: string;

  constructor(apiKey: string, model: string = DEFAULT_FREE_MODEL) {
    this.apiKey = apiKey;
    const clean = (model || '').trim();

    // Always use OpenRouter's free router slug for free-tier / deprecated models
    if (!clean || clean.endsWith(':free') || DEPRECATED_SLUGS.has(clean)) {
      this.model = DEFAULT_FREE_MODEL;
    } else {
      this.model = clean;
    }
  }

  private async callModel(
    targetModel: string,
    messages: Array<{ role: string; content: string }>,
    options: GenerateOptions,
    attemptTimeoutMs: number
  ): Promise<string> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), attemptTimeoutMs);

    try {
      const isFreeTier = targetModel === 'openrouter/free' || targetModel.endsWith(':free');
      const isPaidJsonCapable =
        Boolean(options.jsonMode) &&
        !targetModel.endsWith(':free') &&
        targetModel !== 'openrouter/auto' &&
        targetModel !== 'openrouter/free';

      // Give reasoning models behind openrouter/free enough token headroom so they emit content instead of truncating at finish_reason="length"
      const defaultMaxTokens = isFreeTier ? 2000 : 1200;
      const effectiveMaxTokens = options.maxTokens ?? defaultMaxTokens;

      const buildPayload = (includeReasoningParam: boolean): Record<string, unknown> => ({
        model: targetModel,
        messages,
        temperature: options.temperature ?? 0.3,
        max_tokens: effectiveMaxTokens,
        ...(isFreeTier && includeReasoningParam
          ? { reasoning: { effort: 'minimal', exclude: true } }
          : {}),
        ...(isPaidJsonCapable ? { response_format: { type: 'json_object' } } : {}),
      });

      const doFetch = (includeReasoningEffort: boolean) =>
        fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'HTTP-Referer': 'https://toyhourse.shop',
            'X-Title': 'Toy Hourse AI Assistant',
          },
          body: JSON.stringify(buildPayload(includeReasoningEffort)),
          signal: controller.signal,
        });

      let response = await doFetch(true);

      // Some endpoints reject the optional reasoning parameter with 400 — retry once without it
      if (response.status === 400 && isFreeTier) {
        const errBody = await response.text().catch(() => '');
        if (/reasoning/i.test(errBody)) {
          response = await doFetch(false);
        } else {
          throw new Error(`OpenRouter API error (400): ${errBody.slice(0, 300)}`);
        }
      }

      // Retry once briefly on 429 only for non-free (single-model) configs; free configs rotate fast instead
      if (response.status === 429 && !isFreeTier) {
        console.warn(`[OpenRouter] "${targetModel}" returned 429 (rate-limited). Retrying after 1s...`);
        await sleep(1000);
        response = await doFetch(false);
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(`OpenRouter API error (${response.status}): ${errorText.slice(0, 300)}`);
      }

      const data = await response.json();

      if (data.error) {
        const errMsg =
          typeof data.error === 'object' && data.error.message
            ? data.error.message
            : JSON.stringify(data.error);
        throw new Error(`OpenRouter error: ${errMsg.slice(0, 200)}`);
      }

      if (!data.choices || !Array.isArray(data.choices) || data.choices.length === 0) {
        throw new Error(
          `OpenRouter returned no choices: ${JSON.stringify(data).slice(0, 250)}`
        );
      }

      const choice = data.choices[0];
      const message = choice?.message;

      // Prefer user-facing content; never leak internal reasoning text directly to customers
      let content: string =
        (typeof message?.content === 'string' && message.content.trim() ? message.content : '') ||
        (typeof choice?.text === 'string' && choice.text.trim() ? choice.text : '');

      if (!content && options.jsonMode) {
        const reasoningText = message?.reasoning || message?.reasoning_content || '';
        if (typeof reasoningText === 'string' && reasoningText.includes('"reply"')) {
          content = extractJsonFromText(reasoningText);
        }
      }

      if (typeof content === 'string' && content.includes('</think>')) {
        const parts = content.split('</think>');
        const after = parts[parts.length - 1].trim();
        if (after) {
          content = after;
        }
      }

      if (!content || !String(content).trim() || /^\{?\s*and ending with\s*\}?$/i.test(String(content).trim())) {
        const snippet = JSON.stringify(choice || data).slice(0, 250);
        throw new Error(`OpenRouter returned an empty/invalid response. Choice: ${snippet}`);
      }

      return String(content).trim();
    } catch (err: unknown) {
      if ((err as Error)?.name === 'AbortError') {
        throw new Error(`OpenRouter request timed out (${Math.round(attemptTimeoutMs / 1000)}s)`);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async generate(options: GenerateOptions): Promise<string> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key is not configured');
    }

    const totalBudgetMs = options.timeoutMs ?? 20000;
    const deadline = Date.now() + totalBudgetMs;

    const messages: Array<{ role: string; content: string }> = [];
    if (options.system) {
      let sysContent = options.system;
      if (options.jsonMode) {
        sysContent +=
          '\n\nCRITICAL: Respond with ONLY a single valid raw JSON object. Do not output markdown code blocks or any text outside the JSON object.';
      }
      messages.push({ role: 'system', content: sysContent });
    }
    for (const msg of options.messages) {
      messages.push({ role: msg.role, content: msg.content });
    }

    const maxAttempts = this.model === 'openrouter/free' ? 2 : 1;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 3000) break;

      // Give Attempt 1 the full budget so slow free nodes aren't aborted early; only retry on fast non-timeout errors (empty/429/5xx)
      try {
        return await this.callModel(this.model, messages, options, remaining);
      } catch (err: unknown) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const msg = lastError.message;
        const isTimeout = /timed out/i.test(msg);
        if (isTimeout || /\(401\)|\(403\)/.test(msg) || attempt === maxAttempts) {
          throw lastError;
        }
        if (deadline - Date.now() < 4000) {
          throw lastError;
        }
        console.warn(`[OpenRouter] Attempt ${attempt} on "${this.model}" failed (${msg.slice(0, 120)}); retrying router...`);
      }
    }

    throw lastError || new Error('OpenRouter request failed');
  }
}
