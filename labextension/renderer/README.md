# marimo editor state and output renderer

The JupyterLab extension builds the editor state and output renderer from the
marimo 0.26.0 revision `36cee2261f84000f8a50617f93fc049d81af5cd8` pinned
in `upstream.mjs`. `build-editor.mjs` bundles the
host client, notebook replica, editable document, freshness calculation, and
editor transports with declarations inferred from the pinned sources. The build
installs dependencies from the upstream lockfile in
`labextension/.cache/marimo` and bundles them with the wheel. The Vite
transforms in `patch.mjs` scope marimo's widget registries and editor callbacks
to each notebook. The browser loads the renderer when a live cell produces
rich output.

Set `MARIMO_CHECKOUT` to use an already prepared checkout at the same revision.
With this override, prepare upstream frontend dependencies, the TypeScript
client, and the generated model metadata before building.

## Browser acceptance

Install the built extension wheel in a disposable JupyterLab environment.
Install marimo 0.26.0, pandas, and anywidget in the notebook environment.
The marimo wheel includes the matching standalone editor. The test opens that
editor against the same live notebook to check source and widget updates.
Run the test from the extension repository
root.

```sh
JUPYTER_PYTHON=/path/to/jupyter-env/bin/python \
MARIMO_PATH=/path/to/marimo \
node labextension/renderer/e2e.mjs
```

The test starts with the embedded editor as the server default, then restarts
the disposable server with the native editor enabled in its configuration file.
Set `MARIMO_TEST_SPAWNER_ARG=1` to pass the same setting as a JupyterHub
spawner argument. Set `MARIMO_TRANSPORT=sse` to run over SSE. The script uses
Playwright from the pinned checkout. Install its Chromium browser or set
`PLAYWRIGHT_EXECUTABLE` to a local Chromium executable. All notebook files and
server state created by the test live in a temporary directory.
