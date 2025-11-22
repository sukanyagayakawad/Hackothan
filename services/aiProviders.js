const fetch = require('node-fetch');

/**
 * aiProviders.js
 * Lightweight abstraction to call different AI providers (OpenAI, HuggingFace,
 * or a local/deepSeaker placeholder). If env vars are not configured, this
 * module returns deterministic stubs so the app and tests keep working.
 */

const OPENAI_KEY = process.env.OPENAI_API_KEY;
const HF_TOKEN = process.env.HF_API_TOKEN;

async function openaiGenerate(prompt, opts={}){
  if (!OPENAI_KEY) return null;
  try {
    const { Configuration, OpenAIApi } = require('openai');
    const conf = new Configuration({ apiKey: OPENAI_KEY });
    const client = new OpenAIApi(conf);
    const res = await client.createChatCompletion({ model: opts.model || 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }], max_tokens: opts.maxTokens || 300 });
    const text = res.data.choices && res.data.choices[0] && res.data.choices[0].message && res.data.choices[0].message.content;
    return text ? { text, provider: 'openai' } : null;
  } catch (e) {
    console.error('OpenAI error', e && e.message);
    return null;
  }
}

async function hfGenerate(prompt, opts={}){
  if (!HF_TOKEN) return null;
  try {
    // Use text generation inference endpoint (short example)
    const model = opts.model || 'gpt2';
    const res = await fetch(`https://api-inference.huggingface.co/models/${model}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: prompt, parameters: { max_new_tokens: opts.maxTokens || 200 } })
    });
    const data = await res.json();
    if (Array.isArray(data) && data[0] && data[0].generated_text) return { text: data[0].generated_text, provider: 'huggingface' };
    if (data && data.generated_text) return { text: data.generated_text, provider: 'huggingface' };
    if (typeof data === 'string') return { text: data, provider: 'huggingface' };
    return null;
  } catch (e) { console.error('HF error', e && e.message); return null; }
}

// Placeholder for Deep Seaker / Gemini or other proprietary SDKs.
async function deepSeakerGenerate(prompt, opts={}){
  // Not a real SDK here. Return null to fall back to other providers.
  return null;
}

// Public: generate content using configured providers in order of preference.
async function generateText(prompt, opts={}){
  // 1) Try OpenAI
  // If opts.provider specified, try that first
  if (opts.provider === 'openai') {
    const r = await openaiGenerate(prompt, opts);
    if (r) return r;
  }
  if (opts.provider === 'huggingface' || opts.provider === 'hf') {
    const r = await hfGenerate(prompt, opts);
    if (r) return r;
  }
  if (opts.provider === 'deepseaker') {
    const r = await deepSeakerGenerate(prompt, opts);
    if (r) return r;
  }

  // Default preference: OpenAI then HF then deepSeaker
  const fromOpen = await openaiGenerate(prompt, opts);
  if (fromOpen) return fromOpen;
  const fromHF = await hfGenerate(prompt, opts);
  if (fromHF) return fromHF;
  const fromDeep = await deepSeakerGenerate(prompt, opts);
  if (fromDeep) return fromDeep;

  // Fallback stub
  return { text: `Stub generated content for: "${prompt.slice(0,120)}" — configure OPENAI_API_KEY or HF_API_TOKEN to enable real generation.`, provider: 'stub' };
}

// Suggest simple role templates based on event title/description
async function suggestRolesForEvent({ title, description }, opts={}){
  const prompt = `Suggest 4 volunteer role titles and a 1-line description for each for an event titled: "${title}". Event description: ${description || ''}`;
  const resp = await generateText(prompt, { maxTokens: 200, provider: opts && opts.provider });
  const text = resp && resp.text ? resp.text : (typeof resp === 'string' ? resp : '');
  const usedProvider = resp && resp.provider ? resp.provider : 'unknown';
  // Try to parse simple lines like "Role: desc" if returned
  const lines = (text || '').split(/\n+/).map(l => l.trim()).filter(Boolean).slice(0,8);
  const roles = [];
  for (const l of lines) {
    const parts = l.split(/[:-]\s*/);
    if (parts.length >= 2) roles.push({ title: parts[0].trim().slice(0,60), desc: parts.slice(1).join(' - ').trim().slice(0,240), slots: 2 });
    if (roles.length >= 6) break;
  }
  if (roles.length === 0) {
    // fallback generic roles
    roles.push({ title: 'Registration', desc: 'Welcome volunteers and check-in participants', slots: 2 });
    roles.push({ title: 'Logistics', desc: 'Set up and manage equipment', slots: 3 });
    roles.push({ title: 'Hospitality', desc: 'Manage refreshments and breaks', slots: 2 });
  }
  return { roles, provider: usedProvider };
}

module.exports = { generateText, suggestRolesForEvent };
