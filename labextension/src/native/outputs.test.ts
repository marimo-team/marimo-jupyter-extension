import { expect, it, vi } from 'vitest';
import { displayOutput } from './outputs';

vi.mock('./rich-output', () => ({
  MARIMO_RICH_MIME: 'application/vnd.marimo.jupyter-rich+json',
}));

it('passes Markdown autolinks and fenced HTML verbatim to Lab', () => {
  const data = '<https://example.com>\n\n```html\n<iframe></iframe>\n```';
  const sanitize = vi.fn((source: string) => source);
  const output = displayOutput(
    { mimetype: 'text/markdown', data },
    { runtimeId: 'live', sanitizer: { sanitize }, assetUrl: vi.fn() },
  );
  expect(output.data).toEqual({ 'text/markdown': data });
  expect(sanitize).not.toHaveBeenCalled();
});
