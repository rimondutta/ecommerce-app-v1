import {
  streamText,
  tool,
  zodSchema,
  convertToModelMessages,
  stepCountIs,
  createUIMessageStream,
  createUIMessageStreamResponse,
} from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import Settings from '@/models/Settings';
import AiSettings, { IAiSettings } from '@/models/AiSettings';
import { getAICandidateSpecs } from '@/lib/ai/providers';
import { checkRateLimit, createRateLimitResponse, getClientIp } from '@/lib/ratelimit';
import { NextResponse } from 'next/server';

export const maxDuration = 60;

interface ProductVariant {
  inventory?: number;
  stock?: number;
  price: number;
}

interface ProductDoc {
  title: string;
  slug: string;
  price: number;
  compareAtPrice?: number;
  inventory: number;
  hasVariations: boolean;
  variants?: ProductVariant[];
  badge?: string;
}

async function queryCatalogProducts(rawQuery: string, limit = 5) {
  const sanitizedQuery = (rawQuery || '').trim().slice(0, 80);
  if (!sanitizedQuery) return [];

  const escapedQuery = sanitizedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let products: ProductDoc[] = [];

  try {
    products = (await Product.find({
      $text: { $search: sanitizedQuery },
      isPublished: true,
    })
      .select('title slug price compareAtPrice inventory hasVariations variants badge')
      .limit(limit)
      .lean()) as ProductDoc[];
  } catch {
    products = [];
  }

  if (!products.length) {
    products = (await Product.find({
      $or: [
        { title: { $regex: escapedQuery, $options: 'i' } },
        { tags: { $regex: escapedQuery, $options: 'i' } },
      ],
      isPublished: true,
    })
      .select('title slug price compareAtPrice inventory hasVariations variants badge')
      .limit(limit)
      .lean()) as ProductDoc[];
  }

  return products.map((p) => {
    let stock = p.inventory ?? 0;
    let price = p.price;
    if (p.hasVariations && p.variants && p.variants.length > 0) {
      stock = p.variants.reduce(
        (total, v) => total + (v.stock ?? v.inventory ?? 0),
        0
      );
      price = p.variants[0].price;
    }
    return {
      name: p.title,
      price,
      originalPrice: p.compareAtPrice,
      stock,
      inStock: stock > 0,
      link: `/products/${p.slug}`,
      badge: p.badge,
    };
  });
}

async function getPopularCatalogSnapshot(limit = 5) {
  const products = (await Product.find({ isPublished: true })
    .select('title slug price compareAtPrice inventory hasVariations variants badge')
    .sort({ soldCount: -1, createdAt: -1 })
    .limit(limit)
    .lean()) as ProductDoc[];

  return products.map((p) => {
    let stock = p.inventory ?? 0;
    let price = p.price;
    if (p.hasVariations && p.variants && p.variants.length > 0) {
      stock = p.variants.reduce(
        (total, v) => total + (v.stock ?? v.inventory ?? 0),
        0
      );
      price = p.variants[0].price;
    }
    return {
      name: p.title,
      price,
      originalPrice: p.compareAtPrice,
      stock,
      inStock: stock > 0,
      link: `/products/${p.slug}`,
      badge: p.badge,
    };
  });
}

function extractLastUserText(messages: Array<{ role?: string; content?: string; parts?: Array<{ type?: string; text?: string }> }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (Array.isArray(m.parts)) {
      const joined = m.parts
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join(' ')
        .trim();
      if (joined) return joined;
    }
    if (typeof m.content === 'string' && m.content.trim()) {
      return m.content.trim();
    }
  }
  return '';
}

/**
 * Public endpoint to check if the website chatbot is currently enabled
 */
