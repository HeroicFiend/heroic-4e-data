#!/usr/bin/env node
/**
 * Turns a data pack into this repository's text files: snapshot.json (the pack's header),
 * layout.json (how the big tables are spread over files) and data/ (the rows).
 *
 * The pack is read twice. The first pass checks every table against the header and plans the
 * files; nothing is written unless the whole pack passes. The second pass writes the files,
 * holding one table in memory at a time.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  MAX_FILE_BYTES, MAX_NEW_SPLIT, MAX_SPLIT, SPLIT_TARGET_BYTES, ToolError,
  canSplit, compareKeys, createTableHasher, defaultLayout, groupValue, isMain, kib, layoutText, listDataFiles,
  packLines, parseArgs, parseRow, placeRow, readLayoutFile, resolveRoot, runCli, slug, snapshotText, toAbs,
  validateHeader, validateLayout,
} from './lib.mjs';

const HELP = `Usage: node tools/explode-pack.mjs --pack <file> [--root <dir>]

Reads a data pack and writes its rows under data/, its header to snapshot.json and the file
layout to layout.json. Every table's row count and hash are checked against the pack's header
first; a pack that fails is refused and nothing is written.

Files under data/ that the pack no longer produces are deleted, and so are empty folders.
Nothing outside data/, snapshot.json and layout.json is touched.

Options:
  --pack <file>   the pack to read (required)
  --root <dir>    the repository folder (default: the folder above tools/)
  --help          show this text

Exit codes: 0 done; 1 the pack is damaged or does not match its header; 2 refused or bad usage.`;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NEWLINE = Buffer.from('\n');

/**
 * Reads a pack line by line. Checks the header, then hands each table's rows to the visitor and
 * checks the table's count and hash before calling its end().
 * @param {string} file
 * @param {(header: object) => void} onHeader
 * @param {(table: object) => { row: (line: Buffer, index: number) => void, end?: () => void }} onTable
 */
async function scanPack(file, onHeader, onTable) {
  const lines = packLines(file)[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    if (first.done) throw new ToolError('The pack is empty.', 1);
    let headerText;
    let header;
    try {
      headerText = strictUtf8.decode(first.value);
      header = JSON.parse(headerText);
    } catch {
      throw new ToolError('The first line of the file is not a JSON header: this is not a data pack.', 1);
    }
    validateHeader(header, 'The pack header', 1);
    // snapshot.json must give the header line back exactly; that only works for the form
    // JSON.stringify writes.
    if (JSON.stringify(header) !== headerText) {
      throw new ToolError('The pack header is not in the form JSON.stringify writes, so snapshot.json could not give it back exactly.', 1);
    }
    onHeader(header);
    for (const table of header.tables) {
      const visitor = onTable(table);
      const hasher = createTableHasher();
      for (let i = 0; i < table.rows; i++) {
        const next = await lines.next();
        if (next.done) throw new ToolError(`The pack ends early: table ${table.name} should have ${table.rows} rows and has ${i}.`, 1);
        hasher.add(next.value);
        visitor.row(next.value, i);
      }
      if (hasher.result().sha256 !== table.sha256) {
        throw new ToolError(`Table ${table.name}: its rows do not match the hash in the pack's header. The pack is damaged or was changed.`, 1);
      }
      visitor.end?.();
    }
    if (!(await lines.next()).done) throw new ToolError("The pack has more lines than its header's row counts.", 1);
  } finally {
    await lines.return?.();
  }
}

/** The size of the largest file a group's rows would fill when split by k key characters. */
function largestFile(rows, k) {
  if (k === 0) return rows.reduce((sum, r) => sum + r.bytes, 0);
  const sizes = new Map();
  for (const r of rows) {
    const prefix = r.keyText.slice(0, k);
    sizes.set(prefix, (sizes.get(prefix) ?? 0) + r.bytes);
  }
  return Math.max(...sizes.values());
}

