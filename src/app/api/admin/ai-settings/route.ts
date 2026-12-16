import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import connectToDatabase from '@/lib/db';
import AiSettings, { IAiSettings } from '@/models/AiSettings';
import { encryptApiKey, decryptApiKey, maskApiKey, isMaskedKey } from '@/lib/ai/crypto';
import { cleanEnv } from '@/lib/env';
import { invalidateCache } from '@/lib/cache';

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user?.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectToDatabase();
    let settings = (await AiSettings.findOne({ key: 'global' }).lean()) as IAiSettings | null;

    if (!settings) {
      settings = (await AiSettings.create({ key: 'global' })) as IAiSettings;
    }

    // Decrypt keys so the authenticated admin can review and manage them
    const geminiDecrypted = decryptApiKey(settings.gemini?.apiKey);
    const openrouterDecrypted = decryptApiKey(settings.openrouter?.apiKey);
    const customDecrypted = decryptApiKey(settings.custom?.apiKey);

    const resolvedGeminiKey = geminiDecrypted || cleanEnv(process.env.GEMINI_API_KEY) || '';
    const resolvedOpenrouterKey = openrouterDecrypted || cleanEnv(process.env.OPENROUTER_API_KEY) || '';
    const resolvedCustomKey = customDecrypted || '';

    const safeSettings = {
      isChatbotEnabled: settings.isChatbotEnabled !== false,
      isOrderAgentEnabled: Boolean(settings.isOrderAgentEnabled),
      isSuggestionsEnabled: Boolean(settings.isSuggestionsEnabled),
      activeProvider: settings.activeProvider || 'gemini',
      fallbackProvider: settings.fallbackProvider || 'none',
      gemini: {
        apiKey: resolvedGeminiKey,
        isConfigured: Boolean(resolvedGeminiKey),
        model: settings.gemini?.model || 'gemini-3-flash-preview',
        hasEnvFallback: Boolean(cleanEnv(process.env.GEMINI_API_KEY)),
      },
      openrouter: {
        apiKey: resolvedOpenrouterKey,
        isConfigured: Boolean(resolvedOpenrouterKey),
        model: settings.openrouter?.model || 'openrouter/free',
        hasEnvFallback: Boolean(cleanEnv(process.env.OPENROUTER_API_KEY)),
      },
      custom: {
        apiKey: resolvedCustomKey,
        isConfigured: Boolean(resolvedCustomKey),
        model: settings.custom?.model || 'gpt-4o-mini',
        baseUrl: settings.custom?.baseUrl || '',
        headers: settings.custom?.headers || '',
        temperature: settings.custom?.temperature ?? 0.3,
        maxTokens: settings.custom?.maxTokens ?? 800,
      },
      storeName: settings.storeName || 'Toy Hourse',
      systemPromptExtra: settings.systemPromptExtra || '',
      globalTemperature: settings.globalTemperature ?? 0.15,
      strictLanguage: settings.strictLanguage !== false,
      orderAgent: {
        buttonText: settings.orderAgent?.buttonText || 'Order with AI',
        agentName: settings.orderAgent?.agentName || 'Toy Hourse AI Assistant',
        agentTone: settings.orderAgent?.agentTone || 'professional',
        promptExtra: settings.orderAgent?.promptExtra || '',
        deliveryNote:
          settings.orderAgent?.deliveryNote ||
          'Inside Dhaka ৳70, Outside Dhaka ৳130. Cash on Delivery (COD). 2-4 business days.',
        autoCreateOrder: settings.orderAgent?.autoCreateOrder !== false,
      },
      chatbot: {
        botName: settings.chatbot?.botName || 'Toy Hourse AI',
        welcomeMessage:
          settings.chatbot?.welcomeMessage ||
          'Hello! Welcome to Toy Hourse. Ask me anything to find the best toys for your child or for any store information.',
        placeholder: settings.chatbot?.placeholder || 'Search toys or type a question...',
        quickPrompts:
          Array.isArray(settings.chatbot?.quickPrompts) && settings.chatbot.quickPrompts.length > 0
            ? settings.chatbot.quickPrompts
            : [
                'Popular Toys',
                'Toys for 1-3 Years',
                'Delivery Charges & Time',
                'Cash on Delivery Info',
              ],
        supportPhone: settings.chatbot?.supportPhone || '',
        deliveryInsideDhaka: settings.chatbot?.deliveryInsideDhaka ?? 70,
        deliveryOutsideDhaka: settings.chatbot?.deliveryOutsideDhaka ?? 130,
        deliveryTime:
          settings.chatbot?.deliveryTime || 'Inside Dhaka 24-48 hours, Outside Dhaka 2-3 days',
        returnPolicy: settings.chatbot?.returnPolicy || '7-day easy return and replacement policy',
        primaryColor: settings.chatbot?.primaryColor || '#7C3AED',
        position: settings.chatbot?.position || 'bottom-right',
        badgeText: settings.chatbot?.badgeText || 'Live Support',
      },
    };

    return NextResponse.json({ settings: safeSettings });
  } catch (error: unknown) {
    console.error('[GET /api/admin/ai-settings] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to fetch AI settings' },
      { status: 500 }
    );
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session || !['admin', 'manager'].includes(session.user?.role)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    await connectToDatabase();

    const existingSettings = (await AiSettings.findOne({ key: 'global' })) as IAiSettings | null;

    // Resolve Gemini Key: If unchanged or blank, preserve existing key; only update if new key provided; if clear explicitly requested, empty
    let geminiEncryptedKey = existingSettings?.gemini?.apiKey || '';
    if (typeof body.gemini?.apiKey === 'string') {
      const incoming = body.gemini.apiKey.trim();
      const existingDecrypted = decryptApiKey(existingSettings?.gemini?.apiKey) || cleanEnv(process.env.GEMINI_API_KEY);
      if (incoming.includes('@')) {
        return NextResponse.json(
          { error: 'Invalid Gemini API Key: The submitted value looks like a browser login credential or email.' },
          { status: 400 }
        );
      }
      if (body.gemini?.clearKey === true) {
        geminiEncryptedKey = '';
      } else if (incoming && incoming !== existingDecrypted && !isMaskedKey(incoming)) {
        geminiEncryptedKey = encryptApiKey(incoming);
      }
    }

    // Resolve OpenRouter Key: If unchanged or blank, preserve existing key; only update if new key provided; if clear explicitly requested, empty
    let openrouterEncryptedKey = existingSettings?.openrouter?.apiKey || '';
    if (typeof body.openrouter?.apiKey === 'string') {
      const incoming = body.openrouter.apiKey.trim();
      const existingDecrypted = decryptApiKey(existingSettings?.openrouter?.apiKey) || cleanEnv(process.env.OPENROUTER_API_KEY);
      if (incoming.includes('@')) {
        return NextResponse.json(
          { error: 'Invalid OpenRouter API Key: The submitted value looks like a browser login credential or email.' },
          { status: 400 }
        );
      }
      if (body.openrouter?.clearKey === true) {
        openrouterEncryptedKey = '';
      } else if (incoming && incoming !== existingDecrypted && !isMaskedKey(incoming)) {
        openrouterEncryptedKey = encryptApiKey(incoming);
      }
    }

    // Resolve Custom Key: If unchanged or blank, preserve existing key; only update if new key provided; if clear explicitly requested, empty
    let customEncryptedKey = existingSettings?.custom?.apiKey || '';
    if (typeof body.custom?.apiKey === 'string') {
      const incoming = body.custom.apiKey.trim();
      const existingDecrypted = decryptApiKey(existingSettings?.custom?.apiKey);
      if (incoming.includes('@')) {
        return NextResponse.json(
          { error: 'Invalid Custom API Key: The submitted value looks like a browser login credential or email.' },
          { status: 400 }
        );
      }
      if (body.custom?.clearKey === true) {
        customEncryptedKey = '';
      } else if (incoming && incoming !== existingDecrypted && !isMaskedKey(incoming)) {
        customEncryptedKey = encryptApiKey(incoming);
      }
    }

    const updateDoc = {
      isChatbotEnabled: body.isChatbotEnabled !== false,
      isOrderAgentEnabled: Boolean(body.isOrderAgentEnabled),
      isSuggestionsEnabled: Boolean(body.isSuggestionsEnabled),
      activeProvider: body.activeProvider || 'gemini',
      fallbackProvider: body.fallbackProvider || 'none',
      gemini: {
        apiKey: geminiEncryptedKey,
        model: body.gemini?.model || 'gemini-3-flash-preview',
      },
      openrouter: {
        apiKey: openrouterEncryptedKey,
        model:
          !body.openrouter?.model || String(body.openrouter.model).trim().endsWith(':free')
            ? 'openrouter/free'
            : String(body.openrouter.model).trim(),
      },
      custom: {
        apiKey: customEncryptedKey,
        model: body.custom?.model || 'gpt-4o-mini',
        baseUrl: body.custom?.baseUrl || '',
        headers: body.custom?.headers || '',
        temperature: Number(body.custom?.temperature ?? 0.3),
        maxTokens: Number(body.custom?.maxTokens ?? 800),
      },
      storeName: body.storeName?.trim() || 'Toy Hourse',
      systemPromptExtra: body.systemPromptExtra?.trim() || '',
      globalTemperature: Number(body.globalTemperature ?? 0.15),
      strictLanguage: body.strictLanguage !== false,
      orderAgent: {
        buttonText: body.orderAgent?.buttonText?.trim() || 'Order with AI',
        agentName: body.orderAgent?.agentName?.trim() || 'Toy Hourse AI Assistant',
        agentTone: ['professional', 'friendly', 'concise'].includes(body.orderAgent?.agentTone)
          ? body.orderAgent.agentTone
          : 'professional',
        promptExtra: body.orderAgent?.promptExtra?.trim() || '',
        deliveryNote:
          body.orderAgent?.deliveryNote?.trim() ||
          'Inside Dhaka ৳70, Outside Dhaka ৳130. Cash on Delivery (COD). 2-4 business days.',
        autoCreateOrder: body.orderAgent?.autoCreateOrder !== false,
      },
      chatbot: {
        botName: body.chatbot?.botName?.trim() || 'Toy Hourse AI',
        welcomeMessage: body.chatbot?.welcomeMessage?.trim() || '',
        placeholder: body.chatbot?.placeholder?.trim() || 'Search toys or type a question...',
        quickPrompts: Array.isArray(body.chatbot?.quickPrompts)
          ? body.chatbot.quickPrompts.map((q: string) => String(q).trim()).filter(Boolean)
          : [],
        supportPhone: body.chatbot?.supportPhone?.trim() || '',
        deliveryInsideDhaka: Number(body.chatbot?.deliveryInsideDhaka ?? 70),
        deliveryOutsideDhaka: Number(body.chatbot?.deliveryOutsideDhaka ?? 130),
        deliveryTime: body.chatbot?.deliveryTime?.trim() || '',
        returnPolicy: body.chatbot?.returnPolicy?.trim() || '',
        primaryColor: body.chatbot?.primaryColor?.trim() || '#7C3AED',
        position: body.chatbot?.position === 'bottom-left' ? 'bottom-left' : 'bottom-right',
        badgeText: body.chatbot?.badgeText?.trim() || 'Live Support',
      },
    };

    const saved = await AiSettings.findOneAndUpdate(
      { key: 'global' },
      { $set: updateDoc },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );

    await invalidateCache('ai:order-agent:available').catch(() => {});

    // Decrypt keys so the client immediately gets the sanitized, readable settings
    const savedGeminiDecrypted = decryptApiKey(saved?.gemini?.apiKey);
    const savedOpenrouterDecrypted = decryptApiKey(saved?.openrouter?.apiKey);
    const savedCustomDecrypted = decryptApiKey(saved?.custom?.apiKey);

    const safeSavedSettings = {
      isChatbotEnabled: saved.isChatbotEnabled !== false,
      isOrderAgentEnabled: Boolean(saved.isOrderAgentEnabled),
      isSuggestionsEnabled: Boolean(saved.isSuggestionsEnabled),
      activeProvider: saved.activeProvider || 'gemini',
      fallbackProvider: saved.fallbackProvider || 'none',
      gemini: {
        apiKey: savedGeminiDecrypted || cleanEnv(process.env.GEMINI_API_KEY) || '',
        isConfigured: Boolean(savedGeminiDecrypted || cleanEnv(process.env.GEMINI_API_KEY)),
        model: saved.gemini?.model || 'gemini-3-flash-preview',
        hasEnvFallback: Boolean(cleanEnv(process.env.GEMINI_API_KEY)),
      },
      openrouter: {
        apiKey: savedOpenrouterDecrypted || cleanEnv(process.env.OPENROUTER_API_KEY) || '',
        isConfigured: Boolean(savedOpenrouterDecrypted || cleanEnv(process.env.OPENROUTER_API_KEY)),
        model: saved.openrouter?.model || 'openrouter/free',
        hasEnvFallback: Boolean(cleanEnv(process.env.OPENROUTER_API_KEY)),
      },
      custom: {
        apiKey: savedCustomDecrypted || '',
        isConfigured: Boolean(savedCustomDecrypted),
        model: saved.custom?.model || 'gpt-4o-mini',
        baseUrl: saved.custom?.baseUrl || '',
        headers: saved.custom?.headers || '',
        temperature: saved.custom?.temperature ?? 0.3,
        maxTokens: saved.custom?.maxTokens ?? 800,
      },
      storeName: saved.storeName || 'Toy Hourse',
      systemPromptExtra: saved.systemPromptExtra || '',
      globalTemperature: saved.globalTemperature ?? 0.15,
      strictLanguage: saved.strictLanguage !== false,
      orderAgent: saved.orderAgent,
      chatbot: saved.chatbot,
    };

    return NextResponse.json({
      success: true,
      message: 'AI settings saved successfully!',
      settings: safeSavedSettings,
    });
  } catch (error: unknown) {
    console.error('[PUT /api/admin/ai-settings] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to save settings' },
      { status: 500 }
    );
  }
}

