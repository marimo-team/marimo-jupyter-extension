"""Document operations and widget updates for the JupyterLab editor."""

from __future__ import annotations

import asyncio
import logging
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import msgspec
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import JSONResponse

if TYPE_CHECKING:
    from marimo._core.notebook import Notebook
    from marimo._server.api.deps import AppState
    from marimo._session.session import Session
    from starlette.types import ASGIApp, Receive, Scope, Send

_LOGGER = logging.getLogger(__name__)
_API_PREFIX = "/api/jupyter-extension/v1/"
_WIDGET_VALUES = "/api/kernel/set_ui_element_value"


class DocumentRequest(
    msgspec.Struct, rename="camel", forbid_unknown_fields=True
):
    notebook_id: str
    etag: str
    runtime_id: str | None = None


class CopyRequest(DocumentRequest):
    drafts: dict[str, str] = msgspec.field(default_factory=dict)


class AdapterError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class HostAdapter:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(
        self, scope: Scope, receive: Receive, send: Send
    ) -> None:
        if (
            scope["type"] == "http"
            and scope["method"] == "POST"
            and scope["path"].endswith(_WIDGET_VALUES)
        ):
            from marimo._server.api.deps import AppState

            state = AppState(Request(scope))
            session = state.get_current_session()
            if session is not None and state.host_context is not None:
                from .widget_sync import WidgetValueRelay

                with session.scoped(WidgetValueRelay()):
                    await self.app(scope, receive, send)
                return
        if scope["type"] != "http" or _API_PREFIX not in scope["path"]:
            await self.app(scope, receive, send)
            return

        from marimo._server.api.deps import AppState

        request = Request(scope, receive=receive)
        state = AppState(request)
        prefix = state.base_url.rstrip("/") + _API_PREFIX
        if not request.url.path.startswith(prefix):
            await self.app(scope, receive, send)
            return

        endpoint = request.url.path[len(prefix) :]
        try:
            result = await self.dispatch(request, state, endpoint)
            response = JSONResponse(
                result, headers={"Cache-Control": "no-store"}
            )
        except AdapterError as exc:
            response = JSONResponse(
                {"success": False, "error": str(exc)}, status_code=exc.status
            )
        except msgspec.DecodeError:
            response = JSONResponse(
                {"success": False, "error": "Invalid request"}, status_code=400
            )
        except Exception:
            _LOGGER.exception("Jupyter marimo adapter request failed")
            response = JSONResponse(
                {"success": False, "error": "Notebook operation failed"},
                status_code=500,
            )
        await response(scope, receive, send)

    async def dispatch(self, request: Request, state: AppState, endpoint: str):
        if "edit" not in request.auth.scopes:
            raise AdapterError(403, "Editor access is required")
        if endpoint == "capabilities" and request.method == "GET":
            if state.host_context is None:
                raise AdapterError(503, "The marimo host is starting")
            return {"version": 3}
        if endpoint == "save" and request.method == "POST":
            from .conditional_save import save

            return await save(request, state)
        if request.method != "POST" or endpoint not in {"document", "revert"}:
            raise AdapterError(404, "Notebook operation not found")

        if (
            endpoint == "document"
            and request.query_params.get("revision") != "saved"
        ):
            if not state.session_manager.should_send_code_to_frontend():
                raise AdapterError(403, "Notebook source is unavailable")
            copy = msgspec.json.decode(await request.body(), type=CopyRequest)
            notebook, session = _attached_notebook(
                state, copy.notebook_id, copy.runtime_id, require_edit=False
            )
            return await serialize_notebook(
                notebook, session, copy.etag, copy.drafts
            )
        action = msgspec.json.decode(
            await request.body(), type=DocumentRequest
        )
        if endpoint == "revert":
            if state.host_context is None:
                raise AdapterError(503, "The marimo host is starting")
            async with state.host_context.bridge._files_lock:
                notebook, session = _attached_notebook(
                    state, action.notebook_id, action.runtime_id
                )
                return revert_notebook(notebook, session, action.etag)

        notebook, session = _attached_notebook(
            state, action.notebook_id, action.runtime_id
        )
        # The shared writer also records the standalone editor's saves,
        # even when the live document has moved on.
        writer = session.app_file_manager.writer
        with writer.lock:
            return {
                "content": writer.last_content,
                "etag": notebook.saved_etag,
                "revision": "saved",
            }


