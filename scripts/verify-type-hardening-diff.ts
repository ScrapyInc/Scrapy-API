import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chdir } from 'node:process';
import ts from 'typescript';

interface LineRange {
  start: number;
  end: number;
}

function git(...args: string[]): string {
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    encoding: 'utf8',
  });
}

function parseHunkRange(line: string): LineRange | undefined {
  if (!line.startsWith('@@ ')) {
    return undefined;
  }
  const parts = line.split(' ');
  const newRange = parts[2];
  if (!newRange?.startsWith('+')) {
    return undefined;
  }
  const [rawStart, rawCount] = newRange.slice(1).split(',');
  if (rawStart === undefined || rawStart === '') {
    return undefined;
  }
  const start = Number(rawStart);
  const count = rawCount === undefined ? 1 : Number(rawCount);
  if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0) {
    return undefined;
  }
  return { start, end: start + count - 1 };
}

function changedRanges(base: string, file: string): LineRange[] {
  const patch = git(
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--unified=0',
    base,
    '--',
    file,
  );
  const ranges: LineRange[] = [];
  for (const line of patch.split('\n')) {
    const range = parseHunkRange(line);
    if (range !== undefined) {
      ranges.push(range);
    }
  }
  return ranges;
}

function findingKind(node: ts.Node): string | undefined {
  if (ts.isTypePredicateNode(node)) {
    return 'type predicate';
  }
  if (
    ts.isTypeReferenceNode(node) &&
    ts.isIdentifier(node.typeName) &&
    node.typeName.text === 'Record'
  ) {
    const typeArguments = node.typeArguments;
    if (typeArguments?.length === 2) {
      const key = typeArguments[0];
      const value = typeArguments[1];
      if (
        key?.kind === ts.SyntaxKind.StringKeyword &&
        value?.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        return 'Record<string, unknown>';
      }
    }
  }
  return undefined;
}

function reportFindings(file: string, ranges: readonly LineRange[]): void {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const visit = (node: ts.Node): void => {
    const kind = findingKind(node);
    if (kind !== undefined) {
      const start =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const end =
        source.getLineAndCharacterOfPosition(node.getEnd() - 1).line + 1;
      if (ranges.some((range) => start <= range.end && end >= range.start)) {
        process.stdout.write(`${file}:${start}: Review ${kind}.\n`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

chdir(git('rev-parse', '--show-toplevel').trimEnd());
const baseRef = process.argv[2] ?? 'origin/main';
const base = git('merge-base', '--', baseRef, 'HEAD').trim();
const tracked = git(
  'diff',
  '--name-only',
  '-z',
  '--diff-filter=AM',
  '--no-renames',
  base,
  '--',
)
  .split('\0')
  .filter((entry) => entry.length > 0);
const untracked = new Set(
  git('ls-files', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter((entry) => entry.length > 0),
);

for (const file of new Set([...tracked, ...untracked])) {
  if (/\.(?:[cm]?ts|tsx)$/.test(file)) {
    const ranges = untracked.has(file)
      ? [{ start: 1, end: Number.POSITIVE_INFINITY }]
      : changedRanges(base, file);
    reportFindings(file, ranges);
  }
}
