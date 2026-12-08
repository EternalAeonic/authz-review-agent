import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listRoutes } from '../src/analyzer/index.js';
import { buildContext, type ContextResult } from '../src/context/index.js';
import {
  inferOwnership,
  loadLlmConfig,
  type LlmConfig,
  type OwnershipRule,
} from '../src/ownership/index.js';
import { confirmRulesInteractively } from '../src/ownership/cli.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_CONFIG: LlmConfig = {
  baseUrl: 'https://fake-llm.local/v1',
  model: 'fake-model',
  apiKey: 'sk-super-secret-test-key-12345',
};

const SAMPLE_CONTEXT: ContextResult = {
  delimiter: 'UNTRUSTED_CODE_deadbeef',
  routes: [
    {
      method: 'GET',
      path: '/invoices/:id',
      file: 'src/routes/invoices.js',
      line: 11,
      middleware: [{ status: 'resolved', name: 'authenticate', sourceId: 'src_1' }],
      handler: { status: 'resolved', name: '<inline>', sourceId: 'src_2' },
    },
  ],
  sources: {
    src_1: {
      id: 'src_1',
      file: 'src/middleware/auth.js',
      startLine: 3,
      endLine: 9,
      wrappedSource: '<<<BEGIN_UNTRUSTED_CODE_deadbeef>>>\n3: function authenticate() {}\n<<<END_UNTRUSTED_CODE_deadbeef>>>',
    },
    src_2: {
      id: 'src_2',
      file: 'src/routes/invoices.js',
      startLine: 11,
      endLine: 15,
      wrappedSource: '<<<BEGIN_UNTRUSTED_CODE_deadbeef>>>\n11: router.get("/:id", ...)\n<<<END_UNTRUSTED_CODE_deadbeef>>>',
    },
  },
};

