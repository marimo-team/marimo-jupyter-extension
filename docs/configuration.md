# Configuration

## Executable Discovery

By default, the extension searches for `marimo` in:

1. System PATH (via `shutil.which`)
2. Common locations: `~/.local/bin/marimo`, `/opt/bin/marimo`, `/usr/local/bin/marimo`

## Standalone JupyterLab

If you launched JupyterLab directly from a venv (not via JupyterHub), you configure the extension either via a CLI argument or a config file — there is no `jupyterhub_config.py`.

**One-time (CLI argument)**

Pass any `MarimoProxyConfig` option as a flag when starting JupyterLab:

```bash
jupyter lab --MarimoProxyConfig.sandbox=pixi
```

**Permanent (jupyter_server_config.py)**

Find your Jupyter config directory:

```bash
jupyter --config-dir
```

Create or edit `jupyter_server_config.py` in that directory using the same traitlets syntax as below. For example:

```python
c.MarimoProxyConfig.sandbox = "pixi"
```

## Choose an editor

By default, the launcher and `_mo.py` files open marimo’s own editor inside a
JupyterLab tab. The optional native editor uses the **marimo host protocol**.
JupyterLab sends cell edits and run requests to marimo. The host streams source
changes and outputs back to connected editors, including outputs from cells
that marimo reruns when a dependency changes.

