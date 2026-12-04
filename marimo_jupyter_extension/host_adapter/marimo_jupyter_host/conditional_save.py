"""Save an attached notebook against both its document and disk revisions."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import msgspec
from marimo._core import protocol
from marimo._core.errors import HostError
from marimo._core.operations import problem_for
from marimo._environments.script_metadata import notebook_file_lock
from marimo._session.notebook.storage import FilesystemStorage

from . import (
    AdapterError,
    DocumentRequest,
    _attached_notebook,
    serialize_notebook,
)


class SaveRequest(DocumentRequest, kw_only=True):
    expected_content: str
    request_id: str


class SavedFile(msgspec.Struct):
    content: str
    document: protocol.Document


def _write_if_current(manager, path: Path, expected: str, content: str):
    conflict = "The file changed on disk. Reload it or use Save As."
    if type(manager.writer.storage) is not FilesystemStorage:
        raise AdapterError(
            409, "This storage does not support conditional saves"
        )
    with manager.writer.lock, notebook_file_lock(str(path)):
        if manager.filename != str(path):
            raise AdapterError(409, "The notebook moved before saving")
        try:
            # Open the existing inode without truncating or creating it. An
            # external rename cannot redirect this write into the new file.
            with path.open("r+b") as file:
                if file.read() != expected.encode("utf-8"):
                    raise AdapterError(409, conflict)
                if expected != content:
                    file.seek(0)
                    file.write(content.encode("utf-8"))
                    file.truncate()
                    file.flush()
                if not os.path.samestat(os.fstat(file.fileno()), path.stat()):
                    raise AdapterError(409, conflict)
        except FileNotFoundError as exc:
            raise AdapterError(409, conflict) from exc
        manager.writer.remember(content)


async def save(request, state):
    context = state.host_context
    if context is None:
        raise AdapterError(503, "The marimo host is starting")
    action = msgspec.json.decode(await request.body(), type=SaveRequest)
    identity = state, action.notebook_id, action.runtime_id
    _attached_notebook(*identity)  # Check access even on a cached retry.

    async def commit():
        async with context.bridge._files_lock:
            notebook, session = _attached_notebook(*identity)
            manager = session.app_file_manager
            if not manager.filename:
                raise AdapterError(409, "The notebook has no file to save")
            path = Path(manager.filename)
            rendered = await serialize_notebook(
                notebook, session, action.etag, {}
            )
            _attached_notebook(*identity)
            if notebook.document.etag != action.etag:
                raise AdapterError(412, "The notebook changed before saving")
            await asyncio.to_thread(
                _write_if_current,
                manager,
                path,
                action.expected_content,
                rendered["content"],
            )
            saved = notebook.mark_saved(
                action.etag, request_id=action.request_id
            )
            return 200, SavedFile(content=rendered["content"], document=saved)

    try:
        _, receipt = await context.mutations.execute(
            "notebook.save",
            notebook_id=action.notebook_id,
            key=action.request_id,
            payload=(request.url.path, action),
            call=commit,
        )
    except HostError as exc:
        raise AdapterError(problem_for(exc).status, str(exc)) from exc
    return msgspec.to_builtins(receipt)
