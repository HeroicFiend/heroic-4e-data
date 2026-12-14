# Contributing

This repository follows the hosted site's database. The README says how the files are laid out and how a correction is
sent and applied. In short:

- **A correction** to an entry that differs from the printed book or its errata is welcome, as an issue on the
  software repository, as a pull request here that edits the row, or as a migration in the software repository.
  Cite the source: the book and page, or the errata document and its date.
- **A pull request here is closed, not merged**, once the correction is live on the site and the next snapshot
  carries it. The files on `main` always hold exactly what the site's database held on the snapshot's day.
- **Missing entries**: open an issue on the software repository first.
- **The scripts in `tools/`** take pull requests like any software. Run `node --test tools/tools.test.mjs` and
  `node tools/check.mjs` before you send one. By opening it you agree that your contribution to the scripts is under
  the MIT licence in `tools/LICENSE`, and you confirm that you wrote it or have the right to contribute it.
- **No person's data, ever.** Nothing a user of the site made or wrote belongs in this repository.

Be kind and stay on the subject. The software repository's
[code of conduct](https://github.com/HeroicFiend/heroic-4e-main/blob/main/CODE_OF_CONDUCT.md) applies here too.
