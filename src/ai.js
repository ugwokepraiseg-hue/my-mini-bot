/**
 * Real AI provider bridge. OpenAI-compatible chat completions with optional
 * vision input. The key lives only in server environment variables — it is
 * never sent to the browser and never embedded in frontend code.
 */

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export class AiNotConfiguredError extends Error {
  constructor() {
    super('The AI engine is not configured on this server yet.');
    this.code = 'ai_not_configured';
    this.status = 503;
  }
}

export class AiProviderError extends Error {
  constructor(message, { status = 502, detail = '' } = {}) {
    super(message);
    this.code = 'ai_provider_error';
    this.status = status;
    this.detail = detail;
  }
}

export function aiConfig() {
  return {
    key: process.env.AI_API_KEY || '',
    baseUrl: (process.env.AI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: process.env.AI_MODEL || 'gpt-4o-mini',
  };
}

export function aiStatus() {
  const { key, model, baseUrl } = aiConfig();
  return {
    configured: Boolean(key),
    model,
    provider: baseUrl.includes('openai.com') ? 'OpenAI-compatible' : 'OpenAI-compatible (custom endpoint)',
    vision: true,
  };
}

export async function complete({ system, messages, maxTokens = 1100, temperature = 0.2, timeoutMs = 60000 }) {
  const { key, baseUrl, model } = aiConfig();
  if (!key) throw new AiNotConfiguredError();

  let response;
  try {
    response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, ...messages],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new AiProviderError('Could not reach the AI provider.', { detail: String(error?.message || error).slice(0, 300) });
  }

  const body = await response.text();

  if (!response.ok) {
    const status = response.status === 429 ? 503 : 502;
    throw new AiProviderError(`AI provider returned ${response.status}.`, { status, detail: body.slice(0, 400) });
  }

  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new AiProviderError('AI provider returned unreadable output.', { detail: body.slice(0, 200) });
  }

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new AiProviderError('AI provider returned an empty message.');

  return {
    content: typeof content === 'string' ? content : JSON.stringify(content),
    model: data.model || model,
    usage: data.usage || null,
  };
}
