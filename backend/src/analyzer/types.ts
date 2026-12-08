export interface RouteInfo {
  method: string;
  path: string;
  file: string;
  line: number;
  middleware: string[];
  handler: string;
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
  middleware: string[];
  handler: string;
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

export type UseArg =
  | { kind: 'identifier'; name: string }
  | { kind: 'middleware'; name: string };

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
  routes: RawRoute[];
  uses: RawUse[];
  appCalls: RawAppCall[];
  functions: Map<string, FunctionDef>;
  unsupported: UnsupportedItem[];
}
