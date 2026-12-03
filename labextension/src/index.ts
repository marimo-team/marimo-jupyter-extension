import {
  ILayoutRestorer,
  type JupyterFrontEnd,
  type JupyterFrontEndPlugin,
} from '@jupyterlab/application';
import {
  Clipboard,
  Dialog,
  ICommandPalette,
  InputDialog,
  Notification,
  WidgetTracker,
  showDialog,
  showErrorMessage,
} from '@jupyterlab/apputils';
import { IEditorServices } from '@jupyterlab/codeeditor';
import { PageConfig } from '@jupyterlab/coreutils';
import { IFileBrowserFactory } from '@jupyterlab/filebrowser';
import { ILauncher } from '@jupyterlab/launcher';
import { IMainMenu } from '@jupyterlab/mainmenu';
import {
  INotebookWidgetFactory,
  type NotebookWidgetFactory,
} from '@jupyterlab/notebook';
import { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { KernelSpecAPI, ServerConnection } from '@jupyterlab/services';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { registerNotebookCommands } from './native/commands';

import { runIcon } from '@jupyterlab/ui-components';
import {
  isMarimoFile,
  isMarkdownFile,
  isNotebookFile,
  isPythonFile,
  marimoFileType,
} from './file-types';
import {
  leafIconUrl,
  marimoFileIcon,
  marimoIcon,
  marimoIconUrl,
} from './icons';
import {
  type MarimoScratchWidget,
  createMarimoWidget,
  disconnectWidgetByFilePath,
  getWidgetByFilePath,
  getWidgetByInitializationId,
  refreshWidgetByFilePath,
} from './iframe-widget';
import {
  FileChanges,
  NATIVE_FACTORY,
  NativeDocumentFactory,
  NativeDocumentWidget,
  NativeModelFactory,
  jupyterRequest,
} from './native/document';
import {
  OPEN_RUNNING_SESSION_COMMAND,
  type RunningSession,
  buildMarimoUrl,
  createMarimoSessionId,
  fetchRestorableScratchSessions,
  fetchRunningSessions,
  getScratchInitializationId,
  resolveScratchSession,
  takeOverScratchSession,
} from './scratch-notebook';
import { MarimoSidebar } from './sidebar';
import {
  FACTORY_NAME,
  type MarimoDocWidget,
  MarimoWidgetFactory,
} from './widget-factory';

import '../style/base.css';

/**
 * Command IDs used by the extension.
 */
const CommandIDs = {
  openFile: 'marimo:open-file',
  convertNotebook: 'marimo:convert-notebook',
  newNotebook: 'marimo:new-notebook',
  openEditor: 'marimo:open-editor',
  copyAppLink: 'marimo:copy-app-link',
  changeEnvironment: 'marimo:change-environment',
  newNotebookInFolder: 'marimo:new-notebook-in-folder',
  restoreScratchNotebook: 'marimo:restore-scratch-notebook',
  openRunningSession: OPEN_RUNNING_SESSION_COMMAND,
} as const;

/**
 * The JupyterLab command that opens a path with a given document factory.
 * Used both to open marimo notebooks and to reopen them on layout restore.
 */
const DOCUMENT_OPEN_COMMAND = 'docmanager:open';
const PLUGIN_ID = '@marimo-team/jupyter-extension:plugin';

/**
 * Get the base URL for the Marimo proxy.
 */
function getMarimoBaseUrl(): string {
  const baseUrl = PageConfig.getBaseUrl();
  return `${baseUrl}marimo/`;
}

/** Check proxy process state without spawning marimo. */
async function isMarimoProcessAlive(): Promise<boolean> {
  const settings = ServerConnection.makeSettings();
  const response = await ServerConnection.makeRequest(
    `${settings.baseUrl}marimo-tools/health`,
    { method: 'GET' },
    settings,
  );
  if (!response.ok) {
    throw new Error(`Failed to check marimo process (${response.status})`);
  }
  const data = (await response.json()) as { process_alive?: unknown };
  if (typeof data.process_alive !== 'boolean') {
    throw new Error('Invalid marimo health response');
  }
  return data.process_alive;
}

/**
 * Get the selected file path from the file browser.
 */
function getSelectedFilePath(
  fileBrowserFactory: IFileBrowserFactory,
): string | null {
  const browser = fileBrowserFactory.tracker.currentWidget;
  if (!browser) {
    return null;
  }

  const item = browser.selectedItems().next();
  if (item.done || !item.value) {
    return null;
  }

  return item.value.path;
}

interface PythonEnvironment {
  name: string;
  displayName: string;
}

interface EnvironmentSelection {
  accepted: boolean;
  displayName: string;
  venv: string | undefined;
}

async function getPythonEnvironments(): Promise<PythonEnvironment[]> {
  const specs = await KernelSpecAPI.getSpecs();
  const environments: PythonEnvironment[] = [];
  if (!specs?.kernelspecs) {
    return environments;
  }

  for (const [name, spec] of Object.entries(specs.kernelspecs)) {
    if (spec?.language?.toLowerCase() !== 'python') {
      continue;
    }
    if (!spec?.argv?.[0]) {
      continue;
    }
    environments.push({
      name,
      displayName: spec.display_name ?? name,
    });
  }
  return environments;
}

async function resolveKernelEnvironment(kernel: string): Promise<string> {
  const settings = ServerConnection.makeSettings();
  const response = await ServerConnection.makeRequest(
    `${settings.baseUrl}marimo-tools/resolve-kernel`,
    {
      method: 'POST',
      body: JSON.stringify({ kernel }),
    },
    settings,
  );
  const result = (await response.json()) as {
    success: boolean;
    venv?: string;
    error?: string;
  };
  if (!response.ok || !result.success || !result.venv) {
    throw new Error(result.error ?? 'Failed to inspect Python environment');
  }
  return result.venv;
}

async function selectPythonEnvironment(
  options: {
    currentVenv?: string;
    promptWhenDefaultOnly?: boolean;
  } = {},
): Promise<EnvironmentSelection> {
  const environments = await getPythonEnvironments();
  if (
    environments.length === 0 &&
    !options.currentVenv &&
    !options.promptWhenDefaultOnly
  ) {
    return {
      accepted: true,
      displayName: 'Default',
      venv: undefined,
    };
  }

  const defaultLabel = 'Default (no venv)';
  const currentLabel = options.currentVenv
    ? `Current (${options.currentVenv})`
    : undefined;
  const reservedLabels = new Set(
    [defaultLabel, currentLabel].filter((label) => label !== undefined),
  );
  const displayNameCounts = new Map<string, number>();
  for (const environment of environments) {
    displayNameCounts.set(
      environment.displayName,
      (displayNameCounts.get(environment.displayName) ?? 0) + 1,
    );
  }
  const environmentLabels = environments.map((environment) => {
    const label =
      displayNameCounts.get(environment.displayName) === 1
        ? environment.displayName
        : `${environment.displayName} (${environment.name})`;
    return reservedLabels.has(label)
      ? `${label} (${environment.name})`
      : label;
  });
  const labels = [
    defaultLabel,
    ...(currentLabel ? [currentLabel] : []),
    ...environmentLabels,
  ];
  const result = await InputDialog.getItem({
    title: 'Select Python Environment',
    label: 'Kernel:',
    items: labels,
    current: currentLabel ? 1 : 0,
  });
  if (!result.button.accept || result.value === null) {
    return { accepted: false, displayName: '', venv: undefined };
  }

  if (result.value === defaultLabel) {
    return {
      accepted: true,
      displayName: 'Default',
      venv: undefined,
    };
  }
  if (currentLabel && result.value === currentLabel) {
    return {
      accepted: true,
      displayName: 'Current',
      venv: options.currentVenv,
    };
  }

  const selectedIndex = environmentLabels.indexOf(result.value);
  const environment = environments[selectedIndex];
  if (!environment) {
    throw new Error('Selected Python environment is no longer available');
  }
  return {
    accepted: true,
    displayName: environment.displayName,
    venv: await resolveKernelEnvironment(environment.name),
  };
}

interface NotebookEnvironment {
  isMarimo: boolean;
  venv: string | undefined;
}

async function getNotebookEnvironment(
  filePath: string,
): Promise<NotebookEnvironment> {
  const settings = ServerConnection.makeSettings();
  const query = new URLSearchParams({ path: filePath });
  const response = await ServerConnection.makeRequest(
    `${settings.baseUrl}marimo-tools/set-venv?${query.toString()}`,
    { method: 'GET' },
    settings,
  );
  const result = (await response.json()) as {
    success: boolean;
    isMarimo?: boolean;
    venv?: string | null;
    error?: string;
  };
  if (!response.ok || !result.success) {
    throw new Error(result.error ?? 'Failed to inspect notebook');
  }
  return {
    isMarimo: result.isMarimo === true,
    venv: result.venv ?? undefined,
  };
}

/** Sandbox backend reported by GET /marimo-tools/config; null = disabled. */
type SandboxBackend = 'uv' | 'pixi' | null;

interface ProxyConfig {
  no_sandbox: boolean;
  /** Absent on servers predating the pixi backend; fall back to no_sandbox. */
  sandbox?: SandboxBackend;
}

async function getSandboxBackend(): Promise<SandboxBackend> {
  const settings = ServerConnection.makeSettings();
  try {
    const response = await ServerConnection.makeRequest(
      `${settings.baseUrl}marimo-tools/config`,
      { method: 'GET' },
      settings,
    );
    if (response.ok) {
      const config = (await response.json()) as ProxyConfig;
      if (config.sandbox !== undefined) {
        return config.sandbox;
      }
      return config.no_sandbox ? null : 'uv';
    }
  } catch {
    // Sandbox mode is the default when configuration cannot be read.
  }
  return 'uv';
}

/**
 * True when marimo runs with no sandbox backend. Both uv and pixi keep the
 * venv picker: a `tool.marimo.venv.path` set by the picker takes precedence
 * over either backend's per-notebook environment.
 */
async function isSandboxDisabled(): Promise<boolean> {
  return (await getSandboxBackend()) === null;
}

/**
 * The main plugin that provides marimo integration.
 */
const plugin: JupyterFrontEndPlugin<void> = {
  id: PLUGIN_ID,
  description: 'JupyterLab extension for marimo notebook integration',
  autoStart: true,
  requires: [IFileBrowserFactory],
  optional: [
    IEditorServices,
    IRenderMimeRegistry,
    INotebookWidgetFactory,
    ILauncher,
    ILayoutRestorer,
    ICommandPalette,
    IMainMenu,
    ISettingRegistry,
  ],
  activate: async (
    app: JupyterFrontEnd,
    fileBrowserFactory: IFileBrowserFactory,
    editors: IEditorServices | null,
    rendermime: IRenderMimeRegistry | null,
    notebookFactory: NotebookWidgetFactory.IFactory | null,
    launcher: ILauncher | null,
    restorer: ILayoutRestorer | null,
    palette: ICommandPalette | null,
    mainMenu: IMainMenu | null,
    settingRegistry: ISettingRegistry | null,
  ) => {
    const { commands, shell } = app;
    const marimoBaseUrl = getMarimoBaseUrl();
    let nativeByDefault = false;
    const contents = app.serviceManager.contents;
    const refreshFiles = async () =>
      fileBrowserFactory.tracker.currentWidget?.model.refresh();
    const nativeTracker = new WidgetTracker<NativeDocumentWidget>({
      namespace: 'marimo-native-documents',
    });
    const scratchTracker = new WidgetTracker<MarimoScratchWidget>({
      namespace: 'marimo-scratch-notebooks',
    });
    let restorableScratchSessions: RunningSession[] | null = null;

    // Register the Marimo file type for _mo.py files
    app.docRegistry.addFileType(marimoFileType);

    /**
     * Open a file in the marimo editor via the document registry.
     */
    async function openMarimoDocument(
      filePath: string,
      native = nativeByDefault,
    ): Promise<void> {
      await commands.execute(DOCUMENT_OPEN_COMMAND, {
        path: filePath,
        factory: native ? NATIVE_FACTORY : FACTORY_NAME,
      });
    }

    /**
     * Open the marimo editor on a notebook that has no file yet.
     */
    async function openScratchNotebook(
      options: {
        initId?: string;
        label?: string;
        activate?: boolean;
        recover?: boolean;
      } = {},
    ): Promise<MarimoScratchWidget> {
      const recoverySessionId = options.recover
        ? createMarimoSessionId()
        : undefined;
      const widget = createMarimoWidget(marimoBaseUrl, {
        initId: options.initId,
        sessionId: recoverySessionId,
        kiosk: options.recover,
        label: options.label ?? 'New Notebook',
      });

      shell.add(widget, 'main');
      await scratchTracker.add(widget);
      if (options.recover && recoverySessionId && options.initId) {
        void takeOverScratchSession(
          marimoBaseUrl,
          options.initId,
          recoverySessionId,
        ).catch(() => {
          Notification.warning(
            'Notebook recovered read-only. Select “Take over” to edit it.',
          );
        });
      }
      if (options.activate !== false) {
        shell.activateById(widget.id);
      }
      return widget;
    }

    commands.addCommand(CommandIDs.restoreScratchNotebook, {
      execute: async (args) => {
        const initializationId = getScratchInitializationId(args);
        if (restorableScratchSessions === null) {
          throw new Error('Running sessions are not available');
        }
        const session = resolveScratchSession(
          restorableScratchSessions,
          initializationId,
        );
        return openScratchNotebook({
          initId: initializationId,
          label: session.name || 'New Notebook',
          activate: false,
          recover: true,
        });
      },
    });

    commands.addCommand(CommandIDs.openRunningSession, {
      execute: async (args) => {
        const session = args as Partial<RunningSession>;
        if (
          typeof session.path !== 'string' ||
          typeof session.name !== 'string' ||
          typeof session.initializationId !== 'string'
        ) {
          throw new Error('Invalid running session');
        }

        if (session.initializationId.startsWith('__new__')) {
          const existing =
            scratchTracker.find(
              (widget) => widget.initializationId === session.initializationId,
            ) ?? getWidgetByInitializationId(session.initializationId);
          if (existing) {
            shell.activateById(existing.id);
            return existing;
          }
          return openScratchNotebook({
            initId: session.initializationId,
            label: session.name || 'New Notebook',
            recover: true,
          });
        }

        await openMarimoDocument(session.path);
        return undefined;
      },
    });

    if (restorer) {
      const sessionsReady = fetchRestorableScratchSessions(
        marimoBaseUrl,
        isMarimoProcessAlive,
      ).then((sessions) => {
        restorableScratchSessions = sessions;
      });
      void restorer.restore(scratchTracker, {
        command: CommandIDs.restoreScratchNotebook,
        args: (widget) => ({
          initializationId: widget.initializationId,
        }),
        name: (widget) => widget.initializationId,
        when: sessionsReady,
      });
    }

    async function createNotebookAt(
      cwd: string,
      venv: string | undefined,
      autoName = false,
    ): Promise<void> {
      const useNative = nativeByDefault;
      for (;;) {
        let filename = 'untitled_mo.py';
        if (!autoName) {
          const result = await InputDialog.getText({
            title: 'New marimo Notebook',
            label: 'Notebook name:',
          });
          if (!result.button.accept) {
            return;
          }
          filename = (result.value ?? '').trim().replace(/[ -]/g, '_');
          if (!filename || isMarkdownFile(filename)) {
            await showErrorMessage(
              'Invalid filename',
              'Enter a Python notebook name.',
            );
            continue;
          }
          if (!filename.endsWith('.py')) {
            filename += '.py';
          }
        }

        const path = cwd ? `${cwd}/${filename}` : filename;
        if (
          !useNative &&
          nativeTracker.find(
            (candidate) => candidate.context.path === contents.normalize(path),
          )
        ) {
          await showErrorMessage(
            'Notebook is open in the native editor',
            `Choose another name, or close the native tab before replacing “${filename}”.`,
          );
          continue;
        }
        const existingWidget = !useNative && getWidgetByFilePath(path);
        if (
          !useNative &&
          (await contents.get(path, { content: false }).catch(() => null))
        ) {
          const confirm = await showDialog({
            title: 'File Exists',
            body: `"${filename}" already exists. Overwrite?`,
            buttons: [
              Dialog.cancelButton(),
              Dialog.warnButton({ label: 'Overwrite' }),
            ],
          });
          if (!confirm.button.accept) {
            continue;
          }
          if (existingWidget) {
            const sessions = await fetchRunningSessions(marimoBaseUrl).catch(
              () => [],
            );
            const session = sessions.find(
              (candidate) => candidate.path === path,
            );
            if (session) {
              await fetch(`${marimoBaseUrl}api/home/shutdown_session`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: session.sessionId }),
              });
            }
          }
        }

        const created = await jupyterRequest<{ path: string }>('create-stub', {
          method: 'POST',
          body: JSON.stringify({
            path,
            venv,
            newFile: useNative,
            autoName,
          }),
        });
        await refreshFiles();
        if (existingWidget) {
          refreshWidgetByFilePath(path);
          shell.activateById(existingWidget.id);
        } else {
          await openMarimoDocument(created.path, useNative);
        }
        return;
      }
    }

    // Command: Edit Python file with marimo
    commands.addCommand(CommandIDs.openFile, {
      label: 'Edit with marimo',
      caption: 'Edit this Python file in the marimo editor',
      icon: marimoFileIcon,
      isVisible: () => {
        const path = getSelectedFilePath(fileBrowserFactory);
        return path !== null && (isPythonFile(path) || isMarimoFile(path));
      },
      execute: async () => {
        const filePath = getSelectedFilePath(fileBrowserFactory);
        if (!filePath) {
          return;
        }
        await openMarimoDocument(filePath);
      },
    });

    // Command: Convert Jupyter notebook to marimo
    commands.addCommand(CommandIDs.convertNotebook, {
      label: 'Convert to marimo',
      caption: 'Convert this Jupyter notebook to marimo format',
      icon: marimoIcon,
      isVisible: () => {
        const path = getSelectedFilePath(fileBrowserFactory);
        return path !== null && isNotebookFile(path);
      },
      execute: async () => {
        const filePath = getSelectedFilePath(fileBrowserFactory);
        if (!filePath) {
          return;
        }

        // Generate default output path (replace .ipynb with .py)
        const defaultOutput = filePath.replace(/\.ipynb$/, '.py');

        // Show dialog to confirm/edit output filename
        const result = await InputDialog.getText({
          title: 'Convert to marimo',
          label: 'Output filename:',
          text: defaultOutput,
        });

        if (!result.button.accept || !result.value) {
          return;
        }

        const outputPath = result.value;

        try {
          const settings = ServerConnection.makeSettings();
          const response = await ServerConnection.makeRequest(
            `${settings.baseUrl}marimo-tools/convert`,
            {
              method: 'POST',
              body: JSON.stringify({ input: filePath, output: outputPath }),
            },
            settings,
          );

          const result = (await response.json()) as {
            success: boolean;
            error?: string;
          };

          if (!response.ok || !result.success) {
            throw new Error(result.error ?? 'Conversion failed');
          }

          // Refresh the file browser to show the new file
          const browser = fileBrowserFactory.tracker.currentWidget;
          if (browser) {
            await browser.model.refresh();
          }

          // Open the converted file in marimo
          await openMarimoDocument(outputPath);
        } catch (error) {
          showErrorMessage(
            'Conversion failed',
            `Failed to convert notebook: ${error}`,
          );
        }
      },
    });

    // Command: Create new marimo notebook
    commands.addCommand(CommandIDs.newNotebook, {
      label: 'New marimo Notebook',
      caption: 'Create a new marimo notebook',
      execute: async () => {
        try {
          const cwd =
            fileBrowserFactory.tracker.currentWidget?.model.path || '';
          let venv: string | undefined;
          if (!(await isSandboxDisabled())) {
            const selection = await selectPythonEnvironment();
            if (!selection.accepted) {
              return;
            }
            venv = selection.venv;
          }
          if (!nativeByDefault && !cwd && !venv) {
            await openScratchNotebook();
          } else {
            await createNotebookAt(cwd, venv, !cwd && !venv);
          }
        } catch (error) {
          if (nativeByDefault) {
            await showErrorMessage(
              'Could not create marimo notebook',
              String(error),
            );
          } else {
            await openScratchNotebook();
          }
        }
      },
    });

    // Command: Create new marimo notebook (right-click context menu)
    commands.addCommand(CommandIDs.newNotebookInFolder, {
      label: 'New marimo Notebook',
      caption: 'Create a new marimo notebook here',
      icon: marimoIcon,
      execute: async () => {
        const browser = fileBrowserFactory.tracker.currentWidget;
        const selectedItem = browser?.selectedItems().next();
        const cwd =
          !selectedItem?.done && selectedItem?.value?.type === 'directory'
            ? selectedItem.value.path
            : browser?.model.path || '';

        try {
          let venv: string | undefined;
          if (!(await isSandboxDisabled())) {
            const selection = await selectPythonEnvironment();
            if (!selection.accepted) {
              return;
            }
            venv = selection.venv;
          }

          await createNotebookAt(cwd, venv);
        } catch (error) {
          await showErrorMessage(
            'Could not create marimo notebook',
            String(error),
          );
        }
      },
    });

    commands.addCommand(CommandIDs.changeEnvironment, {
      label: 'Change Python Environment',
      caption: 'Change the Python environment used by this marimo notebook',
      icon: marimoIcon,
      isVisible: () => {
        const path = getSelectedFilePath(fileBrowserFactory);
        return path !== null && isPythonFile(path);
      },
      execute: async () => {
        const filePath = getSelectedFilePath(fileBrowserFactory);
        if (!filePath) {
          return;
        }
        const widget = getWidgetByFilePath(filePath);
        const nativeWidget = nativeTracker.find(
          (candidate) => candidate.context.path === filePath,
        );
        let widgetDisconnected = false;
        let nativeDisconnected = false;

        try {
          if (await isSandboxDisabled()) {
            await showErrorMessage(
              'Python environments unavailable',
              'This marimo server is running without sandbox support.',
            );
            return;
          }

          const notebookEnvironment = await getNotebookEnvironment(filePath);
          if (!notebookEnvironment.isMarimo) {
            await showErrorMessage(
              'Not a marimo notebook',
              `“${filePath}” does not define a marimo app.`,
            );
            return;
          }
          const selection = await selectPythonEnvironment({
            currentVenv: notebookEnvironment.venv,
            promptWhenDefaultOnly: true,
          });
          if (!selection.accepted) {
            return;
          }
          if (selection.venv === notebookEnvironment.venv) {
            return;
          }

          const sessions = (await isMarimoProcessAlive())
            ? await fetchRunningSessions(marimoBaseUrl)
            : [];
          const session = sessions.find(
            (candidate) => candidate.path === filePath,
          );
          if (session) {
            const confirmation = await showDialog({
              title: 'Restart marimo notebook?',
              body: `Changing the Python environment will restart “${filePath}”. Make sure your latest edits are saved.`,
              buttons: [
                Dialog.cancelButton(),
                Dialog.okButton({ label: 'Restart' }),
              ],
            });
            if (!confirmation.button.accept) {
              return;
            }
          }

          if (nativeWidget) {
            const { readOnly, document } = nativeWidget.binding.session.state;
            if (
              readOnly &&
              document &&
              document.etag !== document.saved_etag
            ) {
              throw new Error(
                'Save the notebook in the editor with control before changing its environment.',
              );
            }
            if (!readOnly) {
              await nativeWidget.context.save();
            }
            nativeWidget.binding.session.disconnect();
            nativeDisconnected = true;
          }

          const settings = ServerConnection.makeSettings();
          const response = await ServerConnection.makeRequest(
            `${settings.baseUrl}marimo-tools/set-venv`,
            {
              method: 'POST',
              body: JSON.stringify({ path: filePath, venv: selection.venv }),
            },
            settings,
          );
          const result = (await response.json()) as {
            success: boolean;
            error?: string;
          };
          if (!response.ok || !result.success) {
            throw new Error(result.error ?? 'Failed to update environment');
          }

          if (session) {
            if (widget) {
              disconnectWidgetByFilePath(filePath);
              widgetDisconnected = true;
            }
            const shutdownResponse = await fetch(
              `${marimoBaseUrl}api/home/shutdown_session`,
              {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: session.sessionId }),
              },
            );
            if (!shutdownResponse.ok) {
              throw new Error(
                `Failed to stop the current session (${shutdownResponse.status})`,
              );
            }
          }

          if (widget) {
            refreshWidgetByFilePath(filePath);
            widgetDisconnected = false;
            if (!nativeWidget) {
              shell.activateById(widget.id);
            }
          }
          if (nativeWidget) {
            await nativeWidget.binding.reopenAfterEnvironmentChange();
            nativeDisconnected = false;
            if (!widget) {
              shell.activateById(nativeWidget.id);
            }
          }
          Notification.success(
            `Python environment changed to ${selection.displayName}`,
          );
        } catch (error) {
          if (widgetDisconnected) {
            refreshWidgetByFilePath(filePath);
          }
          if (nativeDisconnected) {
            nativeWidget?.binding.session.start();
          }
          await showErrorMessage(
            'Failed to change Python environment',
            `${error}`,
          );
        }
      },
    });

    // Command: Open marimo editor (in new tab)
    commands.addCommand(CommandIDs.openEditor, {
      label: 'Open marimo Editor',
      caption: 'Open the marimo editor in a new tab',
      icon: marimoIcon,
      execute: () => {
        window.open(marimoBaseUrl, '_blank');
      },
    });

    // Command: Copy app link for sharing
    commands.addCommand(CommandIDs.copyAppLink, {
      label: 'Copy App Link',
      caption: 'Copy a shareable link to run this notebook as an app',
      icon: runIcon,
      isVisible: () => {
        const path = getSelectedFilePath(fileBrowserFactory);
        return path !== null && isPythonFile(path);
      },
      execute: async () => {
        const filePath = getSelectedFilePath(fileBrowserFactory);
        if (!filePath) {
          return;
        }

        const hubPrefix = PageConfig.getOption('hubPrefix');
        const base = hubPrefix
          ? `${hubPrefix}user-redirect/marimo/`
          : marimoBaseUrl;
        const appUrl = buildMarimoUrl(base, filePath, { present: true });
        Clipboard.copyToSystem(new URL(appUrl, window.location.origin).href);
        Notification.success('App link copied to clipboard');
      },
    });

    // Add context menu items programmatically for proper visibility support
    // Separator before marimo edit section
    app.contextMenu.addItem({
      type: 'separator',
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 49.5,
    });

    app.contextMenu.addItem({
      command: CommandIDs.openFile,
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 50,
    });

    app.contextMenu.addItem({
      command: CommandIDs.changeEnvironment,
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 50.5,
    });

    app.contextMenu.addItem({
      command: CommandIDs.convertNotebook,
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 51,
    });

    // Separator for marimo section
    app.contextMenu.addItem({
      command: CommandIDs.copyAppLink,
      selector: '.jp-DirListing-item[data-isdir="false"]',
      rank: 49,
    });

    app.contextMenu.addItem({
      command: CommandIDs.newNotebookInFolder,
      selector: '.jp-DirListing',
      rank: 59,
    });

    // Add to launcher if available
    if (launcher) {
      launcher.add({
        command: CommandIDs.newNotebook,
        category: 'Notebook',
        rank: 3,
        kernelIconUrl: leafIconUrl,
      });

      launcher.add({
        command: CommandIDs.openEditor,
        category: 'Other',
        rank: 1,
        kernelIconUrl: marimoIconUrl,
      });
    }

    const sidebar = new MarimoSidebar(commands);
    shell.add(sidebar, 'left', { rank: 200 });
    if (restorer) {
      restorer.add(sidebar, 'marimo-sidebar');
    }

    const widgetFactory = new MarimoWidgetFactory({
      name: FACTORY_NAME,
      fileTypes: ['marimo', 'python'],
      defaultFor: ['marimo'],
    });
    app.docRegistry.addWidgetFactory(widgetFactory);
    const documentTracker = new WidgetTracker<MarimoDocWidget>({
      namespace: 'marimo-documents',
    });
    widgetFactory.widgetCreated.connect((_factory, widget) => {
      void documentTracker.add(widget);
    });
    if (restorer) {
      void restorer.restore(documentTracker, {
        command: DOCUMENT_OPEN_COMMAND,
        args: (widget) => ({
          path: widget.context.path,
          factory: FACTORY_NAME,
        }),
        name: (widget) => widget.context.path,
      });
    }

    if (!editors || !rendermime || !notebookFactory) {
      return;
    }
    const nativeFactory = new NativeDocumentFactory(
      {
        baseUrl: marimoBaseUrl,
        editors,
        notebookFactory,
        notebookSettings: settingRegistry
          ?.load('@jupyterlab/notebook-extension:tracker')
          .catch(() => undefined),
        isCurrent: (content) =>
          shell.currentWidget?.node.contains(content.node) ?? false,
        rendermime,
        contents,
        open: (path) =>
          commands.execute(DOCUMENT_OPEN_COMMAND, {
            path,
            factory: NATIVE_FACTORY,
          }),
        refresh: refreshFiles,
      },
      new FileChanges(contents),
    );
    app.docRegistry.addModelFactory(new NativeModelFactory());
    app.docRegistry.addWidgetFactory(nativeFactory);
    nativeFactory.widgetCreated.connect((_factory, widget) => {
      void nativeTracker.add(widget);
      widget.context.pathChanged.connect(() => {
        if (!widget.isDisposed) {
          void nativeTracker.save(widget);
        }
      });
    });
    if (restorer) {
      void restorer.restore(nativeTracker, {
        command: DOCUMENT_OPEN_COMMAND,
        args: (widget) => ({
          path: widget.context.path,
          factory: nativeFactory.name,
        }),
        name: (widget) => widget.context.path,
      });
    }

    const currentNotebook = () => {
      const active = shell.currentWidget;
      return active instanceof NativeDocumentWidget
        ? active.content
        : undefined;
    };
    registerNotebookCommands(app, currentNotebook, palette);
    mainMenu?.viewMenu.editorViewers.toggleLineNumbers.add({
      id: 'marimo:toggle-line-numbers',
      isEnabled: (widget) => widget instanceof NativeDocumentWidget,
    });

    if (settingRegistry) {
      const [settings, documentSettings] = await Promise.all([
        settingRegistry.load(PLUGIN_ID),
        settingRegistry
          .load('@jupyterlab/docmanager-extension:plugin')
          .catch(() => undefined),
      ]);
      const updateDefault = () => {
        nativeByDefault = settings.get('nativeEditor').composite === true;
        const viewers = documentSettings?.get('defaultViewers').composite;
        if (
          viewers &&
          typeof viewers === 'object' &&
          'marimo' in viewers &&
          viewers.marimo
        ) {
          return; // Lab manages explicitly configured file viewers.
        }
        app.docRegistry.setDefaultWidgetFactory(
          'marimo',
          nativeByDefault ? NATIVE_FACTORY : undefined,
        );
      };
      settings.changed.connect(updateDefault);
      // Lab reapplies its file viewer defaults after restore and on any
      // Document Manager settings change (including toggling autosave).
      const afterViewerSettings = () => queueMicrotask(updateDefault);
      documentSettings?.changed.connect(afterViewerSettings);
      void app.restored.then(afterViewerSettings);
      updateDefault();
    }
  },
};

export default plugin;
