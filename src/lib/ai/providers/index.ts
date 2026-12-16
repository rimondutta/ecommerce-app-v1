import connectToDatabase from '@/lib/db';
import AiSettings, { type IAiSettings } from '@/models/AiSettings';
import { decryptApiKey } from '@/lib/ai/crypto';
import { cleanEnv } from '@/lib/env';
import type { AIProvider, GenerateOptions } from './types';
import { GeminiProvider } from './gemini';
import { OpenRouterProvider } from './openrouter';
import { CustomProvider } from './custom';

export * from './types';
export * from './gemini';
export * from './openrouter';
export * from './custom';

export interface ProviderBundle {
  active: AIProvider | null;
  fallback: AIProvider | null;
  activeProviderName: string;
  fallbackProviderName: string;
  settings: IAiSettings | null;
}

/**
 * Resolves an AIProvider instance given provider name and settings
 */
export function buildProvider(
  providerType: 'gemini' | 'openrouter' | 'custom',
  settings: Partial<IAiSettings> | null
): AIProvider | null {
  if (providerType === 'gemini') {
    const dbKey = decryptApiKey(settings?.gemini?.apiKey);
    const apiKey = dbKey || cleanEnv(process.env.GEMINI_API_KEY);
    if (!apiKey) return null;
    return new GeminiProvider(apiKey, settings?.gemini?.model || 'gemini-3-flash-preview');
  }

  if (providerType === 'openrouter') {
    const dbKey = decryptApiKey(settings?.openrouter?.apiKey);
    const apiKey = dbKey || cleanEnv(process.env.OPENROUTER_API_KEY);
    if (!apiKey) return null;
    return new OpenRouterProvider(
      apiKey,
      settings?.openrouter?.model || cleanEnv(process.env.OPENROUTER_MODEL) || 'openrouter/free'
    );
  }

  if (providerType === 'custom') {
    const dbKey = decryptApiKey(settings?.custom?.apiKey);
    const baseUrl = settings?.custom?.baseUrl || '';
    if (!baseUrl) return null;
    return new CustomProvider({
      apiKey: dbKey || '',
      baseUrl,
      model: settings?.custom?.model || 'gpt-4o-mini',
      headers: settings?.custom?.headers,
      temperature: settings?.custom?.temperature,
      maxTokens: settings?.custom?.maxTokens,
    });
  }

  return null;
}

/**
 * Builds an OpenRouter fallback from env variables only (no DB key needed)
 */
function buildEnvOpenRouterFallback(): AIProvider | null {
  const apiKey = cleanEnv(process.env.OPENROUTER_API_KEY);
  if (!apiKey) return null;
  const model = cleanEnv(process.env.OPENROUTER_MODEL) || 'openrouter/free';
  return new OpenRouterProvider(apiKey, model);
}

/**
 * Loads DB settings and builds the active and fallback providers
 */
export async function getAIProviders(): Promise<ProviderBundle> {
  await connectToDatabase();
  const settings = (await AiSettings.findOne({ key: 'global' }).lean()) as IAiSettings | null;

  const activeProviderName = settings?.activeProvider || 'gemini';
  const fallbackProviderName = settings?.fallbackProvider || 'none';

  const active = buildProvider(activeProviderName, settings);

  let fallback: AIProvider | null =
    fallbackProviderName !== 'none' && fallbackProviderName !== activeProviderName
      ? buildProvider(fallbackProviderName as 'gemini' | 'openrouter' | 'custom', settings)
      : null;

  // Effective fallback provider name for logging
  let effectiveFallbackName: string = fallbackProviderName;

  // Auto-fallback: if no DB-configured fallback, cross-fallback between Gemini and OpenRouter
  if (!fallback && activeProviderName !== 'openrouter') {
    fallback = buildEnvOpenRouterFallback();
    if (fallback) {
      effectiveFallbackName = 'openrouter (auto-env)';
      console.info('[AI] Auto-fallback to OpenRouter (env key) enabled.');
    }
  }

  if (!fallback && activeProviderName === 'openrouter') {
    const dbKey = decryptApiKey(settings?.gemini?.apiKey);
    const geminiKey = dbKey || cleanEnv(process.env.GEMINI_API_KEY);
    if (geminiKey) {
      // Use gemini-3-flash-preview as the auto-fallback default
      const autoFallbackModel = settings?.gemini?.model || 'gemini-3-flash-preview';
      fallback = new GeminiProvider(geminiKey, autoFallbackModel);
      effectiveFallbackName = 'gemini (auto-fallback)';
      console.info('[AI] Auto-fallback to Gemini (env/DB key) enabled.');
    }
  }

  return {
    active,
    fallback,
    activeProviderName,
    fallbackProviderName: effectiveFallbackName,
    settings,
  };
}

