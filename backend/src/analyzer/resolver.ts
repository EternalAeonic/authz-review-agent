import path from 'node:path';
import type { ExtractedFile, RawRoute, RawUse, RouteInfo } from './types.js';

const RESOLVE_EXTENSIONS = [
  '',
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
];

function joinUrlPaths(prefix: string, suffix: string): string {
  const combined = `${prefix}/${suffix}`.replace(/\/+/g, '/');
  if (combined === '' || combined === '/') return '/';
  const withLeading = combined.startsWith('/') ? combined : `/${combined}`;
  return withLeading.length > 1 && withLeading.endsWith('/')
    ? withLeading.slice(0, -1)
    : withLeading;
}

function resolveImportFile(
  fromFile: string,
  importSource: string,
  fileMap: Map<string, ExtractedFile>,
): string | null {
  if (!importSource.startsWith('.')) return null;

  const baseDir = path.posix.dirname(fromFile);
  const rawTarget = path.posix.normalize(path.posix.join(baseDir, importSource));

  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = `${rawTarget}${ext}`;
    if (fileMap.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

interface RouterRef {
  file: string;
  ownerName: string;
}

function resolveRouterTarget(
  fromFile: string,
  identifierName: string,
  fileMap: Map<string, ExtractedFile>,
): RouterRef | null {
  const current = fileMap.get(fromFile);
  if (!current) return null;

  if (current.routerVars.has(identifierName)) {
    return { file: fromFile, ownerName: identifierName };
  }

  const binding = current.imports.get(identifierName);
  if (!binding) return null;

  const targetFile = resolveImportFile(fromFile, binding.source, fileMap);
  if (!targetFile) return null;

  const target = fileMap.get(targetFile);
  if (!target) return null;

  const exportedVar =
    binding.importedName === 'default'
      ? target.defaultExport
      : target.namedExports.get(binding.importedName) ?? null;

  if (exportedVar && target.routerVars.has(exportedVar)) {
    return { file: targetFile, ownerName: exportedVar };
  }

  return null;
}

function routerKey(file: string, ownerName: string): string {
  return `${file}#${ownerName}`;
}

export function resolveMountedRoutes(fileMap: Map<string, ExtractedFile>): RouteInfo[] {
  const mountedTargets = new Set<string>();

  for (const extracted of fileMap.values()) {
    for (const use of extracted.uses) {
      for (const arg of use.args) {
        if (arg.kind !== 'identifier') continue;
        const target = resolveRouterTarget(extracted.file, arg.name, fileMap);
        if (target) {
          mountedTargets.add(routerKey(target.file, target.ownerName));
        }
      }
    }
  }

  const routes: RouteInfo[] = [];

  function walkRouter(
    file: string,
    ownerName: string,
    prefix: string,
    inheritedMiddleware: string[],
    visited: Set<string>,
  ): void {
    const key = routerKey(file, ownerName);
    if (visited.has(key)) return;

    const extracted = fileMap.get(file);
    if (!extracted) return;

    const nextVisited = new Set(visited);
    nextVisited.add(key);

    type Entry =
      | { kind: 'use'; order: number; data: RawUse }
      | { kind: 'route'; order: number; data: RawRoute };

    const entries: Entry[] = [];
    for (const use of extracted.uses) {
      if (use.ownerName === ownerName) {
        entries.push({ kind: 'use', order: use.order, data: use });
      }
    }
    for (const route of extracted.routes) {
      if (route.ownerName === ownerName) {
        entries.push({ kind: 'route', order: route.order, data: route });
      }
    }
    entries.sort((a, b) => a.order - b.order);

    const activeUses: Array<{ prefix: string | null; middleware: string[] }> = [];

    for (const entry of entries) {
      if (entry.kind === 'use') {
        const use = entry.data;
        const mountMiddleware: string[] = [];
        const mountedChildren: RouterRef[] = [];

        for (const arg of use.args) {
          if (arg.kind === 'identifier') {
            const target = resolveRouterTarget(file, arg.name, fileMap);
            if (target) {
              mountedChildren.push(target);
              continue;
            }
          }
          mountMiddleware.push(arg.name);
        }

        if (mountedChildren.length > 0) {
          const baseMiddleware = [...inheritedMiddleware];
          for (const active of activeUses) {
            if (
              active.prefix === null ||
              (use.prefix !== null && use.prefix.startsWith(active.prefix))
            ) {
              baseMiddleware.push(...active.middleware);
            }
          }
          const childPrefix = joinUrlPaths(prefix, use.prefix ?? '');
          for (const child of mountedChildren) {
            walkRouter(
              child.file,
              child.ownerName,
              childPrefix,
              [...baseMiddleware, ...mountMiddleware],
              nextVisited,
            );
          }
        } else if (mountMiddleware.length > 0) {
          activeUses.push({ prefix: use.prefix, middleware: mountMiddleware });
        }
      } else {
        const route = entry.data;
        const localMiddleware: string[] = [];
        for (const active of activeUses) {
          if (active.prefix === null || route.path.startsWith(active.prefix)) {
            localMiddleware.push(...active.middleware);
          }
        }

        routes.push({
          method: route.method,
          path: joinUrlPaths(prefix, route.path),
          file: route.file,
          line: route.line,
          middleware: [...inheritedMiddleware, ...localMiddleware, ...route.middleware],
          handler: route.handler,
          notes: route.notes,
        });
      }
    }
  }

  for (const extracted of fileMap.values()) {
    for (const ownerName of extracted.routerVars) {
      const key = routerKey(extracted.file, ownerName);
      if (!mountedTargets.has(key)) {
        walkRouter(extracted.file, ownerName, '', [], new Set());
      }
    }
  }

  return routes;
}
