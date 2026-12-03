"""Disposable JupyterLab browser fixture for marimo widget interactions."""

import marimo

__generated_with = "0.25.0"
app = marimo.App()


@app.cell
def _():
    import anywidget
    import marimo as mo
    import pandas as pd
    import traitlets

    return anywidget, mo, pd, traitlets


@app.cell
def _(mo):
    slider = mo.ui.slider(1, 10, value=3, label="Reactive slider")
    slider
    return (slider,)


@app.cell
def _(mo, slider):
    mo.md(f"Slider value: {slider.value}")
    return


@app.cell
def _(mo, pd):
    table = mo.ui.table(
        pd.DataFrame({"item": [f"trail-{i:03}" for i in range(30)]}),
        page_size=5,
        show_column_summaries=False,
        show_download=False,
    )
    table
    return


@app.cell
def _(anywidget, mo, traitlets):
    class Counter(anywidget.AnyWidget):
        _esm = """
        export default {
          initialize() {
            const dataset = document.documentElement.dataset;
            dataset.rendererInitializations =
              String(Number(dataset.rendererInitializations ?? 0) + 1);
          },
          render({ model, el }) {
            const button = document.createElement('button');
            const send = document.createElement('button');
            const response = document.createElement('span');
            button.className = 'counter-view';
            send.textContent = 'Send binary data';
            function sendPacket() {
              const packet = new Uint8Array([3, 1, 4]);
              model.send({kind: 'packet'}, undefined, [packet]);
            }
            function showReply(message, buffers) {
              if (message.kind === 'echo') {
                const buffer = buffers[0];
                const values = new Uint8Array(
                  buffer.buffer, buffer.byteOffset, buffer.byteLength
                );
                response.textContent = 'Echo: ' + Array.from(values).join('-');
              }
            }
            model.on('msg:custom', showReply);
            send.addEventListener('click', sendPacket);
            function update() {
              button.textContent = 'Widget count: ' + model.get('count');
            }
            function increment() {
              model.set('count', model.get('count') + 1);
              model.save_changes();
            }
            button.addEventListener('click', increment);
            model.on('change:count', update);
            update();
            el.append(button, send, response);
            return () => {
              button.removeEventListener('click', increment);
              send.removeEventListener('click', sendPacket);
              model.off('change:count', update);
              model.off('msg:custom', showReply);
            };
          },
        };
        """
        count = traitlets.Int(1).tag(sync=True)

        def __init__(self):
            super().__init__()
            self.on_msg(self.echo)

        def echo(self, widget, data, buffers):
            if data.get("kind") == "packet":
                widget.send({"kind": "echo"}, buffers=buffers)

    counter = mo.ui.anywidget(Counter())
    counter
    return (counter,)


@app.cell
def _(counter):
    counter
    return


@app.cell
def _(counter, mo):
    mo.md(f"Python widget count: {counter.value['count']}")
    return


if __name__ == "__main__":
    app.run()