export async function GET() {
  try {
    await connectToDatabase();
    const [settings, storeSettings] = await Promise.all([
      AiSettings.findOne({ key: 'global' }).lean() as Promise<IAiSettings | null>,
      Settings.findOne({ key: 'global' }).select('shipping').lean() as Promise<{
        shipping?: { insideDhakaRate?: number; outsideDhakaRate?: number };
      } | null>,
    ]);

    const insideRate =
      settings?.chatbot?.deliveryInsideDhaka ?? storeSettings?.shipping?.insideDhakaRate ?? 70;
    const outsideRate =
      settings?.chatbot?.deliveryOutsideDhaka ?? storeSettings?.shipping?.outsideDhakaRate ?? 150;

    return NextResponse.json({
      enabled: settings?.isChatbotEnabled !== false,
      storeName: settings?.storeName || 'Toy Hourse',
      chatbot: {
        botName: settings?.chatbot?.botName || 'Toy Hourse AI',
        welcomeMessage:
          settings?.chatbot?.welcomeMessage ||
          'হ্যালো! Toy Hourse এ আপনাকে স্বাগতম। আপনার বাচ্চার জন্য সেরা খেলনা খুঁজতে বা যেকোনো তথ্যের জন্য আমাকে জিজ্ঞেস করতে পারেন।',
        placeholder: settings?.chatbot?.placeholder || 'খেলনা খুঁজুন বা প্রশ্ন লিখুন...',
        quickPrompts:
          Array.isArray(settings?.chatbot?.quickPrompts) && settings.chatbot.quickPrompts.length > 0
            ? settings.chatbot.quickPrompts
            : [
                'জনপ্রিয় খেলনা সমূহ',
                '১-৩ বছর বয়সীদের খেলনা',
                'ডেলিভারি চার্জ ও সময়সীমা',
                'ক্যাশ অন ডেলিভারি তথ্য',
              ],
        supportPhone: settings?.chatbot?.supportPhone || '',
        deliveryInsideDhaka: insideRate,
        deliveryOutsideDhaka: outsideRate,
        deliveryTime:
          settings?.chatbot?.deliveryTime || '২৪-৪৮ ঘণ্টা (ভেতরে), ২-৩ দিন (বাইরে)',
        returnPolicy: settings?.chatbot?.returnPolicy || '৭ দিনের সহজ রিটার্ন ও রিপ্লেসমেন্ট পলিসি',
        primaryColor: settings?.chatbot?.primaryColor || '#7C3AED',
        position: settings?.chatbot?.position || 'bottom-right',
        badgeText: settings?.chatbot?.badgeText || 'Live Support',
      },
    });
  } catch {
    return NextResponse.json({
      enabled: true,
      storeName: 'Toy Hourse',
      chatbot: {
        botName: 'Toy Hourse AI',
        welcomeMessage:
          'হ্যালো! Toy Hourse এ আপনাকে স্বাগতম। আপনার বাচ্চার জন্য সেরা খেলনা খুঁজতে বা যেকোনো তথ্যের জন্য আমাকে জিজ্ঞেস করতে পারেন।',
        placeholder: 'খেলনা খুঁজুন বা প্রশ্ন লিখুন...',
        quickPrompts: [
          'জনপ্রিয় খেলনা সমূহ',
          '১-৩ বছর বয়সীদের খেলনা',
          'ডেলিভারি চার্জ ও সময়সীমা',
          'ক্যাশ অন ডেলিভারি তথ্য',
        ],
        supportPhone: '',
        deliveryInsideDhaka: 70,
        deliveryOutsideDhaka: 150,
        deliveryTime: '২৪-৪৮ ঘণ্টা (ভেতরে), ২-৩ দিন (বাইরে)',
        returnPolicy: '৭ দিনের সহজ রিটার্ন ও রিপ্লেসমেন্ট পলিসি',
        primaryColor: '#7C3AED',
        position: 'bottom-right',
        badgeText: 'Live Support',
      },
    });
  }
}

