import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The editor model, host client and widget renderer come from marimo v0.26.0.
export const revision = '36cee2261f84000f8a50617f93fc049d81af5cd8';
export const project = fileURLToPath(new URL('../', import.meta.url));
export const checkout = process.env.MARIMO_CHECKOUT
  ? resolve(process.env.MARIMO_CHECKOUT)
  : join(project, '.cache/marimo');
export const frontend = join(checkout, 'frontend');

function run(command, args, cwd = checkout) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

if (!existsSync(join(checkout, '.git'))) {
  if (process.env.MARIMO_CHECKOUT) {
    throw new Error(`Missing marimo checkout: ${checkout}`);
  }
  mkdirSync(checkout, { recursive: true });
  run('git', ['init', '--quiet']);
}

const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
  cwd: checkout,
  encoding: 'utf8',
}).stdout.trim();
if (head !== revision) {
  if (process.env.MARIMO_CHECKOUT) {
    throw new Error(
      `The widget renderer requires marimo ${revision}, found ${head || 'unborn HEAD'}`,
    );
  }
  run('git', [
    'fetch',
    '--depth=1',
    'https://github.com/marimo-team/marimo.git',
    revision,
  ]);
  run('git', ['checkout', '--detach', revision]);
}

const upstream = JSON.parse(
  readFileSync(join(checkout, 'package.json'), 'utf8'),
);
const pnpm = [
  'exec',
  '--yes',
  `--package=${upstream.packageManager}`,
  '--',
  'pnpm',
];
if (
  !process.env.MARIMO_CHECKOUT &&
  (head !== revision ||
    !existsSync(join(frontend, 'node_modules/vite/package.json')) ||
    !existsSync(join(checkout, 'packages/client/dist/index.js')) ||
    !existsSync(
      join(checkout, 'packages/llm-info/data/generated/models.json'),
    ))
) {
  // Install in the private checkout only. An explicit checkout remains read-only.
  run('npm', [...pnpm, 'install', '--frozen-lockfile', '--ignore-scripts']);
  run('npm', [...pnpm, '--dir', 'packages/client', 'run', 'build']);
  run('npm', [...pnpm, '--dir', 'packages/llm-info', 'run', 'codegen']);
}
