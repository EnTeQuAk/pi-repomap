# pi-repomap

Tree-sitter powered repository map for [pi coding agent](https://github.com/badlogic/pi-mono).

Gives the LLM a structural overview of your codebase on every prompt: classes with inheritance, functions, interfaces, types, and their locations.

## What it does

On each prompt, pi-repomap parses your git-tracked source files with tree-sitter, extracts a symbol outline using [Zed](https://zed.dev/)-derived queries, ranks files by cross-file reference importance (PageRank), and injects a compact, tiered map into the LLM context:

```
# Repository Map (191 files, 3847 symbols)

lib/core/database/tables.dart
 class Groups(Table) L7-166
 class CardsData(DataClass, Insertable) L854-1276
 class NfcTags(Table) L1576-1693

lib/features/player/player_backend.dart
 class PlayerBackend L11-39
  get stateStream
  nextTrack
  prevTrack

lib/core/auth/pin_service.dart
 class PinService(ChangeNotifier)
  verifyPin
  setPin

tools/src/lauschi_catalog/providers/base.py
 class CatalogProvider(ABC)

lib/features/tiles/widgets/tile_card.dart (12 symbols)
lib/core/theme/app_theme.dart (61 symbols)

186 more files (799 symbols) not shown.
```

Three tiers of detail to maximize visibility within a token budget:
- **Full outlines** for the most important files (classes, methods, nesting)
- **Exports only** for mid-tier files
- **File listing** with symbol counts for the rest

The map is cached and incrementally updated. Only files whose content changed get re-parsed, verified by SHA-256 content hash.

## Install

```bash
pi install https://github.com/EnTeQuAk/pi-repomap
```

For development:

```bash
git clone https://github.com/EnTeQuAk/pi-repomap.git
cd pi-repomap
npm install
ln -sfn "$(pwd)" ~/.pi/agent/extensions/pi-repomap
```

**Development scripts:**
```bash
npm run check       # Type check + lint
npm run type-check  # TypeScript type checking only
npm run lint        # ESLint only 
npm run lint:fix    # Auto-fix ESLint issues
npm run smoke       # Pipeline smoke test (git/tree-sitter cache/config)
```

> **Note**: Grammars load as WASM modules from [tree-sitter-wasms](https://github.com/Gregoor/tree-sitter-wasms) via web-tree-sitter, so there is no C++ toolchain requirement and the extension works under both Node- and Bun-based pi installs.

## Usage

The extension works automatically. By default, it uses the `auto` refresh strategy for smart context injection.

### Commands

- `/repomap` - Show status (file count, symbol count, age, refresh strategy)
- `/repomap --config` - Show configuration options and current settings
- `/repomap --force` - Force rebuild and inject into current context

### Configuration

Control when the repo map is injected to balance context efficiency with freshness.
Create a `repomap.json` in the global agent directory (`~/.pi/agent/repomap.json`) or
in the project config directory (`.pi/repomap.json`). Project settings override global ones:

```json
{
  "refreshStrategy": "auto",
  "tokenBudget": 4096
}
```

**Refresh Strategies:**

- `auto` (default) - Smart refresh: inject when files change OR every 5 minutes
- `always` - Every prompt (heavy context usage, like the original behavior) 
- `files` - Only when git HEAD or file count changes
- `manual` - Only via `/repomap --force` command
- `never` - Disable repo map injection completely

**Token Budget:**
- Explicit number (e.g., `4096`) - Fixed token limit, clamped to 512..65536
- Omitted (default) - Auto-scale to ~3% of model context window

**CLI flag:** `pi --no-repomap` disables injection for a single run.

**Token efficiency:** repeated injections never accumulate; before every LLM call
all but the newest repo map message are pruned from the prompt.

### LLM Tool

The LLM can call the `repomap` tool directly:

- `repomap status` - Check if the map is fresh
- `repomap rebuild` - Force regenerate after major changes
- `repomap outline <file>` - Get a detailed outline of a specific file

## Supported languages

Ships with grammars and outline queries for TypeScript, JavaScript, Python, Go, Rust, C#, and Dart/Flutter.

Tree-sitter itself supports [hundreds of languages](https://tree-sitter.github.io/tree-sitter/#parsers), and [tree-sitter-wasms](https://github.com/Gregoor/tree-sitter-wasms) ships prebuilt WASM grammars for most of them. Adding more is a matter of adding an entry to `GRAMMAR_FILES` in `src/parser.ts` and dropping query files in `src/queries/`. The query format follows [Zed's conventions](https://github.com/zed-industries/zed/tree/main/crates/grammars/src) using `@name`, `@context`, `@item`, and `@inherit` captures.

## How it works

1. **Scan**: Walk git-tracked files (`git ls-files`), filter by language, skip generated files (`.g.dart`, `.freezed.dart`, etc.) and vendored directories
2. **Staleness**: Compare mtimes against the last build; unchanged files cost nothing
3. **Parse**: Changed files are parsed once via web-tree-sitter (WASM grammars); files whose content hash still matches are reused without re-parsing
4. **Query**: Zed-derived `.scm` queries extract symbol definitions, imports, and identifier references from the same tree
5. **Rank**: PageRank on the reference graph surfaces the most important files first
6. **Cache**: Results stored in `.pi/cache/repomap.json` with per-file mtime and content hash
7. **Format**: Symbols are formatted into three tiers within a token budget and injected via `before_agent_start`

Token budget scales with model context window (~3%, kept between 2048 and 16384 tokens). Branch switches are cheap: git resets mtimes on checkout, but the content hash check reuses cached symbols for unchanged files. Only cached files written by the current process are trusted, so the first build after starting pi parses the repository once.

## Credits

Outline queries derived from [Zed](https://github.com/zed-industries/zed) and [zed-extensions](https://github.com/zed-extensions) (MIT/Apache-2.0 licensed). Repository map ranking and refresh strategies inspired by [aider](https://aider.chat/)'s intelligent repository context management.

## License

MIT
