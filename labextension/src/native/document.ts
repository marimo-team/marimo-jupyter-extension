import {
  Dialog,
  InputDialog,
  Notification,
  showDialog,
} from '@jupyterlab/apputils';
import type { IEditorServices } from '@jupyterlab/codeeditor';
import { PathExt } from '@jupyterlab/coreutils';
import {
  ABCWidgetFactory,
  type DocumentRegistry,
  DocumentWidget,
  TextModelFactory,
} from '@jupyterlab/docregistry';
import type { NotebookWidgetFactory } from '@jupyterlab/notebook';
import {
  type IRenderMime,
  type IRenderMimeRegistry,
  MimeModel,
  RenderedMarkdown,
  markdownRendererFactory,
} from '@jupyterlab/rendermime';
import {
  type Contents,
  type ContentsManager,
  type IContentProvider,
  ServerConnection,
} from '@jupyterlab/services';
import type { ISettingRegistry } from '@jupyterlab/settingregistry';
import { Signal } from '@lumino/signaling';
import { leafIcon } from '../icons';

import { NativeNotebook } from './notebook';
import { RichOutputSession } from './rich-output';
import { NativeSession } from './session';

export const NATIVE_FACTORY = 'marimo (native)';
const MODEL_NAME = 'marimo-native-document';

class NotebookMarkdown extends RenderedMarkdown {
  renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    // Live cells need trust for widgets. Markdown should still be sanitized
    // by Lab after it has parsed links, code fences, and embedded HTML.
    return super.renderModel(
      new MimeModel({ data: model.data, metadata: model.metadata }),
    );
  }
}

export class NativeModelFactory extends TextModelFactory {
  constructor() {
    super(false);
  }

  get name(): string {
    return MODEL_NAME;
  }
}

export async function jupyterRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const settings = ServerConnection.makeSettings();
  const response = await ServerConnection.makeRequest(
    `${settings.baseUrl}marimo-tools/${path}`,
    options,
    settings,
  );
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok) {
    throw new Error(
      value.error ?? `Jupyter Server request failed (${response.status})`,
    );
  }
  return value;
}

export interface EditorServices {
  baseUrl: string;
  editors: IEditorServices;
  notebookFactory: NotebookWidgetFactory.IFactory;
  notebookSettings?: Promise<ISettingRegistry.ISettings | undefined>;
  isCurrent(content: NativeNotebook): boolean;
  rendermime: IRenderMimeRegistry;
  contents: Contents.IManager;
  open(path: string): Promise<unknown>;
  refresh(): Promise<unknown>;
}

async function chooseNotebookPath(initial: string): Promise<string | null> {
  const result = await InputDialog.getText({
    title: 'Save marimo notebook as',
    label: 'Path relative to the Jupyter file browser',
    text: initial,
  });
  if (!result.button.accept || !result.value?.trim()) {
    return null;
  }
  const path = result.value.trim();
  if (!path.endsWith('.py')) {
    throw new Error('Enter a filename ending in .py.');
  }
  return path;
}

/** Publishes host-initiated renames through Lab's regular Contents signals. */
export class FileChanges implements IContentProvider {
  readonly fileChanged = new Signal<this, Contents.IChangedArgs>(this);

  constructor(private readonly contents: Contents.IManager) {
    const drive = (contents as ContentsManager).defaultDrive;
    drive?.contentProviderRegistry?.register(MODEL_NAME, this);
  }

  get = (
    path: string,
    options?: Contents.IFetchOptions,
  ): Promise<Contents.IModel> => this.contents.get(path, options);

  save = (
    path: string,
    options?: Partial<Contents.IModel>,
  ): Promise<Contents.IModel> => this.contents.save(path, options);

  renamed(from: string, to: string): void {
    this.fileChanged.emit({
      type: 'rename',
      oldValue: { path: from, type: 'file' },
      newValue: { path: to, type: 'file' },
    });
  }
}

export class DocumentSession {
  private baseline: string | undefined;
  private operation = Promise.resolve<unknown>(undefined);
  private disposed = false;

