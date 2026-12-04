import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeCompatibilityError, NativeSession } from './session';

const connection = vi.hoisted(() => {
  class NetworkError extends Error {}
  return {
    fetch: vi.fn(),
    capabilities: vi.fn(),
    streamWrites: true,
    NetworkError,
  };
});

vi.mock('@jupyterlab/services', () => ({
  ServerConnection: {
    NetworkError: connection.NetworkError,
    makeSettings: () => ({
      baseUrl: 'http://test.invalid/user/alice/',
      // Registry installed for the test before constructing a session.
      WebSocket,
    }),
    makeRequest: async (url: string, options?: RequestInit) => {
      if (url.endsWith('/api/jupyter-extension/v1/capabilities')) {
        return connection.capabilities();
      }
      const response = await connection.fetch(url, options);
      if (
        connection.streamWrites &&
        response?.ok &&
        (url.endsWith('/edits') || url.endsWith('/save'))
      ) {
        // The editor confirms a revision from both its receipt and its streamed records.
        const socket = NotebookSocket.sockets.at(-1);
        const receipt = await response.clone().json();
        const body =
          typeof options?.body === 'string' ? JSON.parse(options.body) : {};
        for (const change of body.changes ?? []) {
          if (change.kind === 'delete_cell') {
            socket?.send('cell.removed', { id: change.id });
          }
          if (change.cell) {
            socket?.send('cell', {
              cell: {
                ...cell(
                  change.cell.id,
                  change.cell.code,
                  receipt.document.version,
                ),
                ...change.cell,
                ...receipt.cells[change.cell.id],
              },
            });
          }
        }
        socket?.send('document', { document: receipt.document });
      }
      return response;
    },
  },
}));

const baseUrl = 'http://test.invalid/user/alice/marimo/';

class NotebookSocket extends EventTarget {
  static sockets: NotebookSocket[] = [];
  readonly url: URL;

  constructor(url: URL) {
    super();
    this.url = url;
    NotebookSocket.sockets.push(this);
  }

  open(): void {
    this.dispatchEvent(new Event('open'));
  }

  close(code = 1000, reason = ''): void {
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
  }

  send(event: string, data: unknown, id?: string): void {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ event, data, id }),
      }),
    );
  }
}

const model = {
  id: 'n1',
  name: 'Notebook',
  operations: ['notebook.edit', 'notebook.save', 'runtime.run'],
  path: 'notebooks/demo_mo.py',
  project_id: 'p1',
  modified_at: null,
};

const config = {
  column: null,
  disabled: false,
  hide_code: false,
  expand_output: false,
};

function doc(version: number, saved = 'doc-1', order = ['c1']) {
  return {
    notebook_id: 'n1',
    order,
    app_config: {},
    etag: `doc-${version}`,
    saved_etag: saved,
    order_etag: 'order-1',
    app_config_etag: 'app-1',
    version,
  };
}

function cell(id: string, code: string, version: number, disabled = false) {
  return {
    id,
    notebook_id: 'n1',
    code,
    name: '_',
    config: { ...config, disabled },
    etag: `${id}-${version}`,
    code_fingerprint: `${id}-source-${version}`,
    version,
  };
}

function draft(version: number, code: string, saved = 'doc-1') {
  const {
    etag,
    code_fingerprint,
    version: revision,
  } = cell('c1', code, version);
  return {
    document: doc(version, saved),
    cells: { c1: { etag, code_fingerprint, version: revision } },
  };
}

function snapshot(
  socket: NotebookSocket,
  value = cell('c1', 'a = 1', 1),
  capabilities: { edit: boolean; interact: boolean } | null = {
    edit: true,
    interact: true,
  },
): void {
  socket.open();
  socket.send('notebook', { notebook: model });
  socket.send('cell', { cell: value });
  socket.send('document', { document: doc(value.version) });
  socket.send('runtime', {
    runtime: {
      id: 'runtime-1',
      notebook_id: 'n1',
      state: { status: 'ready' },
      marimo_version: '0.26.0',
      created_at: '2026-11-17T00:00:00Z',
    },
  });
  socket.send('ready', {}, 'snapshot-end');
  if (capabilities) {
    socket.send('marimo', {
      marimo: { op: 'kernel-ready', consumer_capabilities: capabilities },
    });
  }
}

const active = new Set<NativeSession>();

