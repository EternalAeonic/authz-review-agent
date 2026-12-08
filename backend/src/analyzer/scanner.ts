import fs from 'node:fs';
import path from 'node:path';
import { parse, type ParserPlugin } from '@babel/parser';
import type { File } from '@babel/types';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const SOURCE_EXTENSIONS = new Set(['.js', '.ts', '.mjs', '.cjs']);

export function collectSourceFiles(rootDir: string): string[] {
  const results: string[] = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(currentDir, entry.name));
        }
        continue;
      }

      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name);
      if (SOURCE_EXTENSIONS.has(ext) && !entry.name.endsWith('.d.ts')) {
        results.push(path.join(currentDir, entry.name));
      }
    }
  }

  walk(rootDir);
  return results;
}

export type ParseOutcome =
  | { ok: true; ast: File }
  | { ok: false; line: number; reason: string };

export function parseSourceFile(filePath: string): ParseOutcome {
  const code = fs.readFileSync(filePath, 'utf8');
  const isTs = filePath.endsWith('.ts');
  const plugins: ParserPlugin[] = isTs ? ['typescript'] : [];

  try {
    const ast = parse(code, {
      sourceType: 'unambiguous',
      plugins,
      errorRecovery: false,
    });
    return { ok: true, ast };
  } catch (err) {
    const syntaxErr = err as { loc?: { line?: number }; message?: string };
    return {
      ok: false,
      line: syntaxErr.loc?.line ?? 1,
      reason: `Parse error: ${syntaxErr.message ?? 'unknown syntax error'}`,
    };
  }
}
