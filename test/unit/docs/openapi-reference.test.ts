import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatEndpointReference } from '../../../scripts/format-endpoint-reference.ts';
import { openApiDocument } from '../../../src/openapi.ts';
import {
  documentedOpenApiOperations,
  renderEndpointReference,
} from '../../../src/openapi-reference.ts';

const repositoryRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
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
  const generated = formatEndpointReference(
    renderEndpointReference(openApiDocument()),
  );
  assert.equal(generated.replace(/\r\n/g, '\n'), readCheckedInReference());
});

test('two consecutive generations are byte-for-byte identical', () => {
  const first = renderEndpointReference(openApiDocument());
  const second = renderEndpointReference(openApiDocument());
  assert.equal(first, second);
  assert.equal(
    first.includes('\r'),
    false,
    'generated output uses LF line endings',
  );
});

test('playground search is published in the Search section with its public contract', () => {
  const markdown = renderEndpointReference(openApiDocument());
  const searchHeading = markdown.indexOf('\n## Search\n');
  assert.notEqual(searchHeading, -1, 'the Search section is generated');
  const sectionStart = searchHeading + 1;
  const nextSection = markdown.indexOf('\n## ', sectionStart);
  const searchSection = markdown.slice(
    sectionStart,
    nextSection === -1 ? undefined : nextSection,
  );
  assert.ok(
    searchSection.includes('### `GET /v1/playground/search`'),
    'the playground operation is grouped with search',
  );
  assert.ok(searchSection.includes('`X-Turnstile-Token` (header, required)'));
  assert.ok(
    searchSection.includes(
      '`x-playground-limit`, `x-playground-remaining`, `x-playground-reset-at`',
    ),
  );
  assert.ok(searchSection.includes('20 successful searches per UTC day'));
  assert.ok(searchSection.includes('`429`: `retry-after`'));
});