def _attached_notebook(
    state: AppState,
    notebook_id: str,
    runtime_id: str | None,
    *,
    require_edit: bool = True,
) -> tuple[Notebook, Session]:
    from marimo._core.protocol import RuntimeReady

    session = state.get_current_session()
    session_id = state.get_current_session_id()
    if session is None or session_id is None:
        raise AdapterError(409, "The notebook session has disconnected")
    consumer = session.room.get_consumer(session_id)
    if consumer is None:
        raise AdapterError(403, "This connection is not attached")
    if require_edit and not session.room.get_capabilities(consumer).edit:
        raise AdapterError(403, "This connection is read-only")
    notebook = state.notebook_for_session(session)
    if notebook is None or notebook.id != notebook_id:
        raise AdapterError(409, "The notebook session has changed")
    if runtime_id is not None:
        runtime = notebook.runtime
        if (
            runtime is None
            or runtime.id != runtime_id
            or not isinstance(runtime.state, RuntimeReady)
        ):
            raise AdapterError(409, "The notebook runtime has changed")
    return notebook, session


async def serialize_notebook(
    notebook: Notebook, session: Session, etag: str, drafts: dict[str, str]
):
    """Render a confirmed revision with optional private drafts, in memory."""
    from marimo._core.document import DocumentCell
    from marimo._server.host.document import to_notebook_cell
    from marimo._session.notebook.writer import NotebookWriter, cells_to_ir

    document = notebook.document
    if document.etag != etag:
        raise AdapterError(412, "The notebook changed before serialization")
    manager = session.app_file_manager
    source = Path(manager.filename) if manager.filename else None
    # to_notebook_cell creates a detached copy, preserving names and flags.
    pending = drafts.copy()
    cells = [to_notebook_cell(cell) for cell in document]
    for cell in cells:
        cell.code = pending.pop(cell.id, cell.code)
    # A remote deletion can leave a local draft without a live cell.
    cells.extend(
        to_notebook_cell(DocumentCell(id=cell_id, code=code))
        for cell_id, code in pending.items()
    )
    snapshot = cells_to_ir(
        cells,
        manager.app.config.asdict(),
        header=manager.app._app._header,
    )

    def render():
        options = {
            "notebook": snapshot,
            "persist": False,
            "infer_types": manager.infer_types,
            "line_length": manager.line_length,
        }
        writer = NotebookWriter(manager.storage)
        if source is not None:
            return writer.write_ir(source, **options)
        with tempfile.TemporaryDirectory() as scratch:
            return writer.write_ir(Path(scratch) / "notebook.py", **options)

    content = await asyncio.to_thread(render)
    return {"content": content, "etag": etag}


def revert_notebook(notebook: Notebook, session: Session, etag: str):
    """Use marimo's edit-mode reload path without writing the notebook."""
    from marimo._server.host.document import from_session
    from marimo._session.file_change_handler import EditModeReloadStrategy
    from marimo._utils.http import HTTPException

    if notebook.document.etag != etag:
        raise AdapterError(412, "The notebook changed before Reload")
    manager = session.app_file_manager
    if manager.filename is None:
        raise AdapterError(400, "Save the notebook before reloading from disk")
    try:
        content = manager.read_file()
        if any(line.startswith("<<<<<<<") for line in content.splitlines()):
            raise AdapterError(409, "Resolve the file's merge conflict first")
        transaction, changed = manager.reload_and_mark_content_as_last_save(
            content
        )
    except (OSError, ValueError, HTTPException) as exc:
        raise AdapterError(
            409, f"The notebook could not be reloaded: {exc}"
        ) from exc
    EditModeReloadStrategy(session.config_manager).handle_reload(
        session, transaction=transaction, changed_cell_ids=changed
    )
    cells, config = from_session(session)
    notebook.replace(cells, config, saved=True)
    return {"etag": notebook.document.etag}


middleware = Middleware(HostAdapter)
