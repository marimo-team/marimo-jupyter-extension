import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { checkout, frontend, project } from './upstream.mjs';

// Use the bundler and compiler from the same upstream lockfile as the editor.
const { build } = createRequire(join(checkout, 'packages/lsp/package.json'))(
  'tsup',
);
// The upstream editor uses browser globals. Let the Lab session supply its
// authenticated request and configured WebSocket without changing either
// transport's protocol, frame decoder, or reconnection policy.
const transport = join(project, '.cache/editor-transport.ts');
const original = readFileSync(
  join(frontend, 'src/core/transports/server.ts'),
  'utf8',
);
mkdirSync(join(project, '.cache'), { recursive: true });
writeFileSync(
  transport,
  original
    .replace('"./connection-state"', '"@/core/transports/connection-state"')
    .replace(
      'websocket(url: StreamUrl)',
      'websocket(url: StreamUrl, Socket: typeof WebSocket)',
    )
    .replace('new WebSocket(target)', 'new Socket(target)')
    .replace(
      'headers: () => Record<string, string>,\n): NotebookTransport',
      'request: typeof globalThis.fetch,\n): NotebookTransport',
    )
    .replace('fetch: withHeaders(headers)', 'fetch: request'),
);
const compilerOptions = {
  baseUrl: frontend,
  paths: {
    '@/*': ['src/*'],
    '@/core/transports/server': [transport],
    '@marimo-team/client': ['../packages/client/dist/index.js'],
    '@marimo-team/client/protocol': ['../packages/client/dist/protocol.js'],
  },
  moduleResolution: 'bundler',
  module: 'esnext',
  types: [],
  strict: true,
  target: 'es2022',
  lib: ['esnext', 'dom', 'dom.iterable'],
  skipLibCheck: true,
};
const outDir = join(project, 'renderer/generated');
const tsconfig = join(project, '.cache/editor-tsconfig.json');
writeFileSync(tsconfig, JSON.stringify({ compilerOptions }));

await build({
  entry: { editor: join(project, 'renderer/editor.ts') },
  outDir,
  tsconfig,
  config: false,
  format: ['esm'],
  target: 'es2022',
  platform: 'browser',
  banner: {
    js: '/*! Copyright 2026 Marimo. SPDX-License-Identifier: Apache-2.0 */',
  },
  external: ['jotai', 'zod'],
  noExternal: ['@marimo-team/client'],
  dts: {
    compilerOptions: {
      ...compilerOptions,
      paths: {
        ...compilerOptions.paths,
        '@marimo-team/client': ['../packages/client/dist/index.d.ts'],
        '@marimo-team/client/protocol': [
          '../packages/client/dist/protocol.d.ts',
        ],
      },
    },
    resolve: ['@marimo-team/client', '@marimo-team/client/protocol'],
  },
  env: { NODE_ENV: 'production' },
});
