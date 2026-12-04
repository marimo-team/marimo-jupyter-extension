import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { ICommandPalette } from '@jupyterlab/apputils';
import {
  addAboveIcon,
  addBelowIcon,
  copyIcon,
  cutIcon,
  deleteIcon,
  duplicateIcon,
  fastForwardIcon,
  infoIcon,
  moveDownIcon,
  moveUpIcon,
  pasteIcon,
  refreshIcon,
  runIcon,
  stopIcon,
} from '@jupyterlab/ui-components';
import type { NativeNotebook } from './notebook';

export const actions = {
  'run-cell': ['Run Cell', runIcon],
  'run-and-advance': ['Run Cell and Select Next', runIcon],
  'run-and-insert': ['Run Cell and Insert Below', runIcon],
  'run-all': ['Run All', fastForwardIcon],
  interrupt: ['Interrupt', stopIcon],
  'restart-runtime': ['Restart', refreshIcon],
  'insert-above': ['Insert Cell Above', addAboveIcon],
  'insert-below': ['Insert Cell Below', addBelowIcon],
  'duplicate-cell': ['Duplicate Cell', duplicateIcon],
  'delete-cell': ['Delete Cells', deleteIcon],
  'move-up': ['Move Cells Up', moveUpIcon],
  'move-down': ['Move Cells Down', moveDownIcon],
  'cut-cell': ['Cut Cells', cutIcon],
  'copy-cell': ['Copy Cells', copyIcon],
  'paste-cell': ['Paste Cells Below', pasteIcon],
  'edit-mode': ['Enter Edit Mode'],
  'command-mode': ['Enter Command Mode'],
  'select-next': ['Select Next Cell'],
  'select-previous': ['Select Previous Cell'],
  'extend-next': ['Extend Selection Below'],
  'extend-previous': ['Extend Selection Above'],
  'cell-details': ['Show Cell Dependencies', infoIcon],
  'open-app-view': ['Show App View', undefined],
  'toggle-line-numbers': ['Show Line Numbers'],
  'rename-cell': ['Rename Cell'],
  'toggle-disabled': ['Toggle Cell Execution'],
  'toggle-hidden': ['Toggle Cell Source'],
  reconnect: ['Reconnect to marimo'],
} as const;

export type Action = keyof typeof actions;

export function registerNotebookCommands(
  app: JupyterFrontEnd,
  current: () => NativeNotebook | undefined,
  palette: ICommandPalette | null,
): void {
  const entries = Object.keys(actions) as Action[];
  for (const action of entries) {
    const [label, icon] = actions[action];
    const command = `marimo:${action}`;
    app.commands.addCommand(command, {
      label:
        action === 'open-app-view'
          ? () => (current()?.showingApp ? 'Back to Editor' : label)
          : label,
      icon,
      isEnabled: () => current()?.canExecute(action) ?? false,
      isVisible: () => Boolean(current()),
      isToggled:
        action === 'toggle-line-numbers'
          ? () => Boolean(current()?.surface.editorConfig.code.lineNumbers)
          : undefined,
      execute: () => {
        const notebook = current();
        return notebook?.perform(() => notebook.execute(action));
      },
    });
    palette?.addItem({ command, category: 'marimo Notebook' });
  }
  const changed = () => {
    for (const action of entries) {
      app.commands.notifyCommandChanged(`marimo:${action}`);
    }
  };
  let previous: NativeNotebook | undefined;
  app.shell.currentChanged?.connect(() => {
    previous?.actionsChanged.disconnect(changed);
    previous = current();
    previous?.actionsChanged.connect(changed);
    changed();
  });
}
