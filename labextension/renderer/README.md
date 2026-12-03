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
