import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import Coupon from '@/models/Coupon';
import Settings from '@/models/Settings';
import AiSettings, { type IAiSettings } from '@/models/AiSettings';
import AiOrderSession, { type IAiOrderSession, type IAiCollectedFields } from '@/models/AiOrderSession';
import { generateAI } from '@/lib/ai/providers';
import {
  buildSystemPrompt,
  AiTurnResponseSchema,
  normalizeBangladeshiPhone,
  normalizeBanglaDigits,
  detectShippingZone,
  ProductContextInfo,
} from '@/lib/ai/prompts';
import { calculateOrderPricing } from '@/lib/pricing';
import { createStoreOrder } from '@/lib/orderService';
import { getProductSuggestions, SuggestedProduct } from '@/lib/ai/suggestions';
import crypto from 'crypto';
import mongoose from 'mongoose';

export interface OrderSummaryData {
  title: string;
  image?: string;
  variationLabel?: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  shippingCost: number;
  totalAmount: number;
  discountAmount?: number;
  couponCode?: string;
  shippingZone: 'inside_dhaka' | 'outside_dhaka';
  shippingZoneLabel?: string;
  shippingAddress: string;
  customerName: string;
  customerPhone: string;
  paymentMethod: string;
}

export interface OrderAgentResponse {
  sessionId: string;
  reply: string;
  step: 'phone' | 'name' | 'variation' | 'quantity' | 'address' | 'review' | 'done' | 'cancelled';
  quickReplies: string[];
  summary?: OrderSummaryData | null;
  orderId?: string | null;
  suggestions?: SuggestedProduct[];
  isCompleted?: boolean;
}

interface ProductVariantLean {
  _id?: { toString(): string };
  combinationLabel?: string;
  price: number;
  stock: number;
  isActive?: boolean;
}

interface ProductDocLean {
  _id: { toString(): string };
  title: string;
  price: number;
  inventory?: number;
  hasVariations?: boolean;
  variants?: ProductVariantLean[];
  description?: string;
  ageRange?: string;
  images?: Array<{ url?: string }>;
}

/**
 * Helper to detect greetings
 */
function isGreetingMessage(text: string): boolean {
  if (!text) return false;
  const t = text.toLowerCase().trim();
  return /^(hello|hi|hey|hy|hola|salam|assalam|slm|halo|হ্যালো|হাই|হে|সালাম|আসসালামু|কেমন আছেন|কেমন আছো|kemon acho|kemon achen)/i.test(t);
}

function isQuestionText(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.includes('?') || trimmed.includes('？')) return true;
  // Match standalone question words rather than substrings inside names/addresses (e.g. সাকিব, ফকিরাপুল, কিশোরগঞ্জ)
  return /(?:^|\s)(?:কি|কী|কেন|কোথায়|কোথায়|কবে|কত|কেমন|কোনটা|দাম কত|চার্জ কত|price|cost|how much|what|where|when)(?:\s|$|[?!.,])/i.test(
    trimmed
  );
}

/**
 * Extracts and parses LLM turn with single retry and code fence removal
 */
/**
 * Strips markdown code fences and extracts the first JSON object from raw LLM output.
 * Free models often wrap JSON in ```json...``` or add text before/after.
 */
function extractJsonFromRawOutput(raw: string): string {
  if (!raw) return '';

  // 1. Remove code fences
  let cleaned = raw.replace(/^```(?:json)?\s*/im, '').replace(/```\s*$/m, '').trim();

  // 2. If still not starting with '{', try to find the first '{' and last '}'
  if (!cleaned.startsWith('{')) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      cleaned = cleaned.slice(start, end + 1);
    }
  }

  return cleaned;
}

