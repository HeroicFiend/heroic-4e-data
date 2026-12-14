/**
 * Tests for the tools. Every row here is made up; no row of the real data is used.
 * Run with: node --test tools/tools.test.mjs
 * (Node 21 and later read the arguments of --test as file patterns, not folders.)
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { explodePack } from './explode-pack.mjs';
import { ToolError, compareKeys, parseRow, slug, topLevelKeys, validateHeader, validateLayout } from './lib.mjs';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const work = mkdtempSync(path.join(os.tmpdir(), 'data-tools-test-'));
after(() => rmSync(work, { recursive: true, force: true }));

// ---------------------------------------------------------------------------------------------
// Made-up packs

function uuid(n) {
  const h = createHash('sha256').update(`made-up row ${n}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function entry(i, category, name) {
  return {
    id: uuid(i),
    internal_id: `ID_MADEUP_${i}`,
    category,
    name: name ?? `Made-up entry ${i}`,
    level: i % 30,
    // Long values make the "Magic Item" group big enough to be split with a small threshold.
    fields: category === 'Magic Item' ? { note: 'padding '.repeat(40) } : { note: 'short' },
  };
}

function baseEntries() {
  const rows = [];
  for (let i = 0; i < 40; i++) rows.push(entry(i, 'Magic Item'));
  for (let i = 40; i < 55; i++) rows.push(entry(i, 'Power'));
  rows[40] = entry(40, 'Power', 'Éclair du Nord');
  rows[41] = entry(41, 'Power', 'A "quoted" name');
  rows[42] = entry(42, 'Power', 'back\\slash and tab\there');
  rows[43] = entry(43, 'Power', '日本語の名前');
  for (let i = 55; i < 58; i++) rows.push(entry(i, null));
  rows.push(entry(58, 'CON'), entry(59, 'CON'));
  // A second spelling of the same group: it shares the slug magic-item.
  rows.push(entry(60, 'magic item!'));
  return rows;
}

const NOTES = [
  { key: 'B', body: 'first note' },
  { key: 'a', body: 'second note with a "quote" and a \\ backslash' },
  { key: 'é', body: 'third note, ünïcödé' },
  { key: 'z', body: 'fourth note' },
  { key: 'Z1', body: 'fifth note' },
];

const COUNTERS = [
  { id: 33, label: 'thirty-three' },
  { id: 2, label: 'two' },
  { id: 10, label: 'ten' },
];

function tablesFor(entriesRows) {
  return [
    {
      name: 'entries',
      columns: [['id', 'uuid'], ['internal_id', 'text'], ['category', 'text'], ['name', 'text'], ['level', 'integer'], ['fields', 'jsonb']],
      primaryKey: ['id'],
      rows: entriesRows,
    },
    { name: 'notes', columns: [['key', 'text'], ['body', 'text']], primaryKey: ['key'], rows: NOTES },
    { name: 'counters', columns: [['id', 'integer'], ['label', 'text']], primaryKey: ['id'], rows: COUNTERS },
    { name: 'empty_things', columns: [['id', 'uuid'], ['label', 'text']], primaryKey: ['id'], rows: [] },
  ];
}

/** Orders rows the way PostgreSQL would: text by bytes ("C" collation), integers by value. */
function sortRows(table) {
  const k = table.primaryKey[0];
  return [...table.rows].sort((a, b) => (typeof a[k] === 'number' ? a[k] - b[k] : Buffer.compare(Buffer.from(a[k]), Buffer.from(b[k]))));
}

function hashLines(lines) {
  const h = createHash('sha256');
  for (const line of lines) h.update(`${line}\n`);
  return h.digest('hex');
}

/**
 * Builds a pack the way the dump does: header member, then rows member. breakHash names a
 * table whose header hash is wrong; keepOrder names a table whose rows stay in the given order.
 * @returns {{ file: string, raw: Buffer, header: object, headerLine: string }}
 */
