import {
  Clipboard,
  Dialog,
  type IFrame,
  InputDialog,
  Toolbar,
  ToolbarButton,
  showDialog,
} from '@jupyterlab/apputils';
import { CodeCell, type IInputPrompt } from '@jupyterlab/cells';
import type { DocumentRegistry } from '@jupyterlab/docregistry';
import type { IOutput } from '@jupyterlab/nbformat';
import {
  Notebook,
  NotebookActions,
  NotebookModel,
  type NotebookWindowedLayout,
} from '@jupyterlab/notebook';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import {
  type LabIcon,
  addIcon,
  circleEmptyIcon,
  circleIcon,
  saveIcon,
} from '@jupyterlab/ui-components';
import { JSONExt } from '@lumino/coreutils';
import type { Message } from '@lumino/messaging';
import { Signal } from '@lumino/signaling';
import { Panel, PanelLayout, Widget } from '@lumino/widgets';
import { createMarimoIFrame } from '../iframe-widget';
import { type Action, actions } from './commands';
import type { EditorServices } from './document';
import { displayOutput, messageOutput } from './outputs';
import { NativeCompatibilityError, type NativeSession } from './session';

import {
  CellInput,
  type Execution,
  type Item,
  freshnessOf,
  itemsInOrder,
} from './upstream/editor';

type SessionState = NativeSession['state'];
type CellSource = Omit<CellInput, 'id'>;
interface CellView {
  widget: CodeCell;
  details: string;
  outputs: string[];
}

const CELL_MIME = 'application/vnd.jupyter.cells';
const clipboardCellList = CellInput.omit({ id: true }).array();
const MARIMO_CELL_MIME = 'application/vnd.marimo.jupyter.cells';

/** Keep Lab's gutter for selection and dragging. marimo has no execution counter. */
class MarimoInputPrompt extends Widget implements IInputPrompt {
  executionCount: string | null = null;
}

class MarimoContentFactory extends Notebook.ContentFactory {
  createInputPrompt(): IInputPrompt {
    const prompt = new MarimoInputPrompt();
    prompt.addClass('jp-InputPrompt');
    return prompt;
  }
}

/** Let Lab manage cells, focus, selection and scrolling. Document mutations go to the host. */
class NotebookSurface extends Notebook {
  onAppend?: () => void;
  onMove?: (ids: string[], target: number) => void;
  onDropCopy?: (cells: unknown, before?: string) => void;

  protected addFooter(): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'jp-Notebook-footer';
    button.tabIndex = -1;
    button.textContent = 'Click to add a cell.';
    button.onclick = () => this.onAppend?.();
    (this.layout as NotebookWindowedLayout).footer = new Widget({
      node: button,
    });
  }

  moveCell(from: number, to: number, count = 1): void {
    this.onMove?.(
      this.widgets.slice(from, from + count).map((cell) => cell.model.id),
      to,
    );
  }

  handleEvent(event: Event): void {
    if (event.type === 'lm-drop') {
      const drop = event as Event & {
        source: unknown;
        dropAction: string;
        mimeData: { getData(key: string): unknown };
      };
      if (drop.source !== this && drop.mimeData.getData(CELL_MIME)) {
        event.preventDefault();
        event.stopPropagation();
        drop.dropAction = 'copy';
        const target =
          event.target instanceof Element
            ? event.target.closest('.jp-Cell')
            : null;
        const id = this.widgets.find((cell) => cell.node === target)?.model.id;
        this.onDropCopy?.(drop.mimeData.getData(CELL_MIME), id);
        return;
      }
    }
    super.handleEvent(event);
  }
}

function clipboardSources(value: unknown): CellSource[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((cell: unknown) => {
    if (
      !cell ||
      typeof cell !== 'object' ||
      !('cell_type' in cell) ||
      cell.cell_type !== 'code' ||
      !('source' in cell)
    ) {
      return [];
    }
    const { source } = cell;
    const code =
      Array.isArray(source) && source.every((line) => typeof line === 'string')
        ? source.join('')
        : source;
    return typeof code === 'string' ? [{ code, name: '_' }] : [];
  });
}

