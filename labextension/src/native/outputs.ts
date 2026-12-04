import type { IDisplayData, IMimeBundle, IOutput } from '@jupyterlab/nbformat';
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { MARIMO_RICH_MIME } from './rich-output';

interface Display {
  mimetype: string;
  data: string;
}

interface RenderContext {
  runtimeId: string | null;
  sanitizer: IRenderMime.ISanitizer;
  assetUrl(path: string): string;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function needsMarimo(mimetype: string, value: unknown): boolean {
  // mo.md() wraps its rendered HTML. Ordinary Markdown can contain examples
  // of those same tags in code fences and must reach Lab's parser verbatim.
  const renderedMarkdown =
    mimetype === 'text/markdown' &&
    typeof value === 'string' &&
    value.startsWith('<span class="markdown ');
  return (
    mimetype.startsWith('application/vnd.marimo') ||
    mimetype.startsWith('application/vnd.vega') ||
    ((mimetype === 'text/html' || renderedMarkdown) &&
      typeof value === 'string' &&
      /<(?:marimo-|iframe\b)/i.test(value)) ||
    (renderedMarkdown && value.includes('./@file/'))
  );
}

function staticHtml(html: string, context: RenderContext): string {
  const node = document.createElement('template');
  node.innerHTML = context.sanitizer.sanitize(html);
  for (const element of node.content.querySelectorAll('[src], [href]')) {
    for (const attribute of ['src', 'href']) {
      const url = element.getAttribute(attribute);
      if (url?.match(/^(?:\.\/|\/)?@file\//)) {
        if (context.runtimeId) {
          try {
            element.setAttribute(attribute, context.assetUrl(url));
          } catch {
            element.removeAttribute(attribute);
          }
        } else {
          element.removeAttribute(attribute);
        }
      }
    }
  }
  return node.innerHTML;
}

export function displayOutput(
  display: Display,
  context: RenderContext,
): IDisplayData {
  const { mimetype, data } = display;
  const mimebundle =
    mimetype === 'application/vnd.marimo+mimebundle' ? parseJson(data) : null;
  const values = isObject(mimebundle) ? mimebundle : { [mimetype]: data };
  const bundle: IMimeBundle = {};
  let metadata: IDisplayData['metadata'] = {};
  let rich = false;
  for (const [mime, value] of Object.entries(values)) {
    if (mime === '__metadata__') {
      if (isObject(value)) {
        metadata = value as IDisplayData['metadata'];
      }
      continue;
    }

    if (needsMarimo(mime, value)) {
      rich = true;
      continue;
    }

    if (typeof value === 'string' && mime === 'text/html') {
      const math = value.replace(
        /<marimo-tex>\|\|([[(])([\s\S]*?)\|\|[\])]<\/marimo-tex>/g,
        (_match, delimiter: string, formula: string) =>
          delimiter === '[' ? `$$${formula}$$` : `$${formula}$`,
      );
      bundle[mime] = staticHtml(math, context);
    } else if (
      typeof value === 'string' &&
      /^image\/(png|jpeg|gif|webp)$/.test(mime)
    ) {
      bundle[mime] = value.replace(/^data:[^;,]+;base64,/, '');
    } else if (mime === 'application/json' && typeof value === 'string') {
      bundle[mime] = parseJson(value) as IMimeBundle[string];
    } else if (mime !== 'application/javascript' && mime !== 'image/svg+xml') {
      bundle[mime] = value as IMimeBundle[string];
    }
  }

  if (rich && context.runtimeId) {
    bundle[MARIMO_RICH_MIME] = {
      mimetype,
      data,
      runtimeId: context.runtimeId,
    };
  }
  if (Object.keys(bundle).length === 0) {
    bundle['text/plain'] = rich
      ? 'Run this cell to activate its interactive output.'
      : `Unsupported output: ${mimetype}`;
  }
  return { output_type: 'display_data', data: bundle, metadata };
}

export function messageOutput(message: string, error = false): IOutput {
  return error
    ? {
        output_type: 'error',
        ename: 'marimo',
        evalue: message,
        traceback: [message],
      }
    : { output_type: 'stream', name: 'stdout', text: message };
}
