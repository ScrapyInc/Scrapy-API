import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openApiDocument } from '../src/openapi.ts';
import { renderEndpointReference } from '../src/openapi-reference.ts';
import { formatEndpointReference } from './format-endpoint-reference.ts';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const outputPath = join(scriptDirectory, '..', 'ENDPOINTS.md');
const markdown = formatEndpointReference(
  renderEndpointReference(openApiDocument()),
);

writeFileSync(outputPath, markdown, 'utf8');
process.stdout.write(
  `Wrote ${outputPath} (${Buffer.byteLength(markdown, 'utf8')} bytes)\n`,
);