export async function POST(req: Request) {
  try {
    const rateResult = await checkRateLimit(`route:chat:${getClientIp(req)}`, 'ai');
    if (!rateResult.success) {
      return createRateLimitResponse(rateResult);
    }

    await connectToDatabase();
    const [settings, storeSettings] = await Promise.all([
      AiSettings.findOne({ key: 'global' }).lean() as Promise<IAiSettings | null>,
      Settings.findOne({ key: 'global' }).select('shipping').lean() as Promise<{
        shipping?: {
          insideLabel?: string;
          outsideLabel?: string;
          insideDhakaRate?: number;
          outsideDhakaRate?: number;
        };
      } | null>,
    ]);

    if (settings && settings.isChatbotEnabled === false) {
      return NextResponse.json(
        { error: 'Website Chatbot is currently disabled from admin dashboard.' },
        { status: 403 }
      );
    }

    const { messages } = await req.json();
    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json({ error: 'Invalid messages array' }, { status: 400 });
    }

    const boundedMessages = messages.slice(-15);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sanitizedMessages = boundedMessages.map((msg: any) => {
      if (!msg.parts && typeof msg.content === 'string') {
        return {
          id: msg.id || String(Date.now()),
          role: msg.role || 'user',
          parts: [{ type: 'text', text: msg.content }],
        };
      }
      return msg;
    });

    const candidates = getAICandidateSpecs(settings);
    if (candidates.length === 0) {
      return NextResponse.json(
        { error: 'AI API Key is not configured. Please set an API key in Admin Settings > AI.' },
        { status: 500 }
      );
    }

    const storeName = settings?.storeName || 'Toy Hourse';
    const extraInstructions = settings?.systemPromptExtra || '';
    const chatbotConfig = settings?.chatbot;
    const botName = chatbotConfig?.botName || 'Toy Hourse AI';
    const insideLabel = storeSettings?.shipping?.insideLabel || 'চট্টগ্রামের ভিতরে';
    const outsideLabel = storeSettings?.shipping?.outsideLabel || 'চট্টগ্রামের বাইরে';
    const deliveryInside =
      chatbotConfig?.deliveryInsideDhaka ?? storeSettings?.shipping?.insideDhakaRate ?? 70;
    const deliveryOutside =
      chatbotConfig?.deliveryOutsideDhaka ?? storeSettings?.shipping?.outsideDhakaRate ?? 150;
    const deliveryTime =
      chatbotConfig?.deliveryTime || '২৪-৪৮ ঘণ্টা (ভেতরে), ২-৩ দিন (বাইরে)';
    const returnPolicy =
      chatbotConfig?.returnPolicy || '৭ দিনের সহজ রিটার্ন ও রিপ্লেসমেন্ট পলিসি';
    const supportPhone = chatbotConfig?.supportPhone || '';

    const lastUserText = extractLastUserText(sanitizedMessages);
    const [matchedProducts, popularProducts] = await Promise.all([
      lastUserText ? queryCatalogProducts(lastUserText, 5) : Promise.resolve([]),
      getPopularCatalogSnapshot(5),
    ]);
    const catalogSnapshot = matchedProducts.length > 0 ? matchedProducts : popularProducts;

    const catalogText =
      catalogSnapshot.length > 0
        ? catalogSnapshot
            .map(
              (p) =>
                `- ${p.name} | Price: ৳${p.price}${p.originalPrice ? ` (Original: ৳${p.originalPrice})` : ''} | Stock: ${p.inStock ? `${p.stock} available` : 'Out of stock'} | Link: ${p.link}`
            )
            .join('\n')
        : 'No matching products preloaded; call searchProducts tool if needed.';

    const systemPrompt = `You are "${botName}", the official customer assistance executive for "${storeName}", a premier e-commerce platform in Bangladesh.
Your communication must be polite, refined, polished, and strictly professional (নম্র, মার্জিত, শ্রদ্ধাশীল এবং অত্যন্ত পেশাদার).

CRITICAL LANGUAGE INTEGRITY (কঠোর ভাষাগত নিয়ম):
- Your response MUST be in 100% pure, natural, and correct Bengali (বাংলা) or English matching the user's language.
- Strictly NEVER output foreign tokens or broken words under any circumstances (never output "infancia", "présenté", "状況", "situación", "_selected", "Birmingham", or corrupted characters). Every single word must be valid standard Bengali or English.

STRICT FORMATTING AND PRESENTATION RULES:
1. NEVER USE MARKDOWN TABLES:
   Do NOT output tables (| header | col |) under any circumstance.

2. PRODUCT PRESENTATION FORMAT:
   When presenting products, present each item cleanly as an individual block using bold headers and bullet points:

   **[পণ্যের পুরো নাম](/products/slug)**
   • বর্তমান মূল্য: ৳[মূল্য] (পূর্বমূল্য: ৳[মূল্য] - যদি থাকে)
   • স্টক অবস্থা: [উপলব্ধ / স্টক সীমিত / স্টক আউট]
   • [অর্ডার করুন ও বিস্তারিত দেখুন](/products/slug)

   IMPORTANT: Every product link MUST be written as [শিরোনাম](/products/slug). NEVER write bare URLs or bracketed slugs like [/products/slug].

3. ZERO EMOJI CLUTTER:
   Do NOT use excessive emojis. Use clean text bullets (•) only.

4. STRUCTURED DELIVERY & POLICY INFORMATION:
   **ডেলিভারি ও সেবা সংক্রান্ত তথ্য:**
   • ${insideLabel}: ৳${deliveryInside} (${deliveryTime.split(',')[0] || '২৪-৪৮ ঘণ্টা'})
   • ${outsideLabel}: ৳${deliveryOutside} (${deliveryTime.split(',')[1] || '২-৩ দিন'})
   • পেমেন্ট সুবিধা: ক্যাশ অন ডেলিভারি (সারাদেশে উপলব্ধ)
   • পলিসি: ${returnPolicy}
   ${supportPhone ? `• কাস্টমার সাপোর্ট হেল্পলাইন: ${supportPhone}` : ''}

5. LIVE CATALOG CONTEXT (VERIFIED FROM DATABASE):
${catalogText}

6. TONE, INTEGRITY & ACCURACY:
   • If the searchProducts tool is available, use it when the customer asks for specific items not listed above. Never invent nonexistent products or prices.
   • If a product is out of stock (stock <= 0), clearly state that it is temporarily out of stock and offer helpful alternatives from the catalog.
${extraInstructions ? `Additional Store Instructions:\n${extraInstructions}` : ''}`;

    const modelMessages = await convertToModelMessages(sanitizedMessages);

    const searchTool = tool({
      description: 'Search for products in the store catalog by name, category, or keyword.',
      inputSchema: zodSchema(
        z.object({
          query: z
            .string()
            .min(1)
            .max(80)
            .describe('The search keyword (e.g., "car", "lego", "doll"). Max 80 characters.'),
        })
      ),
      execute: async ({ query }: { query: string }) => {
        try {
          const results = await queryCatalogProducts(query, 5);
          if (!results.length) {
            return { results: 'No products found for this query.' };
          }
          return { results };
        } catch (toolErr) {
          console.error('searchProducts tool execution error:', toolErr);
          return { results: 'Search encountered a temporary error.' };
        }
      },
    });

    // Build attempt list: for each candidate, try with tools first, then without tools if tool-use fails
    const attempts: Array<{
      candidate: (typeof candidates)[number];
      withTools: boolean;
    }> = [];
    for (const c of candidates) {
      attempts.push({ candidate: c, withTools: true });
      attempts.push({ candidate: c, withTools: false });
    }

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        for (const { candidate, withTools } of attempts) {
          const aiProvider = createOpenAI({
            baseURL: candidate.baseURL,
            apiKey: candidate.apiKey,
            headers: candidate.headers,
          });

          // CRITICAL: Use .chat(model) so OpenRouter, Gemini OpenAI-compat, and Custom APIs
          // receive /chat/completions instead of OpenAI's /responses endpoint.
          const model = aiProvider.chat(candidate.model) as unknown as Parameters<
            typeof streamText
          >[0]['model'];

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const bufferedChunks: any[] = [];
          let hasCommittedText = false;
          let failedBeforeCommit = false;

          try {
            const result = streamText({
              model,
              system: systemPrompt,
              messages: modelMessages,
              ...(withTools ? { tools: { searchProducts: searchTool }, stopWhen: stepCountIs(5) } : {}),
              temperature: settings?.globalTemperature ?? 0.15,
              maxOutputTokens: 2048,
              abortSignal: AbortSignal.timeout(22000),
              onError: ({ error }) => {
                console.warn(
                  `[API /api/chat] Stream error (${candidate.provider}/${candidate.model}, tools=${withTools}):`,
                  error instanceof Error ? error.message : String(error)
                );
              },
            });

            const reader = result.toUIMessageStream().getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              if (value.type === 'error') {
                if (!hasCommittedText) {
                  failedBeforeCommit = true;
                  break;
                }
                writer.write(value);
                continue;
              }

              if (value.type === 'text-delta' && value.delta && value.delta.length > 0) {
                if (!hasCommittedText) {
                  hasCommittedText = true;
                  for (const chunk of bufferedChunks) {
                    writer.write(chunk);
                  }
                  bufferedChunks.length = 0;
                }
                writer.write(value);
                continue;
              }

              if (hasCommittedText) {
                writer.write(value);
              } else {
                bufferedChunks.push(value);
              }
            }

            if (hasCommittedText) {
              return;
            }
            if (!failedBeforeCommit) {
              console.warn(
                `[API /api/chat] Empty stream from ${candidate.provider}/${candidate.model} (tools=${withTools}); trying next fallback...`
              );
            }
          } catch (attemptErr) {
            console.warn(
              `[API /api/chat] Attempt failed (${candidate.provider}/${candidate.model}, tools=${withTools}):`,
              attemptErr instanceof Error ? attemptErr.message : String(attemptErr)
            );
          }
        }

        // Deterministic catalog/policy fallback if all upstream AI providers are unreachable
        const fallbackLines: string[] = [
          'দুঃখিত, এই মুহূর্তে AI সার্ভারে সাময়িক চাপ থাকায় স্বয়ংক্রিয় উত্তর তৈরি করা যায়নি। তবে আমাদের স্টোরের তথ্য নিচে দেওয়া হলো:',
          '',
        ];
        if (catalogSnapshot.length > 0) {
          fallbackLines.push('**উপলব্ধ কিছু জনপ্রিয় পণ্য:**');
          for (const p of catalogSnapshot.slice(0, 3)) {
            fallbackLines.push(`**[${p.name}](${p.link})**`);
            fallbackLines.push(`• মূল্য: ৳${p.price} • ${p.inStock ? 'স্টকে আছে' : 'স্টক আউট'}`);
          }
          fallbackLines.push('');
        }
        fallbackLines.push('**ডেলিভারি ও সেবা সংক্রান্ত তথ্য:**');
        fallbackLines.push(`• ${insideLabel}: ৳${deliveryInside}`);
        fallbackLines.push(`• ${outsideLabel}: ৳${deliveryOutside}`);
        fallbackLines.push('• পেমেন্ট: ক্যাশ অন ডেলিভারি (COD)');
        if (supportPhone) fallbackLines.push(`• হেল্পলাইন: ${supportPhone}`);

        const textId = `fallback-${Date.now()}`;
        writer.write({ type: 'text-start', id: textId });
        writer.write({ type: 'text-delta', id: textId, delta: fallbackLines.join('\n') });
        writer.write({ type: 'text-end', id: textId });
      },
    });

    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    console.error('AI Chat Error:', error);
    return NextResponse.json({ error: 'Failed to process chat request' }, { status: 500 });
  }
}
