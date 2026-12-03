"""The proxy ships a private middleware import path and a no-clobber writer."""

from importlib.metadata import Distribution
from pathlib import Path

import pytest

from marimo_jupyter_extension import _environment
from marimo_jupyter_extension.config import Config
from marimo_jupyter_extension.handlers import _write_copy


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


def test_write_copy_preserves_existing_file(tmp_path):
    destination = tmp_path / "notebook_mo.py"
    _write_copy(destination, "original\n")
    assert destination.read_text() == "original\n"
    with pytest.raises(FileExistsError):
        _write_copy(destination, "replacement\n")
    assert destination.read_text() == "original\n"
    assert list(tmp_path.iterdir()) == [destination]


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
