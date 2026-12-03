import { PageConfig, URLExt } from '@jupyterlab/coreutils';
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { Widget } from '@lumino/widgets';
import type { NativeSession, WidgetNotification } from './session';

export const MARIMO_RICH_MIME = 'application/vnd.marimo.jupyter-rich+json';

interface Display {
  readonly mimetype: string;
  readonly data: string;
  readonly runtimeId: string;
}

interface RendererSession {
  mount(node: HTMLElement, display: Display): () => void;
  notify(notification: WidgetNotification): Promise<void>;
  dispose(): void;
}

interface RendererModule {
  createRendererSession(connection: {
    request(path: string, body: unknown): Promise<unknown>;
    assetUrl(path: string): string;
    error(error: unknown): void;
  }): RendererSession;
}

function rendererBaseUrl(): string {
  const extensions =
    PageConfig.getOption('fullLabextensionsUrl') ||
    URLExt.join(PageConfig.getBaseUrl(), 'lab/extensions');
  return URLExt.join(
    extensions,
    '@marimo-team/jupyter-extension/static/marimo-renderer',
  );
}

let modulePromise: Promise<RendererModule> | undefined;

function loadRenderer(): Promise<RendererModule> {
  if (!modulePromise) {
    const base = rendererBaseUrl();
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = URLExt.join(base, 'renderer.css');
    const stylesReady = new Promise<void>((resolve, reject) => {
      stylesheet.onload = () => resolve();
      stylesheet.onerror = () =>
        reject(new Error('Could not load marimo widget styles'));
    });
    document.head.append(stylesheet);

    const entry = URLExt.join(base, 'renderer.js');
    modulePromise = Promise.all([
      import(/* webpackIgnore: true */ entry) as Promise<RendererModule>,
      stylesReady,
    ])
      .then(([module]) => module)
      .catch((error: unknown) => {
        stylesheet.remove();
        modulePromise = undefined;
        throw error;
      });
  }
  return modulePromise;
}

function isDisplay(value: unknown): value is Display {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const output = value as Partial<Display>;
  return (
    typeof output.data === 'string' &&
    typeof output.mimetype === 'string' &&
    typeof output.runtimeId === 'string'
  );
}

class RichOutputWidget extends Widget implements IRenderMime.IRenderer {
  private renderSequence = 0;
  private renderedGeneration?: number;
  private unmount?: () => void;
  private display?: Display;
  private readonly renderNode = document.createElement('div');
  private readonly disconnect: () => void;

  constructor(private readonly session: RichOutputSession) {
    super();
    this.addClass('jp-MarimoRichOutput');
    this.node.append(this.renderNode);
    this.disconnect = session.listen(() => {
      this.renderNode.inert = !session.canInteract;
      if (this.display && session.canDisplay(this.display)) {
        // A snapshot reset can keep the same runtime ID. Reattach the last
        // output once the restored session can replay its widget models.
        if (this.renderedGeneration !== session.generation) {
          void this.renderDisplay();
        }
      } else if (this.renderedGeneration !== undefined) {
        this.showInactive();
      }
    });
  }

  renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    const output = model.data[MARIMO_RICH_MIME];
    this.display = model.trusted && isDisplay(output) ? output : undefined;
    return this.renderDisplay();
  }

  private showInactive() {
    this.renderSequence++;
    this.renderedGeneration = undefined;
    this.unmount?.();
    this.unmount = undefined;
    this.renderNode.inert = false;
    this.renderNode.textContent =
      'Run this cell to activate its marimo output.';
  }

  private async renderDisplay(): Promise<void> {
    const output = this.display;
    if (!output || !this.session.canDisplay(output)) {
      this.showInactive();
      return;
    }

    const sequence = ++this.renderSequence;
    this.renderedGeneration = this.session.generation;
    this.unmount?.();
    this.unmount = undefined;
    this.renderNode.textContent = '';
    try {
      const renderer = await this.session.getRenderer();
      if (
        this.isDisposed ||
        sequence !== this.renderSequence ||
        !this.session.canDisplay(output)
      ) {
        return;
      }
      this.unmount = renderer.mount(this.renderNode, output);
      this.renderNode.inert = !this.session.canInteract;
    } catch (error) {
      if (!this.isDisposed && sequence === this.renderSequence) {
        this.renderNode.textContent =
          error instanceof Error ? error.message : String(error);
      }
    }
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.disconnect();
    this.unmount?.();
    super.dispose();
  }
}