function makePack(name, tables, { breakHash, keepOrder } = {}) {
  const rowLines = [];
  const headerTables = tables.map(t => {
    const lines = (keepOrder === t.name ? t.rows : sortRows(t)).map(r => JSON.stringify(r));
    rowLines.push(...lines);
    return {
      name: t.name,
      columns: t.columns.map(([n, type]) => ({ name: n, type })),
      primaryKey: t.primaryKey,
      rows: lines.length,
      sha256: breakHash === t.name ? '0'.repeat(64) : hashLines(lines),
    };
  });
  const header = {
    format: 'heroic4e-data-pack',
    formatVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    postgresVersion: '16.0',
    migrations: ['001_made_up.sql'],
    lastMigration: '001_made_up.sql',
    hash: 'sha256 over each row line (UTF-8) followed by one newline, rows in primary-key order',
    tables: headerTables,
    scrubbed: [{ table: 'entries', column: 'note', value: null, reason: 'made up' }],
    notice: 'Made-up rows for tests.',
  };
  const headerLine = JSON.stringify(header);
  const rowsText = rowLines.map(l => `${l}\n`).join('');
  const file = path.join(work, 'packs', `${name}.jsonl.gz`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.concat([gzipSync(`${headerLine}\n`), gzipSync(rowsText)]));
  return { file, raw: Buffer.from(`${headerLine}\n${rowsText}`, 'utf8'), header, headerLine };
}

// ---------------------------------------------------------------------------------------------
// Helpers

function run(tool, args) {
  const result = spawnSync(process.execPath, [path.join(TOOLS, tool), ...args], { encoding: 'utf8' });
  return { status: result.status, out: result.stdout + result.stderr };
}

