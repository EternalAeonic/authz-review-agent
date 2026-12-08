import path from 'node:path';
import { collectSourceFiles, parseSourceFile } from './scanner.js';
import { extractFile } from './extractor.js';
import { resolveMountedRoutes } from './resolver.js';
function normalizeRelPath(rootDir, filePath) {
    return path.relative(rootDir, filePath).split(path.sep).join('/');
}
export function listRoutes(dir) {
    const rootDir = path.resolve(dir);
    const files = collectSourceFiles(rootDir);
    const fileMap = new Map();
    const unsupported = [];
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
