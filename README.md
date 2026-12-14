# Heroic 4e data

The game data behind [Heroic 4e](https://heroic4e.com), a free character builder, compendium, map editor and virtual
tabletop for the fourth edition of Dungeons & Dragons.

The software is in [heroic-4e-main](https://github.com/HeroicFiend/heroic-4e-main). This repository holds what the
software reads: classes, powers, feats, items, monsters and the rules behind them.

> The game data here is not written by this project and is not licensed by it. It is offered for convenience and is
> taken down if its owner asks. [NOTICE.md](NOTICE.md) says who owns what and how to ask.

## What is here

| Path | What it is |
|---|---|
| `data/` | The rows as text files: one row per line, as JSON. |
| `snapshot.json` | The day the rows were read from the hosted site's database, the migrations that database had applied, and every table's columns, row count and hash. |
| `layout.json` | Which file a row belongs in. |
| `tools/` | Four small scripts: find an entry, check the files, make a data pack from them, split a pack into files. They need Node 22 or newer, the same as the software, and nothing else. |
| [Releases](https://github.com/HeroicFiend/heroic-4e-data/releases) | The same rows as one file, the **data pack**. A database is loaded from the pack. |

## Using it

**To run the software with the full compendium**, download the data pack from the
[Releases page](https://github.com/HeroicFiend/heroic-4e-data/releases) and give it to the software's setup, as its
README says:

```sh
npm run setup -- --pack <the pack file>
```

**To read or search the data**, clone this repository. To find an entry by its name or its internal id:

```sh
node tools/find.mjs "Sample Feat"
```

It prints the file and the line of every match. GitHub's own search leaves out files larger than about 350 KiB;
`tools/find.mjs` reads them all.

**To make a data pack from the files**, in a fork or after changing rows:

```sh
node tools/build-pack.mjs --out ../heroic4e-data-pack.jsonl.gz
```

A fork does not carry the Releases download, so this is how a fork gets its pack.

## How the files are laid out

- A small table is one file, for example `data/source_books.jsonl`.
- The three large tables are folders, split by kind:
  - `data/entries/` holds the readable entries by category: `power`, `feat`, `item`, `monster` and so on.
  - `data/raw_elements/` holds the rules elements the engine reads, by element type.
  - `data/entry_relationships/` holds the links between entries, by relationship.
- A kind with many rows is a folder of files, named by the first characters of the rows' ids. `layout.json` records how
  each kind is split.
- Within a file the rows are in id order. Every line is exactly the text PostgreSQL gives for the row.

Most entries have two rows with the same `internal_id` (for example `ID_FMP_FEAT_123`): one in `entries`, which is what
a person reads, and one in `raw_elements`, whose `rules` column is what the rules engine reads.

## Corrections

An entry that differs from the printed book or its errata is a bug, and a fix is welcome. Check the entry on
[the hosted site](https://heroic4e.com) first: this repository is a snapshot, and the site may already have the fix.

There are three ways to send one. Use whichever suits you.

1. **Open an issue** on the software repository with its
   [data correction form](https://github.com/HeroicFiend/heroic-4e-main/issues/new?template=2-data-correction.yml).
2. **Open a pull request here** that edits the row. Change only the field you are correcting, and cite the source in
   the pull request: the book and page, or the errata document and its date. You can leave `search_text`,
   `search_vector` and `updated_at` as they are: they are set again when the correction is applied to the site's
   database.
3. **Write a migration** in the software repository. Its `docs/DATA.md` says how.

However it arrives, an accepted correction is applied to the hosted site's database as a migration in the software
repository, and the next snapshot here carries it. A pull request here is then closed with a link to that snapshot. It
is not merged with the button, because the files on `main` always hold exactly what the site's database held on the
snapshot's day.

To add entries that are missing, open an issue on the software repository first.

## Snapshots

The hosted site's database is the original, and this repository follows it. A new snapshot is one commit, made with
`tools/explode-pack.mjs` from a pack of the site's database, so its diff shows which rows changed since the last one.
The same pack is attached to a new release.

`node tools/check.mjs` checks the files and says whether they still hold exactly the snapshot.

## Changing rows in a fork

`tools/build-pack.mjs` makes a pack from whatever the files hold, and the software's `npm run setup -- --pack <file>`
or `npm run db:pack:restore -- --file <file>` loads it.

The restore compares every loaded table with the pack, as text, and keeps nothing if one differs. It then says
`the rows differ from the pack's (hash mismatch)`. So a row edited by hand has to be spelled the way PostgreSQL spells
it:

- The JSON inside a row, in a column such as `fields` or `rules`, has a space after each colon and each comma, and its
  keys are in PostgreSQL's order: shorter keys first, then by their bytes.
- Changing a value in place keeps that spelling. A key you add has to go where PostgreSQL would put it.

The restore also loads `search_text` and `search_vector` as the files have them. After a name or a text is changed by
hand, the search still knows that row by its old words.

For anything more than a small edit, change your own database with SQL, then make the files from it:
`npm run db:pack:dump -- --out <file>` in the software repository, and `node tools/explode-pack.mjs --pack <file>`
here. On every update of an entry the database rebuilds `search_vector` from the name, `search_text` and a few other
columns; `search_text` is plain text that you keep in step yourself.

## What is not here

- **No person's data.** Accounts, characters, campaigns, maps and the homebrew people keep on the site are stored
  elsewhere and are never in a snapshot. The dump that makes a snapshot reads a fixed list of tables and stops if the
  database has a table it does not know.
- **No art.**

Homebrew that its authors shared for everyone is here. Those entries are marked `is_homebrew` and carry the author's
credit in `homebrew_source`, as the hosted site shows it.

## Licence

The scripts in `tools/` are under the MIT licence in [`tools/LICENSE`](tools/LICENSE). The data is not: see
[NOTICE.md](NOTICE.md).
