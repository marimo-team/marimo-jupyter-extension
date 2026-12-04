import { ServerConnection } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import { createMarimoSessionId } from '../scratch-notebook';
import {
  type CellConfigOutput,
  type CellInput,
  type CellOutput,
  type DocumentEdit,
  type DocumentOutput,
  type HostResult as Result,
  type NotebookBackend,
  NotebookClient,
  atom,
  createDocumentModel,
  createNotebookReplica,
  createStore,
  idempotencyKey,
} from './upstream/editor';
import { type SessionState, sessionSnapshot } from './session-state';
import {
  type SessionTransport,
  notebookUrl,
  requestUrl,
  sessionTransport,
} from './session-transport';

export type { SessionState } from './session-state';
export type { SessionTransport } from './session-transport';

export interface WidgetNotification {
  readonly op: string;
  readonly [key: string]: unknown;
}

interface Draft {
  readonly baseEtag: string;
  readonly baseCode: string;
  readonly code: string;
}

export interface NativeSessionOptions {
  readonly baseUrl: string;
  readonly file: string;
  readonly sessionId?: string;
  readonly transport?: SessionTransport;
  readonly kiosk?: boolean;
  readonly draftKey?: string;
  readonly settings?: ServerConnection.ISettings;
}

interface ServerProblem {
  readonly title: string;
  readonly type: string;
  readonly status: number;
  readonly detail?: string;
}

export class NativeCompatibilityError extends Error {
  constructor(readonly editorUrl: string) {
    super(
      'The native editor requires marimo 0.26.0 or newer and the matching Jupyter extension host adapter.',
    );
    this.name = 'NativeCompatibilityError';
  }
}

export class HostProblemError extends Error {
  constructor(readonly problem: ServerProblem) {
    super(problem.detail || problem.title);
    this.name = 'HostProblemError';
  }
}

