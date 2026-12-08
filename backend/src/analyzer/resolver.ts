import path from 'node:path';
import type {
  CallableLocation,
  CallableRef,
  ConstructorDef,
  ExtractedFile,
  FunctionDef,
  RawAppCall,
  RawRoute,
  RawUse,
  RouteInfo,
  UnsupportedItem,
} from './types.js';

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

const BUILTIN_HTTP_MODULES = new Set(['http', 'node:http', 'https', 'node:https']);

function getPackageName(source: string): string {
  if (source.startsWith('@')) {
    const [scope, pkg] = source.split('/');
    return pkg ? `${scope}/${pkg}` : source;
  }
  return source.split('/')[0];
}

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

interface FunctionRef {
  file: string;
  fnDef: FunctionDef;
}

interface ConstructorRef {
  file: string;
  ctor: ConstructorDef;
}

function isBuiltinHttpServerCall(
  fromFile: string,
  calleeName: string,
  fileMap: Map<string, ExtractedFile>,
): boolean {
  const current = fileMap.get(fromFile);
  if (!current) return false;

  const parts = calleeName.split('.');
  if (parts.length === 2 && parts[1] === 'createServer') {
    const binding = current.imports.get(parts[0]);
    return Boolean(
      binding &&
        binding.importedName === 'default' &&
        BUILTIN_HTTP_MODULES.has(binding.source),
    );
  }
  if (parts.length === 1) {
    const binding = current.imports.get(parts[0]);
    return Boolean(
      binding &&
        binding.importedName === 'createServer' &&
        BUILTIN_HTTP_MODULES.has(binding.source),
    );
  }
  return false;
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

function resolveFunctionTarget(
  fromFile: string,
  calleeName: string,
  fileMap: Map<string, ExtractedFile>,
): FunctionRef | null {
  const current = fileMap.get(fromFile);
  if (!current) return null;

  const localFn = current.functions.get(calleeName);
  if (localFn) {
    return { file: fromFile, fnDef: localFn };
  }

  const parts = calleeName.split('.');
  const rootName = parts[0];
  const binding = current.imports.get(rootName);
  if (!binding) return null;

  const targetFile = resolveImportFile(fromFile, binding.source, fileMap);
  if (!targetFile) return null;

  const target = fileMap.get(targetFile);
  if (!target) return null;

  let exportedName: string | null = null;
  if (parts.length === 1) {
    exportedName =
      binding.importedName === 'default'
        ? target.defaultExport
        : target.namedExports.get(binding.importedName) ?? null;
  } else if (parts.length === 2 && binding.importedName === 'default') {
    exportedName = target.namedExports.get(parts[1]) ?? null;
  }

  if (exportedName) {
    const targetFn = target.functions.get(exportedName);
    if (targetFn) {
      return { file: targetFile, fnDef: targetFn };
    }
  }

  return null;
}

function resolveConstructor(
  fromFile: string,
  ctorName: string,
  fileMap: Map<string, ExtractedFile>,
): ConstructorRef | null {
  const current = fileMap.get(fromFile);
  if (!current) return null;

  const localCtor = current.constructors.get(ctorName);
  if (localCtor) {
    return { file: fromFile, ctor: localCtor };
  }

  const parts = ctorName.split('.');
  const binding = current.imports.get(parts[0]);
  if (!binding) return null;

  const targetFile = resolveImportFile(fromFile, binding.source, fileMap);
  if (!targetFile) return null;

  const target = fileMap.get(targetFile);
  if (!target) return null;

  let exportedName: string | null = null;
  if (parts.length === 1) {
    exportedName =
      binding.importedName === 'default'
        ? target.defaultExport
        : target.namedExports.get(binding.importedName) ?? null;
  } else if (parts.length === 2 && binding.importedName === 'default') {
    exportedName = target.namedExports.get(parts[1]) ?? null;
  }

  if (exportedName) {
    const targetCtor = target.constructors.get(exportedName);
    if (targetCtor) {
      return { file: targetFile, ctor: targetCtor };
    }
  }

  return null;
}

function resolveSymbolInFile(
  file: string,
  rawName: string,
  displayName: string,
  fileMap: Map<string, ExtractedFile>,
  visited: Set<string>,
): CallableLocation {
  const visitKey = `${file}#${rawName}`;
  if (visited.has(visitKey)) {
    return {
      status: 'unresolved',
      name: displayName,
      reason: `Circular alias/reference for ${displayName}`,
    };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(visitKey);

  const current = fileMap.get(file);
  if (!current) {
    return {
      status: 'unresolved',
      name: displayName,
      reason: `File ${file} not found`,
    };
  }

  const aliased = current.aliases.get(rawName);
  if (aliased) {
    return resolveSymbolInFile(file, aliased, displayName, fileMap, nextVisited);
  }

  const parts = rawName.split('.');

  if (parts.length === 1) {
    const localSpan = current.symbolLocations.get(rawName);
    if (localSpan) {
      return {
        status: 'resolved',
        name: displayName,
        file: localSpan.file,
        startLine: localSpan.startLine,
        endLine: localSpan.endLine,
      };
    }

    const binding = current.imports.get(rawName);
    if (binding) {
      if (!binding.source.startsWith('.')) {
        return {
          status: 'external',
          name: displayName,
          package: getPackageName(binding.source),
        };
      }
      const targetFile = resolveImportFile(file, binding.source, fileMap);
      if (!targetFile) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Could not resolve import '${binding.source}' from ${file}`,
        };
      }
      const target = fileMap.get(targetFile);
      if (!target) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Target file ${targetFile} not parsed`,
        };
      }
      const exportedName =
        binding.importedName === 'default'
          ? target.defaultExport
          : target.namedExports.get(binding.importedName) ?? null;

      if (!exportedName) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Export '${binding.importedName}' not found in ${targetFile}`,
        };
      }
      return resolveSymbolInFile(targetFile, exportedName, displayName, fileMap, nextVisited);
    }

    return {
      status: 'unresolved',
      name: displayName,
      reason: `Symbol '${rawName}' not found in ${file}`,
    };
  }

  // Dotted expression: obj.method (e.g. instance.method, objectLiteral.prop, importedMod.fn)
  const [rootName, propName] = parts;

  if (parts.length === 2) {
    const ctorName = current.instances.get(rootName);
    if (ctorName) {
      const ctorRef = resolveConstructor(file, ctorName, fileMap);
      if (!ctorRef) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Constructor '${ctorName}' for instance '${rootName}' not found`,
        };
      }
      const methodEntry = ctorRef.ctor.methods.get(propName);
      if (!methodEntry) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Method '${propName}' not found on '${ctorName}'`,
        };
      }
      if (typeof methodEntry === 'string') {
        return resolveSymbolInFile(
          ctorRef.file,
          methodEntry,
          displayName,
          fileMap,
          nextVisited,
        );
      }
      return {
        status: 'resolved',
        name: displayName,
        file: ctorRef.file,
        startLine: methodEntry.startLine,
        endLine: methodEntry.endLine,
      };
    }

    const objProps = current.objectProps.get(rootName);
    if (objProps) {
      const entry = objProps.get(propName);
      if (!entry) {
        return {
          status: 'unresolved',
          name: displayName,
          reason: `Property '${propName}' not found on '${rootName}'`,
        };
      }
      if (typeof entry === 'string') {
        return resolveSymbolInFile(file, entry, displayName, fileMap, nextVisited);
      }
      return {
        status: 'resolved',
        name: displayName,
        file: entry.file,
        startLine: entry.startLine,
        endLine: entry.endLine,
      };
    }
  }

  const binding = current.imports.get(rootName);
  if (binding) {
    if (!binding.source.startsWith('.')) {
      return {
        status: 'external',
        name: displayName,
        package: getPackageName(binding.source),
      };
    }
    const targetFile = resolveImportFile(file, binding.source, fileMap);
    if (!targetFile) {
      return {
        status: 'unresolved',
        name: displayName,
        reason: `Could not resolve import '${binding.source}' from ${file}`,
      };
    }
    const target = fileMap.get(targetFile);
    if (!target) {
      return {
        status: 'unresolved',
        name: displayName,
        reason: `Target file ${targetFile} not parsed`,
      };
    }
    if (parts.length === 2 && binding.importedName === 'default') {
      const exportedName =
        propName === 'default'
          ? target.defaultExport
          : target.namedExports.get(propName) ?? null;
      if (exportedName) {
        return resolveSymbolInFile(targetFile, exportedName, displayName, fileMap, nextVisited);
      }
    }
  }

  return {
    status: 'unresolved',
    name: displayName,
    reason: `Could not resolve '${rawName}' in ${file}`,
  };
}

function resolveCallable(
  ref: CallableRef,
  fileMap: Map<string, ExtractedFile>,
): CallableLocation {
  if (ref.inlineLoc) {
    return {
      status: 'resolved',
      name: ref.name,
      file: ref.inlineLoc.file,
      startLine: ref.inlineLoc.startLine,
      endLine: ref.inlineLoc.endLine,
    };
  }
  return resolveSymbolInFile(ref.originFile, ref.name, ref.name, fileMap, new Set());
}

function routerKey(file: string, ownerName: string): string {
  return `${file}#${ownerName}`;
}

