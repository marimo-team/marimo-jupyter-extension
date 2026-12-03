/**
 * Run against a Jupyter environment that already has the built wheel installed.
 * The marimo executable must provide pandas and anywidget for the test notebook.
 */
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const labextension = fileURLToPath(new URL('../', import.meta.url));
const checkout = resolve(
  process.env.MARIMO_CHECKOUT || join(labextension, '.cache/marimo'),
);
const jupyterPython = process.env.JUPYTER_PYTHON;
const marimoPath = process.env.MARIMO_PATH;
if (!jupyterPython || !marimoPath) {
  throw new Error(
    'Set JUPYTER_PYTHON and MARIMO_PATH to absolute executable paths',
  );
}
const require = createRequire(join(checkout, 'frontend/package.json'));
const { chromium, expect } = require('@playwright/test');

async function freePort() {
  const listener = createServer();
  await new Promise((done, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', done);
  });
  const { port } = listener.address();
  await new Promise((done) => listener.close(done));
  return port;
}

async function waitForServer(server, url, token, logs) {
  for (let attempt = 0; attempt < 90; attempt++) {
    if (server.exitCode !== null) {
      throw new Error(
        `Jupyter exited with status ${server.exitCode}\n${logs()}`,
      );
    }
    const response = await fetch(url, {
      headers: { Authorization: `token ${token}` },
    }).catch(() => null);
    if (response?.ok) {
      return;
    }
    await setTimeout(500);
  }
  throw new Error(`Jupyter did not start\n${logs()}`);
}

async function stopServer(server) {
  if (!server?.pid || server.exitCode !== null) {
    return;
  }
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch (error) {
    if (error.code !== 'ESRCH') {
      throw error;
    }
    return;
  }
  await Promise.race([
    new Promise((done) => server.once('exit', done)),
    setTimeout(5_000),
  ]);
  if (server.exitCode === null && server.signalCode === null) {
    process.kill(-server.pid, 'SIGKILL');
  }
}

async function replaceCode(page, editor, code) {
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(code);
}

async function openDocument(page, path, factory) {
  const id = await page.evaluate(
    async (args) => {
      const widget = await window.jupyterapp.commands.execute(
        'docmanager:open',
        args,
      );
      await widget.revealed;
      return widget.id;
    },
    { path, factory },
  );
  return page.locator(`[id="${id}"]`);
}

async function saveDialog(page, path) {
  const dialog = page
    .locator('.jp-Dialog:visible')
    .filter({ hasText: 'Save marimo notebook as' });
  await dialog.locator('input[type=text]').fill(path);
  await dialog.locator('.jp-Dialog-footer .jp-mod-accept').click();
  await page.waitForFunction(
    (label) =>
      [...window.jupyterapp.shell.widgets('main')].some(
        (widget) => widget.title.label === label && widget.context?.isReady,
      ),
    path,
  );
}

