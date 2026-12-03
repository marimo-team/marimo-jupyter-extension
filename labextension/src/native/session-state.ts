import {
  type AnalysisOutput,
  type CellOutput,
  type DocumentOutput,
  type NotebookOutput,
  type RuntimeOutput,
  type Atom,
  type ConnectionStatus,
  type Executions,
  type NotebookReplica,
  atom,
} from './upstream/editor';

const emptyCells: ReadonlyMap<string, CellOutput> = new Map();

interface SessionSnapshot {
  readonly connection: ConnectionStatus;
  readonly generation: number;
  readonly notebook: NotebookOutput | null;
  readonly document: DocumentOutput | null;
  readonly cells: ReadonlyMap<string, CellOutput>;
  readonly runtime: RuntimeOutput | null;
  readonly analysis: AnalysisOutput | null;
  readonly executions: Executions;
}

/** The Lab view reads one consistent snapshot from marimo's editor replica. */
export function sessionSnapshot(
  replica: NotebookReplica,
): Atom<SessionSnapshot> {
  return atom((get) => {
    const shown = get(replica.shownDocumentAtom);
    const analysis = get(replica.analysisAtom);
    return {
      connection: get(replica.connectionAtom),
      generation: get(replica.generationAtom),
      notebook: get(replica.notebookAtom),
      document: shown?.revision ?? null,
      cells: shown?.cells ?? emptyCells,
      runtime: get(replica.runtimeAtom),
      analysis: analysis?.freshness === 'current' ? analysis.analysis : null,
      executions: get(replica.executionsAtom),
    };
  });
}

export interface SessionState extends SessionSnapshot {
  readonly phase: 'connecting' | 'ready' | 'closed' | 'error';
  readonly readOnly: boolean;
  readonly canInteract: boolean;
  readonly takingOver: boolean;
  readonly error: Error | null;
  readonly widgetGeneration: number;
  readonly conflictedCells: ReadonlySet<string>;
}