/** One renderer and its notification queue belong to each native notebook. */
export class RichOutputSession {
  private rendererGeneration: number;
  private disposed = false;
  private pending: WidgetNotification[] = [];
  private listeners = new Set<() => void>();
  private renderer?: RendererSession;
  private loading?: Promise<RendererSession>;
  private updates = Promise.resolve();

  constructor(
    private readonly session: NativeSession,
    private readonly onError: (error: unknown) => void = console.warn,
  ) {
    this.rendererGeneration = session.state.widgetGeneration;
    session.widgetNotification.connect(this.onNotification, this);
    session.changed.connect(this.onSessionChanged, this);
  }

  get canInteract(): boolean {
    return this.session.state.canInteract;
  }

  get generation(): number {
    return this.rendererGeneration;
  }

  canDisplay(output: Display): boolean {
    const { runtime, phase } = this.session.state;
    return (
      phase === 'ready' &&
      runtime?.state.status === 'ready' &&
      runtime.id === output.runtimeId
    );
  }

  listen(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  mimeFactory(): IRenderMime.IRendererFactory {
    return {
      mimeTypes: [MARIMO_RICH_MIME],
      safe: false,
      defaultRank: 5,
      createRenderer: () => new RichOutputWidget(this),
    };
  }

  getRenderer(): Promise<RendererSession> {
    if (this.disposed) {
      return Promise.reject(new Error('The marimo notebook closed'));
    }
    if (!this.loading) {
      const generation = this.generation;
      const loading = loadRenderer()
        .then((module) => {
          if (this.disposed || this.generation !== generation) {
            throw new Error('The marimo runtime changed');
          }
          const renderer = module.createRendererSession({
            assetUrl: (path) => this.session.assetUrl(path),
            request: (path, body) => {
              if (
                this.disposed ||
                !this.canInteract ||
                this.generation !== generation
              ) {
                return Promise.reject(
                  new Error('The marimo runtime is unavailable'),
                );
              }
              return this.session.requestEditor(path, body);
            },
            error: this.onError,
          });
          this.renderer = renderer;
          for (const notification of this.pending) {
            this.notify(renderer, notification);
          }
          this.pending = [];
          return this.updates.then(() => renderer);
        })
        .catch((error: unknown) => {
          if (this.loading === loading) {
            this.loading = undefined;
          }
          throw error;
        });
      this.loading = loading;
    }
    return this.loading;
  }

  private notify(renderer: RendererSession, notification: WidgetNotification) {
    this.updates = this.updates
      .then(() => renderer.notify(notification))
      .catch(this.onError);
  }

  private readonly onNotification = (
    _: NativeSession,
    notification: WidgetNotification,
  ) => {
    switch (notification.op) {
      case 'kernel-ready':
      case 'send-ui-element-message':
      case 'remove-ui-elements':
      case 'model-lifecycle':
      case 'function-call-result':
        if (this.renderer) {
          this.notify(this.renderer, notification);
        } else {
          this.pending.push(notification);
        }
    }
  };

  private readonly onSessionChanged = () => {
    if (this.generation !== this.session.state.widgetGeneration) {
      this.reset();
      this.rendererGeneration = this.session.state.widgetGeneration;
    }
    for (const listener of this.listeners) {
      listener();
    }
  };

  private reset() {
    this.renderer?.dispose();
    this.renderer = undefined;
    this.loading = undefined;
    this.pending = [];
    this.updates = Promise.resolve();
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.session.widgetNotification.disconnect(this.onNotification, this);
    this.session.changed.disconnect(this.onSessionChanged, this);
    this.reset();
    this.listeners.clear();
  }
}
