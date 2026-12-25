import {
  applyCors,
  checkRateLimit,
  isCrossSiteRequest,
  requireAuth
} from './_auth.js';

const ALLOWED_MODELS = new Set([
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile'
]);
const MAX_PROMPT_LENGTH = 50000;

export default async function handler(req, res) {
  const originOk = applyCors(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(originOk ? 204 : 403).end();
  if (!originOk || isCrossSiteRequest(req)) {
    return res.status(403).json({ error: 'Cross-origin request forbidden' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireAuth(req, res)) return;
  if (!checkRateLimit(req, 'ai', 15, 60000)) {
    return res.status(429).json({ error: 'Rate limit exceeded. Please wait before retrying.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { prompt, systemPrompt } = body;

  if (typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: 'Valid prompt text is required' });
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    return res.status(400).json({ error: 'Prompt exceeds maximum allowed length' });
  }
  if (systemPrompt !== undefined && (typeof systemPrompt !== 'string' || systemPrompt.length > 2000)) {
    return res.status(400).json({ error: 'Invalid system prompt' });
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'AI service is not configured on the server' });
  }

  const requestedModel = typeof body.model === 'string' && ALLOWED_MODELS.has(body.model)
    ? body.model
    : 'openai/gpt-oss-120b';
  const modelsToTry = [...new Set([requestedModel, 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'])];

  const messages = [];
  if (systemPrompt && systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt.trim() });
  }
  messages.push({ role: 'user', content: prompt });

  for (const model of modelsToTry) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: 2000
        }),
        signal: AbortSignal.timeout(25000)
      });

      const data = await response.json();
      if (response.ok && !data.error && data.choices?.[0]?.message?.content) {
        return res.status(200).json({ result: data.choices[0].message.content, modelUsed: model });
      }
      console.warn(`Groq model ${model} failed:`, data.error?.message || response.status);
    } catch (err) {
      console.warn(`Groq model ${model} request error:`, err.message);
    }
  }

  return res.status(502).json({ error: 'AI service is temporarily unavailable' });
}
