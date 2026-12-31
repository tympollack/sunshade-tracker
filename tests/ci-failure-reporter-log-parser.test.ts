import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

function runActionLogParser(rawLog: string): string {
  const actionPath = path.resolve(process.cwd(), '.github/actions/ci-failure-reporter/action.yml');
  const yml = fs.readFileSync(actionPath, 'utf8');
  const start = yml.indexOf('if (logFile && fs.existsSync(logFile)) {');
  const end = yml.indexOf('// Redact tokens and credentials');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);

  const snippet = yml.slice(start, end);
  const fn = new Function(
    'fs',
    'logFile',
    `let stackTrace = "No log file provided";\n${snippet}\nreturn stackTrace;`
  ) as (fsMod: { existsSync: () => boolean; readFileSync: () => string }, file: string) => string;

  return fn(
    {
      existsSync: () => true,
      readFileSync: () => rawLog,
    },
    'ci-failure.log'
  );
}

describe('ci-failure-reporter workflow and action log parser', () => {
  it('consolidates full failed step logs without pre-truncating early diagnostics', () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/ci-failure-reporter.yml');
    const wf = fs.readFileSync(wfPath, 'utf8');
    expect(wf).toContain('cat typecheck-output.log >> ci-failure.log');
    expect(wf).toContain('cat lint-output.log >> ci-failure.log');
    expect(wf).toContain('cat test-output.log >> ci-failure.log');
    expect(wf).not.toContain('tail -n 60 typecheck-output.log');
  });

  it('preserves early compiler errors preceding 65 follow-on errors', () => {
    const raw = [
      '=== TypeScript Diagnostics ===',
      'src/types/shared.ts(10,3): error TS2322: Type string is not assignable to number.',
      ...Array.from(
        { length: 65 },
        (_, i) => `src/consumers/c${i}.ts(1,1): error TS2345: Follow-on error ${i}.`
      ),
    ].join('\n');

    const result = runActionLogParser(raw);
    expect(result).toContain('src/types/shared.ts(10,3): error TS2322');
    expect(result).toContain('Follow-on error 64');
  });

  it('preserves lint diagnostics even when followed by verbose test output', () => {
    const raw = [
      '=== Lint Diagnostics ===',
      'src/example.ts',
      '  12:5  error  Unused variable foo  @typescript-eslint/no-unused-vars',
      '✖ 1 problem (1 error, 0 warnings)',
      '=== Test Suite Output ===',
      ...Array.from({ length: 100 }, (_, i) => `PASS tests/suite-${i}.test.ts`),
    ].join('\n');

    const result = runActionLogParser(raw);
    expect(result).toContain('=== Lint Diagnostics ===');
    expect(result).toContain('12:5  error  Unused variable foo');
    expect(result).toContain('=== Test Suite Output ===');
    expect(result).toContain('PASS tests/suite-99.test.ts');
  });
});