/**
 * How many key characters a group is split by. A value from layout.json is kept, so files stay
 * where they were between snapshots; it is only raised while a file would be too large.
 */
function decideSplit({ label, rows, current, splittable, splitBytes, maxFileBytes, log }) {
  const total = rows.reduce((sum, r) => sum + r.bytes, 0);
  let k;
  if (current !== undefined) {
    k = current;
  } else {
    k = 0;
    if (splittable) while (k < MAX_NEW_SPLIT && total / 16 ** k > splitBytes) k++;
  }
  const start = k;
  if (splittable) while (k < MAX_SPLIT && largestFile(rows, k) > maxFileBytes) k++;
  if (k > start) {
    log(`  ${label}: split raised from ${start} to ${k} key character(s), because a file would have been over ${kib(maxFileBytes)}.`);
  }
  const largest = largestFile(rows, k);
  if (largest > maxFileBytes) {
    log(`  warning: ${label}: its largest file is ${kib(largest)}, over ${kib(maxFileBytes)}` +
      (splittable ? `, even split by ${k} key character(s).` : '; its table cannot be split (the key is not one uuid column).'));
  }
  return k;
}

/**
 * @param {{ pack: string, root: string, splitBytes?: number, maxFileBytes?: number, log?: (line: string) => void }} options
 *   splitBytes and maxFileBytes exist so tests can work with small files.
 */