  constructor(
    readonly context: DocumentRegistry.Context,
    readonly session: NativeSession,
    private readonly services: EditorServices,
    private readonly fileChanges: FileChanges,
  ) {
    this.session.changed.connect(this.onChange, this);
    context.disposed.connect(this.dispose, this);
    context.pathChanged.connect(this.onPathChanged, this);
    // Lab's autosaver checks canSave before scheduling a write. Keep local
    // drafts dirty while the other editor owns the session.
    Object.defineProperty(context, 'canSave', {
      get: () =>
        !session.state.readOnly &&
        context.contentsModel?.writable === true &&
        !context.model.collaborative,
    });
    context.save = () => this.serialize(() => this.persist());
    context.saveAs = () => this.saveAs();
    context.rename = (filename) => this.rename(filename);
    context.revert = () => this.revert();
    const restoreCheckpoint = context.restoreCheckpoint.bind(context);
    context.restoreCheckpoint = (checkpoint) =>
      this.serialize(async () => {
        if (!context.canSave || context.path !== session.file) {
          throw new Error(
            'Connect as the editing client before restoring a checkpoint.',
          );
        }
        await restoreCheckpoint(checkpoint);
        await this.reload();
      });
  }

  async start(): Promise<void> {
    await this.context.ready;
    if (this.disposed) {
      return;
    }
    this.baseline = await this.readFile(this.context.path);
    this.session.start();
  }

  async reopenAfterEnvironmentChange(): Promise<void> {
    this.baseline = await this.readFile(this.context.path);
    this.session.start();
  }

  private readonly onChange = (): void => {
    this.context.model.dirty = this.session.dirty;
  };

  private readonly onPathChanged = (
    _context: DocumentRegistry.Context,
    path: string,
  ): void => {
    if (path === this.session.file) {
      return;
    }
    this.baseline = undefined;
    void this.serialize(async () => {
      if (this.session.dirty) {
        const result = await showDialog({
          title: 'The marimo notebook moved on disk',
          body: 'Save your edits as a copy before reopening the file at its new path.',
          buttons: [
            Dialog.cancelButton(),
            Dialog.warnButton({
              label: 'Reopen without edits',
              actions: ['discard'],
            }),
            Dialog.okButton({ label: 'Save a copy', actions: ['copy'] }),
          ],
        });
        if (!result.button.accept) {
          return;
        }
        if (result.button.actions.includes('copy')) {
          const copy = await chooseNotebookPath(
            path.replace(/\.py$/, '-recovery.py'),
          );
          if (!copy) {
            return;
          }
          await this.writeCopy(copy);
        }
      }
      this.baseline = await this.readFile(path);
      this.session.rebind(path, { discardDrafts: true });
    }).catch((error: unknown) => {
      Notification.error(String(error));
    });
  };

  private readonly dispose = (): void => {
    this.disposed = true;
    this.session.changed.disconnect(this.onChange, this);
    this.session.dispose();
  };

  private serialize<T>(callback: () => Promise<T>): Promise<T> {
    const request = this.operation
      .catch(() => undefined)
      .then(() => {
        if (this.disposed) {
          throw new Error('The marimo notebook is closed.');
        }
        return callback();
      });
    this.operation = request;
    return request;
  }

  private async readFile(path: string): Promise<string> {
    const actual = await this.services.contents.get(path, {
      content: true,
      format: 'text',
    });
    if (actual.type !== 'file' || typeof actual.content !== 'string') {
      throw new Error('The marimo notebook needs a text file in Jupyter.');
    }
    return actual.content;
  }

  private async verifyFile(): Promise<{ path: string; content: string }> {
    if (
      this.context.path !== this.session.file ||
      this.baseline === undefined
    ) {
      throw new Error(
        'Wait for the marimo notebook to reconnect before writing.',
      );
    }
    const path = this.context.path;
    const actual = await this.readFile(path);
    if (actual !== this.baseline) {
      // A standalone editor on this session may have saved while Lab was a reader.
      const { notebook, document, runtime } = this.session.state;
      const saved =
        notebook && document?.saved_etag
          ? await this.session.requestEditor<{
              content: string | null;
              etag: string | null;
              revision?: 'saved';
            }>('/api/jupyter-extension/v1/document?revision=saved', {
              notebookId: notebook.id,
              runtimeId: runtime?.id,
              etag: document.etag,
            })
          : undefined;
      if (
        saved?.revision !== 'saved' ||
        saved.etag !== document?.saved_etag ||
        saved.content === null ||
        (saved.content !== actual && `${saved.content}\n` !== actual)
      ) {
        throw new Error(
          'The file changed on disk. Reload the saved file or use Save As to keep your edits.',
        );
      }
      this.baseline = actual;
    }
    return { path, content: actual };
  }

