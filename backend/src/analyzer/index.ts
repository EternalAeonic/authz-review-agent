import path from 'node:path';
import { collectSourceFiles, parseSourceFile } from './scanner.js';
import { extractFile } from './extractor.js';
import { resolveMountedRoutes } from './resolver.js';
import type { AnalyzeResult, ExtractedFile, UnsupportedItem } from './types.js';

function normalizeRelPath(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join('/');
}

export function listRoutes(dir: string): AnalyzeResult {
  const rootDir = path.resolve(dir);
  const files = collectSourceFiles(rootDir);

  const fileMap = new Map<string, ExtractedFile>();
  const unsupported: UnsupportedItem[] = [];
  let parsedFiles = 0;
  let unparsedFiles = 0;

  for (const absPath of files) {
    const relPath = normalizeRelPath(rootDir, absPath);
    const outcome = parseSourceFile(absPath);

    if (!outcome.ok) {
      unparsedFiles++;
      unsupported.push({
        file: relPath,
        line: outcome.line,
        reason: outcome.reason,
      });
      continue;
    }

    parsedFiles++;
    const extracted = extractFile(outcome.ast, relPath);
    unsupported.push(...extracted.unsupported);
    fileMap.set(relPath, extracted);
  }

  const resolved = resolveMountedRoutes(fileMap);

  return {
    routes: resolved.routes,
    unsupported: [...unsupported, ...resolved.unsupported],
    stats: {
      parsedFiles,
      unparsedFiles,
      totalFiles: files.length,
    },
  };
}

export type {
  AnalyzeResult,
  AnalyzeStats,
  CallableLocation,
  RouteInfo,
  UnsupportedItem,
} from './types.js';
