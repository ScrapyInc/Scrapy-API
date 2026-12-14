import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openApiDocument } from '../../../src/openapi.ts';
import {
  documentedOpenApiOperations,
  renderEndpointReference,
} from '../../../src/openapi-reference.ts';

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const endpointsPath = join(repositoryRoot, 'ENDPOINTS.md');

function readCheckedInReference(): string {
  const raw = readFileSync(endpointsPath, 'utf8');
  return raw.replace(/\r\n/g, '\n');
}

function countLines(markdown: string, expectedLine: string): number {
  let count = 0;
  for (const line of markdown.split('\n')) {
    if (line === expectedLine) {
      count += 1;
    }
  }
  return count;
}

test('every documented operation appears exactly once in ENDPOINTS.md', () => {
  const document = openApiDocument();
  const operations = documentedOpenApiOperations(document);
  assert.ok(operations.length > 0, 'the OpenAPI document publishes operations');

  const markdown = readCheckedInReference();
  for (const operation of operations) {
    const heading = `### \`${operation.method.toUpperCase()} ${operation.path}\``;
    assert.equal(
      countLines(markdown, heading),
      1,
      `${operation.method.toUpperCase()} ${operation.path} must have one heading`,
    );
  }

  const operationHeadings = markdown.match(/^### `[A-Z]+ \/[^`]*`$/gm) ?? [];
  assert.equal(
    operationHeadings.length,
    operations.length,
    'ENDPOINTS.md must not describe undeclared operations',
  );
});

test('the checked-in ENDPOINTS.md matches a fresh generation', () => {
  const generated = renderEndpointReference(openApiDocument());
  assert.equal(generated, readCheckedInReference());
});

test('two consecutive generations are byte-for-byte identical', () => {
  const first = renderEndpointReference(openApiDocument());
  const second = renderEndpointReference(openApiDocument());
  assert.equal(first, second);
  assert.equal(first.includes('\r'), false, 'generated output uses LF line endings');
});
