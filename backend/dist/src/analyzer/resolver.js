import path from 'node:path';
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
function joinUrlPaths(prefix, suffix) {
    const combined = `${prefix}/${suffix}`.replace(/\/+/g, '/');
    if (combined === '' || combined === '/')
        return '/';
    const withLeading = combined.startsWith('/') ? combined : `/${combined}`;
    return withLeading.length > 1 && withLeading.endsWith('/')
        ? withLeading.slice(0, -1)
        : withLeading;
}
function resolveImportFile(fromFile, importSource, fileMap) {
    if (!importSource.startsWith('.'))
        return null;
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
function resolveRouterTarget(fromFile, identifierName, fileMap) {
    const current = fileMap.get(fromFile);
    if (!current)
        return null;
    if (current.routerVars.has(identifierName)) {
        return { file: fromFile, ownerName: identifierName };
    }
    const binding = current.imports.get(identifierName);
    if (!binding)
        return null;
    const targetFile = resolveImportFile(fromFile, binding.source, fileMap);
    if (!targetFile)
        return null;
    const target = fileMap.get(targetFile);
    if (!target)
        return null;
    const exportedVar = binding.importedName === 'default'
        ? target.defaultExport
        : target.namedExports.get(binding.importedName) ?? null;
    if (exportedVar && target.routerVars.has(exportedVar)) {
        return { file: targetFile, ownerName: exportedVar };
    }
    return null;
}
function resolveFunctionTarget(fromFile, calleeName, fileMap) {
    const current = fileMap.get(fromFile);
    if (!current)
        return null;
    const localFn = current.functions.get(calleeName);
    if (localFn) {
        return { file: fromFile, fnDef: localFn };
    }
    const parts = calleeName.split('.');
    const rootName = parts[0];
    const binding = current.imports.get(rootName);
    if (!binding)
        return null;
    const targetFile = resolveImportFile(fromFile, binding.source, fileMap);
    if (!targetFile)
        return null;
    const target = fileMap.get(targetFile);
    if (!target)
        return null;
    let exportedName = null;
    if (parts.length === 1) {
        exportedName =
            binding.importedName === 'default'
                ? target.defaultExport
                : target.namedExports.get(binding.importedName) ?? null;
    }
    else if (parts.length === 2 && binding.importedName === 'default') {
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
function routerKey(file, ownerName) {
    return `${file}#${ownerName}`;
}
export function resolveMountedRoutes(fileMap) {
    const mountedTargets = new Set();
    function collectMounts(file, uses) {
        for (const use of uses) {
            for (const arg of use.args) {
                if (arg.kind !== 'identifier')
                    continue;
                const target = resolveRouterTarget(file, arg.name, fileMap);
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
    const routes = [];
    const unsupported = [];
    function walkBody(body, prefix, inheritedMiddleware, visited) {
        if (visited.has(body.visitKey))
            return;
        const nextVisited = new Set(visited);
        nextVisited.add(body.visitKey);
        const entries = [];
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
        const activeUses = [];
        function middlewareAt(routePath) {
            const result = [...inheritedMiddleware];
            for (const active of activeUses) {
                if (active.prefix === null ||
                    (routePath !== null && routePath.startsWith(active.prefix))) {
                    result.push(...active.middleware);
                }
            }
            return result;
        }
        for (const entry of entries) {
            if (entry.kind === 'use') {
                const use = entry.data;
                const mountMiddleware = [];
                const mountedChildren = [];
                for (const arg of use.args) {
                    if (arg.kind === 'identifier') {
                        const target = resolveRouterTarget(body.file, arg.name, fileMap);
                        if (target) {
                            mountedChildren.push(target);
                            continue;
                        }
                    }
                    mountMiddleware.push(arg.name);
                }
                if (mountedChildren.length > 0) {
                    const baseMiddleware = middlewareAt(use.prefix);
                    const childPrefix = joinUrlPaths(prefix, use.prefix ?? '');
                    for (const child of mountedChildren) {
                        const childFile = fileMap.get(child.file);
                        if (!childFile)
                            continue;
                        walkBody({
                            file: child.file,
                            ownerName: child.ownerName,
                            visitKey: routerKey(child.file, child.ownerName),
                            uses: childFile.uses,
                            routes: childFile.routes,
                            appCalls: childFile.appCalls,
                        }, childPrefix, [...baseMiddleware, ...mountMiddleware], nextVisited);
                    }
                }
                else if (mountMiddleware.length > 0) {
                    activeUses.push({ prefix: use.prefix, middleware: mountMiddleware });
                }
            }
            else if (entry.kind === 'route') {
                const route = entry.data;
                routes.push({
                    method: route.method,
                    path: joinUrlPaths(prefix, route.path),
                    file: route.file,
                    line: route.line,
                    middleware: [...middlewareAt(route.path), ...route.middleware],
                    handler: route.handler,
                    notes: route.notes,
                });
            }
            else {
                const appCall = entry.data;
                const fnRef = resolveFunctionTarget(body.file, appCall.calleeName, fileMap);
                if (!fnRef || appCall.argIndex >= fnRef.fnDef.params.length) {
                    unsupported.push({
                        file: appCall.file,
                        line: appCall.line,
                        reason: `Unresolvable call passing ${appCall.ownerName} to ${appCall.calleeName}()`,
                    });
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
                walkBody({
                    file: fnRef.file,
                    ownerName: boundParam,
                    visitKey: `${fnRef.file}#fn:${fnRef.fnDef.id}:${boundParam}`,
                    uses: fnRef.fnDef.uses,
                    routes: fnRef.fnDef.routes,
                    appCalls: fnRef.fnDef.appCalls,
                }, prefix, middlewareAt(null), nextVisited);
            }
        }
    }
    for (const extracted of fileMap.values()) {
        for (const ownerName of extracted.routerVars) {
            const key = routerKey(extracted.file, ownerName);
            if (!mountedTargets.has(key)) {
                walkBody({
                    file: extracted.file,
                    ownerName,
                    visitKey: key,
                    uses: extracted.uses,
                    routes: extracted.routes,
                    appCalls: extracted.appCalls,
                }, '', [], new Set());
            }
        }
    }
    return { routes, unsupported };
}
