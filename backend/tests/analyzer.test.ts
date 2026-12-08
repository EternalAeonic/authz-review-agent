import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { listRoutes } from '../src/analyzer/index.js';
import expectedDemoRoutes from './expected-demo-app-routes.json' with { type: 'json' };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_APP_DIR = path.resolve(__dirname, '../../eval/fixtures/demo-app');
const APP_IN_FN_DIR = path.resolve(__dirname, 'fixtures/app-in-fn');
const CALLABLE_RES_DIR = path.resolve(__dirname, 'fixtures/callable-resolution');

const tempDirs: string[] = [];

function makeTempApp(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authz-analyzer-test-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('analyzer', () => {
  it('matches the hand-written expected route map for demo-app', () => {
    const result = listRoutes(DEMO_APP_DIR);

    expect(result.stats).toEqual({
      parsedFiles: 6,
      unparsedFiles: 0,
      totalFiles: 6,
    });
    expect(result.unsupported).toEqual([]);

    const actualComparable = result.routes.map((r) => ({
      method: r.method,
      path: r.path,
      file: r.file,
      line: r.line,
      middleware: r.middleware,
    }));
    expect(actualComparable).toEqual(expectedDemoRoutes);
  });

  it('resolves ESM export default router and nested router.use() mounts', () => {
    const dir = makeTempApp({
      'app.ts': `
        import express from 'express';
        import apiRouter from './routes/api';
        const app = express();
        app.use('/api', apiRouter);
        export default app;
      `,
      'routes/api.ts': `
        import { Router } from 'express';
        import v1Router from './v1';
        const router = Router();
        const requireAuth = (req: unknown, res: unknown, next: () => void) => next();
        router.use('/v1', requireAuth, v1Router);
        export default router;
      `,
      'routes/v1.ts': `
        import { Router } from 'express';
        const v1 = Router();
        v1.get('/status', (req: unknown, res: unknown) => {});
        export default v1;
      `,
    });

    const result = listRoutes(dir);
    expect(result.unsupported).toEqual([]);
    expect(result.routes).toMatchObject([
      {
        method: 'GET',
        path: '/api/v1/status',
        file: 'routes/v1.ts',
        line: 4,
        middleware: ['requireAuth'],
        handler: '<inline>',
        notes: '',
      },
    ]);
  });

  it('supports .route() chains, dotted middleware, arrays, and TypeScript', () => {
    const dir = makeTempApp({
      'routes.ts': `
        import express, { Request, Response } from 'express';
        const app = express();
        const auth = { requireAdmin: (req: Request, res: Response, next: () => void) => next() };
        function audit(req: Request, res: Response, next: () => void) { next(); }
        function listItems(req: Request, res: Response) { res.json([]); }

        app.route('/items')
          .get([audit, auth.requireAdmin], listItems)
          .post(audit, (req: Request, res: Response) => res.status(201).end());
      `,
    });

    const result = listRoutes(dir);
    expect(result.stats).toEqual({ parsedFiles: 1, unparsedFiles: 0, totalFiles: 1 });
    expect(result.unsupported).toEqual([]);
    expect(result.routes).toMatchObject([
      {
        method: 'GET',
        path: '/items',
        file: 'routes.ts',
        line: 9,
        middleware: ['audit', 'auth.requireAdmin'],
        handler: 'listItems',
        notes: '',
      },
      {
        method: 'POST',
        path: '/items',
        file: 'routes.ts',
        line: 10,
        middleware: ['audit'],
        handler: '<inline>',
        notes: '',
      },
    ]);
  });

  it('records dynamic patterns and parse failures in unsupported without guessing', () => {
    const dir = makeTempApp({
      'dynamic.js': `
        const express = require('express');
        const router = express.Router();
        const prefix = '/dyn';
        const m = 'get';
        router.get(prefix + '/a', (req, res) => res.end());
        router[m]('/b', (req, res) => res.end());
        router.post('/c', ...middlewares);
      `,
      'broken.js': `
        const x = ;
      `,
    });

    const result = listRoutes(dir);
    expect(result.stats).toEqual({ parsedFiles: 1, unparsedFiles: 1, totalFiles: 2 });
    expect(result.routes).toEqual([]);
    expect(result.unsupported).toHaveLength(4);
    expect(result.unsupported).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'dynamic.js', line: 6 }),
        expect.objectContaining({ file: 'dynamic.js', line: 7 }),
        expect.objectContaining({ file: 'dynamic.js', line: 8 }),
        expect.objectContaining({ file: 'broken.js', line: 2 }),
      ]),
    );
  });

  it('never imports or executes scanned code', () => {
    const markerFile = path.join(os.tmpdir(), `should-not-exist-${Date.now()}.txt`);
    const dir = makeTempApp({
      'evil.js': `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(markerFile)}, 'executed');
        throw new Error('Scanned code was executed!');
      `,
    });

    const result = listRoutes(dir);
    expect(result.stats.parsedFiles).toBe(1);
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('follows app passed into an imported function and ignores unrelated app-named params', () => {
    const result = listRoutes(APP_IN_FN_DIR);

    expect(result.stats).toEqual({
      parsedFiles: 4,
      unparsedFiles: 0,
      totalFiles: 4,
    });

    expect(result.routes).toMatchObject([
      {
        method: 'GET',
        path: '/ping',
        file: 'server.js',
        line: 12,
        middleware: ['express.json'],
        handler: '<inline>',
        notes: '',
      },
      {
        method: 'GET',
        path: '/home',
        file: 'routes/index.js',
        line: 8,
        middleware: ['express.json'],
        handler: '<inline>',
        notes: '',
      },
      {
        method: 'GET',
        path: '/tutorial/intro',
        file: 'routes/tutorial.js',
        line: 6,
        middleware: ['express.json', 'requireAuth'],
        handler: '<inline>',
        notes: '',
      },
      {
        method: 'GET',
        path: '/late',
        file: 'server.js',
        line: 18,
        middleware: ['express.json', 'afterMiddleware'],
        handler: '<inline>',
        notes: '',
      },
    ]);

    expect(result.unsupported).toEqual([
      {
        file: 'routes/tutorial.js',
        line: 7,
        reason: 'Dynamic path in router.get()',
      },
    ]);
  });

  it('follows ESM exported functions and reports unresolvable app calls as unsupported', () => {
    const dir = makeTempApp({
      'app.ts': `
        import express from 'express';
        import registerDefault, { registerNamed } from './routes';
        import { externalSetup } from 'some-external-pkg';

        const app = express();
        const mw = (req: unknown, res: unknown, next: () => void) => next();
        app.use(mw);
        registerDefault(app);
        registerNamed(app);
        externalSetup(app);
      `,
      'routes/index.ts': `
        import type { Express } from 'express';
        export default function (a: Express) {
          a.get('/default-route', (req, res) => {});
        }
        export const registerNamed = (b: Express) => {
          b.post('/named-route', (req, res) => {});
        };
      `,
    });

    const result = listRoutes(dir);
    expect(result.routes).toMatchObject([
      {
        method: 'GET',
        path: '/default-route',
        file: 'routes/index.ts',
        line: 4,
        middleware: ['mw'],
        handler: '<inline>',
        notes: '',
      },
      {
        method: 'POST',
        path: '/named-route',
        file: 'routes/index.ts',
        line: 7,
        middleware: ['mw'],
        handler: '<inline>',
        notes: '',
      },
    ]);
    expect(result.unsupported).toEqual([
      expect.objectContaining({
        file: 'app.ts',
        line: 11,
      }),
    ]);
  });

  it('resolves callable locations (classes, constructors, aliases, inline, external, unresolved) and ignores builtin createServer', () => {
    const result = listRoutes(CALLABLE_RES_DIR);

    expect(result.unsupported).toEqual([]);
    expect(result.stats).toEqual({
      parsedFiles: 4,
      unparsedFiles: 0,
      totalFiles: 4,
    });

    const byPath = new Map(result.routes.map((r) => [r.path, r]));

    expect(byPath.get('/users')?.middlewareLocations).toEqual([
      { status: 'external', name: 'helmet', package: 'helmet' },
      {
        status: 'resolved',
        name: 'isLoggedIn',
        file: 'sessionHandler.js',
        startLine: 2,
        endLine: 5,
      },
    ]);
    expect(byPath.get('/users')?.handlerLocation).toEqual({
      status: 'resolved',
      name: 'userCtrl.list',
      file: 'controllers/users.js',
      startLine: 2,
      endLine: 4,
    });

    expect(byPath.get('/invoices')?.handlerLocation).toEqual({
      status: 'resolved',
      name: 'invoiceCtrl.list',
      file: 'controllers/invoices.js',
      startLine: 2,
      endLine: 4,
    });

    expect(byPath.get('/profile')?.handlerLocation).toEqual({
      status: 'resolved',
      name: 'sessionHandler.profile',
      file: 'sessionHandler.js',
      startLine: 7,
      endLine: 9,
    });

    expect(byPath.get('/inline')?.handlerLocation).toEqual({
      status: 'resolved',
      name: '<inline>',
      file: 'server.js',
      startLine: 20,
      endLine: 22,
    });

    expect(byPath.get('/missing')?.middlewareLocations).toEqual([
      { status: 'external', name: 'helmet', package: 'helmet' },
      {
        status: 'unresolved',
        name: 'missingMiddleware',
        reason: "Symbol 'missingMiddleware' not found in server.js",
      },
    ]);
  });
});