export function resolveMountedRoutes(fileMap: Map<string, ExtractedFile>): {
  routes: RouteInfo[];
  unsupported: UnsupportedItem[];
} {
  const mountedTargets = new Set<string>();

  function collectMounts(file: string, uses: RawUse[]): void {
    for (const use of uses) {
      for (const arg of use.args) {
        if (arg.kind !== 'identifier') continue;
        const target = resolveRouterTarget(file, arg.ref.name, fileMap);
        if (target) {
          mountedTargets.add(routerKey(target.file, target.ownerName));
        }
      }
    }
  }

  for (const extracted of fileMap.values()) {
    collectMounts(extracted.file, extracted.uses);
    for (const fnDef of extracted.functions.values()) {
      collectMounts(extracted.file, fnDef.uses);
    }
  }

  const routes: RouteInfo[] = [];
  const unsupported: UnsupportedItem[] = [];

  interface WalkableBody {
    file: string;
    ownerName: string;
    visitKey: string;
    uses: RawUse[];
    routes: RawRoute[];
    appCalls: RawAppCall[];
  }

  function walkBody(
    body: WalkableBody,
    prefix: string,
    inheritedMiddleware: CallableRef[],
    visited: Set<string>,
  ): void {
    if (visited.has(body.visitKey)) return;

    const nextVisited = new Set(visited);
    nextVisited.add(body.visitKey);

    type Entry =
      | { kind: 'use'; order: number; data: RawUse }
      | { kind: 'route'; order: number; data: RawRoute }
      | { kind: 'appCall'; order: number; data: RawAppCall };

    const entries: Entry[] = [];
    for (const use of body.uses) {
      if (use.ownerName === body.ownerName) {
        entries.push({ kind: 'use', order: use.order, data: use });
      }
    }
    for (const route of body.routes) {
      if (route.ownerName === body.ownerName) {
        entries.push({ kind: 'route', order: route.order, data: route });
      }
    }
    for (const appCall of body.appCalls) {
      if (appCall.ownerName === body.ownerName) {
        entries.push({ kind: 'appCall', order: appCall.order, data: appCall });
      }
    }
    entries.sort((a, b) => a.order - b.order);

    const activeUses: Array<{ prefix: string | null; middleware: CallableRef[] }> = [];

    function middlewareAt(routePath: string | null): CallableRef[] {
      const result = [...inheritedMiddleware];
      for (const active of activeUses) {
        if (
          active.prefix === null ||
          (routePath !== null && routePath.startsWith(active.prefix))
        ) {
          result.push(...active.middleware);
        }
      }
      return result;
    }

    for (const entry of entries) {
      if (entry.kind === 'use') {
        const use = entry.data;
        const mountMiddleware: CallableRef[] = [];
        const mountedChildren: RouterRef[] = [];

        for (const arg of use.args) {
          if (arg.kind === 'identifier') {
            const target = resolveRouterTarget(body.file, arg.ref.name, fileMap);
            if (target) {
              mountedChildren.push(target);
              continue;
            }
          }
          mountMiddleware.push(arg.ref);
        }

        if (mountedChildren.length > 0) {
          const baseMiddleware = middlewareAt(use.prefix);
          const childPrefix = joinUrlPaths(prefix, use.prefix ?? '');
          for (const child of mountedChildren) {
            const childFile = fileMap.get(child.file);
            if (!childFile) continue;
            walkBody(
              {
                file: child.file,
                ownerName: child.ownerName,
                visitKey: routerKey(child.file, child.ownerName),
                uses: childFile.uses,
                routes: childFile.routes,
                appCalls: childFile.appCalls,
              },
              childPrefix,
              [...baseMiddleware, ...mountMiddleware],
              nextVisited,
            );
          }
        } else if (mountMiddleware.length > 0) {
          activeUses.push({ prefix: use.prefix, middleware: mountMiddleware });
        }
      } else if (entry.kind === 'route') {
        const route = entry.data;
        const allMiddlewareRefs = [...middlewareAt(route.path), ...route.middleware];
        routes.push({
          method: route.method,
          path: joinUrlPaths(prefix, route.path),
          file: route.file,
          line: route.line,
          middleware: allMiddlewareRefs.map((m) => m.name),
          handler: route.handler.name,
          middlewareLocations: allMiddlewareRefs.map((m) => resolveCallable(m, fileMap)),
          handlerLocation: resolveCallable(route.handler, fileMap),
          notes: route.notes,
        });
      } else {
        const appCall = entry.data;
        const fnRef = resolveFunctionTarget(body.file, appCall.calleeName, fileMap);
        if (!fnRef || appCall.argIndex >= fnRef.fnDef.params.length) {
          if (!isBuiltinHttpServerCall(body.file, appCall.calleeName, fileMap)) {
            unsupported.push({
              file: appCall.file,
              line: appCall.line,
              reason: `Unresolvable call passing ${appCall.ownerName} to ${appCall.calleeName}()`,
            });
          }
          continue;
        }

        const boundParam = fnRef.fnDef.params[appCall.argIndex];
        if (!boundParam) {
          unsupported.push({
            file: appCall.file,
            line: appCall.line,
            reason: `Non-identifier parameter at index ${appCall.argIndex} in ${appCall.calleeName}()`,
          });
          continue;
        }

        walkBody(
          {
            file: fnRef.file,
            ownerName: boundParam,
            visitKey: `${fnRef.file}#fn:${fnRef.fnDef.id}:${boundParam}`,
            uses: fnRef.fnDef.uses,
            routes: fnRef.fnDef.routes,
            appCalls: fnRef.fnDef.appCalls,
          },
          prefix,
          middlewareAt(null),
          nextVisited,
        );
      }
    }
  }

  for (const extracted of fileMap.values()) {
    for (const ownerName of extracted.routerVars) {
      const key = routerKey(extracted.file, ownerName);
      if (!mountedTargets.has(key)) {
        walkBody(
          {
            file: extracted.file,
            ownerName,
            visitKey: key,
            uses: extracted.uses,
            routes: extracted.routes,
            appCalls: extracted.appCalls,
          },
          '',
          [],
          new Set(),
        );
      }
    }
  }

  return { routes, unsupported };
}
