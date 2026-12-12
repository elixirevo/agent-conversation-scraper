#!/usr/bin/env node
// Minimal, dependency-free build: compile TS with `tsc`, then copy static
// assets from public/ into dist/. No bundler needed because content scripts
// are self-contained and everything else runs as native ESM in the browser.
import { rmSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');
const tsc = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
const tscBin = existsSync(tsc) ? tsc : 'tsc';

function copyStatic() {
  cpSync(join(root, 'public'), join(root, 'dist'), { recursive: true });
  console.log('[build] copied public/ -> dist/');
}

// These run as classic (non-module) content scripts. tsc marks any file with
// erased type-only imports as a module by appending `export {};`, which is a
// syntax error in a classic script — strip it so the scripts load.
const CLASSIC_SCRIPTS = ['page/interceptor.js', 'page/gemini-agent.js', 'page/manus-history.js', 'page/github-copilot.js', 'page/provider-history.js', 'content/content-script.js', 'content/rendered-chats.js'];
function stripModuleMarkers() {
  for (const rel of CLASSIC_SCRIPTS) {
    const file = join(root, 'dist', rel);
    if (!existsSync(file)) continue;
    const src = readFileSync(file, 'utf8');
    const out = src.replace(/^export\s*\{\s*\};\s*$/gm, '');
    if (out !== src) {
      writeFileSync(file, out);
      console.log(`[build] stripped module marker from ${rel}`);
    }
  }
}

rmSync(join(root, 'dist'), { recursive: true, force: true });

if (watch) {
  copyStatic();
  console.log('[build] watching for changes (tsc --watch). Re-copy public/ manually if it changes.');
  spawn(tscBin, ['--watch', '--preserveWatchOutput'], { stdio: 'inherit', cwd: root });
} else {
  const res = spawnSync(tscBin, [], { stdio: 'inherit', cwd: root });
  stripModuleMarkers();
  copyStatic();
  console.log('[build] done -> dist/  (load unpacked in chrome://extensions)');
  process.exit(res.status ?? 0);
}