const work = await mkdtemp(join(tmpdir(), 'marimo-jupyter-browser-'));
const token = randomUUID();
let server;
let browser;
let serverLogs = '';
const browserErrors = [];
const redact = (value) =>
  value
    .replaceAll(token, '[Jupyter token]')
    .replace(/([?&](?:token|access_token)=)[^\s"']+/g, '$1[redacted]');
const fixture = fileURLToPath(
  new URL('fixtures/widgets_mo.py', import.meta.url),
);

try {
  const interfaceFile = 'interface_mo.py';
  for (const path of [interfaceFile, 'configured_mo.py']) {
    await writeFile(
      join(work, path),
      'import marimo\n\napp = marimo.App()\n\n@app.cell\ndef _():\n    return\n',
    );
  }
  await copyFile(fixture, join(work, 'left_mo.py'));
  const rightPath = 'manual/right_mo.py';
  await mkdir(join(work, 'manual'));
  await writeFile(
    join(work, 'manual', 'pyproject.toml'),
    '[tool.marimo.runtime]\nauto_instantiate = false\n',
  );
  await copyFile(fixture, join(work, rightPath));
  const occupied = join(work, 'untitled_mo.py');
  await writeFile(occupied, '# Existing user file\n');
  await writeFile(join(work, 'plain.py'), 'print("Opened as Python text")\n');
  await writeFile(
    join(work, 'ordinary.ipynb'),
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          name: 'python3',
          display_name: 'Python 3',
          language: 'python',
        },
      },
      cells: [
        {
          id: 'ordinary',
          cell_type: 'code',
          metadata: {},
          execution_count: null,
          outputs: [],
          source: ['print(6 * 7)'],
        },
      ],
    }),
  );
  const settings = join(work, 'settings');
  const docSettings = join(settings, '@jupyterlab/docmanager-extension');
  await mkdir(docSettings, { recursive: true });
  await writeFile(
    join(docSettings, 'plugin.jupyterlab-settings'),
    JSON.stringify({ autosave: false, autosaveInterval: 1 }),
  );
  const notebookSettings = join(settings, '@jupyterlab/notebook-extension');
  await mkdir(notebookSettings, { recursive: true });
  await writeFile(
    join(notebookSettings, 'tracker.jupyterlab-settings'),
    JSON.stringify({ codeCellConfig: { lineNumbers: true } }),
  );
  const appSettings = join(settings, '@jupyterlab/apputils-extension');
  await mkdir(appSettings, { recursive: true });
  await writeFile(
    join(appSettings, 'notification.jupyterlab-settings'),
    JSON.stringify({ fetchNews: 'false', checkForUpdates: false }),
  );
  const port = await freePort();
  const baseUrl = '/user/test/';
  const origin = `http://127.0.0.1:${port}${baseUrl}`;
  const config = join(work, 'jupyter_server_config.py');
  await writeFile(
    config,
    [
      'c = get_config()',
      `c.ServerApp.root_dir = ${JSON.stringify(work)}`,
      'c.ServerApp.open_browser = False',
      'c.ServerApp.ip = "127.0.0.1"',
      `c.ServerApp.port = ${port}`,
      'c.ServerApp.port_retries = 0',
      `c.ServerApp.base_url = ${JSON.stringify(baseUrl)}`,
      `c.IdentityProvider.token = ${JSON.stringify(token)}`,
      'c.LabApp.expose_app_in_browser = True',
      'c.MarimoProxyConfig.sandbox = None',
      'c.MarimoProxyConfig.skip_update_check = True',
      `c.MarimoProxyConfig.marimo_path = ${JSON.stringify(marimoPath)}`,
      `c.MarimoProxyConfig.transport = ${JSON.stringify(process.env.MARIMO_TRANSPORT ?? 'websocket')}`,
    ].join('\n'),
  );

  async function startServer(args = []) {
    server = spawn(
      jupyterPython,
      ['-m', 'jupyterlab', '--config', config, ...args],
      {
        cwd: work,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          JUPYTER_CONFIG_DIR: join(work, 'jupyter'),
          JUPYTER_DATA_DIR: join(work, 'data'),
          JUPYTERLAB_SETTINGS_DIR: settings,
          JUPYTERLAB_WORKSPACES_DIR: join(work, 'workspaces'),
          JUPYTER_RUNTIME_DIR: join(work, 'runtime'),
          XDG_CACHE_HOME: join(work, 'cache'),
          XDG_STATE_HOME: join(work, 'state'),
          XDG_CONFIG_HOME: join(work, 'config'),
        },
      },
    );
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (data) => {
        serverLogs = (serverLogs + String(data)).slice(-30_000);
      });
    }
    await waitForServer(server, `${origin}api/status`, token, () =>
      redact(serverLogs),
    );
  }
  await startServer();

  browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE }
      : {}),
  });

  const context = await browser.newContext({
    viewport: { width: 1760, height: 1100 },
  });
  context.setDefaultTimeout(30_000);
  const page = await context.newPage();
  page.on('pageerror', (error) => browserErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      browserErrors.push(message.text());
    }
  });
  await page.goto(`${origin}lab/workspaces/marimo-interfaces?token=${token}`);
  await page.waitForFunction(
    () => window.jupyterapp?.commands.hasCommand('docmanager:open'),
    undefined,
    { timeout: 60_000 },
  );
  const launcher = page
    .locator('.jp-LauncherCard')
    .filter({ hasText: 'New marimo Notebook' })
    .first();
  await launcher.click();
  const scratch = page.locator('[id^="marimo-__new__"]');
  await scratch
    .frameLocator('iframe')
    .locator('#App[data-connection-state="OPEN"]')
    .waitFor();
  const scratchId = await scratch.getAttribute('id');
  const classic = await openDocument(page, interfaceFile);
  await classic
    .frameLocator('iframe')
    .locator('#App[data-connection-state="OPEN"]')
    .waitFor();
  // Explicit Open With is available on a deployment using the classic default.
  const beta = await openDocument(page, interfaceFile, 'marimo (native)');
  await expect(beta.locator('.jp-MarimoNative')).toBeVisible();
  await expect(classic.locator('iframe')).toHaveCount(1);
  // Lab persists workspace changes asynchronously after it reveals a tab.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { data } =
          await window.jupyterapp.serviceManager.workspaces.fetch(
            'marimo-interfaces',
          );
        return Object.keys(data);
      }),
    )
    .toEqual(
      expect.arrayContaining([
        `marimo-documents:${interfaceFile}`,
        `marimo-native-documents:${interfaceFile}`,
      ]),
    );
  await page.reload();
  await page.waitForFunction(
    ({ path, scratchId }) => {
      if (!window.jupyterapp?.shell) {
        return false;
      }
      const tabs = [...window.jupyterapp.shell.widgets('main')];
      const documents = tabs.filter((tab) => tab.context?.path === path);
      return (
        documents.some((tab) => tab.node.querySelector('.jp-MarimoNative')) &&
        documents.some((tab) =>
          tab.node.querySelector('.jp-MarimoWidget iframe'),
        ) &&
        tabs.some(
          (tab) => tab.id === scratchId && tab.node.querySelector('iframe'),
        )
      );
    },
    { path: interfaceFile, scratchId },
    { timeout: 60_000 },
  );
  // Change the server configuration as a deployment administrator would.
  await page.goto('about:blank');
  await stopServer(server);
  if (process.env.MARIMO_TEST_SPAWNER_ARG === '1') {
    // Same single-user server argument as c.Spawner.args in jupyterhub_config.py.
    await startServer(['--MarimoProxyConfig.native_editor=True']);
  } else {
    await appendFile(config, '\nc.MarimoProxyConfig.native_editor = True\n');
    await startServer();
  }
  await page.goto(`${origin}lab/workspaces/marimo-configured?token=${token}`);
  await page.waitForFunction(() =>
    window.jupyterapp?.isPluginActivated(
      '@marimo-team/jupyter-extension:plugin',
    ),
  );
  const configured = await openDocument(page, 'configured_mo.py');
  await expect(configured.locator('.jp-MarimoNative')).toBeVisible();
  const explicitClassic = await openDocument(
    page,
    'configured_mo.py',
    'marimo',
  );
  await expect(
    explicitClassic.locator('.jp-MarimoWidget iframe'),
  ).toBeVisible();
  await page.goto(`${origin}lab/workspaces/marimo-launcher`);
  await launcher.click();
  const launched = page
    .locator('.jp-NotebookPanel')
    .filter({ has: page.locator('.jp-MarimoNative') });
  await launched
    .getByRole('status', { name: /Python \(marimo\) · Idle/ })
    .waitFor({ timeout: 90_000 });
  const launchedFile = await page.evaluate(
    () => window.jupyterapp.shell.currentWidget.context.path,
  );
  assert.match(launchedFile, /_mo\.py$/);
  assert.notEqual(launchedFile, 'untitled_mo.py');
  assert.equal(await readFile(occupied, 'utf8'), '# Existing user file\n');
  assert.match(
    await readFile(join(work, launchedFile), 'utf8'),
    /marimo\.App/,
  );
  const surface = launched.locator('.jp-Notebook.jp-MarimoNotebook');
  const cells = surface.locator('.jp-Cell.jp-CodeCell');
  assert.equal(await launched.locator('.jp-NotebookPanel-toolbar').count(), 1);
  const lineNumbers = cells.first().locator('.cm-lineNumbers');
  await lineNumbers.waitFor();
  const toggleLines = () =>
    page.evaluate(() =>
      window.jupyterapp.commands.execute('viewmenu:line-numbering'),
    );
  await toggleLines();
  await lineNumbers.waitFor({ state: 'detached' });
  await toggleLines();
  await lineNumbers.waitFor();
  for (const [index, source] of ['x = 1', 'y = 2', 'z = x + y\nz'].entries()) {
    const cell = cells.nth(index);
    const editor = cell.locator('.cm-content');
    if (index === 0) {
      await surface.locator('.jp-Cell:focus').waitFor({ timeout: 5_000 });
      await page.keyboard.press('Enter');
      await cell.locator('.cm-content:focus').waitFor({ timeout: 5_000 });
    }
    assert.equal(
      await editor.evaluate((node) => node.contains(document.activeElement)),
      true,
    );
    await page.keyboard.insertText(source);
    await page.keyboard.press('Shift+Enter');
    await cells
      .nth(index + 1)
      .locator('.cm-content:focus')
      .waitFor();
    await surface
      .locator('.jp-CodeCell[data-marimo-status="Executed"]')
      .nth(index)
      .waitFor();
    assert.equal(await cell.locator('.jp-InputPrompt').innerText(), '');
  }
  const output = cells.nth(2).locator('.jp-OutputArea-output');
  await output.getByText('3', { exact: true }).waitFor();
  const secondLine = cells
    .nth(2)
    .locator('.cm-lineNumbers')
    .getByText('2', { exact: true });
  await secondLine.waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+l');
  await secondLine.waitFor({ state: 'detached' });
  await page.keyboard.press('Shift+l');
  await secondLine.waitFor();
  await replaceCode(page, cells.first().locator('.cm-content'), 'x = 10');
  await page.keyboard.press('Control+Enter');
  await output.getByText('12', { exact: true }).waitFor();
  await replaceCode(page, cells.first().locator('.cm-content'), 'x = 40');
  await page.keyboard.press('ControlOrMeta+Enter');
  await output.getByText('42', { exact: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  await surface
    .locator('.jp-Cell.jp-mod-active')
    .filter({ hasText: 'y = 2' })
    .waitFor();
  await page.keyboard.press('Enter');
  await cells.nth(1).locator('.cm-content:focus').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('b');
  await expect(cells).toHaveCount(5);
  await page.keyboard.press('d');
  await page.keyboard.press('d');
  await expect(cells).toHaveCount(4);
  // Copy/paste uses the Lab cell clipboard and gives the pasted source its own host ID.
  await cells.nth(1).locator('.cm-content').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('c');
  await page.keyboard.press('v');
  await expect(cells).toHaveCount(5);
  await expect(cells.nth(2).locator('.cm-content')).toHaveText('y = 2');
  await page.keyboard.press('d');
  await page.keyboard.press('d');
  await expect(cells).toHaveCount(4);
  // Native toolbar run advances and flushes edits too.
  await replaceCode(
    page,
    cells.nth(3).locator('.cm-content'),
    'print("Saved from launcher")',
  );
  await launched
    .getByRole('button', { name: /^Run Cell and Select Next/ })
    .click();
  await launched.getByText('Saved from launcher', { exact: true }).waitFor();
  const appButton = (notebook) =>
    notebook.getByRole('button', {
      name: 'Show App View',
      exact: true,
    });
  const frameSelector = 'iframe.jp-MarimoNative-appFrame';
  async function openApp(notebook, file) {
    const pageCount = context.pages().length;
    const labTabs = page.locator('.lm-DockPanel-tabBar [role="tab"]');
    const tabCount = await labTabs.count();
    await appButton(notebook).click();
    const iframe = notebook.locator(frameSelector);
    await expect(iframe).toBeVisible();
    const url = new URL(await iframe.getAttribute('src'), page.url());
    assert.equal(url.origin, new URL(origin).origin);
    assert.equal(url.pathname, `${baseUrl}marimo/`);
    const params = url.searchParams;
    assert.equal(params.get('file'), file);
    assert.equal(params.get('kiosk'), 'true');
    assert.equal(params.get('view-as'), 'present');
    assert.equal(params.get('show-chrome'), 'false');
    const app = notebook.frameLocator(frameSelector);
    await app.locator('#App[data-connection-state="OPEN"]').waitFor();
    await expect(notebook.locator('.jp-MarimoNotebook')).toBeHidden();
    assert.equal(context.pages().length, pageCount);
    assert.equal(await labTabs.count(), tabCount);
    return app;
  }
  async function backToEditor(notebook) {
    await notebook
      .getByRole('button', { name: 'Back to Editor', exact: true })
      .click();
    await expect(notebook.locator(frameSelector)).toBeHidden();
    await expect(notebook.locator('.jp-MarimoNotebook')).toBeVisible();
  }
  const launchedApp = await openApp(launched, launchedFile);
  await expect(launchedApp.getByText('42', { exact: true })).toBeVisible();
  await expect(launchedApp.getByText('x = 40', { exact: true })).toBeHidden();
  await backToEditor(launched);
  await expect(cells.first().locator('.cm-content')).toBeVisible();
  if (process.env.MARIMO_BROWSER_ARTIFACTS) {
    await mkdir(process.env.MARIMO_BROWSER_ARTIFACTS, { recursive: true });
    await launched.screenshot({
      path: join(process.env.MARIMO_BROWSER_ARTIFACTS, 'marimo-launcher.png'),
    });
  }
  await launched.getByRole('button', { name: 'Save', exact: true }).click();
  await expect
    .poll(() => readFile(join(work, launchedFile), 'utf8'))
    .toContain('Saved from launcher');
  const launchedRuntime = await page.evaluate(
    () =>
      window.jupyterapp.shell.currentWidget.binding.session.state.runtime.id,
  );
  await page.reload();
  await page.waitForFunction(
    ({ path, runtime }) => {
      const widget = [...window.jupyterapp.shell.widgets('main')].find(
        (tab) => tab.context?.path === path,
      );
      return widget?.binding?.session.state.runtime?.id === runtime;
    },
    { path: launchedFile, runtime: launchedRuntime },
  );
  await output.getByText('42', { exact: true }).waitFor();

  // Finish the launcher workflow before opening the two widget notebooks.
  await page.evaluate(async (path) => {
    await window.jupyterapp.restored;
    const tab = [...window.jupyterapp.shell.widgets('main')].find(
      (widget) => widget.context?.path === path,
    );
    tab.close();
  }, launchedFile);
  await launched.waitFor({ state: 'detached' });
  // A restored /lab/tree URL can reveal its original document again while
  // the router finishes. Exercise the split view in its own Lab workspace.
  await page.goto(`${origin}lab/workspaces/marimo-widgets`);
  await page.waitForFunction(() => Boolean(window.jupyterapp?.shell));
  const widgets = await page.evaluate(async (rightPath) => {
    await window.jupyterapp.restored;
    const { commands } = window.jupyterapp;
    const left = await commands.execute('docmanager:open', {
      path: 'left_mo.py',
    });
    await left.revealed;
    const right = await commands.execute('docmanager:open', {
      path: rightPath,
      options: { mode: 'split-right', ref: left.id },
    });
    await right.revealed;
    return { left: left.id, right: right.id };
  }, rightPath);
  const left = page.locator(`[id="${widgets.left}"]`);
  const right = page.locator(`[id="${widgets.right}"]`);
  await page.getByRole('tab', { name: 'left_mo.py', exact: true }).click();
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();
  const runtimeStatus = { name: /Python \(marimo\) · (Idle|Busy)/ };
  const runAll = { name: 'Run All', exact: true };
  await left.getByRole('status', runtimeStatus).waitFor({ timeout: 90_000 });
  await left.getByRole('button', runAll).click();
  await left.getByText('Slider value: 3', { exact: true }).waitFor();

  await right.getByRole('status', runtimeStatus).waitFor({ timeout: 90_000 });
  const firstRunApp = await openApp(right, rightPath);
  const hint = right.getByText(/Some cells haven.t run/);
  await expect(hint).toBeVisible();
  await expect(firstRunApp.getByRole('slider')).toHaveCount(0);
  await right.getByRole('button', runAll).click();
  await firstRunApp.getByText('Slider value: 3', { exact: true }).waitFor();
  await expect(hint).toBeHidden();
  await firstRunApp.getByRole('slider').press('ArrowRight');
  await firstRunApp.getByText('Slider value: 4', { exact: true }).waitFor();
  await firstRunApp.getByRole('slider').press('ArrowLeft');
  await firstRunApp.getByText('Slider value: 3', { exact: true }).waitFor();
  await backToEditor(right);
  await right.getByText('Slider value: 3', { exact: true }).waitFor();

  const leftCells = left.locator('.jp-CodeCell');
  const importCell = leftCells.filter({ hasText: 'import pandas as pd' });
  const sliderCell = leftCells.filter({ hasText: 'slider = mo.ui.slider' });
  await expect(importCell).toBeVisible();
  await sliderCell.locator('.cm-content').click();
  await page.keyboard.press('Escape');
  await expect(sliderCell).toHaveClass(/jp-mod-active/);
  const editorState = () =>
    page.evaluate((id) => {
      const tab = [...window.jupyterapp.shell.widgets('main')].find(
        (widget) => widget.id === id,
      );
      const { runtime, document } = tab.content.session.state;
      return {
        runtime: runtime.id,
        revision: document.etag,
        selected: tab.content.surface.activeCell.model.id,
      };
    }, widgets.left);
  const beforeApp = await editorState();
  const thumb = await left.getByRole('slider').elementHandle();
  const app = await openApp(left, 'left_mo.py');
  await app.getByText('Slider value: 3', { exact: true }).waitFor();
  await expect(
    app.getByText('import pandas as pd', { exact: true }),
  ).toBeHidden();
  await expect(importCell).toBeHidden();
  await expect(
    right.locator('.jp-CodeCell .cm-content').first(),
  ).toBeVisible();
  assert.ok(await thumb.evaluate((node) => node.isConnected));
  // A standalone editor in kiosk mode also observes source edits.
  const observer = await context.newPage();
  observer.on('pageerror', (error) => browserErrors.push(String(error)));
  observer.on('console', (message) => {
    if (message.type() === 'error') {
      browserErrors.push(message.text());
    }
  });
  await observer.goto(`${origin}marimo/?file=left_mo.py&kiosk=true`);
  await observer
    .getByText('Slider value: 3', { exact: true })
    .waitFor({ timeout: 10_000 })
    .catch(async (error) => {
      throw new Error(
        `marimo observer displayed: ${(await observer.locator('body').innerText()).slice(0, 1500)}`,
        { cause: error },
      );
    });
  const remoteSlider = app.getByRole('slider').first();
  const thumbAt = (notebook, value) =>
    notebook.locator(`[role="slider"][aria-valuenow="${value}"]`).first();
  await remoteSlider.press('ArrowRight');
  await observer.getByText('Slider value: 4', { exact: true }).waitFor();
  await thumbAt(observer, 4).waitFor();
  await observer.getByRole('slider').first().press('ArrowLeft');
  await app.getByText('Slider value: 3', { exact: true }).waitFor();
  await thumbAt(app, 3).waitFor();
  await backToEditor(left);
  await left.getByText('Slider value: 3', { exact: true }).waitFor();
  await thumbAt(left, 3).waitFor();
  assert.deepEqual(await editorState(), beforeApp);
  assert.ok(await thumb.evaluate((node) => node.isConnected));
  await left.getByRole('slider').focus();
  await page.keyboard.press('ArrowRight');
  await left.getByText('Slider value: 4', { exact: true }).waitFor();
  await observer.getByText('Slider value: 4', { exact: true }).waitFor();
  await thumbAt(observer, 4).waitFor();
  await openApp(left, 'left_mo.py');
  await app.getByText('Slider value: 4', { exact: true }).waitFor();
  await thumbAt(app, 4).waitFor();
  await right.getByText('Slider value: 3', { exact: true }).waitFor();
  await thumbAt(right, 3).waitFor();
  await observer.reload();
  await observer.getByText('Slider value: 4', { exact: true }).waitFor();
  await thumbAt(observer, 4).waitFor();
  const iframe = await left.locator(frameSelector).elementHandle();
  const frame = await iframe.contentFrame();
  await frame.goto(frame.url());
  await app.getByText('Slider value: 4', { exact: true }).waitFor();
  await thumbAt(app, 4).waitFor();

  await right.getByText('trail-000', { exact: true }).waitFor();
  await right.getByTestId('next-page-button').click();
  await right.getByText('trail-005', { exact: true }).waitFor();
  await app.getByText('trail-000', { exact: true }).waitFor();
  if (process.env.MARIMO_BROWSER_ARTIFACTS) {
    await left.screenshot({
      path: join(process.env.MARIMO_BROWSER_ARTIFACTS, 'marimo-app-mode.png'),
    });
  }
  await backToEditor(left);

  const sharedViews = right.locator('.counter-view');
  await sharedViews.nth(1).waitFor();
  assert.equal(await sharedViews.count(), 2);
  await sharedViews.first().click();
  await sharedViews.nth(1).filter({ hasText: 'Widget count: 2' }).waitFor();
  assert.equal(
    await left.getByText('Widget count: 1', { exact: true }).count(),
    2,
  );
  await right.getByText('Python widget count: 2', { exact: true }).waitFor();
  await right
    .getByRole('button', { name: 'Send binary data' })
    .first()
    .click();
  await right.getByText('Echo: 3-1-4', { exact: true }).nth(1).waitFor();
  assert.equal(
    await left.getByText('Echo: 3-1-4', { exact: true }).count(),
    0,
  );

  await expect(importCell.locator('.cm-content')).toBeVisible();
  assert.deepEqual(await editorState(), beforeApp);
  assert.ok(await thumb.evaluate((node) => node.isConnected));
  await thumb.dispose();
  const valueCell = left
    .locator('.jp-MarimoNative-cell')
    .filter({ has: page.getByText('Slider value: 4', { exact: true }) });
  const editor = valueCell.locator('.cm-content');
  await replaceCode(
    page,
    editor,
    'slider_message = f"Edited value: {slider.value}"\nmo.md(slider_message)',
  );
  await editor.press('Control+Enter');
  await left.getByText('Edited value: 4', { exact: true }).waitFor();
  await observer.getByText('Edited value: 4', { exact: true }).waitFor();
  await observer
    .locator('.cm-line')
    .filter({ hasText: 'slider_message = f"Edited value:' })
    .first()
    .waitFor({ state: 'attached' });
  await observer.close();
  await openApp(left, 'left_mo.py');
  await app.getByText('Edited value: 4', { exact: true }).waitFor();
  await backToEditor(left);
  await page.evaluate((id) => {
    window.jupyterapp.shell.activateById(id);
    return window.jupyterapp.commands.execute('docmanager:save');
  }, widgets.left);
  assert.match(
    await readFile(join(work, 'left_mo.py'), 'utf8'),
    /Edited value:/,
  );
  assert.doesNotMatch(
    await readFile(join(work, rightPath), 'utf8'),
    /Edited value:/,
  );

  const originalRuntime = await page.evaluate((id) => {
    const widget = [...window.jupyterapp.shell.widgets('main')].find(
      (candidate) => candidate.id === id,
    );
    return widget.content.session.state.runtime.id;
  }, widgets.left);
  await left.getByRole('button', { name: 'Restart', exact: true }).click();
  await page.waitForFunction(
    ({ id, previous }) => {
      const widget = [...window.jupyterapp.shell.widgets('main')].find(
        (candidate) => candidate.id === id,
      );
      const { phase, runtime } = widget.content.session.state;
      return (
        phase === 'ready' &&
        runtime?.state.status === 'ready' &&
        runtime.id !== previous
      );
    },
    { id: widgets.left, previous: originalRuntime },
  );
  await left.getByRole('button', { name: 'Run All', exact: true }).click();
  await left.getByText('Edited value: 3', { exact: true }).waitFor();
  await right.getByText('Python widget count: 2', { exact: true }).waitFor();
  await right.getByRole('slider').focus();
  await page.keyboard.press('ArrowRight');
  await right.getByText('Slider value: 4', { exact: true }).waitFor();

  const saved = await readFile(join(work, 'left_mo.py'), 'utf8');
  const restartedEditor = left
    .locator('.jp-MarimoNative-cell')
    .filter({ has: page.getByText('Edited value: 3', { exact: true }) })
    .locator('.cm-content');
  await replaceCode(
    page,
    restartedEditor,
    'mo.md(f"Copy only: {slider.value}")',
  );
  await page.evaluate((id) => {
    window.jupyterapp.shell.activateById(id);
    return window.jupyterapp.commands.execute('docmanager:save-as');
  }, widgets.left);
  await saveDialog(page, 'copied_mo.py');
  assert.equal(await readFile(join(work, 'left_mo.py'), 'utf8'), saved);
  assert.match(
    await readFile(join(work, 'copied_mo.py'), 'utf8'),
    /Copy only:/,
  );

  await page.evaluate(
    (path) =>
      window.jupyterapp.commands
        .execute('docmanager:open', { path })
        .then(() => undefined),
    launchedFile,
  );
  // Lab marks the new context ready before its first checkpoint completes.
  await page.waitForFunction(async (path) => {
    const checkpoints =
      await window.jupyterapp.serviceManager.contents.listCheckpoints(path);
    return checkpoints.length > 0;
  }, launchedFile);
  const renamed = 'renamed_mo.py';
  await page.evaluate(
    ([from, to]) => window.jupyterapp.serviceManager.contents.rename(from, to),
    [launchedFile, renamed],
  );
  const renamedWidget = await page.waitForFunction((path) => {
    const widget = [...window.jupyterapp.shell.widgets('main')].find(
      (candidate) => candidate.context?.path === path,
    );
    return (
      widget?.content?.session?.file === path &&
      widget.content.session.state.phase === 'ready' &&
      widget.id
    );
  }, renamed);
  const renamedId = await renamedWidget.jsonValue();
  await page.evaluate(
    (id) => window.jupyterapp.shell.activateById(id),
    renamedId,
  );
  const renamedEditor = page
    .locator(`[id="${renamedId}"] .cm-content`)
    .first();
  await page.evaluate(async () => {
    const { commands } = window.jupyterapp;
    const autosave = 'docmanager:toggle-autosave';
    if (!commands.isToggled(autosave)) {
      await commands.execute(autosave);
    }
  });
  await page.waitForFunction(() =>
    window.jupyterapp.commands.isToggled('docmanager:toggle-autosave'),
  );
  await replaceCode(page, renamedEditor, 'print("Auto-saved after rename")');
  const renamedPath = join(work, renamed);
  let autosaved = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    autosaved = (await readFile(renamedPath, 'utf8')).includes(
      'Auto-saved after rename',
    );
    if (autosaved) {
      break;
    }
    await setTimeout(250);
  }
  if (!autosaved) {
    const state = await page.evaluate((id) => {
      const widget = [...window.jupyterapp.shell.widgets('main')].find(
        (candidate) => candidate.id === id,
      );
      return {
        file: widget.content.session.file,
        readOnly: widget.content.session.state.readOnly,
        canSave: widget.context.canSave,
        dirty: widget.context.model.dirty,
        contents: widget.content.session.code(
          widget.content.session.state.document.order[0],
        ),
      };
    }, renamedId);
    assert.fail(
      `JupyterLab did not autosave the native notebook: ${JSON.stringify(state)}`,
    );
  }
  await page.reload();
  await page.waitForFunction(
    (path) =>
      Boolean(
        window.jupyterapp?.shell &&
          [...window.jupyterapp.shell.widgets('main')].some(
            (widget) =>
              widget.context?.path === path &&
              widget.content?.session?.state.phase === 'ready',
          ),
      ),
    renamed,
  );
  await page
    .locator('.jp-MarimoNative .cm-content')
    .getByText('Auto-saved after rename', { exact: false })
    .waitFor({ state: 'attached' });

  const textEditorId = await page.evaluate(async () => {
    const view = await window.jupyterapp.commands.execute('docmanager:open', {
      path: 'plain.py',
    });
    return view.id;
  });
  await page
    .locator(`[id="${textEditorId}"] .jp-FileEditor .cm-content`)
    .getByText('Opened as Python text', { exact: false })
    .waitFor();

  const ordinaryId = await page.evaluate(async () => {
    // Restoring the split layout can activate another tab after a reload.
    await window.jupyterapp.restored;
    const tab = await window.jupyterapp.commands.execute('docmanager:open', {
      path: 'ordinary.ipynb',
      factory: 'Notebook',
      kernel: { name: 'python3' },
    });
    return tab.id;
  });
  const ordinary = page.locator(`[id="${ordinaryId}"]`);
  await page.waitForFunction(
    (id) => {
      const tab = [...window.jupyterapp.shell.widgets('main')].find(
        (widget) => widget.id === id,
      );
      return tab?.sessionContext.kernelDisplayStatus === 'idle';
    },
    ordinaryId,
    { timeout: 60_000 },
  );
  await page.getByRole('tab', { name: 'ordinary.ipynb', exact: true }).click();
  await ordinary.locator('.jp-CodeCell .cm-content').first().click();
  await page.keyboard.press('Shift+Enter');
  await ordinary
    .locator('.jp-OutputArea-output')
    .getByText('42', { exact: true })
    .waitFor({ timeout: 60_000 });
  assert.match(
    await ordinary.locator('.jp-InputPrompt').first().innerText(),
    /\[\d+\]/,
  );
  assert.equal(await ordinary.locator('.jp-MarimoNotebook').count(), 0);
  await expect(appButton(ordinary)).toHaveCount(0);
  assert.equal(
    await page.evaluate(() =>
      window.jupyterapp.commands.isVisible('marimo:open-app-view'),
    ),
    false,
  );

  // A regular marimo editor tab joins as a viewer. After an explicit handoff,
  // a source edit and its output travel in the opposite direction.
  const followerId = await page.evaluate(async (path) => {
    const tab = await window.jupyterapp.commands.execute('docmanager:open', {
      path,
    });
    return tab.id;
  }, renamed);
  const follower = page.locator(`[id="${followerId}"]`);
  const writer = await context.newPage();
  await writer.goto(`${origin}marimo/?file=${encodeURIComponent(renamed)}`);
  await writer.getByTestId('takeover-button').click();
  await follower.getByRole('status', { name: /Read only/ }).waitFor();
  await openApp(follower, renamed);
  await expect(
    follower.getByRole('button', { ...runAll, disabled: false }),
  ).toHaveCount(0);
  await backToEditor(follower);
  await follower.getByRole('status', { name: /Read only/ }).waitFor();
  const viewerLines = follower
    .locator('.jp-CodeCell')
    .first()
    .locator('.cm-lineNumbers');
  await viewerLines.waitFor();
  await toggleLines();
  await viewerLines.waitFor({ state: 'detached' });
  const nativeEditor = writer
    .getByTestId('cell-editor')
    .filter({ hasText: 'Auto-saved after rename' })
    .locator('.cm-content');
  await replaceCode(
    writer,
    nativeEditor,
    'print("Ran in the standalone editor")',
  );
  await expect(follower.locator('.cm-content').first()).toContainText(
    'print("Ran in the standalone editor")',
  );
  await expect(follower.locator('.jp-OutputArea-output')).not.toContainText([
    'Ran in the standalone editor',
  ]);
  await writer.keyboard.press('Shift+Enter');
  await follower
    .locator('.jp-OutputArea-output')
    .getByText('Ran in the standalone editor', { exact: true })
    .waitFor();
  assert.match(
    await follower.locator('.cm-content').first().innerText(),
    /Ran in the standalone editor/,
  );
  await writer.keyboard.press('ControlOrMeta+s');
  await expect
    .poll(() => readFile(renamedPath, 'utf8'))
    .toContain('Ran in the standalone editor');
  const runtimeBefore = await page.evaluate(
    () =>
      window.jupyterapp.shell.currentWidget.content.session.state.runtime.id,
  );
  const takeOver = follower.getByRole('button', {
    name: 'Take over',
    exact: true,
  });
  await takeOver.click();
  await takeOver.waitFor({ state: 'hidden' });
  await writer.getByTestId('takeover-button').waitFor();
  assert.equal(
    await page.evaluate(
      () =>
        window.jupyterapp.shell.currentWidget.content.session.state.runtime.id,
    ),
    runtimeBefore,
  );
  // Observe document edits independently of execution and disk autosave.
  await page.evaluate(() =>
    window.jupyterapp.commands.execute('docmanager:toggle-autosave'),
  );
  await page.waitForFunction(
    () => !window.jupyterapp.commands.isToggled('docmanager:toggle-autosave'),
  );
  const savedAtHandoff = await readFile(renamedPath, 'utf8');
  const labEditor = follower.locator('.cm-content').first();
  await replaceCode(page, labEditor, 'print("Back in JupyterLab")');
  const observerSource = writer.locator('.cm-line');
  await expect(
    observerSource.filter({ hasText: 'print("Back in JupyterLab")' }).first(),
  ).toBeVisible();
  assert.equal(await readFile(renamedPath, 'utf8'), savedAtHandoff);
  await expect(
    follower.locator('.jp-OutputArea-output').first(),
  ).toContainText('Ran in the standalone editor');
  await replaceCode(page, labEditor, 'print("Saved without running")');
  await page.keyboard.press('ControlOrMeta+s');
  await expect
    .poll(() => readFile(renamedPath, 'utf8'))
    .toContain('Saved without running');
  await expect(
    observerSource
      .filter({ hasText: 'print("Saved without running")' })
      .first(),
  ).toBeVisible();
  await expect(
    follower.locator('.jp-OutputArea-output').first(),
  ).toContainText('Ran in the standalone editor');
  await page.keyboard.press('Control+Enter');
  await writer
    .getByText('Saved without running', { exact: true })
    .first()
    .waitFor();
  await writer.close();

  process.stdout.write(
    'Passed classic marimo editing, scratch launch, server-configured native editor selection and restoration, inline App View, launcher keyboard authoring, notebook line numbers, reactive output, ordinary ipynb execution, two-way slider and editor handoff, native widgets, restart, Save, Save As, named launch, rename, autosave, and Python File Editor in JupyterLab.\n',
  );
} catch (error) {
  const lab = browser?.contexts()[0]?.pages()[0];
  if (lab && !lab.isClosed()) {
    const tabs = await lab
      .evaluate(() =>
        [...(window.jupyterapp?.shell.widgets('main') ?? [])].map((tab) => ({
          title: tab.title.label,
          visible: tab.isVisible,
          phase: tab.content?.session?.state.phase,
          alert: tab.node.querySelector('[role="alert"]')?.textContent,
          status: tab.node
            .querySelector('[role="status"]')
            ?.getAttribute('aria-label'),
        })),
      )
      .catch(() => []);
    process.stderr.write(`${redact(JSON.stringify(tabs))}\n`);
  }
  process.stderr.write(`${redact(serverLogs)}\n`);
  if (browserErrors.length) {
    process.stderr.write(`${redact(browserErrors.join('\n'))}\n`);
  }
  throw error;
} finally {
  await browser?.close();
  await stopServer(server);
  await rm(work, { recursive: true, force: true });
}