  private async persist(): Promise<void> {
    if (!this.session.dirty) {
      return;
    }
    if (this.session.state.readOnly) {
      throw new Error('Take over editing before saving your local changes.');
    }
    const { content } = await this.verifyFile();
    this.baseline = await this.session.save(content);
    this.context.model.fromString(this.baseline);
    this.onChange();
  }

  private async saveAs(): Promise<boolean> {
    const source = this.context.path;
    const extension = PathExt.extname(source);
    const path = await chooseNotebookPath(
      `${source.slice(0, -extension.length)}-copy.py`,
    );
    if (!path) {
      return false;
    }
    return this.serialize(async () => {
      await this.writeCopy(path);
      return true;
    });
  }

  private async writeCopy(path: string): Promise<void> {
    const content = await this.session.serializeCopy();
    await jupyterRequest('write-notebook-copy', {
      method: 'POST',
      body: JSON.stringify({ path, content }),
    });
    await this.services.refresh();
    await this.services.open(path);
  }

  private rename(filename: string): Promise<void> {
    return this.serialize(async () => {
      const { path: oldPath } = await this.verifyFile();
      const newPath = PathExt.join(PathExt.dirname(oldPath), filename);
      if (!newPath.endsWith('.py')) {
        throw new Error('marimo notebooks need a .py extension.');
      }
      if (newPath === oldPath) {
        return;
      }
      await this.session.flush();
      await this.session.rename(newPath);
      this.baseline = await this.readFile(newPath);
      this.fileChanges.renamed(oldPath, newPath);
      await this.services.refresh();
    });
  }

  private revert(): Promise<void> {
    return this.serialize(() => this.reload());
  }

  private async reload(): Promise<void> {
    const path = this.context.path;
    const content = await this.readFile(path);
    if (path === this.session.file) {
      await this.session.revert();
    } else {
      this.session.rebind(path, { discardDrafts: true });
    }
    this.baseline = content;
    this.context.model.fromString(content);
    this.onChange();
  }
}

export class NativeDocumentWidget extends DocumentWidget<NativeNotebook> {
  constructor(
    content: NativeNotebook,
    readonly binding: DocumentSession,
  ) {
    super({ content, context: binding.context });
    this.title.icon = leafIcon;
    this.addClass('jp-NotebookPanel');
    content.populateToolbar(this.toolbar);
  }
}

export class NativeDocumentFactory extends ABCWidgetFactory<NativeDocumentWidget> {
  private readonly contexts = new WeakMap<
    DocumentRegistry.Context,
    { binding: DocumentSession; rich: RichOutputSession }
  >();

  constructor(
    private readonly services: EditorServices,
    private readonly fileChanges: FileChanges,
    isDefault: boolean,
  ) {
    super({
      name: NATIVE_FACTORY,
      label: 'marimo Native Editor (beta)',
      modelName: MODEL_NAME,
      fileTypes: ['marimo', 'python'],
      defaultFor: isDefault ? ['marimo'] : [],
      preferKernel: false,
      canStartKernel: false,
    });
  }

  protected createNewWidget(
    context: DocumentRegistry.Context,
  ): NativeDocumentWidget {
    let entry = this.contexts.get(context);
    if (!entry) {
      const session = new NativeSession({
        baseUrl: this.services.baseUrl,
        file: context.path,
      });
      const binding = new DocumentSession(
        context,
        session,
        this.services,
        this.fileChanges,
      );
      const rich = new RichOutputSession(session);
      context.disposed.connect(() => rich.dispose());
      entry = { binding, rich };
      this.contexts.set(context, entry);
      void binding
        .start()
        .catch((error: unknown) => Notification.error(String(error)));
    }
    const rendermime = this.services.rendermime.clone({
      resolver: context.urlResolver,
    });
    rendermime.addFactory(
      {
        ...markdownRendererFactory,
        createRenderer: (options) => new NotebookMarkdown(options),
      },
      rendermime.getRank('text/markdown'),
    );
    rendermime.addFactory(entry.rich.mimeFactory(), 0);
    const notebook = new NativeNotebook(
      entry.binding.session,
      this.services,
      rendermime,
      context,
    );
    return new NativeDocumentWidget(notebook, entry.binding);
  }
}