export async function explodePack({ pack, root, splitBytes = SPLIT_TARGET_BYTES, maxFileBytes = MAX_FILE_BYTES, log = console.log }) {
  if (!existsSync(pack) || !statSync(pack).isFile()) throw new ToolError(`The pack ${pack} does not exist.`);

  // Pass 1: check everything and plan the files. Nothing is written in this pass.
  log(`Checking ${pack} ...`);
  let header;
  let layoutTables;
  const plans = new Map(); // table name -> { files: Map<rel, bytes>, rows }
  await scanPack(pack, h => {
    header = h;
    const existing = readLayoutFile(root);
    if (existing) {
      const { tables, dropped } = validateLayout(existing, header, { dropUnknown: true });
      for (const name of dropped) log(`  note: layout.json names table ${name}, which this pack does not have; it is left out.`);
      layoutTables = tables;
    } else {
      layoutTables = defaultLayout(header).tables;
    }
  }, table => {
    const tableLayout = layoutTables[table.name];
    const groups = new Map(); // slug -> { rows: {keyText, bytes}[], values: Set }
    let previous = null;
    let bytes = 0;
    return {
      row(line, index) {
        const parsed = parseRow(line, table);
        if (parsed.error) throw new ToolError(`Table ${table.name}, row ${index + 1}: ${parsed.error}. Refusing the pack.`, 1);
        if (previous && compareKeys(previous.key, parsed.key) >= 0) {
          throw new ToolError(
            `Table ${table.name}, row ${index + 1}: key ${parsed.keyText} does not come after key ${previous.keyText} in the order ` +
            'these tools use (bytes for text and uuid keys, value for integers). Refusing the pack.', 1);
        }
        previous = parsed;
        bytes += line.length + 1;
        if (!tableLayout) return;
        const value = groupValue(parsed.row[tableLayout.groupBy]);
        const g = slug(value);
        if (!groups.has(g)) groups.set(g, { rows: [], values: new Set() });
        const group = groups.get(g);
        group.rows.push({ keyText: parsed.keyText, bytes: line.length + 1 });
        group.values.add(value);
      },
      end() {
        const files = new Map();
        if (!tableLayout) {
          files.set(`data/${table.name}.jsonl`, bytes);
        } else {
          const split = {};
          for (const g of [...groups.keys()].sort()) {
            const group = groups.get(g);
            if (group.values.size > 1) {
              const shown = [...group.values].map(v => (v === null ? 'null' : JSON.stringify(v))).join(', ');
              log(`  note: ${table.name}: group values ${shown} share the slug ${g}, so they share files.`);
            }
            const k = decideSplit({
              label: `${table.name}/${g}`,
              rows: group.rows,
              current: Object.hasOwn(tableLayout.split, g) ? tableLayout.split[g] : undefined,
              splittable: canSplit(table),
              splitBytes,
              maxFileBytes,
              log,
            });
            split[g] = k;
            for (const r of group.rows) {
              const rel = k === 0 ? `data/${table.name}/${g}.jsonl` : `data/${table.name}/${g}/${r.keyText.slice(0, k)}.jsonl`;
              files.set(rel, (files.get(rel) ?? 0) + r.bytes);
            }
          }
          tableLayout.split = split;
        }
        plans.set(table.name, { files, rows: table.rows });
      },
    };
  });

  const produced = new Set();
  for (const plan of plans.values()) for (const rel of plan.files.keys()) produced.add(rel);

  // Remove what the pack no longer produces first. Names are compared exactly, so a file whose
  // name differs only in case is removed before its replacement is written.
  const listing = listDataFiles(root);
  let removed = 0;
  for (const rel of [...listing.jsonl, ...listing.other]) {
    if (produced.has(rel)) continue;
    unlinkSync(toAbs(root, rel));
    removed++;
  }
  for (const rel of listing.dirs.sort((a, b) => b.length - a.length)) {
    const abs = toAbs(root, rel);
    if (readdirSync(abs).length === 0) rmdirSync(abs);
  }

  // Pass 2: write the files, one table at a time. The pack is checked again as it is read, in
  // case it changed since pass 1.
  log('Writing ...');
  let written = 0;
  let unchanged = 0;
  await scanPack(pack, h => {
    if (JSON.stringify(h) !== JSON.stringify(header)) throw new ToolError('The pack changed while it was being read. Run explode-pack again.', 1);
  }, table => {
    const tableLayout = layoutTables[table.name];
    const files = new Map(); // rel -> Buffer[]
    return {
      row(line) {
        const parsed = parseRow(line, table);
        if (parsed.error) throw new ToolError('The pack changed while it was being read. Run explode-pack again.', 1);
        const rel = placeRow(table, tableLayout, parsed.row, parsed.keyText);
        if (!files.has(rel)) files.set(rel, []);
        files.get(rel).push(line, NEWLINE);
      },
      end() {
        const plan = plans.get(table.name);
        if (!tableLayout && !files.has(`data/${table.name}.jsonl`)) files.set(`data/${table.name}.jsonl`, []);
        let largest = 0;
        for (const [rel, parts] of files) {
          if (!plan.files.has(rel)) throw new ToolError('The pack changed while it was being read. Run explode-pack again.', 1);
          const content = Buffer.concat(parts);
          largest = Math.max(largest, content.length);
          const abs = toAbs(root, rel);
          if (existsSync(abs) && statSync(abs).size === content.length && readFileSync(abs).equals(content)) {
            unchanged++;
            continue;
          }
          mkdirSync(path.dirname(abs), { recursive: true });
          writeFileSync(abs, content);
          written++;
        }
        log(`  ${table.name}: ${table.rows} rows, ${files.size} file(s), largest ${kib(largest)}`);
      },
    };
  });

  writeFileSync(path.join(root, 'snapshot.json'), snapshotText(header));
  writeFileSync(path.join(root, 'layout.json'), layoutText(layoutTables, header));
  log(`Wrote ${written} file(s), left ${unchanged} unchanged, removed ${removed} no longer produced. snapshot.json and layout.json written.`);
  return { header, layoutTables, written, unchanged, removed, files: produced.size };
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['pack', 'root'] });
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (!args.pack) throw new ToolError('--pack <file> is required. Run with --help to see the options.');
  const root = resolveRoot(args.root);
  await explodePack({ pack: path.resolve(args.pack), root });
  return 0;
}

if (isMain(import.meta.url)) await runCli(main);
