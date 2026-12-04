"""The proxy's private marimo host middleware."""

from importlib.metadata import Distribution
from pathlib import Path

import pytest

from marimo_jupyter_extension import _environment
from marimo_jupyter_extension.config import Config


def test_host_middleware_discovery_preserves_existing_pythonpath(monkeypatch):
    monkeypatch.setenv("PYTHONPATH", "user_modules")
    config = Config(
        marimo_path=None,
        uvx_path=None,
        timeout=60,
        base_url="/marimo",
        sandbox=None,
    )
    import os

    companion, previous = _environment(config)["PYTHONPATH"].split(os.pathsep)
    assert previous == "user_modules"
    (distribution,) = Distribution.discover(path=[companion])
    (entrypoint,) = distribution.entry_points
    assert entrypoint.group == "marimo.server.asgi.middleware"
    assert entrypoint.value == "marimo_jupyter_host:middleware"
    assert (Path(companion) / "marimo_jupyter_host" / "__init__.py").is_file()


@pytest.mark.integration
def test_attached_notebook_requires_a_ready_runtime():
    """A document request for an ended runtime must be rejected."""
    from datetime import datetime, timezone
    from unittest.mock import Mock

    pytest.importorskip("marimo", minversion="0.26.0")
    from marimo._core import protocol

    from marimo_jupyter_extension.host_adapter.marimo_jupyter_host import (
        AdapterError,
        _attached_notebook,
    )

    state = Mock()
    session = state.get_current_session.return_value
    notebook = state.notebook_for_session.return_value
    notebook.id = "notebook"
    notebook.runtime.id = "runtime"
    notebook.runtime.state = protocol.RuntimeReady()
    assert _attached_notebook(state, "notebook", "runtime") == (
        notebook,
        session,
    )

    notebook.runtime.state = protocol.RuntimeEnded(
        ended_at=datetime.now(timezone.utc),
        outcome=protocol.RuntimeStoppedOutcome(),
    )
    with pytest.raises(AdapterError) as exc_info:
        _attached_notebook(state, "notebook", "runtime")
    assert exc_info.value.status == 409


@pytest.mark.integration
def test_read_only_copy_preserves_private_and_deleted_cells(tmp_path):
    import asyncio
    import json
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    pytest.importorskip("marimo", minversion="0.26.0")
    from marimo._core.document import Document
    from marimo._server.host.document import from_file_manager
    from marimo._session.notebook import AppFileManager

    from marimo_jupyter_extension.host_adapter.marimo_jupyter_host import (
        AdapterError,
        HostAdapter,
    )

    path = tmp_path / "source.py"
    original = (
        '# /// script\n# dependencies = ["marimo"]\n# ///\n'
        'import marimo\napp = marimo.App(width="medium")\n'
        "@app.cell(hide_code=True)\ndef named():\n    x = 1\n    return (x,)\n"
    )
    path.write_text(original)
    manager = AppFileManager(path)
    cells, config = from_file_manager(manager)
    document = Document(cells, config)
    state = Mock()
    state.notebook_for_session.return_value = SimpleNamespace(
        id="notebook", document=document
    )
    session = state.get_current_session.return_value
    session.room.get_capabilities.return_value.edit = False
    session.app_file_manager = manager
    request = Mock(method="POST", query_params={})
    request.auth.scopes = ["edit"]
    request.body = AsyncMock(
        return_value=json.dumps(
            {
                "notebookId": "notebook",
                "etag": document.etag,
                "drafts": {cells[0].id: "x = 2", "removed": "y = x + 1"},
            }
        ).encode()
    )
    adapter = HostAdapter(Mock())
    result = asyncio.run(adapter.dispatch(request, state, "document"))
    assert result["etag"] == document.etag
    content = result["content"]
    for expected in (
        'dependencies = ["marimo"]',
        'width="medium"',
        "@app.cell(hide_code=True)",
        "def named(",
        "x = 2",
        "y = x + 1",
    ):
        assert expected in content
    assert [cell.code for cell in document] == ["x = 1"]
    assert path.read_text() == original
    state.session_manager.should_send_code_to_frontend.return_value = False
    with pytest.raises(AdapterError, match="source is unavailable"):
        asyncio.run(adapter.dispatch(request, state, "document"))
