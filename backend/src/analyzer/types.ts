export type CallableLocation =
  | {
      status: 'resolved';
      name: string;
      file: string;
      startLine: number;
      endLine: number;
    }
  | {
      status: 'external';
      name: string;
      package: string;
    }
  | {
      status: 'unresolved';
      name: string;
      reason: string;
    };

export interface SourceSpan {
  file: string;
  startLine: number;
  endLine: number;
}

export interface CallableRef {
  name: string;
  originFile: string;
  inlineLoc?: SourceSpan;
}

export interface RouteInfo {
  method: string;
  path: string;
  file: string;
  line: number;
  middleware: string[];
  handler: string;
  middlewareLocations: CallableLocation[];
  handlerLocation: CallableLocation;
  notes: string;
}

export interface UnsupportedItem {
  file: string;
  line: number;
  reason: string;
}

export interface AnalyzeStats {
  parsedFiles: number;
  unparsedFiles: number;
  totalFiles: number;
}

export interface AnalyzeResult {
  routes: RouteInfo[];
  unsupported: UnsupportedItem[];
  stats: AnalyzeStats;
}

export interface RawRoute {
  ownerName: string;
  method: string;
  path: string;
  file: string;
  line: number;
  middleware: CallableRef[];
  handler: CallableRef;
  notes: string;
  order: number;
}

export interface RawUse {
  ownerName: string;
  prefix: string | null;
  args: UseArg[];
  file: string;
  line: number;
  order: number;
}

export interface RawAppCall {
  calleeName: string;
  argIndex: number;
  ownerName: string;
  file: string;
  line: number;
  order: number;
}

export interface FunctionDef {
  id: string;
  params: string[];
  routes: RawRoute[];
  uses: RawUse[];
  appCalls: RawAppCall[];
}

export interface ConstructorDef {
  name: string;
  methods: Map<string, { startLine: number; endLine: number } | string>;
}

export type UseArg =
  | { kind: 'identifier'; ref: CallableRef }
  | { kind: 'middleware'; ref: CallableRef };

export interface ImportBinding {
  localName: string;
  importedName: string; // 'default' or named export
  source: string;
}

export interface ExtractedFile {
  file: string;
  routerVars: Set<string>;
  defaultExport: string | null;
  namedExports: Map<string, string>;
  imports: Map<string, ImportBinding>;
  symbolLocations: Map<string, SourceSpan>;
  aliases: Map<string, string>;
  instances: Map<string, string>;
  constructors: Map<string, ConstructorDef>;
  objectProps: Map<string, Map<string, SourceSpan | string>>;
  routes: RawRoute[];
  uses: RawUse[];
  appCalls: RawAppCall[];
  functions: Map<string, FunctionDef>;
  unsupported: UnsupportedItem[];
}