function responseValue<T>(result: Result<T, ServerProblem>): T {
  if (!result.ok) {
    throw new HostProblemError(result.problem);
  }
  return result.data;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function isDraft(value: unknown): value is Draft {
  const draft = object(value);
  return (
    typeof draft?.code === 'string' &&
    typeof draft.baseCode === 'string' &&
    typeof draft.baseEtag === 'string'
  );
}

function message(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Owns one editor connection and adapts its host and widget events for Lab. */
export class NativeSession {
  readonly changed = new Signal<this, void>(this);
  readonly widgetNotification = new Signal<this, WidgetNotification>(this);

  private readonly baseUrl: URL;
  private readonly settings: ServerConnection.ISettings;
  private transport?: SessionTransport;
  private opening = false;
  private readonly drafts = new Map<string, Draft>();
  /** Text already accepted by the host but not yet saved to the backing file. */
  private readonly acknowledged = new Map<string, Draft>();
  private journalKey: string;
  private readonly defaultJournal: boolean;
  private editorId: string;
  private currentFile: string;
  private kiosk: boolean;
  private disposed = false;
  private canEdit = false;
  private canInteract = false;
  private takingOver = false;
  private capabilitiesKnown = false;
  private phase: SessionState['phase'] = 'connecting';
  private error: Error | null = null;
  private readonly store = createStore();
  private readonly replica = createNotebookReplica(this.store);
  private readonly snapshot = sessionSnapshot(this.replica);
  private readonly editor = createDocumentModel({
    store: this.store,
    ...this.replica,
    // A replay keeps the last document for display. Submit once the stream is live again.
    documentAtom: atom((get) =>
      get(this.replica.notebookAtom) ? get(this.replica.documentAtom) : null,
    ),
  });
  private detach?: () => void;
  private editing?: AbortController;
  private recovering = false;
  private restoreSource = false;
  private reverting = false;
  private runtimeId?: string;
  private readonly sending = new Map<string, string>();
  private readonly recoveryCells = new Map<string, string>();
  private unsubscribe: () => void;
  private unsubscribeStatus: () => void;
  private widgetGeneration = 0;
  private requests = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(options: NativeSessionOptions) {
    this.unsubscribe = this.store.sub(this.snapshot, () =>
      this.updateSnapshot(),
    );
    this.unsubscribeStatus = this.store.sub(this.editor.syncStatusAtom, () =>
      this.changed.emit(),
    );
    this.baseUrl = new URL(options.baseUrl, globalThis.location?.href);
    if (!this.baseUrl.pathname.endsWith('/')) {
      this.baseUrl.pathname += '/';
    }
    this.settings = options.settings ?? ServerConnection.makeSettings();
    this.transport = options.transport;
    this.currentFile = options.file;
    this.editorId = options.sessionId ?? createMarimoSessionId();
    this.kiosk = options.kiosk ?? false;
    this.defaultJournal = options.draftKey === undefined;
    this.journalKey = options.draftKey ?? this.keyFor(options.file);

    try {
      const saved = globalThis.localStorage?.getItem(this.journalKey);
      if (saved) {
        const entries = object(JSON.parse(saved));
        for (const [id, draft] of Object.entries(entries ?? {})) {
          if (isDraft(draft)) {
            this.drafts.set(id, draft);
          }
        }
      }
    } catch {
      // Storage may be unavailable. Editing still works with in-memory drafts.
    }
  }

  private get resources() {
    return this.store.get(this.snapshot);
  }

  get sessionId(): string {
    return this.editorId;
  }

  get file(): string {
    return this.currentFile;
  }

  get state(): SessionState {
    const sync = this.store.get(this.editor.syncStatusAtom);
    return {
      ...this.resources,
      phase: this.phase,
      readOnly: this.phase !== 'ready' || !this.canEdit,
      canInteract: this.phase === 'ready' && this.canInteract,
      takingOver: this.takingOver,
      error: this.error ?? (sync.status === 'error' ? sync.error : null),
      widgetGeneration: this.widgetGeneration,
      conflictedCells: this.conflicts(),
    };
  }

  get dirty(): boolean {
    const { document } = this.resources;
    return (
      this.drafts.size > 0 ||
      this.acknowledged.size > 0 ||
      (this.canEdit &&
        document !== null &&
        document.etag !== document.saved_etag)
    );
  }

  start(): void {
    if (this.disposed || this.opening || this.detach !== undefined) {
      return;
    }
    this.phase = 'connecting';
    this.error = null;
    this.opening = true;
    const { signal } = this.requests;
    this.changed.emit();
    void this.startup(signal).then(
      (transport) => {
        if (signal.aborted) {
          return;
        }
        this.opening = false;
        this.transport = transport;
        this.open(transport);
      },
      (error: unknown) => {
        if (signal.aborted) {
          return;
        }
        this.opening = false;
        this.phase = 'error';
        this.error = message(error);
        this.changed.emit();
      },
    );
  }

  private async startup(signal: AbortSignal): Promise<SessionTransport> {
    let transport = this.transport;
    if (!transport) {
      const url = new URL(
        'marimo-tools/config',
        new URL(this.settings.baseUrl, this.baseUrl),
      );
      try {
        const response = await ServerConnection.makeRequest(
          url.href,
          { signal },
          this.settings,
        );
        const config = response.ok ? object(await response.json()) : undefined;
        transport = config?.transport === 'sse' ? 'sse' : 'websocket';
      } catch {
        transport = 'websocket';
      }
    }
    signal.throwIfAborted();
    const url = notebookUrl(
      this.baseUrl,
      '/api/jupyter-extension/v1/capabilities',
    );
    const response = await this.fetch(url, { signal });
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        'Sign in to your Jupyter server to open this marimo notebook.',
      );
    }
    if (!response.ok && response.status !== 404 && response.status !== 426) {
      throw new Error(
        response.status === 503
          ? 'The marimo host is still starting. Reconnect to try again.'
          : `Could not connect to the marimo host (HTTP ${response.status}). Reconnect to try again.`,
      );
    }
    const capabilities = response.ok
      ? object(await response.json().catch(() => undefined))
      : undefined;
    if (capabilities?.version !== 3) {
      const editor = new URL(this.baseUrl);
      editor.searchParams.set('file', this.currentFile);
      throw new NativeCompatibilityError(editor.href);
    }
    return transport;
  }

  private open(transport: SessionTransport): void {
    const backend: NotebookBackend = {
      transport: sessionTransport({
        baseUrl: this.baseUrl,
        file: () => this.currentFile,
        sessionId: this.editorId,
        transport,
        kiosk: () => this.kiosk,
        settings: this.settings,
      }),
      notebook: () => {
        const client = this.requireClient();
        // Record edits on the wire to distinguish our echo from another writer's edit.
        const edit = client.edit.bind(client);
        client.edit = (changes, options) => {
          this.sending.clear();
          for (const change of changes) {
            if (change.kind === 'replace_cell') {
              this.sending.set(change.cell.id, change.cell.code);
            }
          }
          return edit(changes, options);
        };
        return client;
      },
    };
    this.detach = this.replica.connect(backend, {
      onNotification: (data) => this.receiveWidget(data),
    });
  }

  reconnect(): void {
    if (!this.disposed) {
      this.disconnect();
      this.start();
    }
  }

  disconnect(): void {
    this.stopStream();
    this.restoreAcknowledged();
    this.reset({ keepCapabilities: true });
    this.phase = 'closed';
    this.changed.emit();
  }

  /** Follow a completed external move. The old runtime may still hold its file. */
  rebind(file: string, { discardDrafts = false } = {}): void {
    if ((file === this.currentFile && !discardDrafts) || this.disposed) {
      return;
    }
    this.stopStream();
    this.reset();
    if (discardDrafts) {
      this.drafts.clear();
      this.acknowledged.clear();
      this.journal();
    } else {
      this.restoreAcknowledged();
    }
    this.useFile(file);
    this.editorId = createMarimoSessionId();
    this.kiosk = false;
    this.start();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disconnect();
    this.unsubscribe();
    this.unsubscribeStatus();
    Signal.clearData(this);
  }

  code(id: string): string {
    const confirmed = this.resources.cells.get(id)?.code ?? '';
    // Follow the writer while observing. Keep private drafts for recovery or takeover.
    if (this.phase === 'ready' && !this.canEdit) {
      return confirmed;
    }
    return this.drafts.get(id)?.code ?? confirmed;
  }

  setCode(id: string, code: string): void {
    const current = this.resources.cells.get(id);
    if (!this.canEdit || this.disposed || current?.code == null) {
      return;
    }
    const draft = this.drafts.get(id);
    if (code === current.code && !this.sending.has(id)) {
      this.drafts.delete(id);
    } else {
      this.drafts.set(id, {
        baseEtag: draft?.baseEtag ?? current.etag,
        baseCode: draft?.baseCode ?? current.code,
        code,
      });
    }
    this.journal();
    if (this.editing && !this.recovering) {
      this.store.set(this.editor.editAtom, (editor) =>
        editor.setCode(id, code),
      );
    }
    this.retryUncertainEdit();
    this.changed.emit();
  }

  /** Resolve a conflict explicitly by editing against the newest host cell. */
  keepDraft(id: string): void {
    const draft = this.drafts.get(id);
    const cell = this.resources.cells.get(id);
    if (!draft || cell?.code == null) {
      throw new Error('The notebook cell is unavailable');
    }
    this.drafts.set(id, {
      ...draft,
      baseEtag: cell.etag,
      baseCode: cell.code,
    });
    this.journal();
    this.updateEditor();
    this.changed.emit();
  }

  discardDraft(id: string): void {
    this.drafts.delete(id);
    this.journal();
    this.updateEditor();
    this.changed.emit();
  }

  /** Entries still recoverable when their old cell IDs are absent or changed. */
  get draftCells(): ReadonlyMap<string, string> {
    return new Map([...this.drafts].map(([id, draft]) => [id, draft.code]));
  }

  serializeCopy(): Promise<string> {
    return this.enqueue(async () => {
      const document = this.requireDocument();
      const { content } = await this.requestEditor<{ content: string }>(
        '/api/jupyter-extension/v1/document',
        {
          notebookId: document.notebook_id,
          runtimeId: this.resources.runtime?.id,
          etag: document.etag,
          drafts: Object.fromEntries(this.draftCells),
        },
      );
      return content;
    });
  }

  restoreDraftAsCell(id: string, afterId?: string): Promise<string> {
    return this.enqueue(async () => {
      const draft = this.drafts.get(id);
      if (!draft) {
        throw new Error('There is no draft to recover');
      }
      const created = this.recoveryCells.get(id) ?? this.newCellId();
      this.recoveryCells.set(id, created);
      const shown = this.store.get(this.editor.documentAtom);
      if (shown?.cells.has(created)) {
        await this.editor.retry();
      } else {
        const order = this.requireDocument().order;
        await this.createCells(
          [{ id: created, code: draft.code, name: '_' }],
          afterId && order.includes(afterId) ? afterId : undefined,
          false,
          true,
        );
      }
      this.recoveryCells.delete(id);
      if (this.drafts.get(id) === draft) {
        this.drafts.delete(id);
      }
      this.acknowledged.set(created, {
        baseEtag: '',
        baseCode: '',
        code: draft.code,
      });
      this.journal();
      this.updateEditor();
      this.changed.emit();
      return created;
    });
  }

  flush(): Promise<void> {
    return this.enqueue(() => this.flushDrafts());
  }

  save(expectedContent: string): Promise<string> {
    return this.enqueue(async () => {
      await this.flushDrafts();
      const document = this.requireDocument();
      const body = {
        notebookId: document.notebook_id,
        runtimeId: this.resources.runtime?.id,
        etag: document.etag,
        expectedContent,
        requestId: idempotencyKey(),
      };
      const submit = () =>
        this.requestEditor<{ content: string; document: DocumentOutput }>(
          '/api/jupyter-extension/v1/save',
          body,
        );
      const response = await submit().catch((error: unknown) => {
        if (!(error instanceof ServerConnection.NetworkError)) {
          throw error;
        }
        this.requireClient();
        return submit();
      });
      await this.waitForState(
        () =>
          this.resources.document?.saved_etag === response.document.saved_etag,
        'marimo did not confirm the document save',
      );
      return response.content;
    });
  }

  revert(): Promise<void> {
    return this.enqueue(async () => {
      this.requireClient();
      const document = this.requireDocument();
      const drafts = new Map(this.drafts);
      this.reverting = true;
      this.updateEditor();
      try {
        const { etag } = await this.requestEditor<{ etag: string }>(
          '/api/jupyter-extension/v1/revert',
          {
            notebookId: document.notebook_id,
            runtimeId: this.resources.runtime?.id,
            etag: document.etag,
          },
        );
        await this.waitForState(
          () => this.resources.document?.saved_etag === etag,
          'marimo did not confirm the document reload',
        );
        this.acknowledged.clear();
        for (const [id, draft] of drafts) {
          if (this.drafts.get(id) === draft) {
            this.drafts.delete(id);
          }
        }
        this.journal();
      } finally {
        this.reverting = false;
        this.updateEditor();
        this.changed.emit();
      }
    });
  }

  run(ids?: readonly string[]): Promise<void> {
    return this.enqueue(async () => {
      await this.flushDrafts();
      const order =
        ids ??
        this.requireDocument().order.filter(
          (id) => !this.requireCell(id).config.disabled,
        );
      const cells = order.map((id) => {
        const index = this.requireCell(id);
        return { id, etag: index.etag };
      });
      if (cells.length > 0) {
        await this.waitForState(
          () => this.resources.runtime?.state.status === 'ready',
          'The marimo runtime is not running',
        );
        await this.mutation((client, options) =>
          client.run({ ...options, cells }),
        );
      }
    });
  }

  async interrupt(): Promise<void> {
    await this.mutation((client, options) => client.interrupt(options));
  }

  restart(): Promise<void> {
    return this.enqueue(async () => {
      await this.flushDrafts();
      this.requireClient();
      // The editor restart makes a replacement session using marimo's startup
      // settings. A host-runtime restart creates a headless session instead.
      await this.requestEditor('/api/kernel/restart_session', {});
      this.stopStream();
      this.restoreAcknowledged();
      this.reset();
      this.editorId = createMarimoSessionId();
      this.start();
    });
  }

  async replyToInput(id: string, value: string): Promise<void> {
    await this.mutation(
      (client, options) => client.input(id, { value }, options),
      'interact',
    );
  }

  async insertCell(anchor?: string, above = false): Promise<string> {
    const [id] = await this.insertCells(
      [{ code: '', name: '_' }],
      anchor,
      above,
    );
    return id;
  }

  insertCells(
    cells: readonly Omit<CellInput, 'id'>[],
    anchor?: string,
    above = false,
  ): Promise<string[]> {
    return this.enqueue(async () => {
      const created = cells.map((cell) => ({ ...cell, id: this.newCellId() }));
      await this.createCells(created, anchor, above);
      return created.map((cell) => cell.id);
    });
  }

  private async createCells(
    cells: readonly CellInput[],
    anchor?: string,
    above = false,
    recover = false,
  ): Promise<void> {
    await this.edit((editor) => {
      for (const cell of cells) {
        editor.createCell(
          cell,
          above ? { before: anchor } : { after: anchor },
        );
        if (!above) {
          anchor = cell.id;
        }
      }
    }, recover);
  }

  deleteCells(ids: readonly string[]): Promise<void> {
    return this.enqueue(async () => {
      await this.edit((editor) => {
        for (const id of ids) {
          editor.deleteCell(id);
        }
        if (this.requireDocument().order.every((id) => ids.includes(id))) {
          editor.createCell({ id: this.newCellId(), code: '', name: '_' });
        }
      });
      for (const id of ids) {
        this.acknowledged.delete(id);
      }
      this.journal();
    });
  }

  moveCells(ids: readonly string[], target: number): Promise<void> {
    return this.enqueue(() =>
      this.edit((editor) => {
        const order = this.requireDocument().order.filter(
          (id) => !ids.includes(id),
        );
        if (target >= 0 && target <= order.length) {
          order.splice(target, 0, ...ids);
          editor.setOrder(order);
        }
      }),
    );
  }

  renameCell(id: string, name: string): Promise<void> {
    return this.enqueue(() => this.edit((editor) => editor.setName(id, name)));
  }

  configureCell(id: string, patch: Partial<CellConfigOutput>): Promise<void> {
    return this.enqueue(() =>
      this.edit((editor) => editor.updateConfig(id, patch)),
    );
  }

  rename(file: string): Promise<void> {
    return this.enqueue(async () => {
      await this.flushDrafts();
      this.requireClient();
      await this.requestEditor('/api/kernel/rename', { filename: file });
      this.useFile(file);
      this.changed.emit();
    });
  }

  async takeOver(): Promise<void> {
    if (this.disposed || this.phase !== 'ready') {
      throw new Error('The notebook is not connected');
    }
    if (this.canEdit || this.takingOver) {
      return;
    }
    if (!this.canInteract) {
      throw new Error(
        'This connection does not have permission to take over editing.',
      );
    }
    this.takingOver = true;
    this.changed.emit();
    try {
      // The editor API identifies the already-attached consumer by its session header.
      await this.requestEditor('/api/kernel/takeover', {});
      await this.waitForState(
        () => this.phase === 'ready' && this.canEdit,
        'marimo did not confirm the editing handoff. Reconnect to check your access.',
      );
    } finally {
      this.takingOver = false;
      this.changed.emit();
    }
  }

  /** Request an existing marimo editor operation on this session. */
  async requestEditor<T = unknown>(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ): Promise<T> {
    const url = notebookUrl(this.baseUrl, path);
    if (
      this.disposed ||
      url.origin !== this.baseUrl.origin ||
      !url.pathname.startsWith(`${this.baseUrl.pathname}api/`)
    ) {
      throw new Error('The notebook editor API is unavailable');
    }
    const { signal } = this.requests;
    const response = await this.fetch(url, {
      method,
      signal,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json' },
          }),
    });
    if (!response.ok) {
      const data = object(await response.json().catch(() => undefined));
      const detail = data?.detail ?? data?.error;
      throw new Error(
        typeof detail === 'string'
          ? detail
          : `marimo returned ${response.status}`,
      );
    }
    const content = await response.text();
    signal.throwIfAborted();
    return (content ? JSON.parse(content) : undefined) as T;
  }

  assetUrl(path: string): string {
    const local = path.replace(/^\.\//, '').replace(/^\//, '');
    const asset = notebookUrl(this.baseUrl, local);
    if (
      !local.startsWith('@file/') ||
      asset.origin !== this.baseUrl.origin ||
      !asset.pathname.startsWith(`${this.baseUrl.pathname}@file/`)
    ) {
      throw new Error('Invalid marimo output asset');
    }
    return asset.href;
  }

  private newCellId(): string {
    return `lab${idempotencyKey().replaceAll('-', '')}`;
  }

  private keyFor(file: string): string {
    return `marimo-jupyter:drafts:${this.baseUrl.href}:${file}`;
  }

  private useFile(file: string): void {
    if (this.defaultJournal) {
      const previous = this.journalKey;
      this.journalKey = this.keyFor(file);
      this.journal();
      try {
        if (previous !== this.journalKey) {
          globalThis.localStorage?.removeItem(previous);
        }
      } catch {
        // Browser storage is optional.
      }
    }
    this.currentFile = file;
  }

  private journal(): void {
    try {
      const store = globalThis.localStorage;
      const saved = new Map(this.acknowledged);
      for (const [id, draft] of this.drafts) {
        const original = saved.get(id) ?? draft;
        saved.set(id, { ...original, code: draft.code });
      }
      if (saved.size > 0) {
        store?.setItem(
          this.journalKey,
          JSON.stringify(Object.fromEntries(saved)),
        );
      } else {
        store?.removeItem(this.journalKey);
      }
    } catch {
      // Browser storage is optional.
    }
  }

  private restoreAcknowledged(): void {
    for (const [id, accepted] of this.acknowledged) {
      const code = this.drafts.get(id)?.code ?? accepted.code;
      if (code !== accepted.baseCode) {
        this.drafts.set(id, { ...accepted, code });
      }
    }
    this.acknowledged.clear();
    this.journal();
  }

  private collectSaved(): void {
    const { document } = this.resources;
    if (
      this.acknowledged.size > 0 &&
      document &&
      document.etag === document.saved_etag
    ) {
      this.acknowledged.clear();
      this.journal();
    }
  }

  private conflicts(): ReadonlySet<string> {
    const conflicts = new Set<string>();
    if (this.resources.notebook) {
      const order = new Set(this.resources.document?.order);
      for (const [id, draft] of this.drafts) {
        const cell = this.resources.cells.get(id);
        if (
          !cell ||
          !order.has(id) ||
          (cell.etag !== draft.baseEtag &&
            cell.code !== draft.code &&
            cell.code !== draft.baseCode &&
            this.sending.get(id) !== cell.code)
        ) {
          conflicts.add(id);
        }
      }
    }
    return conflicts;
  }

  private fetch(
    input: URL | RequestInfo,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Marimo-Session-Id', this.editorId);
    return ServerConnection.makeRequest(
      requestUrl(input),
      { credentials: 'same-origin', ...init, headers },
      this.settings,
    );
  }

  private stopStream(): void {
    this.editing?.abort();
    this.editing = undefined;
    this.sending.clear();
    this.opening = false;
    this.detach?.();
    this.detach = undefined;
    this.requests.abort();
    this.requests = new AbortController();
  }

  private reset({ keepCapabilities = false } = {}): void {
    if (!keepCapabilities) {
      this.canEdit = false;
      this.canInteract = false;
      this.capabilitiesKnown = false;
    }
    this.widgetGeneration++;
  }

  private updateSnapshot(): void {
    const wasConnecting = this.phase === 'connecting';
    const { connection, notebook, runtime } = this.resources;
    const confirmed = this.store.get(this.replica.documentAtom);
    // A transient disconnect hides the runtime while retaining its confirmed document.
    // Keep widget models through a cursor replay. Invalidate on reset or a live runtime change.
    if (notebook || !confirmed) {
      const runtimeId =
        runtime?.state.status === 'ended' ? undefined : runtime?.id;
      if (this.runtimeId && this.runtimeId !== runtimeId) {
        this.widgetGeneration++;
      }
      this.runtimeId = runtimeId;
    }
    if (connection.state === 'CLOSED') {
      this.error = new Error(connection.reason);
      this.phase = 'error';
    } else if (
      connection.state === 'OPEN' &&
      !notebook &&
      !this.resources.document &&
      this.phase === 'ready'
    ) {
      this.error = new Error('The notebook was removed from marimo');
      this.phase = 'error';
    } else {
      this.phase = notebook && this.capabilitiesKnown ? 'ready' : 'connecting';
    }
    if (!confirmed && this.resources.document && this.acknowledged.size) {
      // A fresh snapshot may come from a process that lost accepted, unsaved source.
      this.restoreAcknowledged();
      this.restoreSource = true;
    }
    if (notebook && !this.reverting) {
      for (const [id, draft] of this.drafts) {
        const cell = this.resources.cells.get(id);
        if (
          cell?.code === draft.code &&
          (!this.sending.has(id) || this.sending.get(id) === cell.code)
        ) {
          this.acknowledged.set(id, {
            ...(this.acknowledged.get(id) ?? draft),
            code: draft.code,
          });
          this.drafts.delete(id);
        } else if (
          cell?.code != null &&
          this.sending.get(id) === cell.code &&
          draft.baseEtag !== cell.etag
        ) {
          this.acknowledged.set(id, {
            ...(this.acknowledged.get(id) ?? draft),
            code: cell.code,
          });
          this.drafts.set(id, {
            ...draft,
            baseEtag: cell.etag,
            baseCode: cell.code,
          });
        } else {
          continue;
        }
        this.sending.delete(id);
        this.journal();
      }
      this.collectSaved();
    }
    this.updateEditor();
    if (wasConnecting && this.phase === 'ready') {
      this.retryUncertainEdit();
    }
    this.changed.emit();
  }

  /** Retry once on new typing or reconnection. marimo bounds retries and retains the request key. */
  private retryUncertainEdit(): void {
    const status = this.store.get(this.editor.syncStatusAtom);
    if (
      this.phase === 'ready' &&
      this.canEdit &&
      this.editing &&
      !this.recovering &&
      status.status === 'error' &&
      status.retryable &&
      !status.problem
    ) {
      void this.editor.retry().catch(() => undefined);
    }
  }

  /** Unsent source remains private during handoff; only the writer feeds drafts to marimo. */
  private updateEditor(): void {
    if (this.phase === 'connecting' && this.detach && this.canEdit) {
      return;
    }
    const available =
      this.phase === 'ready' &&
      this.canEdit &&
      !this.reverting &&
      !this.disposed;
    const recovering = this.conflicts().size > 0;
    if (this.editing && (!available || this.recovering !== recovering)) {
      this.editing.abort();
      this.editing = undefined;
      this.sending.clear();
    }
    if (available && !this.editing) {
      this.editing = new AbortController();
      this.recovering = recovering;
      this.editor.start({ signal: this.editing.signal });
      this.restoreSource = true;
    }
    if (available && !recovering && this.restoreSource) {
      this.restoreSource = false;
      this.store.set(this.editor.editAtom, (editor) => {
        for (const [id, draft] of this.drafts) {
          editor.setCode(id, draft.code);
        }
      });
    }
  }

  private receiveWidget(data: unknown): void {
    const notification = object(data);
    if (!notification || typeof notification.op !== 'string') {
      return;
    }
    const { op } = notification;
    if (op === 'kernel-ready' || op === 'consumer-capabilities') {
      const capability = object(notification.consumer_capabilities);
      if (capability) {
        this.canEdit = capability.edit === true;
        this.canInteract = capability.interact === true;
        this.capabilitiesKnown = true;
        if (this.canEdit) {
          this.kiosk = false;
        }
      }
      this.updateSnapshot();
    } else if (
      op === 'kernel-startup-error' &&
      typeof notification.error === 'string'
    ) {
      this.error = new Error(notification.error);
      this.changed.emit();
    }
    this.widgetNotification.emit({ ...notification, op });
  }

  private waitForState(
    predicate: () => boolean,
    failure: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = this.requests;
      const cleanup = () => {
        clearTimeout(timeout);
        this.changed.disconnect(complete);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        reject(new Error(failure));
      };
      const complete = () => {
        if (predicate()) {
          cleanup();
          resolve();
        } else if (this.phase === 'closed' || this.phase === 'error') {
          abort();
        }
      };
      const timeout = setTimeout(abort, 10_000);
      this.changed.connect(complete);
      signal.addEventListener('abort', abort, { once: true });
      complete();
    });
  }

  private requireClient(
    permission: 'edit' | 'interact' = 'edit',
  ): NotebookClient {
    const notebook = this.resources.notebook?.id;
    const allowed = permission === 'edit' ? this.canEdit : this.canInteract;
    if (this.disposed || this.phase !== 'ready' || !notebook || !allowed) {
      throw new Error('The notebook is disconnected or read-only');
    }
    const path = `/api/marimo/v1/notebooks/${encodeURIComponent(notebook)}`;
    return new NotebookClient(notebookUrl(this.baseUrl, path), {
      fetch: (input, init) => this.fetch(input, init),
    });
  }

  private requireDocument() {
    const { document } = this.resources;
    if (!document) {
      throw new Error('The notebook document has not loaded');
    }
    return document;
  }

  private requireCell(id: string): CellOutput {
    const cell = this.resources.cells.get(id);
    if (!cell) {
      throw new Error('The notebook cell no longer exists');
    }
    return cell;
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const controller = this.requests;
    const notebookId = this.resources.notebook?.id;
    const next = this.queue.then(() => {
      if (
        this.disposed ||
        controller !== this.requests ||
        notebookId !== this.resources.notebook?.id
      ) {
        throw new Error('The notebook changed before the operation started');
      }
      return action();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async mutation<T>(
    send: (
      client: NotebookClient,
      options: { idempotencyKey: string; signal: AbortSignal },
    ) => Promise<Result<T, ServerProblem>>,
    permission: 'edit' | 'interact' = 'edit',
    key = idempotencyKey(),
  ): Promise<T> {
    const client = this.requireClient(permission);
    const notebook = this.resources.notebook?.id;
    const signal = this.requests.signal;
    const options = { idempotencyKey: key, signal };
    let response: Result<T, ServerProblem>;
    try {
      response = await send(client, options);
    } catch (error) {
      if (
        signal.aborted ||
        !(error instanceof ServerConnection.NetworkError) ||
        this.resources.notebook?.id !== notebook
      ) {
        throw error;
      }
      // A handoff may have happened while the first response was in flight.
      response = await send(this.requireClient(permission), options);
    }
    signal.throwIfAborted();
    return responseValue(response);
  }

  private async flushDrafts(): Promise<void> {
    this.requireClient();
    if (this.conflicts().size) {
      throw new Error(
        'A notebook cell changed in another editor. Resolve the draft conflict first.',
      );
    }
    await this.editor.retry();
  }

  private async edit(change: DocumentEdit, recover = false): Promise<void> {
    this.requireClient();
    if (!recover) {
      await this.flushDrafts();
    }
    this.store.set(this.editor.editAtom, change);
    await this.editor.retry();
  }
}
