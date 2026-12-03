import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scopeRenderer } from './patch.mjs';
import { checkout, frontend, project, revision } from './upstream.mjs';

const output = join(
  project,
  '../marimo_jupyter_extension/labextension/static/marimo-renderer',
);
const upstreamRequire = createRequire(join(frontend, 'package.json'));
const { build } = await import(
  pathToFileURL(upstreamRequire.resolve('vite')).href
);
process.env.VITE_MARIMO_ISLANDS = 'true'; // Use the upstream CSS namespace.
process.env.NODE_ENV = 'production';

await build({
  configFile: false,
  root: frontend,
  base: './',
  publicDir: false,
  cacheDir: join(project, '.cache/renderer'),
  plugins: [scopeRenderer(frontend)],
  resolve: {
    alias: {
      '@': join(frontend, 'src'),
      '@jupyter-marimo/renderer-scope': join(project, 'renderer/scope.ts'),
      react: dirname(upstreamRequire.resolve('react/package.json')),
      'react-dom': dirname(upstreamRequire.resolve('react-dom/package.json')),
      jotai: dirname(upstreamRequire.resolve('jotai/package.json')),
    },
    dedupe: ['react', 'react-dom', 'jotai'],
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'import.meta.env.MODE': JSON.stringify('test'),
    'import.meta.env.VITE_MARIMO_ISLANDS': 'false',
  },
  build: {
    outDir: output,
    emptyOutDir: true,
    target: 'es2022',
    license: { fileName: 'third-party-licenses.md' },
    lib: {
      entry: join(project, 'renderer/entry.tsx'),
      formats: ['es'],
      fileName: () => 'renderer.js',
      cssFileName: 'renderer',
    },
    rolldownOptions: {
      onwarn(warning, warn) {
        if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') {
          warn(warning);
        }
      },
    },
  },
});

writeFileSync(
  join(output, 'source.json'),
  `${JSON.stringify({ revision })}\n`,
);
writeFileSync(
  join(output, 'LICENSE'),
  readFileSync(join(checkout, 'LICENSE')),
);
if (existsSync(join(checkout, 'NOTICE'))) {
  writeFileSync(
    join(output, 'NOTICE'),
    readFileSync(join(checkout, 'NOTICE')),
  );
}
