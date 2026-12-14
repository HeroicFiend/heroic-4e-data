/**
 * Shared code for the tools that turn a data pack into text files and back.
 *
 * A data pack is one gzip file of JSON lines. Line 1 is a header; every other line is one row
 * exactly as PostgreSQL's row_to_json printed it, table by table in the header's order, each
 * table's rows in primary-key order. A table's hash is SHA-256 over its row lines, each followed
 * by one newline.
 *
 * The tools never re-serialise a row. A row line is carried as bytes from the pack to a file and
 * back, so a rebuilt pack can be compared with the original byte for byte.
 */
import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip, gzipSync } from 'node:zlib';

export const PACK_FORMAT = 'heroic4e-data-pack';
export const PACK_FORMAT_VERSION = 1;
export const LAYOUT_FORMAT_VERSION = 1;

/** How explode-pack groups tables when there is no layout.json yet. */
export const DEFAULT_GROUPS = Object.freeze({
  entries: 'category',
  raw_elements: 'element_type',
  entry_relationships: 'relationship',
});

/** A new group is split until its files average at most this many bytes. */
export const SPLIT_TARGET_BYTES = 300 * 1024;
/** A group's split is raised while any of its files would be larger than this. */
export const MAX_FILE_BYTES = 1024 * 1024;
/** The largest split chosen for a group that has none yet (16^3 = 4096 files). */
export const MAX_NEW_SPLIT = 3;
/** The largest split allowed at all: the first block of a uuid. */
export const MAX_SPLIT = 8;

const KEY_TYPES = new Set(['uuid', 'text', 'smallint', 'integer', 'bigint']);
const INTEGER_TYPES = new Set(['smallint', 'integer', 'bigint']);
// PostgreSQL prints a uuid in this one form; splitting by its first characters relies on it.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Windows refuses these as file names, whatever the extension.
const DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const TABLE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const NEWLINE = Buffer.from('\n');

/** An error the tools report as a plain message, with the exit code to use. */
export class ToolError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------------------------
// Command line

/**
 * A small option parser: `--name value`, `--name=value`, boolean flags, and positionals.
 * @param {string[]} argv
 * @param {{ values?: string[], flags?: string[], positionals?: number }} spec
 */
export function parseArgs(argv, { values = [], flags = [], positionals = 0 } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      out.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (name === 'help' || flags.includes(name)) {
        if (eq !== -1) throw new ToolError(`--${name} takes no value.`);
        out[name] = true;
      } else if (values.includes(name)) {
        const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
        if (value === undefined || value === '') throw new ToolError(`--${name} needs a value.`);
        out[name] = value;
      } else {
        throw new ToolError(`Unknown option ${arg}. Run with --help to see the options.`);
      }
    } else {
      out._.push(arg);
    }
  }
  if (!out.help && out._.length > positionals) {
    throw new ToolError(`Unexpected argument: ${out._[positionals]}. Run with --help to see the options.`);
  }
  return out;
}

/** The repository root: --root if given, else the folder above tools/. It must exist. */
export function resolveRoot(rootArg) {
  const root = rootArg ? path.resolve(rootArg) : path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new ToolError(`The root folder ${root} does not exist.`);
  return root;
}

/** True when the module at metaUrl is the script node was started with. */
export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const started = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32' ? started.toLowerCase() === self.toLowerCase() : started === self;
  } catch {
    return false;
  }
}

