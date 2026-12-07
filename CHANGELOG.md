# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
This project adheres to [Semantic Versioning](https://semver.org/).

## [0.2.1]
- feat: rows containing a selected cell get a faint background, so the row stays traceable while scrolling horizontally through wide tables (hover still takes precedence)
- fix: search-hit rows are now highlighted in amber instead of the same blue as selection; the current match gets an amber edge
- fix: jumping to a search match on very large files (≈760k+ rows) scrolled to the wrong place and could make the grid jump back and forth
- chore: automated GitHub release (macOS + Windows builds) when the version is bumped on master
- fix: macOS app is now actually ad-hoc signed (electron-builder 25 silently skipped `identity: "-"`, so downloaded copies could be reported as "damaged" on Apple Silicon)
- chore: dependencies updated — Electron 34 → 45, DuckDB 1.5 → 2.0, AG Grid 33 → 36, electron-builder 25 → 26, electron-vite 5 → 6, Vite 6 → 8, TypeScript 5 → 7, React 19.3
- fix: long IDs and row numbers (1,000,000+) no longer get cut off: grid text is 13px, auto-sized columns account for digit width and header buttons, and the # column grows with the row count
- fix: integer columns are re-checked against the whole file in the background after opening. DuckDB types columns from the first ~20k rows; a later non-integer value (e.g. `…006.5` in an ID column) used to be silently rounded, possibly into another row's ID. Such columns now switch to text, shown exactly as written, with a "⚠ col shown as text" badge (click to see those rows)
- feat: background column stats: distinct count, nulls, min/max in the header tooltip and filter popover; min/max hints in range filters
- feat: "is one of / is not one of" filter with a checkbox list of every value and its count, for columns with up to 200 distinct values; `in` filter chips are now editable
- fix: column widths are corrected to the real longest value in the file once stats are ready (previously estimated from the first 5,000 rows)
- feat: integers too wide even for HUGEINT (>38 digits) are read as DuckDB's arbitrary-precision BIGNUM in CSV/TSV, so they still sort and filter as numbers (JSON keeps them as text)

## [0.2.0]
- feat: join with a second file (Join… button): left join on one or more key columns, filter the right-side file before joining, duplicate-key check for both sides (only the first right-side match per key is used)
- feat: copy column name button in column headers
- feat: reload after the file changes on disk keeps filters, sorts, hidden columns and search
- perf: files are loaded into memory in the background after opening; search (⌘F) is ~10–30× faster on large files, scrolling and filtered counts are much faster. The file is usable right away (read from disk) while it loads; the toolbar shows "loading into memory…" / "on disk"
- feat: File → Load Files Into Memory setting: Off, up to 1–32 GB (default 4 GB), or any size. Files that wouldn't fit in available RAM stay on disk regardless
- fix: sorted rows with equal values now keep a stable order, so search hits always land on the right row
- fix: integers wider than 64 bits (e.g. `170239250000800232006`) were rounded in CSV/TSV/JSON; they're now read exactly (as HUGEINT, or as text if wider than 38 digits)

## [0.1.3]
- feat: support opening broken csv/tsv files
- fix: improve cells tooltips
- fix: multiline csv files couldn't be opened

## [0.1.2]
- feat: reload button when opened file changed
- feat: auto resize columns to fit content on start (based on sample and extremes)
- feat: regex filters
- feat: show "no matches" when filters yield no results
- fix: render delay on large files when search jumps some distance
- fix: last column resize handler collapsed with window edge

## [0.1.1]

- light theme
- finder integration: open with → mzTad.app
- recent files list in File menu and welcome screen
- fixed search not being focused on cmd+f

## [0.1.0]

### Added
- Initial release.
- Open **Parquet, CSV, TSV, JSON** (including newline-delimited) directly via DuckDB — no import step.
- File open via **drag-and-drop, File → Open (⌘O / Ctrl+O), Finder double-click, and CLI argument** (`mzTad path.parquet`); opens the empty focused window in-place when available, otherwise a new window.
- Virtualized grid (AG Grid Community) with **infinite row model**: server-side sort, filter, pagination; scales to multi-GB files.
- **Per-column filter popover**: `=`, `≠`, `contains` / `doesn't contain`, `starts with`, `ends with`, `>`, `≥`, `<`, `≤`, `between`, `is null`, `is not null`. Case-sensitive toggle for LIKE-family ops.
- **Filter chips** above the grid — removable individually or all at once.
- **Sort** via column-header click, driven entirely by my own state → DuckDB `ORDER BY`. Shift-click for multi-sort.
- **⌘F / Ctrl+F find** across all columns — highlights matches with `<mark>`, jumps between them with `↵` and `⇧↵`; up to 50k matches reported with row-by-row navigation.
- **Detail panel** (bottom, resizable) opens on double-click; shows formatted JSON for struct/list values, copy button.
- **Cell-range selection**: click, shift-click for range, ⌘/Ctrl-click toggles individual cells, click-drag expands rectangle.
- **Row ID column** (#) pinned-left; click = select row, shift-click = row range, ⌘/Ctrl-click = toggle row.
- **Clipboard**: ⌘C / Ctrl+C copies selection as TSV (single cell = plain value, multi-cell = tabs/newlines); ⌘⌥C / Ctrl+Alt+C adds a header row.
- **SQL editor** — prefilled with the current effective query; runs arbitrary SQL against the loaded file as a new view. "Reset to file" reverts.
- **Columns menu** with per-column show/hide, name filter, and an expandable tree of nested struct fields with compact type labels (e.g. `STRUCT(5)` instead of the full signature).
- **Light / dark / auto theme** toggle in the toolbar. `auto` reacts to system `prefers-color-scheme` changes live; persisted to localStorage; applied before first paint to avoid flash.
- **Platform-aware hotkey labels** throughout the UI (⌘ on macOS, Ctrl/Alt on Windows/Linux).
- **Loading overlay** with spinner during file open and SQL execution.
- **Per-window table lifecycle** — DuckDB views are dropped on window close and on file/SQL replacement, keeping in-memory state bounded across long sessions.
- **About dialog** linking out to [zona.media](https://zona.media); also configured as the native About panel info.
- **Localized README** in English and Russian with install, build, and usage sections.

### Build & distribution
- **macOS**: `.dmg` + `.zip` (arm64) via electron-builder. Ad-hoc signed (`identity: "-"`) so Gatekeeper reports "unidentified developer" rather than "damaged" on first launch.
- **Windows**: NSIS installer + portable `.zip` (x64). `scripts/install-duckdb-binding.mjs` fetches the Windows DuckDB binary via `npm pack` to work around npm's OS/CPU filtering when cross-building from macOS.
- `asarUnpack` carves out `@duckdb/**` so the native `.node` binary can be `dlopen`'d at runtime.
- Custom icon (`public/icon.png`) used for both macOS and Windows bundles.

### Known issues
- macOS bundle is unsigned for Apple's purposes — users see "unidentified developer" on first run and need right-click → Open, or `xattr -cr /Applications/mzTad.app`. Transparent distribution requires an Apple Developer ID and notarization.
- JSON files with mixed-type columns rely on `ignore_errors=true` in `read_json_auto`; pathological records are silently skipped.