function okResponse(content: unknown): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('ownership inference', () => {
  it('sends context to /chat/completions with untrusted-data instructions and validates output', async () => {
    let capturedUrl = '';
    let capturedBody = null as {
      messages: Array<{ role: string; content: string }>;
    } | null;
    let capturedAuth = '';

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      capturedBody = JSON.parse(String(init?.body));
      return okResponse({
        rules: [
          {
            resource: 'invoices',
            routes: ['GET /invoices/:id'],
            ownerField: 'ownerId',
            policy: 'owner_only',
            evidence: [{ sourceId: 'src_2', lines: [11, 12] }],
            question: 'Should users only be allowed to read their own invoices?',
          },
        ],
      });
    };

    const result = await inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, {
      fetchFn: fakeFetch,
    });

    expect(capturedUrl).toBe('https://fake-llm.local/v1/chat/completions');
    expect(capturedAuth).toBe(`Bearer ${SAMPLE_CONFIG.apiKey}`);
    expect(capturedBody?.messages[0].content).toContain(SAMPLE_CONTEXT.delimiter);
    expect(capturedBody?.messages[0].content).toContain('UNTRUSTED DATA');
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].policy).toBe('owner_only');
  });

  it('rejects unknown sourceIds in evidence', async () => {
    const fakeFetch: typeof fetch = async () =>
      okResponse({
        rules: [
          {
            resource: 'invoices',
            routes: ['GET /invoices/:id'],
            ownerField: 'ownerId',
            policy: 'owner_only',
            evidence: [{ sourceId: 'src_999', lines: [1] }],
            question: 'Owner only?',
          },
        ],
      });

    await expect(
      inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, { fetchFn: fakeFetch }),
    ).rejects.toThrow(/Unknown sourceId 'src_999'/);
  });

  it('rejects out-of-range line numbers in evidence', async () => {
    const fakeFetch: typeof fetch = async () =>
      okResponse({
        rules: [
          {
            resource: 'invoices',
            routes: ['GET /invoices/:id'],
            ownerField: 'ownerId',
            policy: 'owner_only',
            evidence: [{ sourceId: 'src_2', lines: [99] }],
            question: 'Owner only?',
          },
        ],
      });

    await expect(
      inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, { fetchFn: fakeFetch }),
    ).rejects.toThrow(/Line 99 is out of range for src_2 \(11-15\)/);
  });

  it('retries on 429 and 5xx with backoff and never leaks API key on failure', async () => {
    let calls = 0;
    const retryThenOk: typeof fetch = async () => {
      calls++;
      if (calls === 1) return new Response('rate limited', { status: 429 });
      if (calls === 2) return new Response('server error', { status: 503 });
      return okResponse({ rules: [] });
    };

    const ok = await inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, {
      fetchFn: retryThenOk,
      maxRetries: 3,
      baseDelayMs: 1,
    });
    expect(calls).toBe(3);
    expect(ok.rules).toEqual([]);

    const alwaysFail: typeof fetch = async () =>
      new Response(`bad gateway using ${SAMPLE_CONFIG.apiKey}`, { status: 502 });

    await expect(
      inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, {
        fetchFn: alwaysFail,
        maxRetries: 2,
        baseDelayMs: 1,
      }),
    ).rejects.toThrow(/HTTP 502.*\[REDACTED\]/);
  });

  it('aborts on timeout and throws a clear error without leaking the API key', async () => {
    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    await expect(
      inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, {
        fetchFn: slowFetch,
        timeoutMs: 10,
        maxRetries: 0,
      }),
    ).rejects.toThrow(/timed out after 10ms/);
  });

  it('loads LLM_BASE_URL, LLM_MODEL, LLM_API_KEY from .env file', () => {
    const dir = makeTempDir('authz-env-');
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        '# comment',
        'LLM_BASE_URL="https://api.example.com/v1/"',
        "LLM_MODEL='gpt-4o-mini'",
        'LLM_API_KEY=sk-test-env-key',
      ].join('\n'),
      'utf8',
    );

    const cfg = loadLlmConfig(envPath);
    expect(cfg).toEqual({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-env-key',
    });
  });

  it('interactive confirmation keeps only yes/changed rules and drops rejected rules', async () => {
    const rules: OwnershipRule[] = [
      {
        resource: 'invoices',
        routes: ['GET /invoices/:id'],
        ownerField: 'ownerId',
        policy: 'owner_only',
        evidence: [{ sourceId: 'src_2', lines: [11] }],
        question: 'Owner only?',
      },
      {
        resource: 'admin',
        routes: ['GET /admin/invoices'],
        ownerField: null,
        policy: 'any_logged_in',
        evidence: [{ sourceId: 'src_1', lines: [3] }],
        question: 'Any logged in user?',
      },
      {
        resource: 'health',
        routes: ['GET /health'],
        ownerField: null,
        policy: 'public',
        evidence: [{ sourceId: 'src_1', lines: [3] }],
        question: 'Public?',
      },
    ];

    const answers = ['y', 'c', 'admin_only', 'n'];
    let idx = 0;
    const confirmed = await confirmRulesInteractively(
      rules,
      async () => answers[idx++],
      () => {},
    );

    expect(confirmed).toHaveLength(2);
    expect(confirmed[0].resource).toBe('invoices');
    expect(confirmed[0].policy).toBe('owner_only');
    expect(confirmed[1].resource).toBe('admin');
    expect(confirmed[1].policy).toBe('admin_only');
  });

  it('never sends comments like "Fix for A4 Insecure DOR" in the ownership prompt', async () => {
    const dir = makeTempDir('authz-own-nocomments-');
    fs.writeFileSync(
      path.join(dir, 'app.js'),
      [
        "const express = require('express');",
        'const app = express();',
        'function auth(req, res, next) {',
        '  /* Fix for A4 Insecure DOR */',
        '  next();',
        '}',
        "app.get('/items/:id', auth, (req, res) => {",
        '  // Fix for A4 Insecure DOR',
        '  res.json({ id: req.params.id });',
        '});',
      ].join('\n'),
      'utf8',
    );

    const context = buildContext(listRoutes(dir), dir);
    let capturedPrompt = '';
    const fakeFetch: typeof fetch = async (_url, init) => {
      capturedPrompt = String(init?.body);
      return okResponse({ rules: [] });
    };

    await inferOwnership(context, SAMPLE_CONFIG, { fetchFn: fakeFetch });

    expect(capturedPrompt).not.toContain('Fix for A4 Insecure DOR');
    expect(capturedPrompt).toContain('9:   res.json({ id: req.params.id });');
  });

  it('retries on timeout when fake LLM never resolves and fails cleanly after maxRetries', async () => {
    let attempts = 0;
    const neverResolvingFetch: typeof fetch = (_input, init) => {
      attempts++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    await expect(
      inferOwnership(SAMPLE_CONTEXT, SAMPLE_CONFIG, {
        fetchFn: neverResolvingFetch,
        timeoutMs: 10,
        maxRetries: 2,
        baseDelayMs: 1,
      }),
    ).rejects.toThrow(/timed out after 10ms/);
    expect(attempts).toBe(3);
  });

  it('truncates oversized ownership prompts by dropping largest non-route files first', async () => {
    const bigMiddlewareContext: ContextResult = {
      ...SAMPLE_CONTEXT,
      sources: {
        ...SAMPLE_CONTEXT.sources,
        src_1: {
          ...SAMPLE_CONTEXT.sources.src_1,
          wrappedSource: 'x'.repeat(3000),
        },
      },
    };

    let droppedFiles: Array<{ sourceId: string; file: string; chars: number }> = [];
    let sentUserContent = '';

    await inferOwnership(bigMiddlewareContext, SAMPLE_CONFIG, {
      maxPromptChars: 2000,
      onTruncated: (dropped) => {
        droppedFiles = dropped;
      },
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        sentUserContent = body.messages[1].content;
        return okResponse({ rules: [] });
      },
    });

    expect(droppedFiles).toEqual([
      {
        sourceId: 'src_1',
        file: 'src/middleware/auth.js',
        chars: 3000,
      },
    ]);
    expect(sentUserContent).not.toContain('x'.repeat(100));
    expect(sentUserContent).toContain('src_2');
  });
});