/** Runs a tool's main function and turns its result or error into an exit code. */
export async function runCli(main) {
  try {
    const code = await main(process.argv.slice(2));
    process.exitCode = code ?? 0;
  } catch (err) {
    if (err instanceof ToolError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
    } else {
      console.error(err?.stack ?? String(err));
      process.exitCode = 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Paths

/** Turns a repository path ('data/x.jsonl', always with '/') into a path on this machine. */
export function toAbs(root, rel) {
  return path.join(root, ...rel.split('/'));
}

/** The real path of p, or of its nearest existing ancestor with the rest appended. */
function realpathNearest(p) {
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** True when file is root itself or anywhere below it, after following links. */
export function isInside(root, file) {
  const rel = path.relative(realpathNearest(root), realpathNearest(file));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false; // another drive on Windows
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

// ---------------------------------------------------------------------------------------------
// Lines

/**
 * Splits a stream of Buffers into lines (without their newline). A newline byte never occurs
 * inside a UTF-8 character, so splitting the bytes is safe. Throws if the last line has no
 * newline: a pack always ends with one.
 * @param {AsyncIterable<Buffer>} chunks
 */
export async function* splitLines(chunks) {
  let pending = [];
  for await (const chunk of chunks) {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
      if (pending.length) {
        pending.push(chunk.subarray(start, nl));
        yield Buffer.concat(pending);
        pending = [];
      } else {
        yield chunk.subarray(start, nl);
      }
      start = nl + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length) throw new ToolError('The pack does not end with a newline: it is cut short or damaged.', 1);
}

/** The decompressed lines of a gzip file (all its members). The consumer's pace sets the reading pace. */
export async function* packLines(file) {
  const source = createReadStream(file);
  const gunzip = createGunzip({ chunkSize: 256 * 1024 });
  source.on('error', err => gunzip.destroy(err));
  source.pipe(gunzip);
  try {
    yield* splitLines(gunzip);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`The pack could not be read: ${err.message}`, 1);
  } finally {
    gunzip.destroy();
    source.destroy();
  }
}

/**
 * Splits a data file into lines. One trailing '\r' is dropped from each line (a row line ends
 * in '}', never in '\r'), so a checkout that converted line endings still reads the same.
 * @param {Buffer} buf
 * @returns {{ lines: Buffer[], finalNewline: boolean }}
 */
export function splitFileLines(buf) {
  const lines = [];
  let start = 0;
  let nl;
  while ((nl = buf.indexOf(0x0a, start)) !== -1) {
    let end = nl;
    if (end > start && buf[end - 1] === 0x0d) end--;
    lines.push(buf.subarray(start, end));
    start = nl + 1;
  }
  const finalNewline = start === buf.length;
  if (!finalNewline) {
    let end = buf.length;
    if (buf[end - 1] === 0x0d) end--;
    lines.push(buf.subarray(start, end));
  }
  return { lines, finalNewline };
}

// ---------------------------------------------------------------------------------------------
// Hashing and gzip

/** Hashes row lines the way the pack does: each line's bytes, then one newline. */
export function createTableHasher() {
  const hash = createHash('sha256');
  let rows = 0;
  return {
    add(line) {
      hash.update(line);
      hash.update(NEWLINE);
      rows++;
    },
    result() {
      return { rows, sha256: hash.digest('hex') };
    },
  };
}

/**
 * Writes a pack: the header line as one gzip member, then the row bytes as a second. The file
 * must not exist yet.
 * @param {string} file
 * @param {string} headerText the header as one line of JSON, without its newline
 * @param {AsyncIterable<Buffer>} rowChunks row lines, each already followed by its newline
 */
export async function writePack(file, headerText, rowChunks) {
  writeFileSync(file, gzipSync(Buffer.from(`${headerText}\n`, 'utf8')), { flag: 'wx' });
  await pipeline(rowChunks, createGzip(), createWriteStream(file, { flags: 'a' }));
}

// ---------------------------------------------------------------------------------------------
// The header (snapshot.json)

/**
 * Checks a pack header (or snapshot.json) has what the tools rely on. Throws a ToolError naming
 * the first problem.
 * @param {any} header
 * @param {string} what how to name the source in a message
 * @param {number} exitCode
 */
export function validateHeader(header, what, exitCode = 2) {
  const fail = message => { throw new ToolError(`${what}: ${message}`, exitCode); };
  if (!header || typeof header !== 'object' || Array.isArray(header)) fail('it is not a JSON object.');
  if (header.format !== PACK_FORMAT) fail(`its format is not ${PACK_FORMAT}.`);
  if (header.formatVersion !== PACK_FORMAT_VERSION) {
    fail(`it has format version ${header.formatVersion}; these tools read version ${PACK_FORMAT_VERSION}.`);
  }
  if (!Array.isArray(header.tables)) fail('it has no list of tables.');
  const seen = new Set();
  for (const t of header.tables) {
    const name = t?.name;
    if (typeof name !== 'string' || !TABLE_NAME.test(name) || name === '.' || name === '..') {
      fail(`a table has a missing or unusable name (${JSON.stringify(name)}).`);
    }
    // Table names become file names, and some file systems ignore case.
    if (seen.has(name.toLowerCase())) fail(`two tables are named ${name} (ignoring case).`);
    seen.add(name.toLowerCase());
    if (!Array.isArray(t.columns) || !t.columns.length
      || t.columns.some(c => typeof c?.name !== 'string' || typeof c?.type !== 'string')) {
      fail(`table ${name} has no usable list of columns.`);
    }
    const columnNames = t.columns.map(c => c.name);
    if (new Set(columnNames).size !== columnNames.length) fail(`table ${name} names a column twice.`);
    if (!Array.isArray(t.primaryKey) || !t.primaryKey.length) fail(`table ${name} has no primary key.`);
    for (const k of t.primaryKey) {
      const column = t.columns.find(c => c.name === k);
      if (!column) fail(`table ${name} has primary key column ${k}, which is not one of its columns.`);
      if (!KEY_TYPES.has(column.type)) {
        fail(`table ${name} has primary key column ${k} of type ${column.type}; these tools order keys of type ${[...KEY_TYPES].join(', ')} only.`);
      }
    }
    if (!Number.isInteger(t.rows) || t.rows < 0) fail(`table ${name} has no usable row count.`);
    if (typeof t.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.sha256)) fail(`table ${name} has no usable sha256.`);
  }
  return header;
}

/** snapshot.json's text: the header, pretty-printed, keys in the header's own order. */
export function snapshotText(header) {
  return `${JSON.stringify(header, null, 2)}\n`;
}

export function readSnapshot(root) {
  const file = path.join(root, 'snapshot.json');
  if (!existsSync(file)) throw new ToolError(`${file} is missing. Run explode-pack first.`);
  let header;
  try {
    header = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ToolError(`snapshot.json is not valid JSON: ${err.message}`);
  }
  return validateHeader(header, 'snapshot.json');
}

// ---------------------------------------------------------------------------------------------
// Rows and keys

/** True when the table's key is one uuid column, the only kind of key a group may be split by. */
export function canSplit(table) {
  if (table.primaryKey.length !== 1) return false;
  return table.columns.find(c => c.name === table.primaryKey[0]).type === 'uuid';
}

/**
 * The names of a JSON object's own keys, in the order the text gives them, duplicates kept.
 * JSON.parse cannot give this: it reorders integer-like names and merges duplicates.
 * @param {Buffer} buf the bytes of a JSON object that JSON.parse has accepted
 */
export function topLevelKeys(buf) {
  const keys = [];
  let depth = 0;
  let expectKey = false;
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const c = buf[i];
    if (c === 0x22) {
      // A string: find its closing quote, the first one not escaped by a backslash.
      let j = i + 1;
      for (;;) {
        j = buf.indexOf(0x22, j);
        if (j === -1) return keys; // not reached for text JSON.parse accepted
        let backslashes = 0;
        while (buf[j - 1 - backslashes] === 0x5c) backslashes++;
        if (backslashes % 2 === 0) break;
        j++;
      }
      if (depth === 1 && expectKey) {
        keys.push(JSON.parse(buf.toString('utf8', i, j + 1)));
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth === 1) expectKey = c === 0x7b;
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
    } else if (c === 0x2c && depth === 1) {
      expectKey = true;
    }
    i++;
  }
  return keys;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function short(name) {
  const text = String(name);
  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

/** Says how a row's column names differ from the table's, without quoting any value. */
function describeColumns(found, expected) {
  const want = new Set(expected);
  const have = new Set(found);
  const missing = expected.filter(c => !have.has(c));
  const unknown = [...have].filter(c => !want.has(c));
  const twice = [...have].filter(c => found.indexOf(c) !== found.lastIndexOf(c));
  const parts = [];
  if (missing.length) parts.push(`missing ${missing.map(short).join(', ')}`);
  if (unknown.length) parts.push(`not in the snapshot: ${unknown.slice(0, 5).map(short).join(', ')}${unknown.length > 5 ? ', ...' : ''}`);
  if (twice.length) parts.push(`named twice: ${twice.map(short).join(', ')}`);
  if (!parts.length) parts.push('out of order');
  return `the row's columns are not the snapshot's columns in order (${parts.join('; ')})`;
}

/**
 * Reads one row line against its table. Error messages never quote the line.
 * @param {Buffer} line
 * @param {{ name: string, columns: {name: string, type: string}[], primaryKey: string[] }} table
 * @returns {{ row: object, key: (Buffer|number)[], keyText: string } | { error: string }}
 */
export function parseRow(line, table) {
  if (line.length === 0) return { error: 'empty line' };
  if (line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) return { error: 'the line starts with a byte order mark' };
  let text;
  try {
    text = utf8.decode(line);
  } catch {
    return { error: 'the line is not valid UTF-8' };
  }
  let row;
  try {
    row = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text around the problem, so it is not passed on.
    return { error: 'the line is not valid JSON' };
  }
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return { error: 'the line is not a JSON object' };
  const found = topLevelKeys(line);
  const expected = table.columns.map(c => c.name);
  if (found.length !== expected.length || found.some((name, i) => name !== expected[i])) {
    return { error: describeColumns(found, expected) };
  }
  const key = [];
  const values = [];
  for (const column of table.primaryKey) {
    const type = table.columns.find(c => c.name === column).type;
    const value = row[column];
    if (type === 'uuid') {
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        return { error: `key column ${column} does not hold a uuid in lower-case canonical form` };
      }
      key.push(Buffer.from(value, 'utf8'));
    } else if (type === 'text') {
      if (typeof value !== 'string') return { error: `key column ${column} does not hold text` };
      key.push(Buffer.from(value, 'utf8'));
    } else if (INTEGER_TYPES.has(type)) {
      // A larger value would lose precision as a JavaScript number and could be misordered.
      if (!Number.isSafeInteger(value)) return { error: `key column ${column} does not hold an integer within ±(2^53 - 1)` };
      key.push(value);
    } else {
      return { error: `key column ${column} has type ${type}, which these tools cannot order` };
    }
    values.push(value);
  }
  const keyText = values.length === 1 ? String(values[0]) : JSON.stringify(values);
  return { row, key, keyText };
}

/**
 * Orders two keys: text and uuid parts by the bytes of their UTF-8 text (PostgreSQL's "C"
 * collation), integers by value, a composite key column by column.
 */
export function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    const c = typeof x === 'number' ? (x < y ? -1 : x > y ? 1 : 0) : Buffer.compare(x, y);
    if (c !== 0) return c;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Groups and layout

/** A group column's value as text, or null. */
export function groupValue(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The file-name form of a group value. Different values may share one; they then share files. */
export function slug(value) {
  const text = groupValue(value);
  if (text === null) return 'none';
  let s = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) s = 'none';
  if (DEVICE_NAMES.test(s)) s = `x-${s}`;
  return s;
}

/**
 * The repository path of the file a row belongs in.
 * @param {{ name: string }} table
 * @param {{ groupBy: string, split: Record<string, number> } | undefined} tableLayout
 * @param {object} row
 * @param {string} keyText
 */
export function placeRow(table, tableLayout, row, keyText) {
  if (!tableLayout) return `data/${table.name}.jsonl`;
  const g = slug(row[tableLayout.groupBy]);
  const k = Object.hasOwn(tableLayout.split, g) ? tableLayout.split[g] : 0;
  if (k === 0) return `data/${table.name}/${g}.jsonl`;
  return `data/${table.name}/${g}/${keyText.slice(0, k)}.jsonl`;
}

/** The layout explode-pack starts from when there is no layout.json. */
export function defaultLayout(header) {
  const tables = {};
  for (const table of header.tables) {
    const column = DEFAULT_GROUPS[table.name];
    if (!column) continue;
    if (!table.columns.some(c => c.name === column)) {
      throw new ToolError(
        `By default ${table.name} is grouped by ${column}, but the pack's ${table.name} has no column ${column}. ` +
        'Write a layout.json that says how to group it (or leaves it out), then run explode-pack again.',
      );
    }
    tables[table.name] = { groupBy: column, split: {} };
  }
  return { formatVersion: LAYOUT_FORMAT_VERSION, tables };
}

/** layout.json as parsed, or null when there is none. */
export function readLayoutFile(root) {
  const file = path.join(root, 'layout.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ToolError(`layout.json is not valid JSON: ${err.message}`);
  }
}

/**
 * Checks a layout against the snapshot's tables and returns it in a plain form:
 * { tables: { name: { groupBy, split } } }. With dropUnknown, a table the snapshot lacks is
 * left out (and named in `dropped`) instead of being an error.
 */
export function validateLayout(layout, header, { dropUnknown = false } = {}) {
  const fail = message => { throw new ToolError(`layout.json: ${message}`); };
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) fail('it is not a JSON object.');
  if (layout.formatVersion !== LAYOUT_FORMAT_VERSION) fail(`formatVersion must be ${LAYOUT_FORMAT_VERSION}.`);
  if (!layout.tables || typeof layout.tables !== 'object' || Array.isArray(layout.tables)) fail('it has no "tables" object.');
  const tables = {};
  const dropped = [];
  for (const [name, entry] of Object.entries(layout.tables)) {
    const table = header.tables.find(t => t.name === name);
    if (!table) {
      if (dropUnknown) {
        dropped.push(name);
        continue;
      }
      fail(`it names table ${name}, which snapshot.json does not have.`);
    }
    if (!entry || typeof entry !== 'object' || typeof entry.groupBy !== 'string') fail(`table ${name} has no "groupBy" column.`);
    if (!table.columns.some(c => c.name === entry.groupBy)) fail(`table ${name} is grouped by ${entry.groupBy}, which is not one of its columns.`);
    const split = entry.split ?? {};
    if (typeof split !== 'object' || Array.isArray(split)) fail(`table ${name} has a "split" that is not an object.`);
    for (const [g, k] of Object.entries(split)) {
      if (slug(g) !== g) fail(`table ${name} has split entry "${g}", which is not a group slug.`);
      if (!Number.isInteger(k) || k < 0 || k > MAX_SPLIT) fail(`table ${name} has split ${k} for ${g}; it must be a whole number from 0 to ${MAX_SPLIT}.`);
      if (k > 0 && !canSplit(table)) {
        fail(`table ${name} splits group ${g}, but splitting needs a key of one uuid column and ${name}'s key is ${table.primaryKey.join(', ')}.`);
      }
    }
    tables[name] = { groupBy: entry.groupBy, split: { ...split } };
  }
  return { tables, dropped };
}

/** layout.json's text: tables in the snapshot's order, split keys sorted. */
export function layoutText(tables, header) {
  const out = { formatVersion: LAYOUT_FORMAT_VERSION, tables: {} };
  for (const table of header.tables) {
    const entry = tables[table.name];
    if (!entry) continue;
    const split = {};
    for (const g of Object.keys(entry.split).sort()) split[g] = entry.split[g];
    out.tables[table.name] = { groupBy: entry.groupBy, split };
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function readLayout(root, header) {
  const layout = readLayoutFile(root);
  if (!layout) throw new ToolError(`${path.join(root, 'layout.json')} is missing. Run explode-pack first.`);
  return validateLayout(layout, header).tables;
}

// ---------------------------------------------------------------------------------------------
// The files under data/

/**
 * Every file under data/, as repository paths, sorted. Links are listed, never followed.
 * @returns {{ jsonl: string[], other: string[], dirs: string[] }}
 */
export function listDataFiles(root) {
  const jsonl = [];
  const other = [];
  const dirs = [];
  const walk = rel => {
    for (const entry of readdirSync(toAbs(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(child);
        walk(child);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        jsonl.push(child);
      } else {
        other.push(child);
      }
    }
  };
  if (existsSync(path.join(root, 'data'))) walk('data');
  const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return { jsonl: jsonl.sort(byText), other: other.sort(byText), dirs };
}

/**
 * Sorts the .jsonl files under data/ onto their tables.
 * @returns {{ byTable: Map<string, string[]>, stray: string[], missing: string[] }}
 */
export function assignFiles(header, layoutTables, jsonl) {
  const byTable = new Map(header.tables.map(t => [t.name, []]));
  const stray = [];
  for (const rel of jsonl) {
    const parts = rel.split('/');
    if (parts.length === 2) {
      const name = parts[1].slice(0, -'.jsonl'.length);
      if (byTable.has(name) && !layoutTables[name]) byTable.get(name).push(rel);
      else stray.push(rel);
    } else if (byTable.has(parts[1]) && layoutTables[parts[1]]) {
      byTable.get(parts[1]).push(rel);
    } else {
      stray.push(rel);
    }
  }
  const missing = header.tables
    .filter(t => !layoutTables[t.name] && !byTable.get(t.name).length)
    .map(t => `data/${t.name}.jsonl`);
  return { byTable, stray, missing };
}

/**
 * Reads and checks every file of one table. Problems go to addError(file, line, message);
 * messages name the key at most, never the row's text.
 * @returns {{ rows: { key: (Buffer|number)[], keyText: string, line: Buffer, file: string, lineNo: number }[],
 *   count: number, sha256: string }} rows in key order
 */
export function loadTable(root, table, tableLayout, files, addError) {
  const rows = [];
  for (const rel of files) {
    const { lines, finalNewline } = splitFileLines(readFileSync(toAbs(root, rel)));
    if (!finalNewline) addError(rel, lines.length, 'the file does not end with a newline');
    let previous = null;
    let orderReported = false;
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const parsed = parseRow(lines[i], table);
      if (parsed.error) {
        addError(rel, lineNo, parsed.error);
        continue;
      }
      const expected = placeRow(table, tableLayout, parsed.row, parsed.keyText);
      if (expected !== rel) addError(rel, lineNo, `the row with key ${parsed.keyText} belongs in ${expected}`);
      if (previous && !orderReported && compareKeys(previous.key, parsed.key) > 0) {
        addError(rel, lineNo, `the file is not in key order: key ${parsed.keyText} comes after key ${previous.keyText}`);
        orderReported = true;
      }
      const entry = { key: parsed.key, keyText: parsed.keyText, line: lines[i], file: rel, lineNo };
      previous = entry;
      rows.push(entry);
    }
  }
  // Array sort is stable, so of two equal keys the one read first stays first.
  rows.sort((a, b) => compareKeys(a.key, b.key));
  const hasher = createTableHasher();
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && compareKeys(rows[i - 1].key, rows[i].key) === 0) {
      const first = rows[i - 1];
      addError(rows[i].file, rows[i].lineNo, `key ${rows[i].keyText} appears twice in ${table.name} (also at ${first.file}:${first.lineNo})`);
    }
    hasher.add(rows[i].line);
  }
  const { rows: count, sha256 } = hasher.result();
  return { rows, count, sha256 };
}

/**
 * Checks the whole tree, one table in memory at a time.
 * @returns {{ header: object, layoutTables: object, errors: string[], warnings: string[],
 *   results: { name: string, rows: number, sha256: string, rowsThen: number, same: boolean }[] }}
 */
export function checkTree(root) {
  const header = readSnapshot(root);
  const layoutTables = readLayout(root, header);
  const listing = listDataFiles(root);
  const errors = [];
  const warnings = [];
  const addError = (file, line, message) => errors.push(line ? `${file}:${line}: ${message}` : `${file}: ${message}`);
  const { byTable, stray, missing } = assignFiles(header, layoutTables, listing.jsonl);
  for (const rel of stray) addError(rel, 0, 'this file belongs to no table');
  for (const rel of missing) addError(rel, 0, 'the file is missing (an empty table is an empty file)');
  for (const rel of listing.other) warnings.push(`${rel}: not a .jsonl file; the tools ignore it`);
  const results = [];
  for (const table of header.tables) {
    const loaded = loadTable(root, table, layoutTables[table.name], byTable.get(table.name), addError);
    results.push({
      name: table.name,
      rows: loaded.count,
      sha256: loaded.sha256,
      rowsThen: table.rows,
      same: loaded.count === table.rows && loaded.sha256 === table.sha256,
    });
  }
  return { header, layoutTables, byTable, errors, warnings, results };
}

/** Prints at most 50 errors and their total. */
export function printErrors(errors, log) {
  for (const e of errors.slice(0, 50)) log(`  ${e}`);
  if (errors.length > 50) log(`  ... and ${errors.length - 50} more.`);
  log(`${errors.length} error(s).`);
}

/** The sentence check and build-pack end with. */
export function closingSentence(results) {
  const differ = results.filter(r => !r.same).length;
  return differ === 0
    ? 'The files hold exactly the snapshot.'
    : `${differ} table(s) differ from the snapshot: the files hold changes.`;
}

export function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}
