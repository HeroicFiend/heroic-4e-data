#!/usr/bin/env node
/**
 * Checks the text files against snapshot.json and layout.json, and says whether they still hold
 * exactly the snapshot. Run it before committing a change to the data.
 */
import { checkTree, closingSentence, isMain, parseArgs, printErrors, resolveRoot, runCli } from './lib.mjs';

const HELP = `Usage: node tools/check.mjs [--root <dir>]

Reads every file under data/ and reports, by file and line number:
  - a line that is not a JSON object, or an empty line
  - a row whose columns are not the snapshot's columns, in order
  - a row in a different file than layout.json puts it
  - a file not in key order, or a key that appears twice in a table
  - a file without a final newline, or a .jsonl file that belongs to no table

Then it prints each table's row count and hash, and whether the table is the same as in
snapshot.json. A table that differs is not an error: it means the files hold changes.

Options:
  --root <dir>    the repository folder (default: the folder above tools/)
  --help          show this text

Exit codes: 0 no errors; 1 errors found; 2 bad usage or a missing or unreadable
snapshot.json or layout.json.`;

/** @returns {{ errors: string[], results: object[] }} */
export function check({ root, log = console.log }) {
  const { errors, warnings, results } = checkTree(root);
  for (const w of warnings) log(`warning: ${w}`);
  if (errors.length) {
    log('The files have errors:');
    printErrors(errors, log);
    return { errors, results };
  }
  const width = Math.max(...results.map(r => r.name.length));
  for (const r of results) {
    const state = r.same ? 'same as the snapshot' : `differs from the snapshot (${r.rowsThen} rows then, ${r.rows} now)`;
    log(`  ${r.name.padEnd(width)}  ${String(r.rows).padStart(7)} rows  ${r.sha256}  ${state}`);
  }
  log(closingSentence(results));
  return { errors, results };
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['root'] });
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const { errors } = check({ root: resolveRoot(args.root) });
  return errors.length ? 1 : 0;
}

if (isMain(import.meta.url)) await runCli(main);
