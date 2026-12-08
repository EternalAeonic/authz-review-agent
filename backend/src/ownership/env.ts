import fs from 'node:fs';
import path from 'node:path';

export interface LlmConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadLlmConfig(envPath = path.resolve(process.cwd(), '.env')): LlmConfig {
  let fileVars: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    fileVars = parseEnvContent(fs.readFileSync(envPath, 'utf8'));
  }

  const baseUrl = (fileVars.LLM_BASE_URL ?? process.env.LLM_BASE_URL ?? '').trim();
  const model = (fileVars.LLM_MODEL ?? process.env.LLM_MODEL ?? '').trim();
  const apiKey = (fileVars.LLM_API_KEY ?? process.env.LLM_API_KEY ?? '').trim();

  const missing: string[] = [];
  if (!baseUrl) missing.push('LLM_BASE_URL');
  if (!model) missing.push('LLM_MODEL');
  if (!apiKey) missing.push('LLM_API_KEY');

  if (missing.length > 0) {
    throw new Error(`Missing required LLM configuration: ${missing.join(', ')}`);
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    apiKey,
  };
}

export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}