export class NativeNotebook extends Panel {
  readonly actionsChanged = new Signal<this, void>(this);
  readonly surface: NotebookSurface;
  private readonly projection = new NotebookModel({
    languagePreference: 'python',
  });
  private readonly status = new Widget();
  private readonly banner = new Widget();
  private readonly appNotice = new Widget();
  private readonly reader = new Widget();
  private readonly takeOverButton = document.createElement('button');
  private readonly conflicts = new Widget();
  private readonly views = new Map<string, CellView>();
  private updating = false;
  private error = '';
  private cellTools?: Toolbar;
  private actionState = '';
  private readonly buttons: { button: ToolbarButton; action: Action }[] = [];
  private saveButton?: ToolbarButton;
  private appFrame?: IFrame;
  private backButton?: ToolbarButton;
  private readonly cellType = new Widget();

  constructor(
    readonly session: NativeSession,
    private readonly services: Pick<
      EditorServices,
      | 'editors'
      | 'notebookFactory'
      | 'notebookSettings'
      | 'isCurrent'
      | 'baseUrl'
    >,
    private readonly rendermime: IRenderMimeRegistry,
    private readonly context: DocumentRegistry.Context,
  ) {
    super();
    this.addClass('jp-MarimoNative');
    this.node.tabIndex = -1;
    const { notebookFactory, editors } = services;
    this.surface = new NotebookSurface({
      contentFactory: new MarimoContentFactory({
        editorFactory: editors.factoryService.newInlineEditor,
      }),
      mimeTypeService: editors.mimeTypeService,
      editorConfig: notebookFactory.editorConfig,
      notebookConfig: {
        ...notebookFactory.notebookConfig,
        windowingMode: 'none',
      },
      rendermime,
    });
    this.surface.addClass('jp-NotebookPanel-notebook');
    this.surface.addClass('jp-MarimoNotebook');
    void services.notebookSettings?.then((settings) => {
      if (!settings || this.isDisposed) {
        return;
      }
      let previous: boolean | undefined;
      const applyLineNumbers = () => {
        const config = settings.get('codeCellConfig').composite;
        const enabled = Boolean(
          config && JSONExt.isObject(config) && config.lineNumbers,
        );
        if (enabled !== previous) {
          previous = enabled;
          this.setLineNumbers(enabled);
        }
      };
      applyLineNumbers();
      settings.changed.connect(applyLineNumbers, this);
    });
    this.surface.onAppend = () =>
      this.perform(async () => {
        if (!this.readOnly) {
          this.focusCell(await session.insertCell(), 'edit');
        }
      });
    this.surface.onMove = (ids, index) =>
      this.perform(async () => {
        if (!this.readOnly) {
          await session.moveCells(ids, index);
        }
      });
    this.surface.onDropCopy = (cells, before) =>
      this.perform(async () => {
        const sources = clipboardSources(cells);
        if (sources.length && !this.readOnly) {
          await session.insertCells(sources, before, true);
        }
      });
    this.status.addClass('jp-MarimoNative-status');
    this.status.node.setAttribute('role', 'status');
    this.banner.addClass('jp-MarimoNative-banner');
    this.banner.node.setAttribute('role', 'alert');
    this.banner.hide();
    this.reader.addClass('jp-MarimoNative-reader');
    const readerLabel = document.createElement('span');
    readerLabel.textContent =
      'You are viewing this notebook in read-only mode.';
    this.takeOverButton.type = 'button';
    this.takeOverButton.className = 'jp-mod-styled';
    this.takeOverButton.title =
      'Edit in JupyterLab. The current editor will become read-only.';
    this.takeOverButton.onclick = () =>
      this.perform(() => this.session.takeOver());
    this.reader.node.append(readerLabel, this.takeOverButton);
    this.conflicts.addClass('jp-MarimoNative-conflicts');
    this.addWidget(this.banner);
    this.addWidget(this.reader);
    this.addWidget(this.conflicts);
    this.appNotice.addClass('jp-MarimoNative-appNotice');
    this.appNotice.node.setAttribute('role', 'status');
    this.addWidget(this.appNotice);
    this.addWidget(this.surface);
    this.surface.activeCellChanged.connect(this.updateActions, this);
    this.surface.selectionChanged.connect(this.updateActions, this);
    this.session.changed.connect(this.render, this);
    this.context.pathChanged.connect(() => {
      if (this.showingApp) {
        this.closeAppView();
      }
      this.render();
    }, this);
    this.context.fileChanged.connect(this.render, this);
    this.render();
  }

