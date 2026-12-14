#!/usr/bin/env node
/**
 * Builds a data pack from the text files. The header is snapshot.json with each table's row
 * count and hash replaced by what the files hold; the rows are the files' lines, table by table
 * in the snapshot's order, each table in key order. When the files hold exactly the snapshot, the
 * pack's decompressed bytes are the same as the pack the snapshot came from.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  ToolError, checkTree, closingSentence, isInside, isMain, loadTable, parseArgs, printErrors, resolveRoot, runCli,
  writePack,
} from './lib.mjs';

const HELP = `Usage: node tools/build-pack.mjs --out <file> [--force] [--root <dir>]

Runs the same checks as check.mjs, then writes a data pack (a gzip file of JSON lines) from
the files under data/. Refuses when the files have errors.

The pack must be written outside the repository folder: a pack is never committed.

Options:
  --out <file>    the pack to write (required); usually ends in .jsonl.gz
  --force         replace --out if it already exists
  --root <dir>    the repository folder (default: the folder above tools/)
  --help          show this text

Exit codes: 0 written; 1 the files have errors (nothing written); 2 refused or bad usage.`;

const NEWLINE = Buffer.from('\n');
const BATCH_BYTES = 1024 * 1024;

/**
 * @param {{ root: string, out: string, force?: boolean, log?: (line: string) => void }} options
 * @returns {Promise<{ errors: string[], results: object[], header?: object, bytes?: number }>}
 */
export async function buildPack({ root, out, force = false, log = console.log }) {
  const outAbs = path.resolve(out);
  if (isInside(root, outAbs)) {
    throw new ToolError(`${outAbs} is inside the repository folder. A pack must not be committed: write it somewhere else.`);
  }
  if (existsSync(outAbs)) {
    if (statSync(outAbs).isDirectory()) throw new ToolError(`${outAbs} is a folder.`);
    if (!force) throw new ToolError(`${outAbs} already exists. Pass --force to replace it.`);
  }

  const { header, layoutTables, byTable, errors, warnings, results } = checkTree(root);
  for (const w of warnings) log(`warning: ${w}`);
  if (errors.length) {
    log('The files have errors, so no pack was written:');
    printErrors(errors, log);
    return { errors, results };
  }

  // The snapshot's header, keys in the same order, with what the files hold.
  const packHeader = JSON.parse(JSON.stringify(header));
  packHeader.tables.forEach((t, i) => {
    t.rows = results[i].rows;
    t.sha256 = results[i].sha256;
  });

  // The tables are read a second time, one at a time, rather than all held in memory.
  async function* rowChunks() {
    for (const [i, table] of header.tables.entries()) {
      let changed = false;
      const loaded = loadTable(root, table, layoutTables[table.name], byTable.get(table.name), () => { changed = true; });
      if (changed || loaded.count !== results[i].rows || loaded.sha256 !== results[i].sha256) {
        throw new ToolError('The files changed while the pack was being written, so no pack was written. Run build-pack again.', 1);
      }
      let batch = [];
      let size = 0;
      for (const r of loaded.rows) {
        batch.push(r.line, NEWLINE);
        size += r.line.length + 1;
        if (size >= BATCH_BYTES) {
          yield Buffer.concat(batch);
          batch = [];
          size = 0;
        }
      }
      if (batch.length) yield Buffer.concat(batch);
    }
  }

  mkdirSync(path.dirname(outAbs), { recursive: true });
  // Written under a temporary name first, so a failed run never leaves a pack that looks whole.
  const temp = `${outAbs}.partial-${process.pid}`;
  try {
    await writePack(temp, JSON.stringify(packHeader), rowChunks());
    renameSync(temp, outAbs);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }

  const width = Math.max(...results.map(r => r.name.length));
  for (const r of results) {
    const state = r.same ? 'same as the snapshot' : `differs from the snapshot (${r.rowsThen} rows then, ${r.rows} now)`;
    log(`  ${r.name.padEnd(width)}  ${String(r.rows).padStart(7)} rows  ${state}`);
  }
  const bytes = statSync(outAbs).size;
  log(`Wrote ${outAbs} (${bytes} bytes, ${(bytes / 1024 / 1024).toFixed(1)} MiB).`);
  log(closingSentence(results));
  return { errors, results, header: packHeader, bytes };
}

async function main(argv) {
  const args = parseArgs(argv, { values: ['out', 'root'], flags: ['force'] });
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (!args.out) throw new ToolError('--out <file> is required. Run with --help to see the options.');
  const { errors } = await buildPack({ root: resolveRoot(args.root), out: args.out, force: !!args.force });
  return errors.length ? 1 : 0;
}

if (isMain(import.meta.url)) await runCli(main);
