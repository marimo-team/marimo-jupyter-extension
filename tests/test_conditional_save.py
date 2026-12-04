from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest


@pytest.mark.integration
@pytest.mark.parametrize("external", ["external change\r\n", None])
def test_change_while_waiting_for_writer_lock(tmp_path, external, monkeypatch):
    pytest.importorskip("marimo", minversion="0.26.0")
    from marimo._session.notebook.writer import NotebookWriter

    from marimo_jupyter_extension.host_adapter.marimo_jupyter_host import (
        AdapterError,
    )
    from marimo_jupyter_extension.host_adapter.marimo_jupyter_host.conditional_save import (
        _write_if_current,
    )

    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    path = tmp_path / "notebook.py"
    path.write_bytes(b"original\r\n")
    manager = SimpleNamespace(filename=str(path), writer=NotebookWriter())
    started = Event()

    def save():
        started.set()
        _write_if_current(manager, path, "original\r\n", "native edit\n")

    with ThreadPoolExecutor(max_workers=1) as pool:
        with manager.writer.lock:
            pending = pool.submit(save)
            assert started.wait(5)
            if external is None:
                path.unlink()
            else:
                path.write_bytes(external.encode())
        with pytest.raises(AdapterError) as exc:
            pending.result(timeout=5)

    assert exc.value.status == 409
    assert manager.writer.last_content is None
    assert (path.read_bytes().decode() if path.exists() else None) == external