async function callLLMExtractor(
  systemPrompt: string,
  history: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  userMessage: string,
  temperature: number = 0.15
) {
  const messages = [
    ...history.slice(-10),
    { role: 'user' as const, content: userMessage },
  ];

  let rawOutput = '';
  try {
    rawOutput = await generateAI({
      system: systemPrompt,
      messages,
      jsonMode: true,
      temperature,
      timeoutMs: 18000,
    });
  } catch (error) {
    console.warn('[orderAgent] Initial LLM call failed:', error);
    return null;
  }

  console.log('[orderAgent] Raw LLM output (first 300):', rawOutput.slice(0, 300));

  const cleanJson = extractJsonFromRawOutput(rawOutput);

  // Try JSON parse
  if (cleanJson.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleanJson);
      const validated = AiTurnResponseSchema.safeParse(parsed);
      if (validated.success) {
        return validated.data;
      }
      // Partial parse: at least extract the reply field
      if (parsed?.reply && typeof parsed.reply === 'string' && parsed.reply.trim().length > 3) {
        return {
          reply: parsed.reply.trim(),
          intent: (parsed.intent as 'ask_question') || 'ask_question',
          extracted: parsed.extracted || {},
        };
      }
    } catch (parseErr) {
      console.warn('[orderAgent] JSON parse failed:', (parseErr as Error).message, '| raw snippet:', cleanJson.slice(0, 100));
    }
  }

  // Only accept non-JSON plain text if it actually contains Bangla (prevents leaking English internal reasoning)
  const hasBangla = /[\u0980-\u09FF]/.test(cleanJson);
  const looksLikeText = hasBangla && cleanJson.length > 5 && !cleanJson.startsWith('{') && !cleanJson.startsWith('<');
  if (looksLikeText) {
    return {
      reply: cleanJson.trim(),
      intent: 'ask_question' as const,
      extracted: {},
    };
  }

  // Last resort: retry once with stricter instruction within bounded timeout
  try {
    const retryOutput = await generateAI({
      system: `${systemPrompt}\n\nCRITICAL: Reply with ONLY a raw JSON object starting with { and ending with }. No markdown, no text outside the JSON.`,
      messages,
      jsonMode: true,
      temperature: Math.max(0.05, temperature - 0.05),
      timeoutMs: 12000,
    });
    const retryClean = extractJsonFromRawOutput(retryOutput);
    if (retryClean.startsWith('{')) {
      try {
        const parsedRetry = JSON.parse(retryClean);
        const validatedRetry = AiTurnResponseSchema.safeParse(parsedRetry);
        if (validatedRetry.success) return validatedRetry.data;
        if (parsedRetry?.reply && typeof parsedRetry.reply === 'string') {
          return { reply: parsedRetry.reply.trim(), intent: 'ask_question' as const, extracted: parsedRetry.extracted || {} };
        }
      } catch { /* ignore */ }
    }
    if (/[\u0980-\u09FF]/.test(retryClean) && retryClean.length > 5 && !retryClean.startsWith('{')) {
      return { reply: retryClean.trim(), intent: 'ask_question' as const, extracted: {} };
    }
  } catch (retryErr) {
    console.warn('[orderAgent] Retry LLM call failed:', retryErr);
  }

  return null;
}

/**
 * Computes the server-authoritative order summary card data
 */
async function computeServerSummary(
  product: ProductDocLean,
  collected: IAiCollectedFields,
  labels?: { insideLabel: string; outsideLabel: string }
): Promise<OrderSummaryData | null> {
  try {
    const qty = collected.quantity && collected.quantity > 0 ? collected.quantity : 1;
    const pricing = await calculateOrderPricing({
      items: [
        {
          productId: product._id.toString(),
          variantId: collected.variationId || undefined,
          quantity: qty,
        },
      ],
      shippingZone: collected.shippingZone || 'inside_dhaka',
      couponCode: collected.couponCode || undefined,
    });

    const item = pricing.items[0];
    const image = item?.image || product.images?.[0]?.url || '';

    return {
      title: product.title,
      image,
      variationLabel: collected.variationLabel || undefined,
      quantity: qty,
      unitPrice: item?.price || product.price,
      subtotal: pricing.subtotal,
      shippingCost: pricing.shippingCost,
      discountAmount: pricing.discountAmount,
      couponCode: pricing.couponCode,
      totalAmount: pricing.totalAmount,
      shippingZone: pricing.shippingZone,
      shippingZoneLabel:
        pricing.shippingZone === 'outside_dhaka'
          ? labels?.outsideLabel || 'চট্টগ্রামের বাইরে'
          : labels?.insideLabel || 'চট্টগ্রামের ভিতরে',
      shippingAddress: collected.address || '',
      customerName: collected.name || '',
      customerPhone: collected.phone || '',
      paymentMethod: 'ক্যাশ অন ডেলিভারি (COD)',
    };
  } catch (err) {
    console.error('[orderAgent] computeServerSummary error:', err);
    return null;
  }
}

