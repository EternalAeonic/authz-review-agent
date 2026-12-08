import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import type {
  ExtractedFile,
  ImportBinding,
  RawRoute,
  RawUse,
  UnsupportedItem,
  UseArg,
} from './types.js';

const traverse =
  ((_traverse as unknown as { default?: typeof _traverse.default }).default ??
    _traverse) as typeof _traverse.default;

const HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'head',
  'all',
]);

function getDottedName(node: t.Node): string | null {
  if (t.isIdentifier(node)) {
    return node.name;
  }
  if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.property)) {
    const obj = getDottedName(node.object);
    return obj ? `${obj}.${node.property.name}` : null;
  }
  return null;
}

function getStaticString(node: t.Node): string | null {
  if (t.isStringLiteral(node)) {
    return node.value;
  }
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  }
  return null;
}

function describeCallable(
  node: t.Node,
  file: string,
  line: number,
  unsupported: UnsupportedItem[],
): { items: string[]; ok: boolean } {
  if (t.isArrayExpression(node)) {
    const collected: string[] = [];
    for (const elem of node.elements) {
      if (!elem || t.isSpreadElement(elem)) {
        unsupported.push({ file, line, reason: 'Spread or hole in middleware array' });
        return { items: [], ok: false };
      }
      const sub = describeCallable(elem, file, line, unsupported);
      if (!sub.ok) return { items: [], ok: false };
      collected.push(...sub.items);
    }
    return { items: collected, ok: true };
  }

  if (t.isIdentifier(node)) {
    return { items: [node.name], ok: true };
  }

  if (t.isMemberExpression(node)) {
    const dotted = getDottedName(node);
    if (dotted) {
      return { items: [dotted], ok: true };
    }
    unsupported.push({ file, line, reason: 'Computed member expression in middleware/handler' });
    return { items: [], ok: false };
  }

  if (t.isCallExpression(node)) {
    const calleeName = getDottedName(node.callee);
    if (calleeName) {
      return { items: [calleeName], ok: true };
    }
    unsupported.push({ file, line, reason: 'Unresolvable call expression in middleware/handler' });
    return { items: [], ok: false };
  }

  if (t.isArrowFunctionExpression(node)) {
    return { items: ['<inline>'], ok: true };
  }

  if (t.isFunctionExpression(node)) {
    return { items: [node.id?.name ?? '<inline>'], ok: true };
  }

  unsupported.push({
    file,
    line,
    reason: `Unsupported middleware/handler expression (${node.type})`,
  });
  return { items: [], ok: false };
}

function isRouterInit(node: t.Node | null | undefined): boolean {
  if (!node || !t.isCallExpression(node)) return false;
  const callee = getDottedName(node.callee);
  return callee === 'express' || callee === 'express.Router' || callee === 'Router';
}

function recordRequireBindings(
  id: t.LVal | t.VoidPattern,
  source: string,
  imports: Map<string, ImportBinding>,
): void {
  if (t.isIdentifier(id)) {
    imports.set(id.name, { localName: id.name, importedName: 'default', source });
    return;
  }
  if (t.isObjectPattern(id)) {
    for (const prop of id.properties) {
      if (
        t.isObjectProperty(prop) &&
        t.isIdentifier(prop.key) &&
        t.isIdentifier(prop.value)
      ) {
        imports.set(prop.value.name, {
          localName: prop.value.name,
          importedName: prop.key.name,
          source,
        });
      }
    }
  }
}

