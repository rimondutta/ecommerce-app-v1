import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const srcRoot = path.resolve('src');
if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@/')) {
        const base = path.join(srcRoot, specifier.slice(2));
        const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
        for (const candidate of candidates) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return nextResolve(pathToFileURL(candidate).href, context);
          }
        }
      }
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        const parentFile = fileURLToPath(context.parentURL);
        const parentDir = path.dirname(parentFile);
        if (parentDir.toLowerCase().startsWith(srcRoot.toLowerCase())) {
          const base = path.resolve(parentDir, specifier);
          const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
          for (const candidate of candidates) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return nextResolve(pathToFileURL(candidate).href, context);
            }
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const promptsMod = await import('../src/lib/ai/prompts.ts');
const providersMod = await import('../src/lib/ai/providers/index.ts');
const cryptoMod = await import('../src/lib/ai/crypto.ts');

process.env.AI_SETTINGS_ENCRYPTION_KEY =
  process.env.AI_SETTINGS_ENCRYPTION_KEY ||
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const {
  normalizeBanglaDigits,
  normalizeBangladeshiPhone,
  detectShippingZone,
  buildSystemPrompt,
} = promptsMod;

const { getAICandidateSpecs } = providersMod;

test('AI Prompts: Bangla digits & phone normalization', () => {
  assert.equal(normalizeBanglaDigits('০১৭১২৩৪৫৬৭৮'), '01712345678');
  assert.equal(normalizeBangladeshiPhone('+8801712345678'), '01712345678');
  assert.equal(normalizeBangladeshiPhone('০১৮১২-৩৪৫৬৭৮'), '01812345678');
  assert.equal(normalizeBangladeshiPhone('12345'), null);
});

test('AI Prompts: Dynamic shipping zone detection for Chattogram & Dhaka', () => {
  assert.equal(
    detectShippingZone('জিইসি মোড়, নাসিরাবাদ, চট্টগ্রাম', 'চট্টগ্রাম', 'চট্টগ্রামের ভিতরে'),
    'inside_dhaka'
  );
  assert.equal(
    detectShippingZone('ধানমন্ডি, ঢাকা', 'ঢাকা', 'চট্টগ্রামের ভিতরে'),
    'outside_dhaka'
  );
  assert.equal(
    detectShippingZone('Mirpur 10, Dhaka', 'Dhaka', 'Inside Dhaka'),
    'inside_dhaka'
  );
  assert.equal(
    detectShippingZone('Sylhet Sadar', 'Sylhet', 'Inside Dhaka'),
    'outside_dhaka'
  );
});

test('AI Prompts: System prompt reflects dynamic shipping labels & rates', () => {
  const prompt = buildSystemPrompt(
    'Toy Hourse',
    {
      title: 'Wooden Car',
      price: 500,
      inventory: 10,
      hasVariations: false,
      variants: [],
    },
    '',
    { nextMissingField: 'phone' },
    {
      insideLabel: 'চট্টগ্রামের ভিতরে',
      outsideLabel: 'চট্টগ্রামের বাইরে',
      insideRate: 70,
      outsideRate: 150,
    }
  );
  assert.match(prompt, /চট্টগ্রামের ভিতরে ৳70/);
  assert.match(prompt, /চট্টগ্রামের বাইরে ৳150/);
});

test('AI Providers: Candidate resolution & automatic fallback chain', () => {
  const candidates = getAICandidateSpecs({
    activeProvider: 'gemini',
    fallbackProvider: 'openrouter',
    gemini: { apiKey: cryptoMod.encryptApiKey('gem-key-123456'), model: 'gemini-3-flash-preview' },
    openrouter: {
      apiKey: cryptoMod.encryptApiKey('or-key-123456'),
      model: 'meta-llama/llama-3.3-70b-instruct:free',
    },
  });

  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].provider, 'gemini');
  assert.equal(candidates[0].baseURL, 'https://generativelanguage.googleapis.com/v1beta/openai/');
  assert.equal(candidates[1].provider, 'openrouter');
  assert.equal(candidates[1].model, 'openrouter/free');

  const ernieMigrated = getAICandidateSpecs({
    activeProvider: 'openrouter',
    fallbackProvider: 'none',
    openrouter: {
      apiKey: cryptoMod.encryptApiKey('or-key-123456'),
      model: 'baidu/ernie-5.5-flash-preview:free',
    },
  });
  assert.equal(ernieMigrated.length, 1);
  assert.equal(ernieMigrated[0].model, 'openrouter/free');
});

test('AI Chat Route: Uses .chat() completions API, stepCountIs, and graceful fallback', () => {
  const chatSrc = fs.readFileSync(path.resolve('src/app/api/chat/route.ts'), 'utf8');
  assert.match(chatSrc, /aiProvider\.chat\(candidate\.model\)/);
  assert.match(chatSrc, /stepCountIs\(5\)/);
  assert.match(chatSrc, /createUIMessageStreamResponse/);
});

test('AI Order Agent: Does not reject names/addresses containing "কি" substring (e.g. সাকিব, ফকিরাপুল)', () => {
  const agentSrc = fs.readFileSync(path.resolve('src/lib/ai/orderAgent.ts'), 'utf8');
  assert.doesNotMatch(agentSrc, /cleanUserMessage\.includes\('কি'\)/);
  assert.match(agentSrc, /isQuestionText/);
});

test('AI Providers & RateLimit: Rejects prompt-echo JSON fragments, routes to LLM, and enables Redis cooldown', () => {
  const openrouterSrc = fs.readFileSync(path.resolve('src/lib/ai/providers/openrouter.ts'), 'utf8');
  assert.doesNotMatch(openrouterSrc, /starting with \{ and ending with \}/);
  assert.match(openrouterSrc, /and ending with/);
  assert.match(openrouterSrc, /defaultMaxTokens = isFreeTier \? 2000/);

  const agentSrc = fs.readFileSync(path.resolve('src/lib/ai/orderAgent.ts'), 'utf8');
  assert.doesNotMatch(agentSrc, /buildDeterministicFaqReply/);
  assert.doesNotMatch(agentSrc, /canSkipLLM/);
  assert.match(agentSrc, /callLLMExtractor/);

  const ratelimitSrc = fs.readFileSync(path.resolve('src/lib/ratelimit.ts'), 'utf8');
  assert.match(ratelimitSrc, /__ratelimitRedisCooldownUntil/);
});
