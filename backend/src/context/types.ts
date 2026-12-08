export type ContextCallableRef =
  | {
      status: 'resolved';
      name: string;
      sourceId: string;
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

export interface ContextRoute {
  method: string;
  path: string;
  file: string;
  line: number;
  middleware: ContextCallableRef[];
  handler: ContextCallableRef;
}

export interface SourceBlock {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  wrappedSource: string;
}

export interface ContextResult {
  delimiter: string;
  routes: ContextRoute[];
  sources: Record<string, SourceBlock>;
}