  populateToolbar(toolbar: Toolbar): void {
    toolbar.addClass('jp-NotebookPanel-toolbar');
    this.saveButton = this.button('Save', saveIcon, () => this.context.save());
    toolbar.addItem('save', this.saveButton);
    for (const action of [
      'insert-below',
      'cut-cell',
      'copy-cell',
      'paste-cell',
      'run-and-advance',
      'interrupt',
      'restart-runtime',
      'run-all',
      'open-app-view',
    ] as const) {
      const [name, icon] = actions[action];
      const button = this.button(
        action === 'run-and-advance'
          ? 'Run Cell and Select Next (Shift+Enter)'
          : name,
        action === 'insert-below' ? addIcon : icon,
        () => this.execute(action),
      );
      toolbar.addItem(action, button);
      this.buttons.push({ button, action });
    }
    this.backButton = this.button('Back to Editor', undefined, () =>
      this.execute('open-app-view'),
    );
    toolbar.addItem('back-to-editor', this.backButton);
    this.cellType.node.textContent = 'Code';
    this.cellType.addClass('jp-MarimoNative-cellType');
    this.cellType.node.title = 'marimo cells contain Python source';
    toolbar.addItem('cell-type', this.cellType);
    toolbar.addItem('spacer', Toolbar.createSpacerItem());
    toolbar.addItem('runtime', this.status);
    this.updateActions();
  }

  private button(
    tooltip: string,
    icon: LabIcon | undefined,
    command: () => Promise<unknown>,
  ): ToolbarButton {
    return new ToolbarButton({
      tooltip,
      icon,
      label: icon ? undefined : tooltip,
      onClick: () => this.perform(command),
    });
  }

  protected onActivateRequest(msg: Message): void {
    super.onActivateRequest(msg);
    this.updateActions();
    if (this.appFrame) {
      this.appFrame.node.querySelector('iframe')?.focus();
    } else {
      this.surface.activate();
    }
  }

  get showingApp(): boolean {
    return Boolean(this.appFrame);
  }

  private closeAppView(): void {
    this.appFrame?.dispose();
    this.appFrame = undefined;
    this.surface.show();
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.cellTools?.dispose();
    this.surface.model = null;
    this.projection.dispose();
    this.views.clear();
    this.status.dispose();
    super.dispose();
  }