async function connectedSession() {
  vi.stubGlobal('WebSocket', NotebookSocket);
  const session = new NativeSession({
    baseUrl,
    file: model.path,
    sessionId: 'editor-1',
    transport: 'websocket',
  });
  active.add(session);
  session.start();
  await vi.waitFor(() => expect(NotebookSocket.sockets).toHaveLength(1));
  const socket = NotebookSocket.sockets[0];
  snapshot(socket);
  return { session, socket };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  connection.capabilities.mockImplementation(() =>
    Promise.resolve(json({ version: 3 })),
  );
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

afterEach(() => {
  for (const session of active) {
    session.dispose();
  }
  active.clear();
  NotebookSocket.sockets = [];
  connection.streamWrites = true;
  connection.fetch.mockReset();
  connection.capabilities.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('native notebook session', () => {
  it('flushes typing before deleting its cell and clears its recovery entry on confirmation', async () => {
    const { session, socket } = await connectedSession();
    socket.send('cell', { cell: cell('c2', 'keep = 1', 1) });
    socket.send('document', { document: doc(2, 'doc-1', ['c1', 'c2']) });
    session.setCode('c1', 'never run');
    connection.fetch
      .mockResolvedValueOnce(
        json({
          ...draft(3, 'never run'),
          document: doc(3, 'doc-1', ['c1', 'c2']),
        }),
      )
      .mockResolvedValueOnce(
        json({ document: doc(4, 'doc-1', ['c2']), cells: {} }),
      );
    await session.deleteCells(['c1']);
    expect(session.state.document?.order).toEqual(['c2']);
    expect(session.state.conflictedCells.size).toBe(0);
    session.disconnect();
    expect(session.draftCells.size).toBe(0);
  });

  it('creates and positions pasted cells atomically against the observed order', async () => {
    const { session } = await connectedSession();
    connection.fetch.mockImplementationOnce((_url, request) => {
      const { changes } = JSON.parse(request.body);
      const [first, second, placement] = changes;
      expect(first).toEqual({
        kind: 'create_cell',
        cell: { id: expect.any(String), code: 'a', name: '_', config },
      });
      expect(second).toEqual({
        kind: 'create_cell',
        cell: { id: expect.any(String), code: 'b', name: '_', config },
      });
      const order = [first.cell.id, second.cell.id, 'c1'];
      expect(placement).toEqual({
        kind: 'set_order',
        base_etag: 'order-1',
        order,
      });
      const cells = Object.fromEntries(
        order
          .slice(0, 2)
          .map((id) => [id, { etag: id, code_fingerprint: id, version: 2 }]),
      );
      return json({ document: doc(2, 'doc-1', order), cells });
    });
    const [first, second] = await session.insertCells(
      [{ code: 'a' }, { code: 'b' }],
      'c1',
      true,
    );
    expect(session.state.document?.order).toEqual([first, second, 'c1']);
    expect(session.code(first)).toBe('a');
    expect(session.code(second)).toBe('b');
  });

  it('follows a 0.26.0 snapshot, output replacements and a retained ended runtime', async () => {
    // The released host protocol ships this portable snapshot and its live updates.
    const fixture = readFileSync(
      new URL('./fixtures/notebook-events-0.26.0.sse', import.meta.url),
      'utf8',
    );
    const [initial, updates] = fixture.split(': ping');
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(encoder.encode(initial));
      },
    });
    const send = (kind: string, data: unknown, cursor?: string) =>
      stream.enqueue(
        encoder.encode(
          `${cursor ? `id: ${cursor}\n` : ''}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`,
        ),
      );
    send('marimo', {
      marimo: {
        op: 'kernel-ready',
        consumer_capabilities: { edit: true, interact: true },
      },
    });
    connection.fetch.mockResolvedValueOnce(
      new Response(body, {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const session = new NativeSession({
      baseUrl,
      file: 'forecasts.py',
      transport: 'sse',
    });
    active.add(session);
    session.start();
    await vi.waitFor(() => expect(session.state.phase).toBe('ready'));
    expect(session.state.document?.order).toEqual(['c1', 'c3', 'k7f2']);
    const result = { id: 'e7:output', execution_id: 'e7' };
    expect(
      session.state.executions.executions.get('e7')?.output?.media?.data,
    ).toContain('working…');
    expect(
      session.state.executions.executions.get('e7')?.record.state.status,
    ).toBe('running');
    stream.enqueue(encoder.encode(updates));
    await vi.waitFor(() =>
      expect(
        session.state.executions.executions.get('e7')?.record.state,
      ).toMatchObject({
        status: 'completed',
        outcome: { kind: 'succeeded' },
      }),
    );
    expect(session.state.executions.executions.get('e7')?.output?.id).toBe(
      result.id,
    );
    expect(
      session.state.executions.executions.get('e7')?.output?.media?.data,
    ).toContain('<pre>9</pre>');
    const content = {
      kind: 'media',
      media: { mimetype: 'text/markdown', data: '**note**' },
    };
    send(
      'console',
      { console: { id: 'e7:console:1', execution_id: 'e7', seq: 1, content } },
      '99',
    );
    send('output', { output: { ...result, media: null } }, '100');
    const generation = session.state.widgetGeneration;
    send(
      'runtime',
      {
        runtime: {
          ...session.state.runtime,
          state: {
            status: 'ended',
            ended_at: '2026-10-01T09:30:00Z',
            outcome: { kind: 'failed', message: 'Process exited' },
          },
        },
      },
      '101',
    );
    await vi.waitFor(() =>
      expect(session.state.runtime?.state.status).toBe('ended'),
    );
    expect(session.state.runtime?.id).toBe('r1');
    expect(session.state.widgetGeneration).toBeGreaterThan(generation);
    expect(
      session.state.executions.executions.get('e7')?.output?.media,
    ).toBeNull();
    expect(
      session.state.executions.executions.get('e7')?.items.get('e7:console:1'),
    ).toMatchObject({ kind: 'console', content });
    expect(session.state.phase).toBe('ready');
    stream.close();
  });

  it('publishes the latest source after a pause and leaves the document unsaved', async () => {
    const { session } = await connectedSession();
    vi.useFakeTimers();
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 21')));

    session.setCode('c1', 'a = 2');
    await vi.advanceTimersByTimeAsync(50);
    session.setCode('c1', 'a = 21');
    await vi.advanceTimersByTimeAsync(49);
    expect(connection.fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.fetch).toHaveBeenCalledOnce();
    const [url, request] = connection.fetch.mock.calls[0];
    expect(url).toBe(`${baseUrl}api/marimo/v1/notebooks/n1/edits`);
    expect(JSON.parse(request.body).changes).toEqual([
      {
        kind: 'replace_cell',
        base_etag: 'c1-1',
        cell: { id: 'c1', code: 'a = 21', name: '_', config },
      },
    ]);
    expect(session.state.cells.get('c1')?.code).toBe('a = 21');
    expect(session.draftCells.size).toBe(0);
    expect(session.dirty).toBe(true);
    expect(session.state.document?.saved_etag).toBe('doc-1');
  });

  it('publishes newer typing after retrying a previously unacknowledged live edit', async () => {
    const { session } = await connectedSession();
    vi.useFakeTimers();
    connection.fetch
      .mockRejectedValueOnce(new connection.NetworkError('response lost'))
      .mockRejectedValueOnce(new connection.NetworkError('response lost'))
      .mockResolvedValueOnce(json(draft(2, 'a = 2')))
      .mockResolvedValueOnce(json(draft(3, 'a = 3')));

    session.setCode('c1', 'a = 2');
    await vi.advanceTimersByTimeAsync(650);
    expect(connection.fetch).toHaveBeenCalledTimes(2);
    session.setCode('c1', 'a = 3');
    await vi.advanceTimersByTimeAsync(1200);
    expect(connection.fetch).toHaveBeenCalledTimes(4);
    const [first, retry, replay, latest] = connection.fetch.mock.calls;
    const key = first[1].headers.get('Idempotency-Key');
    expect(retry[1].headers.get('Idempotency-Key')).toBe(key);
    expect(replay[1].headers.get('Idempotency-Key')).toBe(key);
    expect(latest[1].headers.get('Idempotency-Key')).not.toBe(key);
    expect(JSON.parse(latest[1].body).changes[0]).toMatchObject({
      base_etag: 'c1-2',
      cell: { code: 'a = 3' },
    });
    expect(session.draftCells.size).toBe(0);
    expect(session.state.cells.get('c1')?.code).toBe('a = 3');
  });

  it('rebases new typing on the in-flight live edit and saves the latest revision', async () => {
    const { session } = await connectedSession();
    vi.useFakeTimers();
    let accept: (response: Response) => void = () => undefined;
    connection.fetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            accept = resolve;
          }),
      )
      .mockResolvedValueOnce(json(draft(3, 'a = 3')))
      .mockResolvedValueOnce(
        json({ document: doc(3, 'doc-3'), content: 'new file' }),
      );

    session.setCode('c1', 'a = 2');
    await vi.advanceTimersByTimeAsync(400);
    expect(connection.fetch).toHaveBeenCalledOnce();
    session.setCode('c1', 'a = 3');
    const saving = session.save('original file');
    await vi.advanceTimersByTimeAsync(400);
    expect(connection.fetch).toHaveBeenCalledOnce();

    accept(json(draft(2, 'a = 2')));
    expect(await saving).toBe('new file');
    await vi.advanceTimersByTimeAsync(1000);
    expect(connection.fetch).toHaveBeenCalledTimes(3);
    const [, edit, save] = connection.fetch.mock.calls;
    expect(JSON.parse(edit[1].body).changes[0]).toMatchObject({
      base_etag: 'c1-2',
      cell: { code: 'a = 3' },
    });
    expect(JSON.parse(save[1].body)).toMatchObject({
      etag: 'doc-3',
      expectedContent: 'original file',
    });
    expect(session.state.cells.get('c1')?.code).toBe('a = 3');
    expect(session.dirty).toBe(false);
  });

  it('reuses the conditional save receipt when its response is lost', async () => {
    const { session } = await connectedSession();
    connection.fetch
      .mockRejectedValueOnce(new connection.NetworkError('lost response'))
      .mockResolvedValueOnce(json({ document: doc(1), content: 'saved' }));
    await expect(session.save('previous')).resolves.toBe('saved');
    const [first, retry] = connection.fetch.mock.calls;
    expect(JSON.parse(first[1].body)).toMatchObject({
      expectedContent: 'previous',
      requestId: expect.any(String),
    });
    expect(retry[1].body).toBe(first[1].body);
  });

  it('keeps a flush pending until the complete streamed revision follows its receipt', async () => {
    const { session, socket } = await connectedSession();
    connection.streamWrites = false;
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 2')));
    session.setCode('c1', 'a = 2');
    const done = vi.fn();
    const flushed = session.flush().then(done);
    await vi.waitFor(() => expect(connection.fetch).toHaveBeenCalledOnce());
    socket.send('cell', { cell: cell('c1', 'a = 2', 2) });
    expect(session.state.document?.etag).toBe('doc-1');
    expect(done).not.toHaveBeenCalled();
    socket.send('document', { document: doc(2) });
    await flushed;
    expect(session.state.document?.etag).toBe('doc-2');
    expect(session.draftCells.size).toBe(0);
  });

  it('flushes drafts before run, reusing a key after a lost response', async () => {
    const { session } = await connectedSession();
    vi.useFakeTimers();
    session.setCode('c1', 'a = 2');
    expect(session.dirty).toBe(true);

    connection.fetch
      .mockRejectedValueOnce(new connection.NetworkError('connection lost'))
      .mockResolvedValueOnce(json(draft(2, 'a = 2')))
      .mockResolvedValueOnce(
        json(
          {
            id: 'run-1',
            notebook_id: 'n1',
            runtime_id: 'r1',
            origin: { kind: 'cells', cell_ids: ['c1'] },
            state: { status: 'queued' },
            created_at: '2026-11-17T00:00:00Z',
          },
          202,
        ),
      );

    const running = session.run();
    await vi.advanceTimersByTimeAsync(600);
    await running;
    expect(connection.fetch).toHaveBeenCalledTimes(3);
    expect(session.code('c1')).toBe('a = 2');
    expect(session.draftCells.size).toBe(0);
    expect(session.dirty).toBe(true);
    const [first, retry, run] = connection.fetch.mock.calls;
    expect(first[0]).toBe(`${baseUrl}api/marimo/v1/notebooks/n1/edits`);
    expect(retry[1].headers.get('Idempotency-Key')).toBe(
      first[1].headers.get('Idempotency-Key'),
    );
    expect(run[1].headers.get('Marimo-Session-Id')).toBe('editor-1');
    expect(JSON.parse(run[1].body)).toEqual({
      cells: [{ id: 'c1', etag: 'c1-2' }],
    });
  });

  it('retains a local draft when the same cell changes remotely', async () => {
    const { session, socket } = await connectedSession();
    vi.useFakeTimers();
    session.setCode('c1', 'a = 2');
    socket.send('cell', { cell: cell('c1', 'a = 3', 2) }, 'cell-change');
    socket.send('document', { document: doc(2) }, 'document-change');
    expect(session.state.conflictedCells.has('c1')).toBe(true);
    expect(session.code('c1')).toBe('a = 2');
    await vi.advanceTimersByTimeAsync(400);
    await expect(session.flush()).rejects.toThrow('changed in another editor');
    expect(connection.fetch).not.toHaveBeenCalled();

    session.keepDraft('c1');
    connection.fetch.mockResolvedValueOnce(json(draft(3, 'a = 2')));
    await vi.advanceTimersByTimeAsync(400);
    expect(connection.fetch).toHaveBeenCalledOnce();
    const request = JSON.parse(connection.fetch.mock.calls[0][1].body);
    expect(request.changes[0].base_etag).toBe('c1-2');
    expect(session.state.conflictedCells.size).toBe(0);
  });

  it('exposes a rejected edit and waits for its confirmed revision before retrying', async () => {
    const { session, socket } = await connectedSession();
    session.setCode('c1', 'a = 2');
    connection.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'urn:marimo:problem:precondition-failed',
          title: 'Precondition failed',
          status: 412,
          index: 0,
          document: doc(2),
          cell: cell('c1', 'a = 3', 2),
        }),
        {
          status: 412,
          headers: { 'Content-Type': 'application/problem+json' },
        },
      ),
    );
    await expect(session.flush()).rejects.toThrow('Precondition failed');
    expect(session.state.error?.message).toBe('Precondition failed');
    socket.send('cell', { cell: cell('c1', 'a = 3', 2) });
    socket.send('document', { document: doc(2) });
    expect(session.state.document?.etag).toBe('doc-2');
    expect(session.state.cells.get('c1')?.code).toBe('a = 3');
    expect(session.code('c1')).toBe('a = 2');
    expect(session.state.conflictedCells.has('c1')).toBe(true);
  });

  it('retains an orphan until its replacement cell is confirmed', async () => {
    const { session, socket } = await connectedSession();
    session.setCode('c1', 'a = 2');
    socket.send('cell.removed', { id: 'c1' }, 'removed');
    socket.send('document', { document: doc(2, 'doc-1', []) }, 'still-dirty');
    expect(session.state.conflictedCells.has('c1')).toBe(true);
    connection.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'urn:marimo:problem:conflict',
          title: 'cannot recover yet',
          status: 409,
        }),
        {
          status: 409,
          headers: { 'Content-Type': 'application/problem+json' },
        },
      ),
    );
    await expect(session.restoreDraftAsCell('c1')).rejects.toThrow(
      'cannot recover yet',
    );
    expect(session.draftCells.get('c1')).toBe('a = 2');

    connection.fetch.mockImplementationOnce((_url, request) => {
      const { changes } = JSON.parse(request.body);
      const { id } = changes[0].cell;
      const { etag, code_fingerprint, version } = cell(id, 'a = 2', 3);
      return json({
        document: doc(3, 'doc-1', [id]),
        cells: { [id]: { etag, code_fingerprint, version } },
      });
    });
    const created = await session.restoreDraftAsCell('c1');
    expect(session.code(created)).toBe('a = 2');
    expect(session.draftCells.has('c1')).toBe(false);
  });

  it('recovers host-accepted source from the journal when the process restarts', async () => {
    const { session } = await connectedSession();
    session.setCode('c1', 'a = 2');
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 2')));
    await session.flush();
    expect(session.draftCells.size).toBe(0);
    session.dispose();
    NotebookSocket.sockets = [];

    const { session: reopened } = await connectedSession();
    expect(reopened.state.cells.get('c1')?.code).toBe('a = 1');
    expect(reopened.code('c1')).toBe('a = 2');
    expect(reopened.dirty).toBe(true);
  });

  it('replays accepted unsaved source when a fresh snapshot returns to disk state', async () => {
    const { session, socket } = await connectedSession();
    session.setCode('c1', 'a = 2');
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 2')));
    await session.flush();
    socket.send('reset', {});
    snapshot(socket);
    expect(session.code('c1')).toBe('a = 2');
    expect(session.draftCells.get('c1')).toBe('a = 2');
    connection.fetch.mockResolvedValueOnce(json(draft(3, 'a = 2')));
    await session.flush();
    expect(session.state.cells.get('c1')?.code).toBe('a = 2');
  });

  it('keeps copy of edits typed while a save is in flight', async () => {
    const { session } = await connectedSession();
    let finish: (response: Response) => void = () => undefined;
    session.setCode('c1', 'a = 2');
    connection.fetch
      .mockResolvedValueOnce(json(draft(2, 'a = 2')))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const saving = session.save('original file');
    await vi.waitFor(() => expect(connection.fetch).toHaveBeenCalledTimes(2));
    session.setCode('c1', 'a = 3');
    finish(json({ document: doc(2, 'doc-2'), content: 'updated file' }));
    await saving;
    expect(session.code('c1')).toBe('a = 3');
    expect(session.dirty).toBe(true);
    expect(JSON.parse(connection.fetch.mock.calls[1][1].body).etag).toBe(
      'doc-2',
    );
  });

  it('retries an uncertain edit once control returns after the transport retries finish', async () => {
    const { session, socket } = await connectedSession();
    vi.useFakeTimers();
    connection.fetch.mockRejectedValueOnce(
      new connection.NetworkError('response lost'),
    );
    session.setCode('c1', 'a = 2');
    await vi.advanceTimersByTimeAsync(110);
    expect(connection.fetch).toHaveBeenCalledOnce();
    socket.close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connection.fetch).toHaveBeenCalledOnce();
    const [original] = connection.fetch.mock.calls;
    const resumed = NotebookSocket.sockets[1];
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 2')));
    resumed.open();
    resumed.send('ready', {}, 'new-ready');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(session.state.cells.get('c1')?.code).toBe('a = 2');
    expect(connection.fetch).toHaveBeenCalledTimes(2);
    const [, retry] = connection.fetch.mock.calls;
    expect(retry[1].headers.get('Idempotency-Key')).toBe(
      original[1].headers.get('Idempotency-Key'),
    );
    expect(retry[1].body).toBe(original[1].body);
  });

  it('resumes the stream after a dropped connection and keeps drafts', async () => {
    const { session, socket } = await connectedSession();
    vi.useFakeTimers();
    session.setCode('c1', 'a = 2');
    const generation = session.state.widgetGeneration;
    socket.close(1006);
    await vi.advanceTimersByTimeAsync(2000);
    expect(connection.fetch).not.toHaveBeenCalled();
    expect(NotebookSocket.sockets).toHaveLength(2);
    const resumed = NotebookSocket.sockets[1];
    expect(resumed.url.searchParams.get('cursor')).toBe('snapshot-end');
    expect(resumed.url.searchParams.get('session_id')).toBe('editor-1');
    resumed.open();
    resumed.send('ready', {}, 'next-cursor');
    expect(session.state.phase).toBe('ready');
    expect(session.state.widgetGeneration).toBe(generation);
    expect(session.code('c1')).toBe('a = 2');

    session.disconnect();
    expect(session.state.phase).toBe('closed');
    expect(session.code('c1')).toBe('a = 2');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connection.fetch).not.toHaveBeenCalled();
    expect(NotebookSocket.sockets).toHaveLength(2);
    session.start();
    await vi.advanceTimersByTimeAsync(0);
    const attached = NotebookSocket.sockets[2];
    expect(attached.url.searchParams.has('cursor')).toBe(false);
    snapshot(attached, undefined, null);
    expect(session.state.phase).toBe('ready');
    expect(session.code('c1')).toBe('a = 2');
  });

  it('resumes publishing when edit control returns and cancels pending typing on close', async () => {
    const { session, socket } = await connectedSession();
    vi.useFakeTimers();
    const grantEditing = (edit: boolean) =>
      socket.send('marimo', {
        marimo: {
          op: 'consumer-capabilities',
          consumer_capabilities: { edit, interact: true },
        },
      });
    session.setCode('c1', 'a = 2');
    grantEditing(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(connection.fetch).not.toHaveBeenCalled();
    expect(session.code('c1')).toBe('a = 1');
    expect(session.draftCells.get('c1')).toBe('a = 2');
    connection.fetch.mockResolvedValueOnce(json(draft(2, 'a = 2')));
    grantEditing(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(connection.fetch).toHaveBeenCalledOnce();
    expect(session.state.cells.get('c1')?.code).toBe('a = 2');

    session.setCode('c1', 'a = 3');
    session.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(connection.fetch).toHaveBeenCalledOnce();
  });

  it('drops old runtime state on reset and keeps stale drafts for review', async () => {
    const { session, socket } = await connectedSession();
    socket.send(
      'runtime',
      {
        runtime: {
          id: 'runtime-1',
          notebook_id: 'n1',
          state: { status: 'ready' },
          marimo_version: '0.26.0',
          created_at: '2026-11-17T00:00:00Z',
        },
      },
      'runtime-ready',
    );
    expect(session.state.runtime?.id).toBe('runtime-1');
    const generation = session.state.widgetGeneration;
    session.setCode('c1', 'a = 20');
    socket.send('reset', {});
    expect(session.state.widgetGeneration).toBeGreaterThan(generation);
    expect(session.state.runtime).toBeNull();
    snapshot(socket, cell('c1', 'a = 50', 2), null);
    expect(session.state.phase).toBe('ready');
    expect(session.code('c1')).toBe('a = 20');
    expect(session.state.conflictedCells.has('c1')).toBe(true);
  });

  it('selects the configured SSE transport and streams host and widget events together', async () => {
    vi.stubGlobal('WebSocket', NotebookSocket);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const messages = [
          ['notebook', { notebook: model }],
          ['cell', { cell: cell('c1', 'a = 1', 1) }],
          ['document', { document: doc(1) }],
          ['ready', {}],
          [
            'marimo',
            {
              marimo: {
                op: 'kernel-ready',
                consumer_capabilities: { edit: true, interact: true },
              },
            },
          ],
        ];
        const encoder = new TextEncoder();
        for (const [event, data] of messages) {
          controller.enqueue(
            encoder.encode(
              `${event === 'ready' ? 'id: snapshot-end\n' : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ),
          );
        }
      },
    });
    connection.fetch
      .mockResolvedValueOnce(json({ transport: 'sse' }))
      .mockResolvedValueOnce(
        new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
    const session = new NativeSession({
      baseUrl,
      file: 'project/space #δ_mo.py',
      sessionId: 'editor-1',
    });
    active.add(session);
    session.start();
    await vi.waitFor(() => expect(session.state.phase).toBe('ready'));
    const [configRequest, entry] = connection.fetch.mock.calls;
    expect(configRequest[0]).toBe(
      'http://test.invalid/user/alice/marimo-tools/config',
    );
    expect(new URL(entry[0]).pathname).toBe('/user/alice/marimo/sse');
    expect(new URL(entry[0]).searchParams.get('file')).toBe(
      'project/space #δ_mo.py',
    );
    expect(entry[1].headers.get('Accept')).toBe('text/event-stream');
    expect(NotebookSocket.sockets).toHaveLength(0);
  });

  it('discards only the intended drafts after confirming a disk reload', async () => {
    const { session, socket } = await connectedSession();
    session.setCode('c1', 'a = 42');
    connection.fetch.mockResolvedValueOnce(json({ etag: 'doc-2' }));
    const reverted = session.revert();
    await vi.waitFor(() => expect(connection.fetch).toHaveBeenCalledOnce());
    expect(session.code('c1')).toBe('a = 42');
    socket.send('cell', { cell: cell('c1', 'a = 10', 2) }, 'revert-cell');
    socket.send('document', { document: doc(2, 'doc-2') }, 'revert-document');
    await reverted;
    expect(session.code('c1')).toBe('a = 10');
    expect(session.dirty).toBe(false);
  });

  it.each([
    new Response(null, { status: 404 }),
    new Response(null, { status: 426 }),
    json({ version: 2 }),
  ])(
    'offers the standalone editor before attaching to an incompatible host',
    async (response) => {
      vi.stubGlobal('WebSocket', NotebookSocket);
      connection.capabilities.mockResolvedValueOnce(response);
      const session = new NativeSession({
        baseUrl,
        transport: 'websocket',
        file: 'project/δ_mo.py',
      });
      active.add(session);
      session.start();
      await vi.waitFor(() => expect(session.state.phase).toBe('error'));
      const error = session.state.error;
      expect(error).toBeInstanceOf(NativeCompatibilityError);
      if (error instanceof NativeCompatibilityError) {
        expect(new URL(error.editorUrl).searchParams.get('file')).toBe(
          'project/δ_mo.py',
        );
      }
      expect(NotebookSocket.sockets).toHaveLength(0);
    },
  );

  it('offers reconnect while the marimo host is starting', async () => {
    vi.stubGlobal('WebSocket', NotebookSocket);
    connection.capabilities.mockResolvedValueOnce(
      new Response(null, { status: 503 }),
    );
    const session = new NativeSession({
      baseUrl,
      transport: 'websocket',
      file: model.path,
    });
    active.add(session);
    session.start();
    await vi.waitFor(() => expect(session.state.phase).toBe('error'));
    expect(session.state.error).not.toBeInstanceOf(NativeCompatibilityError);
    expect(session.state.error?.message).toContain('Reconnect');

    session.reconnect();
    await vi.waitFor(() => expect(NotebookSocket.sockets).toHaveLength(1));
    snapshot(NotebookSocket.sockets[0]);
    expect(session.state.phase).toBe('ready');
    expect(session.state.error).toBeNull();
  });

  it('lets a secondary consumer interact while denying edits', async () => {
    const { session, socket } = await connectedSession();
    const listener = vi.fn();
    session.widgetNotification.connect(listener);
    socket.send('marimo', {
      marimo: {
        op: 'consumer-capabilities',
        consumer_capabilities: { edit: false, interact: true },
      },
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(session.state.readOnly).toBe(true);
    expect(session.state.canInteract).toBe(true);
    session.setCode('c1', 'a = 5');
    expect(session.code('c1')).toBe('a = 1');
    await expect(session.run()).rejects.toThrow('read-only');
    socket.send('document', { document: doc(2) }, 'remote-edit');
    expect(session.dirty).toBe(false);
  });

  it.each([true, false])(
    'exports conflicted private source with editing permission %s',
    async (edit) => {
      const { session, socket } = await connectedSession();
      session.setCode('c1', 'local = 2');
      socket.send('marimo', {
        marimo: {
          op: 'consumer-capabilities',
          consumer_capabilities: { edit, interact: true },
        },
      });
      socket.send('cell', { cell: cell('c1', 'remote = 3', 2) });
      socket.send('document', { document: doc(2) });
      connection.fetch.mockResolvedValueOnce(
        json({ content: 'serialized copy' }),
      );

      await expect(session.serializeCopy()).resolves.toBe('serialized copy');
      expect(connection.fetch).toHaveBeenCalledOnce();
      const [url, request] = connection.fetch.mock.calls[0];
      expect(url).toBe(`${baseUrl}api/jupyter-extension/v1/document`);
      expect(JSON.parse(request.body)).toEqual({
        notebookId: 'n1',
        runtimeId: 'runtime-1',
        etag: 'doc-2',
        drafts: { c1: 'local = 2' },
      });
      expect(session.state.cells.get('c1')?.code).toBe('remote = 3');
      expect(session.draftCells.get('c1')).toBe('local = 2');
    },
  );

  it('shows the writer’s edits until takeover and keeps the reader’s private draft', async () => {
    const { session, socket } = await connectedSession();
    const capabilities = (edit: boolean) =>
      socket.send('marimo', {
        marimo: {
          op: 'consumer-capabilities',
          consumer_capabilities: { edit, interact: true },
        },
      });
    session.setCode('c1', 'local = 2');
    capabilities(false);
    connection.fetch.mockResolvedValueOnce(json({ status: 'ok' }));
    const promotion = session.takeOver();
    await session.takeOver();
    expect(session.state.takingOver).toBe(true);
    expect(session.state.readOnly).toBe(true);
    expect(connection.fetch).toHaveBeenCalledTimes(1);
    const [url, request] = connection.fetch.mock.calls[0];
    expect(url).toBe(`${baseUrl}api/kernel/takeover`);
    expect(request.headers.get('Marimo-Session-Id')).toBe('editor-1');
    socket.send('cell', { cell: cell('c1', 'remote = 3', 2) });
    socket.send('document', { document: doc(2) });
    expect(session.code('c1')).toBe('remote = 3');
    expect(session.draftCells.get('c1')).toBe('local = 2');
    capabilities(true);
    await promotion;
    expect(session.state.readOnly).toBe(false);
    expect(session.state.takingOver).toBe(false);
    expect(session.state.conflictedCells.has('c1')).toBe(true);
    expect(session.code('c1')).toBe('local = 2');
    expect(session.state.runtime?.id).toBe('runtime-1');
  });

  it('keeps a rejected takeover read-only and honors viewer-only sessions', async () => {
    const { session, socket } = await connectedSession();
    const capabilities = (interact: boolean) =>
      socket.send('marimo', {
        marimo: {
          op: 'consumer-capabilities',
          consumer_capabilities: { edit: false, interact },
        },
      });
    capabilities(true);
    connection.fetch.mockResolvedValueOnce(
      json({ error: 'Takeover denied by host' }, 403),
    );
    await expect(session.takeOver()).rejects.toThrow(
      'Takeover denied by host',
    );
    expect(session.state.takingOver).toBe(false);
    expect(session.state.readOnly).toBe(true);
    capabilities(false);
    await expect(session.takeOver()).rejects.toThrow('permission');
    expect(connection.fetch).toHaveBeenCalledTimes(1);
  });
});
