// A small client for any "chat completions" API (the OpenAI-style format that most providers
// and local runners accept). Which provider, key and model is decided only in .env:
//   AI_BASE_URL  e.g. https://api.example.com/v1   (the client appends /chat/completions)
//   AI_API_KEY   sent as "Authorization: Bearer <key>"
//   AI_MODEL     the model name your provider uses
// Temperature and similar knobs are deliberately not sent: some models reject them.

export class AiError extends Error {}

function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return '';
}

export function createAiClient(settings, { fetchImpl = fetch } = {}) {
  const url = `${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  async function call(body) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${settings.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(settings.timeoutMs),
      });
    } catch (error) {
      throw new AiError(error.name === 'TimeoutError' ? `no answer in ${settings.timeoutMs} ms` : `cannot reach the AI: ${error.message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      const error = new AiError(`the AI answered HTTP ${response.status}: ${text.slice(0, 300)}`);
      error.status = response.status;
      error.body = text;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new AiError('the AI answer is not JSON');
    }
  }

  return {
    /** Sends a system prompt and a user message (text, optionally with a JPEG) and returns the reply text. */
    async chat({ system, user, imageJpeg = null }) {
      const content = imageJpeg
        ? [
          { type: 'text', text: user },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageJpeg.toString('base64')}` } },
        ]
        : user;
      const body = {
        model: settings.model,
        max_tokens: settings.maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
      };

      let data;
      try {
        data = await call(body);
      } catch (error) {
        // Some newer models only accept max_completion_tokens. Retry once with it.
        if (error.status !== 400 || !/max_tokens/.test(error.body ?? '')) throw error;
        const { max_tokens: limit, ...rest } = body;
        data = await call({ ...rest, max_completion_tokens: limit });
      }

      const reply = textOf(data?.choices?.[0]?.message);
      if (!reply.trim()) throw new AiError('the AI returned an empty answer');
      return reply;
    },
  };
}
