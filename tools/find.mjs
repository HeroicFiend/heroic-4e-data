#!/usr/bin/env node
/**
 * Finds the file and line that hold an entry, by a piece of its name or internal id, so it can
 * be opened and edited.
 */
import { readFileSync } from 'node:fs';
import {
  ToolError, assignFiles, groupValue, isMain, listDataFiles, parseArgs, readLayout, readSnapshot, resolveRoot, runCli,
  splitFileLines, toAbs,
} from './lib.mjs';

const HELP = `Usage: node tools/find.mjs <text> [--raw] [--root <dir>]

Searches the name and internal_id columns of entries for <text>, ignoring case, and prints
for each match: table, group value, name, internal id, and file:line. At most 200 matches
are printed, then the total.

Options:
  --raw           search raw_elements as well
  --root <dir>    the repository folder (default: the folder above tools/)
  --help          show this text

Text that starts with "-" goes after "--":  node tools/find.mjs -- -text

Exit codes: 0 done (with or without matches); 2 bad usage or a missing snapshot.json or layout.json.`;

const SHOWN = 200;
const FIELDS = ['name', 'internal_id'];

/** One output column: text without tabs or line breaks, '-' for nothing. */
function cell(value) {
  const text = groupValue(value);
  return text === null ? '-' : text.replace(/[\t\r\n]+/g, ' ');
}

/**
 * @param {{ root: string, text: string, raw?: boolean, log?: (line: string) => void }} options
 * @returns {{ total: number, unreadable: number }}
 */
export function find({ root, text, raw = false, log = console.log }) {
  const header = readSnapshot(root);
  const layoutTables = readLayout(root, header);
  const { byTable } = assignFiles(header, layoutTables, listDataFiles(root).jsonl);
  const needle = text.toLowerCase();
  const names = raw ? ['entries', 'raw_elements'] : ['entries'];
  let total = 0;
  let unreadable = 0;
  for (const name of names) {
    const table = header.tables.find(t => t.name === name);
    if (!table) throw new ToolError(`snapshot.json has no table ${name}.`);
    const fields = FIELDS.filter(f => table.columns.some(c => c.name === f));
    const groupBy = layoutTables[name]?.groupBy;
    for (const rel of byTable.get(name)) {
      const { lines } = splitFileLines(readFileSync(toAbs(root, rel)));
      for (let i = 0; i < lines.length; i++) {
        let row;
        try {
          row = JSON.parse(lines[i].toString('utf8'));
        } catch {
          unreadable++;
          continue;
        }
        if (row === null || typeof row !== 'object') {
          unreadable++;
          continue;
        }
        const hit = fields.some(f => typeof row[f] === 'string' && row[f].toLowerCase().includes(needle));
        if (!hit) continue;
        total++;
        if (total <= SHOWN) {
          const group = groupBy ? groupValue(row[groupBy]) : null;
          log([name, group, row.name, row.internal_id].map(cell).concat(`${rel}:${i + 1}`).join('\t'));
        }
      }
    }
  }
  if (unreadable) log(`${unreadable} line(s) could not be read as JSON and were skipped; run tools/check.mjs.`);
  if (total === 0) log('No matches.');
  else if (total > SHOWN) log(`Showing ${SHOWN} of ${total} matches.`);
  else log(`${total} match(es).`);
  return { total, unreadable };
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['root'], flags: ['raw'], positionals: 1 });
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const text = args._[0];
  if (!text) throw new ToolError('Give the text to search for. Run with --help to see the options.');
  find({ root: resolveRoot(args.root), text, raw: !!args.raw });
  return 0;
}

if (isMain(import.meta.url)) await runCli(main);
