import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const biome = fileURLToPath(
  new URL('../node_modules/@biomejs/biome/bin/biome', import.meta.url),
);

export function formatEndpointReference(markdown: string): string {
  return execFileSync(
    process.execPath,
    [biome, 'format', '--stdin-file-path=ENDPOINTS.md'],
    { cwd: root, input: markdown, encoding: 'utf8' },
  );
}