/**
 * Core order agent turn runner
 */
export async function processOrderAgentTurn(params: {
  sessionId?: string;
  productId: string;
  userMessage?: string;
}): Promise<OrderAgentResponse> {
  const { sessionId: rawSessionId, productId, userMessage = '' } = params;
  await connectToDatabase();

  if (!productId || !mongoose.Types.ObjectId.isValid(productId)) {
    throw new Error('সঠিক পণ্য নির্বাচন করা হয়নি।');
  }

  // 1. Fetch Product
  const product = (await Product.findById(productId).lean()) as ProductDocLean | null;
  if (!product) {
    throw new Error('পণ্যটি খুঁজে পাওয়া যায়নি বা বর্তমানে উপলব্ধ নেই।');
  }

  // 2. Fetch AI settings + store shipping labels/rates
  const [aiSettings, storeSettings] = await Promise.all([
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

  const storeName = aiSettings?.storeName || 'Toy Hourse';
  const extraInstructions = aiSettings?.systemPromptExtra || '';
  const insideLabel = storeSettings?.shipping?.insideLabel || 'চট্টগ্রামের ভিতরে';
  const outsideLabel = storeSettings?.shipping?.outsideLabel || 'চট্টগ্রামের বাইরে';
  const insideRate = storeSettings?.shipping?.insideDhakaRate ?? 70;
  const outsideRate = storeSettings?.shipping?.outsideDhakaRate ?? 150;
  const zoneLabels = { insideLabel, outsideLabel };

  // 3. Build product context
  const activeVariants = (product.variants || []).filter(
    (v) => v.isActive !== false && v.stock > 0
  );

  const hasActiveVariations = Boolean(product.hasVariations && activeVariants.length > 0);

  const productContext: ProductContextInfo = {
    title: product.title,
    price: product.price,
    inventory: product.inventory ?? 0,
    hasVariations: hasActiveVariations,
    variants: (product.variants || []).map((v) => ({
      id: v._id ? v._id.toString() : '',
      label: v.combinationLabel || 'ডিফল্ট ভ্যারিয়েশন',
      price: v.price || product.price,
      stock: v.stock || 0,
    })),
    description: product.description,
    ageRange: product.ageRange,
  };

  // 4. Load or Initialize Session
  let sessionId: string = (rawSessionId || '').trim();
  const existingSession = sessionId
    ? ((await AiOrderSession.findOne({ sessionId })) as (mongoose.Document & IAiOrderSession) | null)
    : null;

  const isInitialGreeting = !existingSession || !userMessage.trim();

  if (!existingSession) {
    sessionId = sessionId || crypto.randomUUID();
  } else {
    sessionId = existingSession.sessionId || sessionId;
  }

  const session: mongoose.Document & IAiOrderSession =
    existingSession ??
    (new AiOrderSession({
      sessionId,
      productId: new mongoose.Types.ObjectId(productId),
      step: 'phone',
      collected: {
        phone: null,
        name: null,
        variationId: null,
        variationLabel: null,
        quantity: 0,
        address: null,
        city: null,
        shippingZone: 'inside_dhaka',
      },
      messages: [],
      status: 'active',
    }) as unknown as mongoose.Document & IAiOrderSession);

  // Idempotency: If session already completed, return existing order
  if (session.status === 'completed' && session.orderId) {
    const summary = await computeServerSummary(product, session.collected, zoneLabels);
    return {
      sessionId,
      reply: `আপনার অর্ডারটি আগেই গ্রহণ করা হয়েছে (অর্ডার নং: #${session.orderId.toString().slice(-8).toUpperCase()})। নতুন অর্ডার করতে চাইলে "নতুন অর্ডার করুন" চাপুন।`,
      step: 'done',
      quickReplies: ['নতুন অর্ডার করুন'],
      summary,
      orderId: session.orderId.toString(),
      isCompleted: true,
    };
  }

  // If first greeting (no user message yet) - instant greeting without slow LLM roundtrip
  if (isInitialGreeting) {
    const greetingText = `আসসালামু আলাইকুম! "${storeName}"-এ আপনাকে স্বাগতম।\n\n"${product.title}" দেখছেন — চমৎকার পছন্দ।\n\nঅর্ডার করতে অনুগ্রহ করে আপনার ১১ ডিজিটের মোবাইল নম্বরটি লিখুন (যেমন: 017XXXXXXXX)।`;

    session.messages.push({
      role: 'assistant',
      content: greetingText,
      timestamp: new Date(),
    });
    session.step = 'phone';
    await session.save();

    return {
      sessionId,
      reply: greetingText,
      step: 'phone',
      quickReplies: [],
    };
  }

  // 5. Append User Message
  const cleanUserMessage = userMessage.trim().slice(0, 500);
  session.messages.push({
    role: 'user',
    content: cleanUserMessage,
    timestamp: new Date(),
  });

  // Handle explicit Cancel
  const lowerMsg = cleanUserMessage.toLowerCase();
  if (lowerMsg === 'বাতিল' || lowerMsg === 'cancel' || lowerMsg.includes('বাতিল করুন')) {
    session.status = 'cancelled';
    session.step = 'cancelled';
    const cancelReply = 'ঠিক আছে ভাই/আপু, বাতিল করা হয়েছে 😊 পরে অর্ডার করতে চাইলে যেকোনো সময় আসবেন — সবসময় স্বাগতম! 💚';
    session.messages.push({ role: 'assistant', content: cancelReply, timestamp: new Date() });
    await session.save();
    return {
      sessionId,
      reply: cancelReply,
      step: 'cancelled',
      quickReplies: ['নতুন অর্ডার করুন'],
    };
  }

  // Handle explicit Restart
  if (lowerMsg === 'নতুন অর্ডার করুন' || lowerMsg === 'restart') {
    session.step = 'phone';
    session.status = 'active';
    session.collected = {
      phone: null,
      name: null,
      variationId: null,
      variationLabel: null,
      quantity: 0,
      address: null,
      city: null,
      shippingZone: 'inside_dhaka',
    };
    const restartReply = `ঠিক আছে, নতুন অর্ডার শুরু করি! 😊 আপনার মোবাইল নম্বরটা দিন (যেমন: 017XXXXXXXX) 👇`;
    session.messages.push({ role: 'assistant', content: restartReply, timestamp: new Date() });
    await session.save();
    return {
      sessionId,
      reply: restartReply,
      step: 'phone',
      quickReplies: [],
    };
  }

  // Determine what is currently missing before LLM turn
  let currentMissingField: 'phone' | 'name' | 'variation' | 'quantity' | 'address' | 'review' = 'phone';
  if (!session.collected.phone) currentMissingField = 'phone';
  else if (!session.collected.name) currentMissingField = 'name';
  else if (hasActiveVariations && !session.collected.variationId) currentMissingField = 'variation';
  else if (!session.collected.quantity || session.collected.quantity < 1) currentMissingField = 'quantity';
  else if (!session.collected.address || session.collected.address.length < 5) currentMissingField = 'address';
  else currentMissingField = 'review';

  // Fast-path deterministic confirmation at review step (avoids unnecessary LLM roundtrip)
  const isDirectConfirm =
    session.step === 'review' &&
    (lowerMsg === 'হ্যাঁ' ||
      lowerMsg === 'হ্যাঁ, কনফার্ম করুন' ||
      lowerMsg === 'confirm' ||
      lowerMsg === 'yes' ||
      lowerMsg === 'জি' ||
      lowerMsg === 'ji' ||
      lowerMsg === 'ha');

  // 6. LLM Extraction & Natural Conversational Reply
  const agentOptions = {
    agentName: aiSettings?.orderAgent?.agentName || `${storeName} AI Assistant`,
    agentTone: aiSettings?.orderAgent?.agentTone || 'professional',
    promptExtra: aiSettings?.orderAgent?.promptExtra || '',
    deliveryNote: aiSettings?.orderAgent?.deliveryNote || '',
    strictLanguage: aiSettings?.strictLanguage !== false,
    insideLabel,
    outsideLabel,
    insideRate,
    outsideRate,
  };

  const systemPrompt = buildSystemPrompt(
    storeName,
    productContext,
    extraInstructions,
    {
      phone: session.collected.phone,
      name: session.collected.name,
      variationLabel: session.collected.variationLabel,
      quantity: session.collected.quantity,
      address: session.collected.address,
      shippingZone: session.collected.shippingZone,
      nextMissingField: currentMissingField,
    },
    agentOptions
  );

  const effectiveTemperature = aiSettings?.globalTemperature ?? 0.15;

  const llmResult = isDirectConfirm
    ? { reply: '', intent: 'confirm' as const, extracted: {} }
    : await callLLMExtractor(
        systemPrompt,
        session.messages.map((m: { role: string; content: string }) => ({
          role: m.role as 'user' | 'assistant' | 'system',
          content: m.content,
        })),
        cleanUserMessage,
        effectiveTemperature
      );

  // 7. Update Collected State with Validation
  // Phone
  if (!session.collected.phone) {
    const extractedPhone = llmResult?.extracted?.phone || cleanUserMessage;
    const normalizedPhone = normalizeBangladeshiPhone(extractedPhone);
    if (normalizedPhone) {
      session.collected.phone = normalizedPhone;
    } else if (session.step === 'phone') {
      const directMatch = cleanUserMessage.match(/(?:(?:\+?880)|0)?1[3-9]\d{8}/);
      if (directMatch) {
        const val = normalizeBangladeshiPhone(directMatch[0]);
        if (val) session.collected.phone = val;
      }
    }
  }

  // Name
  if (!session.collected.name && llmResult?.extracted?.name) {
    const n = llmResult.extracted.name.trim();
    if (n.length >= 2 && !/^\d+$/.test(n) && !isGreetingMessage(n) && !isQuestionText(n)) {
      session.collected.name = n;
    }
  } else if (!session.collected.name && session.step === 'name' && cleanUserMessage.length >= 2) {
    // If we're at name step and user types a name (ensure not digits, question, or greeting)
    if (
      !/^\d+$/.test(cleanUserMessage) &&
      !isGreetingMessage(cleanUserMessage) &&
      !isQuestionText(cleanUserMessage) &&
      cleanUserMessage.length <= 50
    ) {
      session.collected.name = cleanUserMessage;
    }
  }

  // Variation (if product has variations)
  if (hasActiveVariations) {
    const rawVariation = llmResult?.extracted?.variation || (session.step === 'variation' ? cleanUserMessage : null);
    if (rawVariation && !isGreetingMessage(rawVariation)) {
      const normalizedVar = rawVariation.toLowerCase().trim();
      const matchedVariant = productContext.variants.find((v) => {
        const lbl = v.label.toLowerCase();
        return lbl.includes(normalizedVar) || normalizedVar.includes(lbl);
      });

      if (matchedVariant) {
        if (matchedVariant.stock <= 0) {
          const outOfStockMsg = `দুঃখিত, "${matchedVariant.label}" ভ্যারিয়েশনটির স্টক বর্তমানে শেষ। আপনি নিচের স্টক থাকা যেকোনো একটি অপশন বেছে নিতে পারেন:`;
          session.messages.push({ role: 'assistant', content: outOfStockMsg, timestamp: new Date() });
          await session.save();
          return {
            sessionId,
            reply: outOfStockMsg,
            step: 'variation',
            quickReplies: activeVariants.map((v) => v.combinationLabel || 'ডিফল্ট'),
          };
        } else {
          session.collected.variationId = matchedVariant.id;
          session.collected.variationLabel = matchedVariant.label;
        }
      }
    }
  }

  // Quantity
  if (llmResult?.extracted?.quantity) {
    const qStr = normalizeBanglaDigits(String(llmResult.extracted.quantity)).replace(/[^0-9]/g, '');
    const q = parseInt(qStr, 10);
    if (!isNaN(q) && q > 0) {
      session.collected.quantity = Math.min(q, 10); // cap max 10
    }
  } else if (session.step === 'quantity') {
    const qDigits = normalizeBanglaDigits(cleanUserMessage).replace(/[^0-9]/g, '');
    const q = parseInt(qDigits, 10);
    if (!isNaN(q) && q > 0) {
      session.collected.quantity = Math.min(q, 10);
    }
  }

  // Address & Shipping Zone
  const isQuestionOrGreeting = isQuestionText(cleanUserMessage) || isGreetingMessage(cleanUserMessage);

  const isZoneOnlyText =
    cleanUserMessage === insideLabel ||
    cleanUserMessage === outsideLabel ||
    /^(ঢাকা সিটি|ঢাকার বাইরে|inside|outside)$/i.test(cleanUserMessage);

  const rawAddress =
    llmResult?.extracted?.address ||
    (session.step === 'address' && !isQuestionOrGreeting && !isZoneOnlyText ? cleanUserMessage : null);

  if (isZoneOnlyText && session.step === 'address') {
    session.collected.shippingZone =
      cleanUserMessage === outsideLabel || /বাইরে|outside/i.test(cleanUserMessage)
        ? 'outside_dhaka'
        : 'inside_dhaka';
  } else if (rawAddress && rawAddress.length >= 5 && !isQuestionOrGreeting) {
    session.collected.address = rawAddress;
    const zone = detectShippingZone(rawAddress, llmResult?.extracted?.area, insideLabel);
    session.collected.shippingZone = zone;
    session.collected.city =
      llmResult?.extracted?.area?.trim() ||
      (zone === 'inside_dhaka' ? insideLabel : outsideLabel);
  }

  // Coupon Code
  const extractedCoupon = llmResult?.extracted?.coupon?.trim().toUpperCase();
  if (extractedCoupon && extractedCoupon.length >= 3 && !session.collected.couponCode) {
    try {
      const couponDoc = await Coupon.findOne({ code: extractedCoupon, isActive: true });
      if (couponDoc) {
        const now = new Date();
        const isExpired = couponDoc.expiresAt && new Date(couponDoc.expiresAt) < now;
        const isLimitReached = couponDoc.maxUses > 0 && couponDoc.usedCount >= couponDoc.maxUses;
        if (!isExpired && !isLimitReached) {
          session.collected.couponCode = extractedCoupon;
        }
      }
    } catch {
      // ignore
    }
  }

  // Handle Edit in Review step
  if (
    session.step === 'review' &&
    (llmResult?.intent === 'edit' || lowerMsg.includes('পরিবর্তন') || lowerMsg === 'না' || lowerMsg === 'no')
  ) {
    const editReply = 'অবশ্যই! কোনটা পরিবর্তন করতে চান বলুন — আমি ঠিক করে দিচ্ছি 😊';
    session.messages.push({ role: 'assistant', content: editReply, timestamp: new Date() });
    await session.save();
    return {
      sessionId,
      reply: editReply,
      step: 'address',
      quickReplies: ['ঠিকানা পরিবর্তন', 'পরিমাণ পরিবর্তন'],
    };
  }

  // 8. Handle Confirmation at Review step
  if (session.step === 'review') {
    const isConfirmIntent =
      llmResult?.intent === 'confirm' ||
      lowerMsg === 'হ্যাঁ' ||
      lowerMsg === 'হ্যাঁ, কনফার্ম করুন' ||
      lowerMsg === 'confirm' ||
      lowerMsg === 'yes' ||
      lowerMsg === 'জি' ||
      lowerMsg === 'ji' ||
      lowerMsg === 'ha' ||
      lowerMsg.includes('কনফার্ম') ||
      lowerMsg.includes('অর্ডার করুন') ||
      lowerMsg.includes('অর্ডার দিন');

    if (isConfirmIntent) {
      // Authoritatively create order via shared orderService
      try {
        const orderResult = await createStoreOrder({
          customerName: session.collected.name || 'সম্মানিত গ্রাহক',
          items: [
            {
              productId: product._id.toString(),
              variantId: session.collected.variationId || undefined,
              quantity: session.collected.quantity || 1,
            },
          ],
          shippingAddress: {
            name: session.collected.name || undefined,
            phone: session.collected.phone || '',
            addressLine1: session.collected.address || 'ঠিকানা প্রদান করা হয়েছে',
            city:
              session.collected.city ||
              (session.collected.shippingZone === 'inside_dhaka' ? insideLabel : outsideLabel),
            country: 'Bangladesh',
          },
          paymentMethod: 'cod',
          shippingZone: session.collected.shippingZone || 'inside_dhaka',
          couponCode: session.collected.couponCode || undefined,
          source: 'ai_agent',
        });

        session.orderId = new mongoose.Types.ObjectId(orderResult.orderId);
        session.status = 'completed';
        session.step = 'done';

        const finalSuccessText = `আলহামদুলিল্লাহ! 🎉 অর্ডার কনফার্ম হয়ে গেছে${session.collected.name ? ' ' + session.collected.name + ' ভাই/আপু' : ''}!\n\n✅ অর্ডার নম্বর: #${orderResult.orderId.slice(-8).toUpperCase()}\n💰 মোট পরিশোধ: ৳${orderResult.totalAmount.toLocaleString()} (Cash on Delivery)\n🚚 ডেলিভারি: ২-৪ কার্যদিবসের মধ্যে পৌঁছাবে ইনশাআল্লাহ\n\nআমাদের টিম শীঘ্রই আপনাকে কল করে অর্ডার কনফার্ম করবে। ধন্যবাদ! 💚`;

        session.messages.push({
          role: 'assistant',
          content: finalSuccessText,
          timestamp: new Date(),
        });
        await session.save();

        const summary = await computeServerSummary(product, session.collected, zoneLabels);
        const suggestions = await getProductSuggestions(product._id.toString());

        return {
          sessionId,
          reply: finalSuccessText,
          step: 'done',
          quickReplies: ['নতুন অর্ডার করুন'],
          summary,
          orderId: orderResult.orderId,
          suggestions,
          isCompleted: true,
        };
      } catch (orderErr: unknown) {
        console.error('[orderAgent] Order placement error:', orderErr);
        const errorMsg = orderErr instanceof Error ? orderErr.message : 'অর্ডার সম্পন্ন করতে সমস্যা হয়েছে।';
        const failText = `দুঃখিত, ${errorMsg} অনুগ্রহ করে তথ্যগুলো আবার যাচাই করুন।`;
        session.messages.push({ role: 'assistant', content: failText, timestamp: new Date() });
        await session.save();
        return {
          sessionId,
          reply: failText,
          step: 'review',
          quickReplies: ['হ্যাঁ, কনফার্ম করুন', 'পরিবর্তন করুন', 'বাতিল'],
        };
      }
    }
  }

  // 9. Advance State Machine to Next Missing Field
  let nextStep: IAiOrderSession['step'] = 'phone';
  let quickReplies: string[] = [];

  if (!session.collected.phone) {
    nextStep = 'phone';
    quickReplies = [];
  } else if (!session.collected.name) {
    nextStep = 'name';
    quickReplies = [];
  } else if (hasActiveVariations && !session.collected.variationId) {
    nextStep = 'variation';
    quickReplies = activeVariants.map((v) => v.combinationLabel || 'ডিফল্ট');
  } else if (!session.collected.quantity || session.collected.quantity < 1) {
    nextStep = 'quantity';
    quickReplies = ['১ টি', '২ টি', '৩ টি', '৫ টি'];
  } else if (!session.collected.address || session.collected.address.length < 5) {
    nextStep = 'address';
    quickReplies = [];
  } else {
    nextStep = 'review';
    quickReplies = ['হ্যাঁ, কনফার্ম করুন', 'পরিবর্তন করুন', 'বাতিল'];
  }

  // 10. Conversational Reply (with step alignment guard)
  let promptReply = '';

  if (llmResult?.reply && !llmResult.reply.includes('{') && llmResult.reply.trim().length > 0) {
    promptReply = llmResult.reply.trim();
  }

  // Ensure the reply prompts for the actual next step if the LLM omitted it or stalled on a previous step
  const stepPromptFallback: Record<string, string> = {
    phone: 'অর্ডারটি শুরু করতে আপনার ১১ ডিজিটের মোবাইল নম্বরটি দিন (যেমন: 017XXXXXXXX)।',
    name: 'ধন্যবাদ! এবার অনুগ্রহ করে আপনার পুরো নামটি লিখুন।',
    variation: `এই পণ্যটিতে ভ্যারিয়েশন রয়েছে। আপনি কোনটি নিতে চান?\n${activeVariants
      .map((v) => `• ${v.combinationLabel} - ৳${v.price}`)
      .join('\n')}`,
    quantity: 'আপনি কত পিস নিতে চান? (যেমন: ১টি, ২টি)',
    address: 'এখন আপনার ডেলিভারি ঠিকানা দিন — বাসা/রোড নম্বর, এলাকা এবং জেলার নাম লিখুন।',
    review: 'আপনার সব তথ্য নিচের অর্ডার সামারিতে যোগ করা হয়েছে। অর্ডারটি কি কনফার্ম করব?',
  };

  if (!promptReply) {
    promptReply = stepPromptFallback[nextStep] || stepPromptFallback.review;
  } else if (nextStep === 'review' && currentMissingField !== 'review') {
    const mentionsConfirm = /কনফার্ম|confirm|সামারি|ঠিক আছে/i.test(promptReply);
    if (!mentionsConfirm) {
      promptReply = `${promptReply}\n\nনিচের অর্ডার সামারি দেখে কনফার্ম করতে চাইলে "হ্যাঁ, কনফার্ম করুন" চাপুন।`;
    }
  } else if (nextStep !== currentMissingField && llmResult?.intent === 'provide_info') {
    // User just supplied `currentMissingField`; if LLM didn't ask for the new `nextStep`, append the next prompt
    const nextPromptKeywords: Record<string, RegExp> = {
      name: /নাম|name/i,
      variation: /ভ্যারিয়েশন|রং|সাইজ|কালার|variant|size|color/i,
      quantity: /কত|পরিমাণ|পিস|quantity|how many/i,
      address: /ঠিকানা|এলাকা|জেলা|address/i,
      review: /কনফার্ম|confirm|সামারি/i,
    };
    const rx = nextPromptKeywords[nextStep];
    if (rx && !rx.test(promptReply)) {
      promptReply = `${promptReply}\n\n${stepPromptFallback[nextStep]}`;
    }
  }

  session.step = nextStep;
  session.messages.push({
    role: 'assistant',
    content: promptReply,
    timestamp: new Date(),
  });

  // Trim messages to last 15
  if (session.messages.length > 15) {
    session.messages = session.messages.slice(-15);
  }

  await session.save();

  const currentSummary =
    nextStep === 'review' ? await computeServerSummary(product, session.collected, zoneLabels) : null;

  return {
    sessionId,
    reply: promptReply,
    step: nextStep,
    quickReplies,
    summary: currentSummary,
  };
}