The native editor is **beta** because editor-facing parts of the protocol are
still evolving. For example, the cell details panel uses the protocol’s
experimental dependency analysis to show which names a cell defines and reads.
Inline widgets use marimo’s editor APIs on the same session.
[Host protocol](https://github.com/marimo-team/marimo/blob/36cee2261f84000f8a50617f93fc049d81af5cd8/protocols/host/README.md) · [Dependency analysis](https://github.com/marimo-team/marimo/blob/36cee2261f84000f8a50617f93fc049d81af5cd8/protocols/host/experimental/analysis/spec.md)

Set `MarimoProxyConfig.native_editor` to `True` to make the native editor the
default for new tabs. The setting defaults to `False`. JupyterLab restores each
existing tab with the editor that opened it.

On JupyterHub, add this line to `jupyterhub_config.py` to pass the option to
each single-user server. Reload the Hub configuration and restart the user
server to apply it.

```python
c.Spawner.args.append("--MarimoProxyConfig.native_editor=True")
```

For a standalone JupyterLab server, or a shared `jupyter_server_config.py`
loaded by Hub user servers, set the trait directly and restart the server.

```python
c.MarimoProxyConfig.native_editor = True
```

For a single launch, run `jupyter lab --MarimoProxyConfig.native_editor=True`.

To choose an interface for one file, right-click it in the file browser and
select **Open With → marimo** or **Open With → marimo Native Editor (beta)**.
Other `.py` files still open in JupyterLab’s text editor when double-clicked.
An explicit `marimo` entry in JupyterLab’s **Document Manager → Default
Viewers** takes precedence for file-browser opens.
Both marimo interfaces use the configured marimo server and transport.

### Using the native editor

With the beta enabled, the launcher creates a Python file as soon as the notebook opens. At the
Jupyter root with the default environment it chooses `untitled_mo.py`,
then `untitled1_mo.py` and so on. In a folder or with a specific environment,
it asks for the filename. JupyterLab restores the named tab on reload.

The editor uses JupyterLab’s notebook selection and edit modes. **Enter** edits
the selected cell and **Esc** returns to command mode. **Shift+Enter** runs the
selection through marimo and advances, creating a cell at the end. **Ctrl+Enter**
or **Cmd+Enter** runs in place. In command mode, use **A** or **B** to insert
above or below, **D D** to delete, and **X**, **C**, or **V** to cut, copy, or
paste cells. Search for `marimo` in JupyterLab’s Keyboard Shortcuts settings to
customize these bindings.

The toolbar shows runtime activity. The cell's left edge marks running cells,
edits, outdated results, and errors. **Show Cell Dependencies** on the active
cell toolbar gives the status, definitions, and references.

Choose **Show App View** in the notebook toolbar or the **View** menu.
The same JupyterLab tab shows marimo’s presentation with the notebook’s
live outputs and widgets. Choose **Back to Editor** to return to the cells.
If some cells haven’t run, the editor with control can choose **Run All**
from the App View toolbar. Opening the view honors marimo’s startup settings.
Both views share the running session, so widget changes carry across the switch.

Use **View → Show Line Numbers** or press **Shift+L** in command mode to
toggle source line numbers for the current tab. To show them by default,
enable **lineNumbers** under **Settings → Settings Editor → Notebook →
Code Cell Configuration**. Line numbering starts at 1 in each cell.

To follow a JupyterLab notebook in marimo’s own interface, open the same
server’s `marimo/?file=<URL-encoded Jupyter path>&kiosk=true` in another tab.
The two views share the runtime. Moving a slider in either tab updates the
slider and dependent outputs in both. Each editor sends source changes to the
host as you type. Save writes the notebook to disk. Run refreshes its outputs. For a cell containing only
`mo.md(...)`, the standalone reader shows the last rendered Markdown.
To move code editing to marimo, open the same URL
without `kiosk=true` and choose **Take over**. Choose **Take over** in
JupyterLab to edit there again. For a marimo development
checkout, build its standalone frontend from the same commit as the Python
host with `make fe`.

The installed extension wheel was tested with marimo 0.26.0 and JupyterLab
4.5.8 on a standalone
Jupyter Server under `/user/test/`, over both WebSocket and SSE. These tests
covered notebook launches, widget interactions, editor takeover and
source sync, save and restoration, and ordinary Jupyter notebooks.

Before the 0.26.0 migration, browser tests also covered these deployments:

- Standalone Jupyter Server 2.21.1 with JupyterLab 4.5.8 and 4.6.6.
- JupyterHub 5.5.5 with JupyterLab 4.5.8 on the user server.

### Try the bird survey example

Open [the bird survey notebook](https://github.com/marimo-team/marimo-jupyter-extension/blob/main/example/bird_report_mo.py) with **Open With → marimo Native Editor (beta)**.
The example uses pandas and includes all 24 fictional bird sightings in the file.

In **Which birds make the field report?**, try the bird club editor’s proposal.
Move **Minimum flock size** from **1** to **10**. The report shrinks from all six
species to two. Four sightings qualify, accounting for 51 of the 148 birds counted.

Under **Check the field notes**, choose **Marsh**, then **Mallard**. Select both
rows to count **27 birds** across two mornings (12 on November 1 and 15 on
November 3). Move the slider back to **1** to see the two smaller flocks as well.

The browser checks below used JupyterLab 4.5.8 over WebSocket and 4.6.6 over
SSE, each under `/user/test/` with the development host used before 0.26.0.

| Interaction | Observed in the native JupyterLab editor |
| --- | --- |
| Linked filters | Choosing Marsh reduces 24 sightings to eight and narrows the species menu. Choosing Mallard leaves four sightings. Raising the minimum to 10 leaves two. |
| Paging and sorting | The next page shows the next four records. Sorting by Birds works in both directions. Each editor keeps its own page and sort order. |
| Table selection | Selecting the two Mallard rows updates the summary from 12 to 27 birds. Deselecting the first row leaves 15. |
| Standalone observer (4.5.8, WebSocket) | Changing Habitat and Minimum flock size in JupyterLab moves the corresponding controls in standalone. Selecting two sightings checks the same rows and updates the bird total in both editors. |
| Download CSV | **Broken in JupyterLab.** The browser saves JupyterLab HTML as `sightings_table.csv` because the download resolves under `lab/tree/@file/`. Open the same notebook in standalone marimo and use **Export → Download CSV** there. That download used `marimo/@file/` and contained the header and all 24 unfiltered rows. |

The selection-driven summary follows the pattern in the marimo gallery’s
[Altair Reactive Plots](https://marimo.io/gallery/l/altair-reactive-plots).

### Upstream marimo follow-up: unsent draft after takeover

Type in a Python cell in standalone marimo, then choose **Take over** in
JupyterLab before standalone sends the pending edit. Edit and save the same cell
in JupyterLab. The original standalone tab can still show its own unsent draft.
To see the host-confirmed source, open the notebook in a fresh standalone tab
and leave the original tab open to retain the draft.

The upstream fix belongs in marimo’s standalone editor. On losing editing
control, it should display the host-confirmed source and keep the private draft
available for recovery when the user takes over again.

## Traitlets Configuration (JupyterHub)

For JupyterHub deployments, configure the extension in `jupyterhub_config.py`:

```python
from marimo_jupyter_extension.config import MarimoProxyConfig

# Explicit marimo path
c.MarimoProxyConfig.marimo_path = "/opt/bin/marimo"

# Or use uvx mode (runs `uvx marimo` instead)
c.MarimoProxyConfig.uvx_path = "/usr/local/bin/uvx"

# Sandbox backend: "uv" (default), "pixi", or None.
# marimo provisions one environment per notebook from its PEP 723 metadata:
# a uv venv, or a conda script environment from `[tool.pixi]` tables. Both
# backends keep the venv picker. None disables sandboxing (and the picker).
# See "Sandbox backends" below for pixi requirements.
c.MarimoProxyConfig.sandbox = "uv"

# Deprecated alias for `sandbox = None`. When both are set, no_sandbox wins
# and a warning is logged.
# c.MarimoProxyConfig.no_sandbox = True

# Explicit pixi executable for sandbox = "pixi". If not set, the extension
# searches PATH, $PIXI_HOME/bin, ~/.pixi/bin, /opt/pixi/bin, /usr/local/bin.
c.MarimoProxyConfig.pixi_path = "/opt/pixi/bin/pixi"

# Startup timeout in seconds (default: 60; 300 when sandbox = "pixi").
c.MarimoProxyConfig.timeout = 120

# Enable marimo debug logging for spawn troubleshooting.
# This adds the global marimo CLI flag `--log-level DEBUG`.
c.MarimoProxyConfig.debug = True

# Watch notebook files for external changes and reload automatically.
# Useful when editing .py notebooks with Claude Code, Cursor, vim, or other
# external editors while the notebook is open in the browser (default: False).
c.MarimoProxyConfig.watch = True

# Allowed origins for CORS (default: [] — same-origin only).
# Set to ["*"] to allow all origins, or list specific origins.
c.MarimoProxyConfig.allow_origins = ["https://example.com"]

# Suppress the marimo version-check network call on startup (default: False).
c.MarimoProxyConfig.skip_update_check = True

# Minutes of no browser connection before marimo shuts itself down.
# None (the default) keeps the server running indefinitely.
c.MarimoProxyConfig.idle_timeout = 30.0

# Seconds to keep a session alive after a websocket disconnect.
# None (the default) keeps sessions open indefinitely.
c.MarimoProxyConfig.session_ttl = 300

# Path to a template file whose contents are used as the body of every
# new notebook (POST /marimo-tools/create-stub). Read once at extension
# load and cached for the server's lifetime; restart to pick up changes.
# If the path doesn't exist at boot, this extension fails to load and
# the "New Marimo Notebook" launcher entry will 404 until the path is
# fixed and the server is restarted. The file is emitted verbatim —
# pin __generated_with in the template if you care which version
# reads it.
c.MarimoProxyConfig.default_file = "/opt/marimo/notebook_template.py"
```

A typical template (e.g. with a shared `app.setup` block so every new
notebook starts with imports in scope):

```python
import marimo

__generated_with = "0.23.8"
app = marimo.App(width="medium")

with app.setup(hide_code=True):
    import os  # noqa: F401
    from pathlib import Path  # noqa: F401

if __name__ == "__main__":
    app.run()
```

> **PEP 723 / sandbox metadata:** a leading `# /// script ... # ///` block at
> the top of the template is stripped when the template is loaded. The venv
> for a new notebook is supplied per-request (the launcher passes it), so
> keeping the template's own block would produce a duplicate PEP 723 block and
> `uv` would reject the file. Note this means any `requires-python` or
> `dependencies` pins placed in that leading block are dropped — manage those
> outside the leading PEP 723 block if you need them.

## Sandbox backends

`sandbox` selects how marimo builds the per-notebook environment described by a
notebook's PEP 723 header. The proxy passes it to `marimo edit`:

| `sandbox` | Flag passed to marimo | Environment per notebook |
|-----------|-----------------------|--------------------------|
| `"uv"` (default) | `--sandbox` | uv virtualenv from `dependencies` |
| `"pixi"` | `--sandbox=pixi` | conda script environment from `[tool.pixi]` tables, with PyPI packages layered by uv |
| `None` | *(none)* | the interpreter marimo itself runs in |

A bare `--sandbox` selects the uv backend.

### Using pixi

Pick pixi when notebooks need conda-only packages (GDAL, CUDA toolkits, R
bindings). See marimo's
[Pixi sandboxes](https://docs.marimo.io/guides/package_management/inlining_dependencies/)
guide for the notebook side.

**Requirements**

- `marimo>=0.26.0`.
- `pixi>=0.80`, which adds `pixi install --script`. marimo probes for it at
  startup and fails otherwise.
- Network access to conda-forge (or a mirror configured in pixi's global
  config) from the spawned server.

With `uvx_path`, the extension requests `marimo[sandbox]>=0.26.0` for Pixi so
uvx cannot reuse an older installed version. With `marimo_path` or PATH
discovery, upgrade marimo in that environment:

```bash
uv pip install --upgrade "marimo[sandbox]>=0.26.0"
```

**Install pixi where the spawned server can see it**

- In the image or on the host, as root: `curl -fsSL https://pixi.sh/install.sh | sh`
  (set `PIXI_HOME=/opt/pixi` first to install system-wide), or
- From conda-forge into an existing conda base: `conda install -c conda-forge pixi`, or
- Per user, with the same installer, which lands in `~/.pixi/bin`.

marimo locates pixi with `shutil.which("pixi")`, so either put its `bin`
directory on the spawner `PATH` or set `pixi_path`. When `pixi_path` (or a
common install location) points outside `PATH`, the extension prepends that
directory to `PATH` for the spawned marimo process. If pixi cannot be found the
extension fails at load time with a `FileNotFoundError` naming both fixes.

```python
c.MarimoProxyConfig.sandbox = "pixi"
c.MarimoProxyConfig.pixi_path = "/opt/pixi/bin/pixi"  # or add its dir to PATH
```

**Persist the package cache**

pixi keeps solved environments and downloaded packages in its cache
(`$PIXI_CACHE_DIR`, else `$XDG_CACHE_HOME/rattler`, else `~/.cache/rattler` on
Linux). A cold cache means a full conda solve and download on first launch, so
point it at a persistent volume in the spawner environment:

```python
c.SystemdSpawner.environment["PIXI_CACHE_DIR"] = "/opt/notebooks/.cache/pixi"
```

**Startup timeout**

The first pixi launch runs `pixi exec` (fetching uv), solves and installs the
conda environment, then builds marimo's uv overlay before the HTTP port opens.
When `sandbox = "pixi"` and `timeout` is not set, the startup timeout defaults
to 300 s instead of 60 s. Raise it further on slow links; a timeout kills the
process mid-solve and the next launch starts the solve again.

**Limitations inherited from marimo**

- Conda activation scripts are not applied; packages that rely on them for
  environment variables need those set in the spawner environment.
- Most `marimo export` targets (including `html-wasm`) support only the uv
  backend.
- Extra ingress: one conda prefix per notebook under the cache; ephemeral home
  directories lose it on restart.

## Spawner Environment

For JupyterHub deployments using SystemdSpawner, configure the spawned notebook environment:

```python
c.SystemdSpawner.environment = {
    "PATH": "/opt/jupyterhub/.venv/bin:/usr/local/bin:/usr/bin:/bin",
    "XDG_RUNTIME_DIR": "/run/user/jupyter",
    "XDG_DATA_HOME": "/opt/notebooks/.local/share",
    "XDG_CONFIG_HOME": "/opt/notebooks/.config",
    "XDG_CACHE_HOME": "/opt/notebooks/.cache",
    "HOME": "/opt/notebooks",
}
```

With `sandbox = "pixi"`, also add pixi's `bin` directory to `PATH` (or set
`pixi_path`) and set `PIXI_CACHE_DIR` to a persistent location, as described
above.

## Alternative: Symlink marimo

Instead of explicit path configuration, copy or symlink marimo to a location already in the spawner's PATH:

```bash
# As root
ln -s /opt/jupyterhub/.venv/bin/marimo /opt/bin/marimo
```

This works if `/opt/bin` is already in the spawner's PATH.