export function getAICandidateSpecs(
  settings: Partial<IAiSettings> | null
): Array<{
  provider: 'gemini' | 'openrouter' | 'custom';
  apiKey: string;
  model: string;
  baseURL: string;
  headers?: Record<string, string>;
}> {
  const candidates: Array<{
    provider: 'gemini' | 'openrouter' | 'custom';
    apiKey: string;
    model: string;
    baseURL: string;
    headers?: Record<string, string>;
  }> = [];

  const seen = new Set<string>();
  const pushProvider = (type: 'gemini' | 'openrouter' | 'custom', modelOverride?: string) => {
    if (type === 'gemini') {
      const apiKey = decryptApiKey(settings?.gemini?.apiKey) || cleanEnv(process.env.GEMINI_API_KEY);
      if (!apiKey) return;
      const model = modelOverride || settings?.gemini?.model || 'gemini-3-flash-preview';
      const sig = `gemini:${model}:${apiKey.slice(-6)}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      candidates.push({
        provider: 'gemini',
        apiKey,
        model,
        baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      });
    } else if (type === 'openrouter') {
      const apiKey = decryptApiKey(settings?.openrouter?.apiKey) || cleanEnv(process.env.OPENROUTER_API_KEY);
      if (!apiKey) return;
      const rawModel = (
        modelOverride ||
        settings?.openrouter?.model ||
        cleanEnv(process.env.OPENROUTER_MODEL) ||
        'openrouter/free'
      ).trim();
      const model = rawModel.endsWith(':free') || rawModel === 'openrouter/free' ? 'openrouter/free' : rawModel;
      const sig = `openrouter:${model}:${apiKey.slice(-6)}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      candidates.push({
        provider: 'openrouter',
        apiKey,
        model,
        baseURL: 'https://openrouter.ai/api/v1',
        headers: {
          'HTTP-Referer': 'https://toyhourse.com',
          'X-Title': 'Toy Hourse AI Assistant',
        },
      });
    } else if (type === 'custom') {
      const baseUrl = (settings?.custom?.baseUrl || '').trim();
      if (!baseUrl) return;
      const apiKey = decryptApiKey(settings?.custom?.apiKey) || '';
      const model = modelOverride || settings?.custom?.model || 'gpt-4o-mini';
      let extraHeaders: Record<string, string> | undefined;
      if (settings?.custom?.headers) {
        try {
          extraHeaders = JSON.parse(settings.custom.headers);
        } catch {
          extraHeaders = undefined;
        }
      }
      const sig = `custom:${baseUrl}:${model}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      candidates.push({
        provider: 'custom',
        apiKey,
        model,
        baseURL: baseUrl,
        headers: extraHeaders,
      });
    }
  };

  const active = settings?.activeProvider || 'gemini';
  const fallback = settings?.fallbackProvider || 'none';

  pushProvider(active);
  if (fallback !== 'none' && fallback !== active) {
    pushProvider(fallback as 'gemini' | 'openrouter' | 'custom');
  }
  if (active !== 'openrouter') pushProvider('openrouter');
  if (active !== 'gemini') pushProvider('gemini');

  return candidates;
}

/**
 * Checks if AI Order Agent is globally enabled and has a valid key configured.
 * Only positive availability or disabled state from a healthy DB read is cached briefly;
 * transient lookup errors fail false without sticking in Redis for 60s.
 */
export async function isOrderAgentAvailable(): Promise<boolean> {
  try {
    const { withCache } = await import('@/lib/cache');
    const cached = await withCache('ai:order-agent:available', 30, async () => {
      const { active, fallback, settings } = await getAIProviders();
      if (!settings?.isOrderAgentEnabled) return false;
      return active !== null || fallback !== null;
    });
    return cached;
  } catch {
    return false;
  }
}

/**
 * Checks if AI Suggestions are globally enabled and have a valid key configured
 */
export async function isSuggestionsAvailable(): Promise<boolean> {
  try {
    const { active, fallback, settings } = await getAIProviders();
    if (!settings?.isSuggestionsEnabled) return false;
    return active !== null || fallback !== null;
  } catch {
    return false;
  }
}

/**
 * Generates text using the active provider, seamlessly trying the fallback provider if errors occur.
 * Gemini 503/429 (overloaded) errors also trigger the fallback instead of surfacing to the user.
 */
export async function generateAI(options: GenerateOptions): Promise<string> {
  const { active, fallback, activeProviderName, fallbackProviderName, settings } = await getAIProviders();

  if (!active && !fallback) {
    throw new Error('দুঃখিত, AI সার্ভিস বর্তমানে সক্রিয় নেই। অনুগ্রহ করে পরে চেষ্টা করুন।');
  }

  const effectiveTemperature =
    options.temperature !== undefined ? options.temperature : (settings?.globalTemperature ?? 0.15);

  const effectiveOptions: GenerateOptions = {
    ...options,
    temperature: effectiveTemperature,
  };

  if (active) {
    try {
      return await active.generate(effectiveOptions);
    } catch (activeError) {
      const errMsg = activeError instanceof Error ? activeError.message : String(activeError);
      console.warn(`[AI] Active provider (${activeProviderName}) failed: ${errMsg}`);
      if (!fallback) {
        throw new Error('দুঃখিত, একটু সমস্যা হয়েছে। আবার চেষ্টা করুন।');
      }
      // Fall through to fallback below
    }
  }

  if (fallback) {
    try {
      console.info(`[AI] Attempting fallback provider (${fallbackProviderName})...`);
      return await fallback.generate(effectiveOptions);
    } catch (fallbackError) {
      const errMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      console.warn(`[AI] Fallback provider (${fallbackProviderName}) failed: ${errMsg}`);
      throw new Error('দুঃখিত, একটু সমস্যা হয়েছে। আবার চেষ্টা করুন।');
    }
  }

  throw new Error('দুঃখিত, একটু সমস্যা হয়েছে। আবার চেষ্টা করুন।');
}