export function extractFile(ast: t.File, file: string): ExtractedFile {
  const routerVars = new Set<string>();
  let defaultExport: string | null = null;
  const namedExports = new Map<string, string>();
  const imports = new Map<string, ImportBinding>();
  const routes: RawRoute[] = [];
  const uses: RawUse[] = [];
  const unsupported: UnsupportedItem[] = [];
  let orderCounter = 0;

  function recordRouteCall(
    ownerName: string,
    method: string,
    routePath: string,
    handlerArgs: t.Node[],
    line: number,
    notes = '',
  ): void {
    const flatNames: string[] = [];
    for (const arg of handlerArgs) {
      if (t.isSpreadElement(arg)) {
        unsupported.push({ file, line, reason: 'Spread argument in route registration' });
        return;
      }
      const res = describeCallable(arg, file, line, unsupported);
      if (!res.ok) return;
      flatNames.push(...res.items);
    }

    if (flatNames.length === 0) {
      unsupported.push({ file, line, reason: `Route ${method.toUpperCase()} ${routePath} has no handler` });
      return;
    }

    const handler = flatNames[flatNames.length - 1];
    const middleware = flatNames.slice(0, -1);

    routes.push({
      ownerName,
      method: method.toUpperCase(),
      path: routePath,
      file,
      line,
      middleware,
      handler,
      notes,
      order: orderCounter++,
    });
  }

  function processRouteChain(
    calleeNode: t.CallExpression,
    chainCalls: Array<{ method: string; args: t.Node[]; line: number }>,
  ): boolean {
    if (!t.isMemberExpression(calleeNode.callee) || !t.isIdentifier(calleeNode.callee.property)) {
      return false;
    }
    if (calleeNode.callee.property.name !== 'route') return false;
    if (!t.isIdentifier(calleeNode.callee.object)) return false;

    const ownerName = calleeNode.callee.object.name;
    if (!routerVars.has(ownerName)) return false;

    const line = calleeNode.loc?.start.line ?? 1;
    const firstArg = calleeNode.arguments[0];
    const routePath = firstArg ? getStaticString(firstArg) : null;
    if (routePath === null) {
      unsupported.push({ file, line, reason: 'Dynamic or missing path in .route()' });
      return true;
    }

    for (const call of chainCalls) {
      recordRouteCall(ownerName, call.method, routePath, call.args, call.line);
    }
    return true;
  }

  traverse(ast, {
    ImportDeclaration(path) {
      const source = path.node.source.value;
      for (const spec of path.node.specifiers) {
        if (t.isImportDefaultSpecifier(spec)) {
          imports.set(spec.local.name, {
            localName: spec.local.name,
            importedName: 'default',
            source,
          });
        } else if (t.isImportSpecifier(spec) && t.isIdentifier(spec.imported)) {
          imports.set(spec.local.name, {
            localName: spec.local.name,
            importedName: spec.imported.name,
            source,
          });
        }
      }
    },

    VariableDeclarator(path) {
      const { id, init } = path.node;
      if (t.isIdentifier(id) && isRouterInit(init)) {
        routerVars.add(id.name);
        return;
      }
      if (
        init &&
        t.isCallExpression(init) &&
        t.isIdentifier(init.callee, { name: 'require' }) &&
        init.arguments.length === 1 &&
        t.isStringLiteral(init.arguments[0])
      ) {
        recordRequireBindings(id, init.arguments[0].value, imports);
      }
    },

    ExportDefaultDeclaration(path) {
      if (t.isIdentifier(path.node.declaration)) {
        defaultExport = path.node.declaration.name;
      }
    },

    ExportNamedDeclaration(path) {
      if (t.isVariableDeclaration(path.node.declaration)) {
        for (const decl of path.node.declaration.declarations) {
          if (t.isIdentifier(decl.id) && isRouterInit(decl.init)) {
            routerVars.add(decl.id.name);
            namedExports.set(decl.id.name, decl.id.name);
          }
        }
      }
      for (const spec of path.node.specifiers) {
        if (t.isExportSpecifier(spec) && t.isIdentifier(spec.exported)) {
          namedExports.set(spec.exported.name, spec.local.name);
        }
      }
    },

    AssignmentExpression(path) {
      const { left, right } = path.node;
      if (
        t.isMemberExpression(left) &&
        t.isIdentifier(left.object, { name: 'module' }) &&
        t.isIdentifier(left.property, { name: 'exports' })
      ) {
        if (t.isIdentifier(right)) {
          defaultExport = right.name;
        } else if (t.isObjectExpression(right)) {
          for (const prop of right.properties) {
            if (t.isObjectProperty(prop) && t.isIdentifier(prop.key) && t.isIdentifier(prop.value)) {
              namedExports.set(prop.key.name, prop.value.name);
            }
          }
        }
      }
    },

    CallExpression(path) {
      const node = path.node;
      const line = node.loc?.start.line ?? 1;

      if (!t.isMemberExpression(node.callee)) return;

      // Flag dynamic method calls on known routers, e.g. router[method](...)
      if (node.callee.computed && t.isIdentifier(node.callee.object) && routerVars.has(node.callee.object.name)) {
        unsupported.push({ file, line, reason: 'Dynamic method call on router/app' });
        return;
      }

      if (!t.isIdentifier(node.callee.property)) return;
      const propName = node.callee.property.name;

      // Detect finale-rest / epilogue auto-generated routes
      if (
        (propName === 'resource' || propName === 'auto') &&
        t.isIdentifier(node.callee.object) &&
        /finale|epilogue/i.test(node.callee.object.name)
      ) {
        unsupported.push({ file, line, reason: `Auto-generated routes via ${node.callee.object.name}.${propName}` });
        return;
      }

      // Handle chained .route('/x').get(...).post(...) from the outermost call only
      if (HTTP_METHODS.has(propName) && !t.isIdentifier(node.callee.object)) {
        // Only process at the top of the chain (avoid double-processing inner calls)
        if (
          t.isMemberExpression(path.parent) &&
          path.parent.object === node &&
          t.isIdentifier(path.parent.property) &&
          HTTP_METHODS.has(path.parent.property.name)
        ) {
          return;
        }

        const chainCalls: Array<{ method: string; args: t.Node[]; line: number }> = [];
        let cursor: t.Expression = node;
        while (
          t.isCallExpression(cursor) &&
          t.isMemberExpression(cursor.callee) &&
          t.isIdentifier(cursor.callee.property) &&
          HTTP_METHODS.has(cursor.callee.property.name)
        ) {
          chainCalls.unshift({
            method: cursor.callee.property.name,
            args: cursor.arguments,
            line: cursor.callee.property.loc?.start.line ?? cursor.loc?.start.line ?? line,
          });
          cursor = cursor.callee.object;
        }

        if (t.isCallExpression(cursor) && processRouteChain(cursor, chainCalls)) {
          return;
        }
      }

      if (!t.isIdentifier(node.callee.object)) return;
      const ownerName = node.callee.object.name;
      if (!routerVars.has(ownerName)) return;

      if (HTTP_METHODS.has(propName)) {
        const firstArg = node.arguments[0];
        if (!firstArg) {
          unsupported.push({ file, line, reason: `Missing path in ${ownerName}.${propName}()` });
          return;
        }
        const routePath = getStaticString(firstArg);
        if (routePath === null) {
          unsupported.push({ file, line, reason: `Dynamic path in ${ownerName}.${propName}()` });
          return;
        }
        recordRouteCall(ownerName, propName, routePath, node.arguments.slice(1), line);
        return;
      }

      if (propName === 'use') {
        if (node.arguments.length === 0) return;

        let prefix: string | null = null;
        let argStart = 0;

        const firstArg = node.arguments[0];
        const maybePrefix = getStaticString(firstArg);
        if (maybePrefix !== null) {
          prefix = maybePrefix;
          argStart = 1;
        } else if (
          t.isTemplateLiteral(firstArg) ||
          t.isBinaryExpression(firstArg) ||
          t.isRegExpLiteral(firstArg)
        ) {
          unsupported.push({ file, line, reason: `Dynamic prefix in ${ownerName}.use()` });
          return;
        }

        const useArgs: UseArg[] = [];
        for (const arg of node.arguments.slice(argStart)) {
          if (t.isSpreadElement(arg)) {
            unsupported.push({ file, line, reason: `Spread argument in ${ownerName}.use()` });
            return;
          }
          if (t.isIdentifier(arg)) {
            useArgs.push({ kind: 'identifier', name: arg.name });
            continue;
          }
          const res = describeCallable(arg, file, line, unsupported);
          if (!res.ok) return;
          for (const name of res.items) {
            useArgs.push({ kind: 'middleware', name });
          }
        }

        uses.push({
          ownerName,
          prefix,
          args: useArgs,
          file,
          line,
          order: orderCounter++,
        });
      }
    },
  });

  return {
    file,
    routerVars,
    defaultExport,
    namedExports,
    imports,
    routes,
    uses,
    unsupported,
  };
}