let rootCount = 0;
function newRoot(label) {
  const dir = path.join(work, `root-${++rootCount}-${label}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function copyRoot(from, label) {
  const dir = newRoot(label);
  cpSync(from, dir, { recursive: true });
  return dir;
}

const file = (root, rel) => path.join(root, ...rel.split('/'));
const readText = (root, rel) => readFileSync(file(root, rel), 'utf8');
const writeText = (root, rel, text) => writeFileSync(file(root, rel), text);
const linesOf = text => text.split('\n').slice(0, -1);

function listFiles(root) {
  const out = [];
  const walk = rel => {
    for (const e of readdirSync(file(root, rel), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else out.push(`${rel}/${e.name}`);
    }
  };
  if (existsSync(file(root, 'data'))) walk('data');
  return out.sort();
}

function silent() {
  const lines = [];
  const log = line => lines.push(line);
  log.lines = lines;
  return log;
}

// ---------------------------------------------------------------------------------------------
// Small parts

describe('slug', () => {
  test('turns group values into file names', () => {
    assert.equal(slug('Magic Item'), 'magic-item');
    assert.equal(slug(null), 'none');
    assert.equal(slug(undefined), 'none');
    assert.equal(slug('CON'), 'x-con');
    assert.equal(slug('lpt9'), 'x-lpt9');
    assert.equal(slug('com10'), 'com10');
    assert.equal(slug('A (Level 24)'), 'a-level-24');
    assert.equal(slug('--Ritual--'), 'ritual');
    assert.equal(slug('!!!'), 'none');
    assert.equal(slug(''), 'none');
    assert.equal(slug('Épée'), 'p-e');
    assert.equal(slug(7), '7');
  });
});

describe('key order', () => {
  test('text and uuid keys compare as bytes, integers by value', () => {
    const t = s => [Buffer.from(s, 'utf8')];
    assert.ok(compareKeys(t('B'), t('a')) < 0);
    assert.ok(compareKeys(t('z'), t('é')) < 0);
    assert.ok(compareKeys(t('a'), t('a')) === 0);
    assert.ok(compareKeys([2], [10]) < 0);
    assert.ok(compareKeys([-5], [2]) < 0);
    assert.ok(compareKeys([1, Buffer.from('b')], [1, Buffer.from('a')]) > 0);
  });

  test('a key type the tools cannot order is refused by name', () => {
    const header = makePack('numeric-key', [{ name: 'prices', columns: [['id', 'numeric']], primaryKey: ['id'], rows: [] }]).header;
    assert.throws(() => validateHeader(header, 'test'), /numeric/);
  });

  test('a split on a table whose key is not one uuid column is refused', () => {
    const { header } = makePack('split-text', tablesFor(baseEntries()));
    assert.throws(
      () => validateLayout({ formatVersion: 1, tables: { notes: { groupBy: 'body', split: { 'first-note': 1 } } } }, header),
      /splitting needs a key of one uuid column/,
    );
    assert.doesNotThrow(() => validateLayout({ formatVersion: 1, tables: { notes: { groupBy: 'body', split: { 'first-note': 0 } } } }, header));
  });
});

describe('reading rows', () => {
  test('column names come back in the order of the text, duplicates kept', () => {
    assert.deepEqual(topLevelKeys(Buffer.from('{"b":1,"a":{"x":[1,{"y":2}]},"2":"q\\"uote,\\\\","1":null}')), ['b', 'a', '2', '1']);
    assert.deepEqual(topLevelKeys(Buffer.from('{"a":1,"a":2}')), ['a', 'a']);
  });

  test('an error message never quotes the row', () => {
    const table = { name: 't', columns: [{ name: 'id', type: 'uuid' }, { name: 'name', type: 'text' }], primaryKey: ['id'] };
    for (const line of ['{"id":"x","name":"SECRET-WORD"', '["SECRET-WORD"]', `{"id":"${uuid(1)}","nme":"SECRET-WORD"}`, '{"id":"SECRET-WORD","name":"n"}']) {
      const result = parseRow(Buffer.from(line), table);
      assert.ok(result.error, line);
      assert.ok(!result.error.includes('SECRET'), result.error);
    }
    assert.match(parseRow(Buffer.from(`{"id":"${uuid(1)}","name":"n","name":"m"}`), table).error, /named twice: name/);
    assert.match(parseRow(Buffer.from(`{"name":"n","id":"${uuid(1)}"}`), table).error, /out of order/);
    assert.match(parseRow(Buffer.from(`{"id":"${uuid(1).toUpperCase()}","name":"n"}`), table).error, /lower-case canonical/);
  });
});

// ---------------------------------------------------------------------------------------------
// The tools, on a made-up pack

describe('the tools on a made-up pack', () => {
  const pack = makePack('base', tablesFor(baseEntries()));
  let base;
  let explodeLog;

  before(async () => {
    base = newRoot('base');
    explodeLog = silent();
    await explodePack({ pack: pack.file, root: base, splitBytes: 4096, log: explodeLog });
  });

  test('explode writes the layout, the snapshot and one file per group or split', () => {
    const layout = JSON.parse(readText(base, 'layout.json'));
    assert.deepEqual(layout, {
      formatVersion: 1,
      tables: { entries: { groupBy: 'category', split: { 'magic-item': 1, none: 0, power: 0, 'x-con': 0 } } },
    });
    assert.equal(readText(base, 'layout.json'), `${JSON.stringify(layout, null, 2)}\n`);
    const snapshot = readText(base, 'snapshot.json');
    assert.equal(JSON.stringify(JSON.parse(snapshot)), pack.headerLine);
    assert.equal(snapshot, `${JSON.stringify(pack.header, null, 2)}\n`);

    const files = listFiles(base);
    for (const rel of ['data/counters.jsonl', 'data/empty_things.jsonl', 'data/notes.jsonl', 'data/entries/power.jsonl', 'data/entries/none.jsonl', 'data/entries/x-con.jsonl']) {
      assert.ok(files.includes(rel), rel);
    }
    const magic = files.filter(f => f.startsWith('data/entries/magic-item/'));
    assert.ok(magic.length > 1);
    for (const rel of magic) assert.match(rel, /^data\/entries\/magic-item\/[0-9a-f]\.jsonl$/);
    assert.equal(readText(base, 'data/empty_things.jsonl'), '');
    assert.ok(explodeLog.lines.some(l => /group values "Magic Item", "magic item!" share the slug magic-item/.test(l)));

    // Every row line is the pack's line, byte for byte, and every file ends with a newline.
    const packLines = new Set(linesOf(pack.raw.toString('utf8')).slice(1));
    let count = 0;
    for (const rel of files.filter(f => f.endsWith('.jsonl'))) {
      const text = readText(base, rel);
      if (text) assert.ok(text.endsWith('\n'), rel);
      for (const line of linesOf(text)) {
        assert.ok(packLines.has(line), rel);
        count++;
      }
    }
    assert.equal(count, packLines.size);
  });

  test('check finds the files clean and the same as the snapshot', () => {
    const { status, out } = run('check.mjs', ['--root', base]);
    assert.equal(status, 0, out);
    assert.match(out, /The files hold exactly the snapshot\./);
    assert.match(out, /entries\s+61 rows\s+[0-9a-f]{64}\s+same as the snapshot/);
  });

  test('build gives back the same bytes as the pack', () => {
    const out = path.join(work, 'out', 'base.jsonl.gz');
    const r = run('build-pack.mjs', ['--root', base, '--out', out]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /The files hold exactly the snapshot\./);
    assert.ok(gunzipSync(readFileSync(out)).equals(pack.raw));
  });

  test('an edited value: check reports the table differs, build carries the new hash', () => {
    const root = copyRoot(base, 'edit');
    const before = readText(root, 'data/notes.jsonl');
    const after = before.replace('fourth note', 'fourth note, edited');
    assert.notEqual(after, before);
    writeText(root, 'data/notes.jsonl', after);

    const c = run('check.mjs', ['--root', root]);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /notes\s+5 rows\s+[0-9a-f]{64}\s+differs from the snapshot \(5 rows then, 5 now\)/);
    assert.match(c.out, /1 table\(s\) differ from the snapshot: the files hold changes\./);

    const out = path.join(work, 'out', 'edited.jsonl.gz');
    const b = run('build-pack.mjs', ['--root', root, '--out', out]);
    assert.equal(b.status, 0, b.out);
    const rebuilt = linesOf(gunzipSync(readFileSync(out)).toString('utf8'));
    const original = linesOf(pack.raw.toString('utf8'));
    const header = JSON.parse(rebuilt[0]);
    for (const [i, t] of header.tables.entries()) {
      const was = pack.header.tables[i];
      if (t.name === 'notes') {
        assert.equal(t.sha256, hashLines(linesOf(after)));
        assert.notEqual(t.sha256, was.sha256);
      } else {
        assert.deepEqual(t, was);
      }
    }
    const { tables: _t, ...restNew } = header;
    const { tables: _o, ...restOld } = pack.header;
    assert.deepEqual(restNew, restOld);
    const differing = rebuilt.slice(1).filter((line, i) => line !== original[i + 1]);
    assert.equal(differing.length, 1);
    assert.match(differing[0], /fourth note, edited/);
  });

  test('a row in the wrong file is an error', () => {
    const root = copyRoot(base, 'moved');
    const power = linesOf(readText(root, 'data/entries/power.jsonl'));
    const moved = power.shift();
    writeText(root, 'data/entries/power.jsonl', power.map(l => `${l}\n`).join(''));
    writeText(root, 'data/entries/x-con.jsonl', `${readText(root, 'data/entries/x-con.jsonl')}${moved}\n`);
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /data\/entries\/x-con\.jsonl:3: the row with key [0-9a-f-]{36} belongs in data\/entries\/power\.jsonl/);
    assert.ok(!out.includes(JSON.parse(moved).name), 'the row text must not be printed');
  });

  test('a key twice is an error', () => {
    const root = copyRoot(base, 'duplicate');
    const lines = linesOf(readText(root, 'data/notes.jsonl'));
    lines.splice(2, 0, lines[1]);
    writeText(root, 'data/notes.jsonl', lines.map(l => `${l}\n`).join(''));
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    // In byte order the notes are B, Z1, a, z, é: line 2 is Z1.
    assert.match(out, /data\/notes\.jsonl:3: key Z1 appears twice in notes \(also at data\/notes\.jsonl:2\)/);
  });

  test('a key twice in two files is an error', () => {
    const root = copyRoot(base, 'duplicate-across');
    const power = linesOf(readText(root, 'data/entries/power.jsonl'));
    // The same key under another group value lands in another file, where it is in place.
    const copy = power[0].replace('"category":"Power"', '"category":null');
    const none = [...linesOf(readText(root, 'data/entries/none.jsonl')), copy]
      .sort((a, b) => Buffer.compare(Buffer.from(JSON.parse(a).id), Buffer.from(JSON.parse(b).id)));
    writeText(root, 'data/entries/none.jsonl', none.map(l => `${l}\n`).join(''));
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /appears twice in entries/);
    assert.match(out, /^1 error\(s\)\.$/m);
  });

  test('two rows swapped is an error', () => {
    const root = copyRoot(base, 'swapped');
    const lines = linesOf(readText(root, 'data/counters.jsonl'));
    [lines[0], lines[1]] = [lines[1], lines[0]];
    writeText(root, 'data/counters.jsonl', lines.map(l => `${l}\n`).join(''));
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /data\/counters\.jsonl:2: the file is not in key order: key 2 comes after key 10/);
  });

  test('a removed column is an error', () => {
    const root = copyRoot(base, 'column');
    const lines = linesOf(readText(root, 'data/entries/power.jsonl'));
    const name = JSON.parse(lines[0]).name;
    lines[0] = lines[0].replace(/"level":\d+,/, '');
    writeText(root, 'data/entries/power.jsonl', lines.map(l => `${l}\n`).join(''));
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /data\/entries\/power\.jsonl:1: the row's columns are not the snapshot's columns in order \(missing level\)/);
    assert.ok(!out.includes(name));
  });

  test('a .jsonl file that belongs to no table is an error', () => {
    const root = copyRoot(base, 'stray');
    writeText(root, 'data/entries2.jsonl', '');
    mkdirSync(file(root, 'data/orphans'));
    writeText(root, 'data/orphans/x.jsonl', '');
    // notes is one file, so a folder of the same name holds nothing of it.
    mkdirSync(file(root, 'data/notes'));
    writeText(root, 'data/notes/extra.jsonl', '');
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /data\/entries2\.jsonl: this file belongs to no table/);
    assert.match(out, /data\/orphans\/x\.jsonl: this file belongs to no table/);
    assert.match(out, /data\/notes\/extra\.jsonl: this file belongs to no table/);
  });

  test('a missing file, a missing final newline and an empty line are errors', () => {
    const root = copyRoot(base, 'newlines');
    rmSync(file(root, 'data/empty_things.jsonl'));
    const notes = readText(root, 'data/notes.jsonl');
    writeText(root, 'data/notes.jsonl', notes.slice(0, -1));
    const counters = linesOf(readText(root, 'data/counters.jsonl'));
    writeText(root, 'data/counters.jsonl', `${counters[0]}\n\n${counters.slice(1).map(l => `${l}\n`).join('')}`);
    const { status, out } = run('check.mjs', ['--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /data\/empty_things\.jsonl: the file is missing/);
    assert.match(out, /data\/notes\.jsonl:5: the file does not end with a newline/);
    assert.match(out, /data\/counters\.jsonl:2: empty line/);
  });

  test('CRLF line endings still read clean, with the same hashes', () => {
    const root = copyRoot(base, 'crlf');
    for (const rel of listFiles(root).filter(f => f.endsWith('.jsonl'))) {
      writeText(root, rel, readText(root, rel).replace(/\n/g, '\r\n'));
    }
    const c = run('check.mjs', ['--root', root]);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /The files hold exactly the snapshot\./);
    const out = path.join(work, 'out', 'crlf.jsonl.gz');
    const b = run('build-pack.mjs', ['--root', root, '--out', out]);
    assert.equal(b.status, 0, b.out);
    assert.ok(gunzipSync(readFileSync(out)).equals(pack.raw));
  });

  test('a second pack over the tree keeps split values and removes files it no longer produces', async () => {
    const root = copyRoot(base, 'second');
    const rows = baseEntries().map(r => (r.category === 'CON' ? { ...r, category: 'Power' } : r));
    rows.push(entry(61, 'Magic Item'));
    const second = makePack('second', tablesFor(rows));
    // The default threshold would leave magic-item as one file; the kept value splits it.
    const log = silent();
    await explodePack({ pack: second.file, root, log });
    const layout = JSON.parse(readText(root, 'layout.json'));
    assert.deepEqual(layout.tables.entries.split, { 'magic-item': 1, none: 0, power: 0 });
    assert.ok(!existsSync(file(root, 'data/entries/x-con.jsonl')));
    const newRow = JSON.stringify(entry(61, 'Magic Item'));
    assert.ok(readText(root, `data/entries/magic-item/${uuid(61)[0]}.jsonl`).includes(newRow));
    const c = run('check.mjs', ['--root', root]);
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, /The files hold exactly the snapshot\./);
    const out = path.join(work, 'out', 'second.jsonl.gz');
    const b = run('build-pack.mjs', ['--root', root, '--out', out]);
    assert.equal(b.status, 0, b.out);
    assert.ok(gunzipSync(readFileSync(out)).equals(second.raw));
  });

  test('a kept split is raised while a file would be too large', async () => {
    const root = copyRoot(base, 'raise');
    writeText(root, 'layout.json', `${JSON.stringify({ formatVersion: 1, tables: { entries: { groupBy: 'category', split: { 'magic-item': 0 } } } }, null, 2)}\n`);
    const log = silent();
    await explodePack({ pack: pack.file, root, splitBytes: 1024 * 1024, maxFileBytes: 8000, log });
    assert.ok(log.lines.some(l => /entries\/magic-item: split raised from 0 to 1 key character/.test(l)), log.lines.join('\n'));
    assert.equal(JSON.parse(readText(root, 'layout.json')).tables.entries.split['magic-item'], 1);
    assert.equal(run('check.mjs', ['--root', root]).status, 0);
  });

  test('a pack that fails its hash is refused and nothing is written', () => {
    const bad = makePack('bad-hash', tablesFor(baseEntries()), { breakHash: 'counters' });
    const root = newRoot('bad-hash');
    const { status, out } = run('explode-pack.mjs', ['--pack', bad.file, '--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /Table counters: its rows do not match the hash/);
    assert.deepEqual(readdirSync(root), []);
  });

  test('a pack in another key order is refused and nothing is written', () => {
    const tables = tablesFor(baseEntries());
    tables[2].rows = [...COUNTERS].sort((a, b) => Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id))));
    const bad = makePack('bad-order', tables, { keepOrder: 'counters' });
    const root = copyRoot(base, 'bad-order');
    const before = listFiles(root).map(rel => [rel, readText(root, rel)]);
    const { status, out } = run('explode-pack.mjs', ['--pack', bad.file, '--root', root]);
    assert.equal(status, 1, out);
    assert.match(out, /Table counters, row \d: key \d+ does not come after key \d+/);
    assert.deepEqual(listFiles(root).map(rel => [rel, readText(root, rel)]), before);
  });

  test('build refuses --out inside the root, and an existing file without --force', () => {
    const inside = path.join(base, 'pack.jsonl.gz');
    const r = run('build-pack.mjs', ['--root', base, '--out', inside]);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /inside the repository folder/);
    assert.ok(!existsSync(inside));
    const deeper = run('build-pack.mjs', ['--root', base, '--out', path.join(base, 'data', 'x', 'pack.jsonl.gz')]);
    assert.equal(deeper.status, 2, deeper.out);

    const out = path.join(work, 'out', 'exists.jsonl.gz');
    writeFileSync(out, 'not a pack');
    const refused = run('build-pack.mjs', ['--root', base, '--out', out]);
    assert.equal(refused.status, 2, refused.out);
    assert.match(refused.out, /already exists/);
    const forced = run('build-pack.mjs', ['--root', base, '--out', out, '--force']);
    assert.equal(forced.status, 0, forced.out);
    assert.ok(gunzipSync(readFileSync(out)).equals(pack.raw));
  });

  test('build refuses files with errors and writes nothing', () => {
    const root = copyRoot(base, 'build-errors');
    writeText(root, 'data/stray.jsonl', '');
    const out = path.join(work, 'out', 'refused.jsonl.gz');
    const r = run('build-pack.mjs', ['--root', root, '--out', out]);
    assert.equal(r.status, 1, r.out);
    assert.ok(!existsSync(out));
  });

  test('find shows the file and line of an entry, ignoring case', () => {
    const r = run('find.mjs', ['éCLAIR', '--root', base]);
    assert.equal(r.status, 0, r.out);
    const lineNo = linesOf(readText(base, 'data/entries/power.jsonl')).findIndex(l => l.includes(uuid(40))) + 1;
    assert.ok(r.out.includes(`entries\tPower\tÉclair du Nord\tID_MADEUP_40\tdata/entries/power.jsonl:${lineNo}`), r.out);
    assert.match(r.out, /1 match\(es\)\./);

    const byId = run('find.mjs', ['id_madeup_5', '--root', base]);
    assert.equal(byId.status, 0, byId.out);
    assert.match(byId.out, /11 match\(es\)\./); // 5 and 50..59
    assert.match(byId.out, /entries\t-\tMade-up entry 55\tID_MADEUP_55\tdata\/entries\/none\.jsonl:\d+/);

    assert.match(run('find.mjs', ['no such thing', '--root', base]).out, /No matches\./);
  });

  test('every tool answers --help, and a missing argument is a usage error', () => {
    for (const tool of ['explode-pack.mjs', 'check.mjs', 'build-pack.mjs', 'find.mjs']) {
      const r = run(tool, ['--help']);
      assert.equal(r.status, 0, tool);
      assert.match(r.out, /^Usage: node tools\//);
    }
    assert.equal(run('explode-pack.mjs', ['--root', base]).status, 2);
    assert.equal(run('build-pack.mjs', ['--root', base]).status, 2);
    assert.equal(run('find.mjs', ['--root', base]).status, 2);
    assert.equal(run('check.mjs', ['--root', base, '--bogus']).status, 2);
  });
});

test('ToolError carries an exit code', () => {
  assert.equal(new ToolError('x').exitCode, 2);
  assert.equal(new ToolError('x', 1).exitCode, 1);
});
