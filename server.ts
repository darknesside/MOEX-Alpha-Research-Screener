/**
 * Temporary bootstrap loader: reconstructs the full server from base64 parts
 * committed after an accidental overwrite. Once the full server.ts is restored
 * in-repo as a normal source file, this loader and the server.b64.* parts can be removed.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PART_COUNT = 9;
const runtimePath = join(__dirname, '.server.runtime.ts');

function materializeRuntime(): void {
  const parts: string[] = [];
  for (let i = 0; i < PART_COUNT; i++) {
    const p = join(__dirname, `server.b64.${i}`);
    if (!existsSync(p)) {
      throw new Error(`Missing server.b64.${i} — cannot reconstruct server.ts`);
    }
    parts.push(readFileSync(p, 'utf8').trim());
  }
  const code = Buffer.from(parts.join(''), 'base64').toString('utf8');
  writeFileSync(runtimePath, code, 'utf8');
}

materializeRuntime();

// Re-exec the reconstructed server under the same runtime (tsx/node).
const child = spawn(process.execPath, ['--import', 'tsx', runtimePath], {
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
