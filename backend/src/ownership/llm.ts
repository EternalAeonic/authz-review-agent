import { redactSecret, type LlmConfig } from './env.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCallOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  onPromptSize?: (info: { promptChars: number; attempt: number }) => void;
}

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 500;

function extractJsonText(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export async function callChatCompletionsJson(
  messages: ChatMessage[],
  config: LlmConfig,
  options: LlmCallOptions = {},
): Promise<unknown> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;

  const promptChars = messages.reduce((sum, m) => sum + m.content.length, 0);

  const url = `${config.baseUrl}/chat/completions`;
  const payload = {
    model: config.model,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages,
  };

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt === 0) {
      options.onPromptSize?.({ promptChars, attempt });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        const safeBody = redactSecret(bodyText.slice(0, 300), config.apiKey);
        const err = new Error(
          `LLM request failed with HTTP ${response.status}${safeBody ? `: ${safeBody}` : ''}`,
        );
        if (isRetryableStatus(response.status) && attempt < maxRetries) {
          lastError = err;
          await sleep(baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        throw err;
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('LLM response missing choices[0].message.content');
      }

      return JSON.parse(extractJsonText(content)) as unknown;
    } catch (err) {
      clearTimeout(timer);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = redactSecret(rawMessage, config.apiKey);

      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort) {
        const timeoutErr = new Error(`LLM request timed out after ${timeoutMs}ms`);
        if (attempt < maxRetries) {
          lastError = timeoutErr;
          await sleep(baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        throw timeoutErr;
      }

      const isHttpNonRetryable =
        rawMessage.startsWith('LLM request failed with HTTP 4') &&
        !rawMessage.startsWith('LLM request failed with HTTP 429');

      if (!isHttpNonRetryable && !(err instanceof SyntaxError) && attempt < maxRetries) {
        lastError = new Error(safeMessage);
        await sleep(baseDelayMs * Math.pow(2, attempt));
        continue;
      }

      throw new Error(safeMessage);
    }
  }

  throw lastError ?? new Error('LLM request failed after retries');
}