  async perform(command: () => Promise<unknown>): Promise<void> {
    this.error = '';
    try {
      await command();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
    if (!this.isDisposed) {
      this.renderStatus();
    }
  }

  get readOnly(): boolean {
    return this.session.state.readOnly || !this.fileAllowsEditing;
  }

  private get fileAllowsEditing(): boolean {
    return (
      this.context.path === this.session.file &&
      this.context.contentsModel?.writable !== false
    );
  }

  private get selected(): string | undefined {
    return this.surface.activeCell?.model.id;
  }

  private get selectedIds(): string[] {
    return this.surface.widgets
      .filter((cell) => this.surface.isSelectedOrActive(cell))
      .map((cell) => cell.model.id);
  }

  canExecute(action: Action): boolean {
    if (action === 'open-app-view') {
      return this.showingApp || this.session.state.phase === 'ready';
    }
    if (this.showingApp && action !== 'run-all' && action !== 'interrupt') {
      return false;
    }
    if (action === 'reconnect' || action === 'toggle-line-numbers') {
      return true;
    }
    if (
      [
        'cell-details',
        'copy-cell',
        'select-next',
        'select-previous',
        'extend-next',
        'extend-previous',
        'command-mode',
      ].includes(action)
    ) {
      return Boolean(this.selected);
    }
    if (this.readOnly) {
      return false;
    }
    const ids = this.selectedIds;
    const order = this.session.state.document?.order ?? [];
    if (action === 'move-up') {
      return ids.length > 0 && ids[0] !== order[0];
    }
    if (action === 'move-down') {
      return ids.length > 0 && ids.at(-1) !== order.at(-1);
    }
    if (action === 'paste-cell') {
      return this.pasteSources().length > 0;
    }
    if (action.startsWith('run-') && !['run-all'].includes(action)) {
      return ids.some(
        (id) => !this.session.state.cells.get(id)?.config.disabled,
      );
    }
    return true;
  }

  async execute(action: Action): Promise<void> {
    if (!this.canExecute(action)) {
      return;
    }
    const id = this.selected;
    const ids = this.selectedIds;
    const nb = this.surface;
    const cell = id ? this.session.state.cells.get(id) : undefined;
    switch (action) {
      case 'open-app-view': {
        if (this.showingApp) {
          this.closeAppView();
          this.surface.activate();
        } else {
          const { iframe } = createMarimoIFrame(this.services.baseUrl, {
            filePath: this.session.file,
            kiosk: true,
            present: true,
          });
          this.appFrame = iframe;
          const frame = iframe.node.querySelector('iframe')!;
          frame.classList.add('jp-MarimoNative-appFrame');
          frame.title = `marimo App View for ${this.session.file}`;
          this.surface.hide();
          this.addWidget(iframe);
          frame.focus();
        }
        this.render();
        return;
      }
      case 'toggle-line-numbers':
        this.setLineNumbers(!nb.editorConfig.code.lineNumbers);
        return;
      case 'run-cell':
      case 'run-and-advance':
      case 'run-and-insert': {
        await this.session.run(
          ids.filter(
            (key) => !this.session.state.cells.get(key)?.config.disabled,
          ),
        );
        if (this.isDisposed || id !== this.selected) {
          return;
        }
        const last = ids[ids.length - 1];
        const order = this.session.state.document?.order ?? [];
        const next = order[order.indexOf(last) + 1];
        if (action === 'run-cell') {
          this.focusCell(id, 'command');
        } else if (action === 'run-and-insert' || !next) {
          this.focusCell(await this.session.insertCell(last), 'edit');
        } else {
          this.focusCell(next, 'command');
        }
        return;
      }
      case 'run-all':
        return this.session.run();
      case 'interrupt':
        return this.session.interrupt();
      case 'restart-runtime':
        return this.session.restart();
      case 'reconnect': {
        this.session.reconnect();
        return;
      }
      case 'command-mode':
        nb.mode = 'command';
        return;
      case 'edit-mode':
        nb.mode = 'edit';
        return;
      case 'select-next': {
        NotebookActions.selectBelow(nb);
        return;
      }
      case 'select-previous': {
        NotebookActions.selectAbove(nb);
        return;
      }
      case 'extend-next': {
        NotebookActions.extendSelectionBelow(nb);
        return;
      }
      case 'extend-previous': {
        NotebookActions.extendSelectionAbove(nb);
        return;
      }
      case 'insert-above':
      case 'insert-below':
        this.focusCell(
          await this.session.insertCell(id, action === 'insert-above'),
          'command',
        );
        return;
      case 'copy-cell':
      case 'cut-cell': {
        NotebookActions.copy(nb);
        Clipboard.getInstance().setData(MARIMO_CELL_MIME, this.sources(ids));
        this.updateActions();
        if (action === 'copy-cell') {
          return;
        }
        break;
      }
      case 'paste-cell':
      case 'duplicate-cell': {
        const sources =
          action === 'paste-cell' ? this.pasteSources() : this.sources(ids);
        if (sources.length) {
          const added = await this.session.insertCells(sources, ids.at(-1));
          this.focusCell(added[0], 'command');
        }
        return;
      }
      case 'move-up':
      case 'move-down': {
        const order = this.session.state.document?.order ?? [];
        const target =
          action === 'move-up'
            ? order.indexOf(ids[0]) - 1
            : order.indexOf(ids[ids.length - 1]) + 2 - ids.length;
        await this.session.moveCells(ids, target);
        this.focusCell(id, 'command');
        return;
      }
      case 'delete-cell':
        break;
      case 'cell-details': {
        await showDialog({
          title:
            cell?.name && cell.name !== '_' ? cell.name : 'Cell dependencies',
          body:
            (id && this.views.get(id)?.details) ||
            'No dependencies reported for this revision.',
          buttons: [Dialog.okButton()],
        });
        return;
      }
      case 'rename-cell': {
        if (!cell) {
          return;
        }
        const result = await InputDialog.getText({
          title: 'Rename marimo cell',
          text: cell.name,
        });
        if (result.button.accept && result.value?.trim()) {
          await this.session.renameCell(cell.id, result.value.trim());
        }
        return;
      }
      case 'toggle-disabled':
        if (cell) {
          await this.session.configureCell(cell.id, {
            disabled: !cell.config.disabled,
          });
        }
        return;
      case 'toggle-hidden':
        if (cell) {
          await this.session.configureCell(cell.id, {
            hide_code: !cell.config.hide_code,
          });
        }
        return;
    }
    const index = nb.activeCellIndex;
    await this.session.deleteCells(ids);
    this.focusCell(
      this.session.state.document?.order[
        Math.min(index, nb.widgets.length - 1)
      ],
      'command',
    );
  }

  private sources(ids: string[]): CellSource[] {
    return ids.flatMap((id) => {
      const cell = this.session.state.cells.get(id);
      const code = this.session.code(id);
      return cell && code != null
        ? [{ code, name: cell.name, config: cell.config }]
        : [];
    });
  }

  private setLineNumbers(lineNumbers: boolean): void {
    const config = this.surface.editorConfig;
    this.surface.editorConfig = {
      ...config,
      code: { ...config.code, lineNumbers },
    };
    this.actionsChanged.emit();
  }

  private pasteSources(): CellSource[] {
    const clipboard = Clipboard.getInstance();
    const native = clipboardCellList.safeParse(
      clipboard.getData(MARIMO_CELL_MIME),
    );
    return native.success
      ? native.data
      : clipboardSources(clipboard.getData(CELL_MIME));
  }

  private focusCell(id?: string, mode: 'edit' | 'command' = 'edit'): void {
    const index = this.surface.widgets.findIndex(
      (cell) => cell.model.id === id,
    );
    if (index < 0 || this.isDisposed) {
      return;
    }
    this.surface.deselectAll();
    this.surface.activeCellIndex = index;
    this.surface.mode = mode;
    if (mode === 'edit') {
      this.surface.activeCell?.editor?.focus();
    } else {
      this.surface.activeCell?.node.focus({ preventScroll: true });
    }
    void this.surface.scrollToItem(index).catch(() => undefined);
  }

  private readonly updateActions = (): void => {
    if (this.isDisposed) {
      return;
    }
    for (const { button, action } of this.buttons) {
      button.enabled = this.canExecute(action);
      button.setHidden(
        this.showingApp &&
          (this.readOnly || (action !== 'run-all' && action !== 'interrupt')),
      );
    }
    this.backButton?.setHidden(!this.showingApp);
    this.cellType.setHidden(this.showingApp);
    if (this.saveButton) {
      this.saveButton.enabled = !this.readOnly;
      this.saveButton.setHidden(this.showingApp);
    }
    const input = this.surface.activeCell?.inputArea;
    if (input?.layout instanceof PanelLayout) {
      if (!this.cellTools || this.cellTools.isDisposed) {
        this.cellTools = this.createCellToolbar();
      }
      if (this.cellTools.parent !== input) {
        input.layout.insertWidget(0, this.cellTools);
      }
    }
    this.actionsChanged.emit();
  };

  private createCell(widget: CodeCell): CellView {
    const id = widget.model.id;
    widget.addClass('jp-MarimoNative-cell');
    widget.model.sharedModel.changed.connect((_sender, change) => {
      if (!this.updating && change.sourceChange && !this.readOnly) {
        this.session.setCode(id, widget.model.sharedModel.getSource());
      }
    });
    return { widget, details: '', outputs: [] };
  }

  private createCellToolbar(): Toolbar {
    const toolbar = new Toolbar();
    toolbar.addClass('jp-cell-toolbar');
    toolbar.addClass('jp-MarimoNative-cellTools');
    for (const action of [
      'cell-details',
      'duplicate-cell',
      'move-up',
      'move-down',
      'insert-above',
      'insert-below',
      'delete-cell',
    ] as const) {
      const [label, icon] = actions[action];
      const button = this.button(label, icon, () => this.execute(action));
      toolbar.addItem(action, button);
      const update = () => {
        button.enabled = this.canExecute(action);
      };
      this.actionsChanged.connect(update, button);
      update();
    }
    return toolbar;
  }

  private renderStatus(): void {
    const { phase, runtime, executions, error, readOnly } = this.session.state;
    const busy = [...executions.runs.values()].some(
      (run) =>
        run.runtime_id === runtime?.id && run.state.status === 'running',
    );
    let state = 'Disconnected';
    if (phase === 'connecting') {
      state = 'Connecting';
    } else if (phase === 'ready') {
      switch (runtime?.state.status) {
        case 'ready':
          state = busy ? 'Busy' : 'Idle';
          break;
        case 'starting':
          state = runtime.state.message || 'Starting';
          break;
        case 'stopping':
          state = 'Stopping';
          break;
        case 'ended':
          state =
            runtime.state.outcome.kind === 'failed'
              ? runtime.state.outcome.message || 'Failed'
              : 'Stopped';
          break;
        default:
          state = 'Stopped';
      }
    }
    const title = `Python (marimo) · ${state}${readOnly && phase === 'ready' ? ' · Read only' : ''}`;
    if (this.status.node.title !== title) {
      this.status.node.title = title;
      this.status.node.setAttribute('aria-label', title);
      this.status.node.replaceChildren(
        document.createTextNode('Python (marimo)'),
        (busy ? circleIcon : circleEmptyIcon).element({
          width: '16px',
          height: '16px',
        }),
      );
    }
    const message = this.error || error?.message || '';
    this.banner.node.textContent = message;
    this.banner.setHidden(!message);
    if (error instanceof NativeCompatibilityError) {
      const link = document.createElement('a');
      link.href = error.editorUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open the standalone editor';
      this.banner.node.append(' ', link);
    }
  }

  private updateAppNotice(state: SessionState): void {
    let notice = '';
    if (this.showingApp && state.phase === 'ready') {
      const { executions } = state;
      for (const cell of state.cells.values()) {
        if (cell.config.disabled || !cell.code?.trim()) {
          continue;
        }
        const latest = executions.latest.get(cell.id);
        const live =
          latest === undefined ? undefined : executions.executions.get(latest);
        const result = live ?? executions.results.get(cell.id);
        if (!result || result.record.runtime_id !== state.runtime?.id) {
          notice = this.readOnly
            ? 'Some cells haven’t run. The editor with control can run them.'
            : 'Some cells haven’t run. Choose Run All to show their outputs.';
          break;
        }
        if (
          result.record.state.status === 'completed' &&
          result.record.state.outcome.kind === 'failed'
        ) {
          notice = 'A cell failed. Choose Back to Editor to see the error.';
        }
      }
    }
    if (this.appNotice.node.textContent !== notice) {
      this.appNotice.node.textContent = notice;
    }
    this.appNotice.setHidden(!notice);
  }

  private readonly render = (): void => {
    this.renderStatus();
    const state = this.session.state;
    this.updateAppNotice(state);
    this.reader.setHidden(
      this.showingApp || state.phase !== 'ready' || !this.readOnly,
    );
    this.takeOverButton.hidden = !state.canInteract || !this.fileAllowsEditing;
    this.takeOverButton.disabled = state.takingOver;
    this.takeOverButton.textContent = state.takingOver
      ? 'Taking over…'
      : 'Take over';
    this.renderConflicts(state);
    this.conflicts.setHidden(
      this.showingApp || !this.conflicts.node.childElementCount,
    );
    const order = state.document?.order;
    if (state.phase !== 'ready' || !order) {
      this.actionState = '';
      for (const { widget } of this.views.values()) {
        widget.readOnly = true;
      }
      this.updateActions();
      return;
    }
    this.updating = true;
    try {
      const model = this.projection.sharedModel;
      const ids = order.filter((id) => state.cells.has(id));
      const valid = new Set(ids);
      const active = this.selected;
      if (!ids.length) {
        this.surface.model = null;
      }
      for (let i = model.cells.length - 1; i >= 0; i--) {
        if (!valid.has(model.cells[i].getId())) {
          model.deleteCell(i);
        }
      }
      for (const [i, id] of ids.entries()) {
        if (model.cells[i]?.getId() === id) {
          continue;
        }
        const from = model.cells.findIndex((cell) => cell.getId() === id);
        if (from >= 0) {
          model.deleteCell(from);
        }
        model.insertCell(i, {
          id,
          cell_type: 'code',
          metadata: {},
          source: this.session.code(id) ?? '',
        });
      }
      if (ids.length && !this.surface.model) {
        this.surface.model = this.projection;
        const first = this.surface.activeCell;
        // Lab activates the tab while the editor connection is still opening.
        // Move focus into the selected cell when its DOM is attached.
        if (first) {
          void first.ready.then(() => {
            if (
              this.isDisposed ||
              this.showingApp ||
              first.isDisposed ||
              !this.services.isCurrent(this)
            ) {
              return;
            }
            const focused = document.activeElement;
            if (
              focused === document.body ||
              focused === this.node ||
              focused === this.surface.node ||
              focused === this.parent?.node ||
              focused?.closest('.jp-Launcher')
            ) {
              this.focusCell(first.model.id, 'command');
            }
          });
        }
      }
      if (active && active !== this.selected && valid.has(active)) {
        this.surface.activeCellIndex = ids.indexOf(active);
      }
      for (const [id, view] of this.views) {
        if (!valid.has(id) || view.widget.isDisposed) {
          this.views.delete(id);
        }
      }
      const cellLabels = new Map(
        ids.map((id, index) => {
          const name = state.cells.get(id)?.name;
          return [id, name && name !== '_' ? name : `Cell ${index + 1}`];
        }),
      );
      const { executions } = state;
      const freshness = freshnessOf({
        cells: state.cells,
        executions,
        results: executions.results,
      });
      for (const widget of this.surface.widgets) {
        if (!(widget instanceof CodeCell)) {
          continue;
        }
        const id = widget.model.id;
        const cell = state.cells.get(id);
        if (!cell) {
          continue;
        }
        const view = this.views.get(id) ?? this.createCell(widget);
        this.views.set(id, view);
        const code = this.session.code(id);
        if (code != null && widget.model.sharedModel.getSource() !== code) {
          widget.model.sharedModel.setSource(code);
        }
        widget.readOnly = this.readOnly || cell.code === null;
        widget.inputHidden = cell.config.hide_code;
        const executionId = executions.latest.get(id);
        const live =
          executionId === undefined
            ? undefined
            : executions.executions.get(executionId);
        const result = live ?? executions.results.get(id);
        const execution = result?.record;
        const items = live ? itemsInOrder(live) : [];
        const runtimeId =
          state.runtime?.state.status === 'ready' &&
          execution?.runtime_id === state.runtime.id
            ? (execution?.runtime_id ?? null)
            : null;
        const running = Boolean(
          runtimeId && execution && execution.state.status !== 'completed',
        );
        const executionState = running ? 'running' : 'idle';
        if (widget.model.executionState !== executionState) {
          widget.model.executionState = executionState;
        }
        const { sourceChanged, inputsChanged } = freshness(id);
        const analysis =
          state.analysis?.document_etag === state.document?.etag &&
          code === cell.code
            ? state.analysis.cells[id]
            : undefined;
        const label = running
          ? 'Running'
          : execution?.state.status === 'completed' &&
              execution.state.outcome.kind === 'failed'
            ? 'Error'
            : code !== cell.code
              ? 'Local edits'
              : execution && !runtimeId
                ? 'Retained output'
                : execution && (sourceChanged || inputsChanged)
                  ? 'Outdated output'
                  : cell.config.disabled
                    ? 'Disabled'
                    : execution
                      ? 'Executed'
                      : 'Not run';
        widget.node.dataset.marimoStatus = label;
        view.details = [
          cell.name !== '_' ? cell.name : '',
          label,
          analysis?.defs.length ? `Defines: ${analysis.defs.join(', ')}` : '',
          analysis?.refs.length ? `Reads: ${analysis.refs.join(', ')}` : '',
          analysis?.parents?.length
            ? `Depends on cells: ${analysis.parents.map((id) => cellLabels.get(id) || id).join(', ')}`
            : '',
          ...(analysis?.diagnostics.map((diagnostic) => diagnostic.message) ??
            []),
        ]
          .filter(Boolean)
          .join('\n');
        const prompt =
          widget.node.querySelector<HTMLElement>('.jp-InputPrompt');
        if (prompt) {
          prompt.title = view.details;
        }
        this.renderOutputs(view, result, items, runtimeId);
        this.renderInputs(view, state.canInteract, items);
      }
      const signature = JSON.stringify([
        this.showingApp,
        this.readOnly,
        ids,
        this.selected,
        this.session.state.phase,
        state.cells.get(this.selected ?? '')?.config.disabled,
      ]);
      if (signature !== this.actionState) {
        this.actionState = signature;
        this.updateActions();
      }
    } finally {
      this.updating = false;
    }
  };

  private renderConflicts(state: SessionState): void {
    this.conflicts.node.replaceChildren();
    if (state.phase !== 'ready') {
      return;
    }
    for (const id of state.conflictedCells) {
      const row = document.createElement('div');
      const visible = state.cells.get(id)?.code != null;
      const description = document.createElement('span');
      description.textContent = visible
        ? 'A cell changed while you were editing it.'
        : 'An edited cell is missing from the notebook.';
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.textContent = visible ? 'Keep my edits' : 'Restore as new cell';
      keep.disabled = this.readOnly;
      keep.onclick = () =>
        this.perform(async () => {
          if (visible) {
            this.session.keepDraft(id);
            this.focusCell(id);
          } else {
            const restored = await this.session.restoreDraftAsCell(
              id,
              this.selected,
            );
            this.focusCell(restored);
          }
        });
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.textContent = 'Discard my edits';
      discard.disabled = this.readOnly;
      discard.onclick = () => this.session.discardDraft(id);
      row.append(description, keep, discard);
      this.conflicts.node.append(row);
    }
  }

  private renderInputs(
    view: CellView,
    canInteract: boolean,
    items: readonly Item[],
  ): void {
    const layout = view.widget.layout;
    if (!(layout instanceof PanelLayout)) {
      return;
    }
    const pending = items.find(
      (item) => item.kind === 'input' && item.status === 'pending',
    );
    const current = view.widget.node.querySelector<HTMLFormElement>(
      '.jp-MarimoNative-input',
    );
    if (canInteract && current?.dataset.promptId === pending?.id) {
      return;
    }
    if (current) {
      const prompt = [...layout.widgets].find(
        (child) => child.node === current,
      );
      prompt?.dispose();
    }
    if (pending?.kind !== 'input' || !canInteract) {
      return;
    }
    const form = document.createElement('form');
    form.className = 'jp-MarimoNative-input';
    form.dataset.promptId = pending.id;
    const label = document.createElement('label');
    label.textContent = pending.prompt || 'Python input';
    const value = document.createElement('input');
    value.type = pending.password ? 'password' : 'text';
    label.append(value);
    const button = document.createElement('button');
    button.textContent = 'Submit';
    form.append(label, button);
    form.onsubmit = (event) => {
      event.preventDefault();
      button.disabled = true;
      this.perform(async () => {
        try {
          await this.session.replyToInput(pending.id, value.value);
          value.value = '';
        } finally {
          button.disabled = false;
        }
      });
    };
    layout.addWidget(new Widget({ node: form }));
  }

  private renderOutputs(
    view: CellView,
    result: Pick<Execution, 'record' | 'output'> | null | undefined,
    items: readonly Item[],
    runtimeId: string | null,
  ): void {
    const outputs: IOutput[] = [];
    const context = {
      runtimeId,
      sanitizer: this.rendermime.sanitizer,
      assetUrl: (path: string) => this.session.assetUrl(path),
    };
    if (result) {
      const { record: execution, output } = result;
      for (const item of items) {
        if (item.kind !== 'console') {
          continue;
        }
        const { content } = item;
        outputs.push(
          content.kind === 'media'
            ? displayOutput(content.media, context)
            : {
                output_type: 'stream',
                name: content.stream,
                text: content.text,
              },
        );
      }
      const outcome =
        execution.state.status === 'completed'
          ? execution.state.outcome
          : null;
      if (outcome?.kind === 'failed') {
        outputs.push(messageOutput(outcome.error.message, true));
      } else if (outcome?.kind === 'skipped') {
        outputs.push(messageOutput(outcome.message));
      } else if (outcome?.kind === 'cancelled') {
        outputs.push(messageOutput('Cancelled'));
      } else if (output?.media) {
        outputs.push(displayOutput(output.media, context));
      }
    }
    const model = view.widget.model;
    const serialized = outputs.map((output) => JSON.stringify(output));
    if (model.trusted !== Boolean(runtimeId)) {
      model.trusted = Boolean(runtimeId);
    }
    if (
      serialized.length === view.outputs.length &&
      serialized.every((output, index) => output === view.outputs[index])
    ) {
      return;
    }
    if (model.outputs.length === outputs.length) {
      for (const [index, output] of outputs.entries()) {
        if (serialized[index] !== view.outputs[index]) {
          model.outputs.set(index, output);
        }
      }
    } else {
      model.outputs.fromJSON(outputs);
    }
    view.outputs = serialized;
  }
}
