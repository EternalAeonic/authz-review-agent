import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import type {
  CallableRef,
  ConstructorDef,
  ExtractedFile,
  FunctionDef,
  ImportBinding,
  RawAppCall,
  RawRoute,
  RawUse,
  SourceSpan,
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

function spanFromNode(file: string, node: t.Node): SourceSpan | undefined {
  if (!node.loc) return undefined;
  return {
    file,
    startLine: node.loc.start.line,
    endLine: node.loc.end.line,
  };
}

function describeCallable(
  node: t.Node,
  file: string,
  line: number,
  unsupported: UnsupportedItem[],
): { items: CallableRef[]; ok: boolean } {
  if (t.isArrayExpression(node)) {
    const collected: CallableRef[] = [];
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
    return { items: [{ name: node.name, originFile: file }], ok: true };
  }

  if (t.isMemberExpression(node)) {
    const dotted = getDottedName(node);
    if (dotted) {
      return { items: [{ name: dotted, originFile: file }], ok: true };
    }
    unsupported.push({ file, line, reason: 'Computed member expression in middleware/handler' });
    return { items: [], ok: false };
  }

  if (t.isCallExpression(node)) {
    const calleeName = getDottedName(node.callee);
    if (calleeName) {
      return { items: [{ name: calleeName, originFile: file }], ok: true };
    }
    unsupported.push({ file, line, reason: 'Unresolvable call expression in middleware/handler' });
    return { items: [], ok: false };
  }

  if (t.isArrowFunctionExpression(node)) {
    return {
      items: [{ name: '<inline>', originFile: file, inlineLoc: spanFromNode(file, node) }],
      ok: true,
    };
  }

  if (t.isFunctionExpression(node)) {
    return {
      items: [
        {
          name: node.id?.name ?? '<inline>',
          originFile: file,
          inlineLoc: spanFromNode(file, node),
        },
      ],
      ok: true,
    };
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

function extractParamNames(fnNode: t.Function): string[] {
  return fnNode.params.map((p) => (t.isIdentifier(p) ? p.name : ''));
}

function extractClassConstructor(
  name: string,
  classNode: t.Class,
): ConstructorDef {
  const methods = new Map<string, { startLine: number; endLine: number } | string>();
  for (const elem of classNode.body.body) {
    if (t.isClassMethod(elem) && t.isIdentifier(elem.key) && elem.loc) {
      methods.set(elem.key.name, {
        startLine: elem.loc.start.line,
        endLine: elem.loc.end.line,
      });
    } else if (
      t.isClassProperty(elem) &&
      t.isIdentifier(elem.key) &&
      elem.value
    ) {
      if (
        (t.isArrowFunctionExpression(elem.value) || t.isFunctionExpression(elem.value)) &&
        elem.value.loc
      ) {
        methods.set(elem.key.name, {
          startLine: elem.value.loc.start.line,
          endLine: elem.value.loc.end.line,
        });
      } else if (t.isIdentifier(elem.value)) {
        methods.set(elem.key.name, elem.value.name);
      }
    }
  }
  return { name, methods };
}

function extractThisMethodsFromFunction(
  name: string,
  fnNode: t.Function,
): ConstructorDef | null {
  if (!t.isBlockStatement(fnNode.body)) return null;
  const methods = new Map<string, { startLine: number; endLine: number } | string>();

  for (const stmt of fnNode.body.body) {
    if (!t.isExpressionStatement(stmt) || !t.isAssignmentExpression(stmt.expression)) {
      continue;
    }
    const { left, right } = stmt.expression;
    if (
      !t.isMemberExpression(left) ||
      !t.isThisExpression(left.object) ||
      left.computed ||
      !t.isIdentifier(left.property)
    ) {
      continue;
    }

    if (
      (t.isFunctionExpression(right) || t.isArrowFunctionExpression(right)) &&
      right.loc
    ) {
      methods.set(left.property.name, {
        startLine: right.loc.start.line,
        endLine: right.loc.end.line,
      });
    } else if (t.isIdentifier(right)) {
      methods.set(left.property.name, right.name);
    }
  }

  return methods.size > 0 ? { name, methods } : null;
}

export function extractFile(ast: t.File, file: string): ExtractedFile {
  const routerVars = new Set<string>();
  let defaultExport: string | null = null;
  const namedExports = new Map<string, string>();
  const imports = new Map<string, ImportBinding>();
  const symbolLocations = new Map<string, SourceSpan>();
  const aliases = new Map<string, string>();
  const instances = new Map<string, string>();
  const constructors = new Map<string, ConstructorDef>();
  const objectProps = new Map<string, Map<string, SourceSpan | string>>();
  const routes: RawRoute[] = [];
  const uses: RawUse[] = [];
  const appCalls: RawAppCall[] = [];
  const functions = new Map<string, FunctionDef>();
  const unsupported: UnsupportedItem[] = [];
  let orderCounter = 0;
  let fnCounter = 0;

  const fnStack: FunctionDef[] = [];
  const trackedFnNodes = new WeakMap<t.Node, FunctionDef>();

  function activeScope(): {
    owners: Set<string>;
    routes: RawRoute[];
    uses: RawUse[];
    appCalls: RawAppCall[];
  } {
    const currentFn = fnStack[fnStack.length - 1];
    if (currentFn) {
      return {
        owners: new Set(currentFn.params.filter((p) => p.length > 0)),
        routes: currentFn.routes,
        uses: currentFn.uses,
        appCalls: currentFn.appCalls,
      };
    }
    return {
      owners: routerVars,
      routes,
      uses,
      appCalls,
    };
  }

  function registerFunction(fnNode: t.Function, preferredId?: string): FunctionDef {
    const existing = trackedFnNodes.get(fnNode);
    if (existing) return existing;

    const id =
      preferredId ??
      (t.isFunctionDeclaration(fnNode) && fnNode.id ? fnNode.id.name : `#fn${fnCounter++}`);
    const fnDef: FunctionDef = {
      id,
      params: extractParamNames(fnNode),
      routes: [],
      uses: [],
      appCalls: [],
    };
    functions.set(id, fnDef);
    trackedFnNodes.set(fnNode, fnDef);

    const span = spanFromNode(file, fnNode);
    if (span) {
      symbolLocations.set(id, span);
    }

    const ctor = extractThisMethodsFromFunction(id, fnNode);
    if (ctor) {
      constructors.set(id, ctor);
    }

    return fnDef;
  }

  function recordRouteCall(
    ownerName: string,
    method: string,
    routePath: string,
    handlerArgs: t.Node[],
    line: number,
    notes = '',
  ): void {
    const flatRefs: CallableRef[] = [];
    for (const arg of handlerArgs) {
      if (t.isSpreadElement(arg)) {
        unsupported.push({ file, line, reason: 'Spread argument in route registration' });
        return;
      }
      const res = describeCallable(arg, file, line, unsupported);
      if (!res.ok) return;
      flatRefs.push(...res.items);
    }

    if (flatRefs.length === 0) {
      unsupported.push({
        file,
        line,
        reason: `Route ${method.toUpperCase()} ${routePath} has no handler`,
      });
      return;
    }

    const handler = flatRefs[flatRefs.length - 1];
    const middleware = flatRefs.slice(0, -1);

    activeScope().routes.push({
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
    if (!activeScope().owners.has(ownerName)) return false;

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

    ClassDeclaration(path) {
      if (path.node.id) {
        constructors.set(path.node.id.name, extractClassConstructor(path.node.id.name, path.node));
      }
    },

    FunctionDeclaration: {
      enter(path) {
        if (
          path.parentPath.isProgram() ||
          path.parentPath.isExportDefaultDeclaration() ||
          path.parentPath.isExportNamedDeclaration()
        ) {
          const fnDef = registerFunction(path.node);
          fnStack.push(fnDef);
        }
      },
      exit(path) {
        const fnDef = trackedFnNodes.get(path.node);
        if (fnDef && fnStack[fnStack.length - 1] === fnDef) {
          fnStack.pop();
        }
      },
    },

    'FunctionExpression|ArrowFunctionExpression': {
      enter(path) {
        const parent = path.parentPath;
        if (!parent) return;
        if (parent.isExportDefaultDeclaration()) {
          const fnDef = registerFunction(path.node as t.Function, '#default');
          defaultExport = fnDef.id;
          fnStack.push(fnDef);
          return;
        }
        if (parent.isVariableDeclarator() && t.isIdentifier(parent.node.id)) {
          const grand = parent.parentPath?.parentPath;
          if (grand && (grand.isProgram() || grand.isExportNamedDeclaration())) {
            const fnDef = registerFunction(path.node as t.Function, parent.node.id.name);
            fnStack.push(fnDef);
            return;
          }
        }
        if (
          parent.isAssignmentExpression() &&
          t.isMemberExpression(parent.node.left) &&
          t.isIdentifier(parent.node.left.object, { name: 'module' }) &&
          t.isIdentifier(parent.node.left.property, { name: 'exports' })
        ) {
          const fnDef = registerFunction(path.node as t.Function, '#default');
          defaultExport = fnDef.id;
          fnStack.push(fnDef);
        }
      },
      exit(path) {
        const fnDef = trackedFnNodes.get(path.node);
        if (fnDef && fnStack[fnStack.length - 1] === fnDef) {
          fnStack.pop();
        }
      },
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
        return;
      }

      if (t.isIdentifier(id) && init) {
        if (t.isNewExpression(init)) {
          const ctorName = getDottedName(init.callee);
          if (ctorName) {
            instances.set(id.name, ctorName);
          }
          return;
        }

        if (t.isClassExpression(init)) {
          constructors.set(id.name, extractClassConstructor(id.name, init));
          return;
        }

        if (t.isObjectExpression(init)) {
          const props = new Map<string, SourceSpan | string>();
          for (const prop of init.properties) {
            if (t.isObjectProperty(prop) && t.isIdentifier(prop.key)) {
              if (
                (t.isArrowFunctionExpression(prop.value) || t.isFunctionExpression(prop.value)) &&
                prop.value.loc
              ) {
                props.set(prop.key.name, {
                  file,
                  startLine: prop.value.loc.start.line,
                  endLine: prop.value.loc.end.line,
                });
              } else if (t.isIdentifier(prop.value)) {
                props.set(prop.key.name, prop.value.name);
              }
            } else if (t.isObjectMethod(prop) && t.isIdentifier(prop.key) && prop.loc) {
              props.set(prop.key.name, {
                file,
                startLine: prop.loc.start.line,
                endLine: prop.loc.end.line,
              });
            }
          }
          if (props.size > 0) {
            objectProps.set(id.name, props);
          }
          return;
        }

        const dotted = getDottedName(init);
        if (dotted) {
          aliases.set(id.name, dotted);
        }
      } else if (t.isObjectPattern(id) && init) {
        const baseName = getDottedName(init);
        if (baseName) {
          for (const prop of id.properties) {
            if (
              t.isObjectProperty(prop) &&
              t.isIdentifier(prop.key) &&
              t.isIdentifier(prop.value)
            ) {
              aliases.set(prop.value.name, `${baseName}.${prop.key.name}`);
            }
          }
        }
      }
    },

    ExportDefaultDeclaration(path) {
      const decl = path.node.declaration;
      if (t.isIdentifier(decl)) {
        defaultExport = decl.name;
      } else if (t.isFunctionDeclaration(decl)) {
        const fnDef = registerFunction(decl, decl.id?.name ?? '#default');
        defaultExport = fnDef.id;
      } else if (t.isClassDeclaration(decl)) {
        const name = decl.id?.name ?? '#default';
        constructors.set(name, extractClassConstructor(name, decl));
        defaultExport = name;
      }
    },

    ExportNamedDeclaration(path) {
      if (t.isVariableDeclaration(path.node.declaration)) {
        for (const decl of path.node.declaration.declarations) {
          if (t.isIdentifier(decl.id)) {
            if (isRouterInit(decl.init)) {
              routerVars.add(decl.id.name);
              namedExports.set(decl.id.name, decl.id.name);
            } else if (
              t.isArrowFunctionExpression(decl.init) ||
              t.isFunctionExpression(decl.init) ||
              t.isClassExpression(decl.init)
            ) {
              namedExports.set(decl.id.name, decl.id.name);
            }
          }
        }
      } else if (t.isFunctionDeclaration(path.node.declaration) && path.node.declaration.id) {
        const name = path.node.declaration.id.name;
        namedExports.set(name, name);
      } else if (t.isClassDeclaration(path.node.declaration) && path.node.declaration.id) {
        const name = path.node.declaration.id.name;
        namedExports.set(name, name);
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
      const scope = activeScope();

      if (t.isMemberExpression(node.callee)) {
        if (
          node.callee.computed &&
          t.isIdentifier(node.callee.object) &&
          scope.owners.has(node.callee.object.name)
        ) {
          unsupported.push({ file, line, reason: 'Dynamic method call on router/app' });
          return;
        }

        if (t.isIdentifier(node.callee.property)) {
          const propName = node.callee.property.name;

          if (
            (propName === 'resource' || propName === 'auto') &&
            t.isIdentifier(node.callee.object) &&
            /finale|epilogue/i.test(node.callee.object.name)
          ) {
            unsupported.push({
              file,
              line,
              reason: `Auto-generated routes via ${node.callee.object.name}.${propName}`,
            });
            return;
          }

          if (HTTP_METHODS.has(propName) && !t.isIdentifier(node.callee.object)) {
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

          if (t.isIdentifier(node.callee.object) && scope.owners.has(node.callee.object.name)) {
            const ownerName = node.callee.object.name;

            if (HTTP_METHODS.has(propName)) {
              const firstArg = node.arguments[0];
              if (!firstArg) {
                unsupported.push({
                  file,
                  line,
                  reason: `Missing path in ${ownerName}.${propName}()`,
                });
                return;
              }
              const routePath = getStaticString(firstArg);
              if (routePath === null) {
                unsupported.push({
                  file,
                  line,
                  reason: `Dynamic path in ${ownerName}.${propName}()`,
                });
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
                  unsupported.push({
                    file,
                    line,
                    reason: `Spread argument in ${ownerName}.use()`,
                  });
                  return;
                }
                if (t.isIdentifier(arg)) {
                  useArgs.push({
                    kind: 'identifier',
                    ref: { name: arg.name, originFile: file },
                  });
                  continue;
                }
                const res = describeCallable(arg, file, line, unsupported);
                if (!res.ok) return;
                for (const ref of res.items) {
                  useArgs.push({ kind: 'middleware', ref });
                }
              }

              scope.uses.push({
                ownerName,
                prefix,
                args: useArgs,
                file,
                line,
                order: orderCounter++,
              });
              return;
            }

            return;
          }
        }
      }

      for (let i = 0; i < node.arguments.length; i++) {
        const arg = node.arguments[i];
        if (t.isIdentifier(arg) && scope.owners.has(arg.name)) {
          const calleeName = getDottedName(node.callee);
          if (!calleeName) {
            unsupported.push({
              file,
              line,
              reason: `Unresolvable call passing ${arg.name}`,
            });
            continue;
          }
          scope.appCalls.push({
            calleeName,
            argIndex: i,
            ownerName: arg.name,
            file,
            line,
            order: orderCounter++,
          });
        }
      }
    },
  });

  return {
    file,
    routerVars,
    defaultExport,
    namedExports,
    imports,
    symbolLocations,
    aliases,
    instances,
    constructors,
    objectProps,
    routes,
    uses,
    appCalls,
    functions,
    unsupported,
  };
}
