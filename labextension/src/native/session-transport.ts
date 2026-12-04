import { ServerConnection } from '@jupyterlab/services';
import {
  type NotebookBackend,
  sessionSse,
  websocket,
} from './upstream/editor';

export type SessionTransport = 'websocket' | 'sse';

export function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

export function notebookUrl(baseUrl: URL, path: string): URL {
  return new URL(path.replace(/^\//, ''), baseUrl);
}

export function sessionTransport({
  baseUrl,
  file,
  sessionId,
  transport,
  kiosk,
  settings,
}: {
  baseUrl: URL;
  file: () => string;
  sessionId: string;
  transport: SessionTransport;
  kiosk: () => boolean;
  settings: ServerConnection.ISettings;
}): NotebookBackend['transport'] {
  const useSse = transport === 'sse';
  const target = () => {
    const url = notebookUrl(baseUrl, useSse ? 'sse' : 'ws');
    url.searchParams.set('file', file());
    url.searchParams.set('session_id', sessionId);
    if (kiosk()) {
      url.searchParams.set('kiosk', 'true');
    }
    if (!useSse) {
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      if (settings.appendToken && settings.token) {
        url.searchParams.set('token', settings.token);
      }
    }
    return url;
  };
  return useSse
    ? sessionSse(target, (input, init) =>
        ServerConnection.makeRequest(requestUrl(input), init ?? {}, settings),
      )
    : websocket(target, settings.WebSocket);
}
