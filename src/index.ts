/**
 * pi-repomap: Tree-sitter powered repository map for pi coding agent.
 *
 * Generates a cached symbol map of the current repository using
 * tree-sitter with Zed's outline queries, and injects it as LLM
 * context on every prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

import * as cache from "./cache.ts";
import { loadConfig, type RepoMapConfig } from "./config.ts";
import { getGitHead, listCandidateFiles, parseFiles, type ScannedFile } from "./scanner.ts";
import { detectLanguage } from "./languages.ts";
import { extractSymbols, initWasm } from "./parser.ts";
import { formatForLLM, formatFileOutline } from "./formatter.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// In-memory map cache keyed by cwd. Entries are revalidated against file
// mtimes on every buildMap call, so this only avoids re-reading and
// re-parsing the disk cache between prompts.
const memoMaps = new Map<string, cache.RepoMap>();

/** Memoized map, falling back to the on-disk cache on first access. */
function getExistingMap(cwd: string): cache.RepoMap | null {
	const memo = memoMaps.get(cwd);
	if (memo) return memo;
	return cache.load(cwd);
}

/**
 * Build or incrementally update the repo map for a project.
 *
 * Per prompt this costs a git listing plus stat calls; parsing is limited
 * to files whose content hash changed. The content hash also makes branch
 * switches cheap: git resets mtimes on checkout, but hash-identical files
 * reuse their cached symbols.
 */
async function buildMap(cwd: string, force: boolean = false): Promise<cache.RepoMap> {
	if (!(await initWasm())) throw new Error("web-tree-sitter failed to initialize");

	const gitHead = getGitHead(cwd);
	const candidates = listCandidateFiles(cwd);
	const currentPaths = new Set(candidates.map((c) => c.path));

	const map = force ? null : getExistingMap(cwd);

	if (!map) {
		const fresh: cache.RepoMap = {
			version: cache.CACHE_VERSION,
			generated: new Date().toISOString(),
			gitHead,
			files: {},
		};
		const parsed = await parseFiles(cwd, candidates, undefined);
		for (const f of parsed) fresh.files[f.path] = toCachedFile(f);
		memoMaps.set(cwd, fresh);
		cache.save(cwd, fresh);
		return fresh;
	}

	let changed = applyDeletions(map, currentPaths);

	const stale = candidates.filter((c) => {
		// mtime equality (not just "newer") catches mtimes reset by checkouts
		return map.files[c.path]?.mtime !== c.mtime;
	});
	if (stale.length > 0) {
		// Parse only stale files, reusing cached entries whose hash matches.
		const parsed = await parseFiles(cwd, stale, map.files);
		for (const f of parsed) map.files[f.path] = toCachedFile(f);
		changed = true;
	}

	if (!changed && map.gitHead === gitHead) return map;

	map.gitHead = gitHead;
	map.generated = new Date().toISOString();
	memoMaps.set(cwd, map);
	cache.save(cwd, map);
	return map;
}

function toCachedFile(f: ScannedFile): cache.CachedFile {
	return {
		mtime: f.mtime,
		language: f.language,
		hash: f.hash,
		symbols: f.symbols,
		imports: f.imports,
		refs: f.refs,
	};
}

/**
 * Remove cache entries for files that no longer exist.
 * Returns true if anything was removed.
 */
function applyDeletions(map: cache.RepoMap, currentPaths: Set<string>): boolean {
	let changed = false;
	for (const filePath of Object.keys(map.files)) {
		if (!currentPaths.has(filePath)) {
			delete map.files[filePath];
			changed = true;
		}
	}
	return changed;
}

/**
 * Get a short status summary of the repo map.
 */
function getStatus(cwd: string): string {
	const map = getExistingMap(cwd);
	if (!map) return "No repo map. Run /repomap to generate.";

	const fileCount = countFiles(map);
	const symbolCount = countSymbols(map);
	const age = timeSince(new Date(map.generated));

	return `Repo map: ${fileCount} files, ${symbolCount} symbols (generated ${age} ago)`;
}

function countSymbols(map: cache.RepoMap): number {
	let total = 0;
	for (const file of Object.values(map.files)) {
		total += file.symbols.length;
	}
	return total;
}

function countFiles(map: cache.RepoMap): number {
	return Object.keys(map.files).length;
}

function timeSince(date: Date): string {
	const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}

// State tracking the last context injection, for refresh strategies.
let lastInjection: { gitHead: string | null; fileCount: number; timestamp: number } | null = null;

function isRepomapCustomMessage(message: unknown): boolean {
	return (
		typeof message === "object" &&
		message !== null &&
		(message as { role?: unknown }).role === "custom" &&
		(message as { customType?: unknown }).customType === "repomap"
	);
}

export default function (pi: ExtensionAPI) {
	// CLI override: pi --no-repomap disables injection for one run.
	pi.registerFlag("no-repomap", {
		description: "Disable repo map injection for this run",
		type: "boolean",
		default: false,
	});

	function shouldInjectRepoMap(config: RepoMapConfig, map: cache.RepoMap): boolean {
		const strategy = config.refreshStrategy;

		if (strategy === "never" || strategy === "manual") return false;
		if (strategy === "always") return true;

		// buildMap just refreshed this against the repository, no need to
		// spawn git again
		const gitHead = map.gitHead;
		const fileCount = countFiles(map);

		// First injection or strategy is "files"/"auto"
		if (!lastInjection) return true;

		if (strategy === "files") {
			// Only inject when git head or file count changes
			return lastInjection.gitHead !== gitHead || lastInjection.fileCount !== fileCount;
		}

		// strategy === "auto": inject if files changed OR it's been >5min
		// since last injection
		const timeSinceLastInjection = Date.now() - lastInjection.timestamp;
		const filesChanged = lastInjection.gitHead !== gitHead || lastInjection.fileCount !== fileCount;
		const timeLimitExceeded = timeSinceLastInjection > 5 * 60 * 1000; // 5 minutes

		return filesChanged || timeLimitExceeded;
	}

	// Keep only the newest repomap message in context. Repeated injections
	// (the auto strategy re-injects on file changes) would otherwise let
	// stale maps accumulate several thousand tokens per prompt.
	pi.on("context", (event) => {
		const messages = event.messages;

		let lastSeen = -1;
		for (let i = 0; i < messages.length; i++) {
			if (isRepomapCustomMessage(messages[i])) lastSeen = i;
		}
		if (lastSeen < 0) return;

		return {
			messages: messages.filter(
				(m, i) => i === lastSeen || !isRepomapCustomMessage(m),
			),
		};
	});

	// Inject repo map as context based on refresh strategy
	pi.on("before_agent_start", async (_event, ctx) => {
		// Scanning $HOME is noise; skip it like PurpleMyst's pi-repo-map does.
		if (ctx.cwd === os.homedir()) return;
		if (pi.getFlag("no-repomap")) return;

		const config = loadConfig(ctx.cwd);

		let map: cache.RepoMap;
		try {
			map = await buildMap(ctx.cwd);
		} catch (err) {
			console.error(`[repomap] buildMap failed: ${String(err)}`);
			return;
		}

		// Always update the status bar after building, even if we skip injection
		if (ctx.hasUI) {
			ctx.ui.setStatus("repomap", getStatus(ctx.cwd));
		}

		const fileCount = countFiles(map);
		if (fileCount === 0) return;

		if (!shouldInjectRepoMap(config, map)) return;

		const contextWindow = ctx.model?.contextWindow;
		const formatted = formatForLLM(map, { contextWindow, tokenBudget: config.tokenBudget });

		lastInjection = {
			gitHead: map.gitHead,
			fileCount,
			timestamp: Date.now(),
		};

		return {
			message: {
				customType: "repomap",
				content: formatted,
				display: false,
			},
		};
	});

	// /repomap command for manual control
	pi.registerCommand("repomap", {
		description: "Show repo map status, rebuild, or configure refresh strategy",
		handler: async (args, ctx) => {
			const force = args?.includes("--force") ?? false;
			const showConfig = args?.includes("--config") ?? false;
			const config = loadConfig(ctx.cwd);

			if (showConfig) {
				const lines = [
					"## Repo Map Configuration",
					"",
					`**Refresh Strategy:** ${config.refreshStrategy}`,
					"- `auto` - Smart refresh (files changed or 5min timeout)",
					"- `always` - Every prompt (heavy context usage)",
					"- `files` - Only when files change",
					"- `manual` - Only via /repomap command",
					"- `never` - Disable completely",
					"",
					`**Token Budget:** ${config.tokenBudget ?? "auto (3% of context window)"}`,
					"",
					"To configure, create a repomap.json (project overrides global):",
					"```json",
					`// ${ctx.cwd}/.pi/repomap.json`,
					`{`,
					`  "refreshStrategy": "auto",`,
					`  "tokenBudget": 4096`,
					`}`,
					"```",
				];

				if (lastInjection) {
					const age = Math.floor((Date.now() - lastInjection.timestamp) / 1000);
					lines.push("", `**Last injection:** ${age}s ago (${lastInjection.fileCount} files)`);
				}

				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (force) {
				const start = Date.now();
				const map = await buildMap(ctx.cwd, true);
				const fileCount = countFiles(map);
				const symbolCount = countSymbols(map);
				const duration = Date.now() - start;

				// Store as a custom message so it joins the next turn's context
				// without faking a user prompt or triggering a turn.
				const contextWindow = ctx.model?.contextWindow;
				const formatted = formatForLLM(map, { contextWindow, tokenBudget: config.tokenBudget });

				lastInjection = {
					gitHead: map.gitHead,
					fileCount,
					timestamp: Date.now(),
				};

				pi.sendMessage({
					customType: "repomap",
					content: formatted,
					display: false,
				});

				ctx.ui.notify(
					`Rebuilt and injected repo map: ${fileCount} files, ${symbolCount} symbols (${duration}ms)`,
					"info",
				);
			} else {
				const status = getStatus(ctx.cwd);
				const strategy = config.refreshStrategy;

				ctx.ui.notify(
					`${status}\n\n**Refresh strategy:** ${strategy}${strategy === "never" ? " (disabled)" : ""}\n\nUse \`/repomap --config\` for configuration options or \`/repomap --force\` to rebuild.`,
					"info",
				);
			}
		},
	});

	// repomap tool for LLM use
	pi.registerTool({
		name: "repomap",
		label: "Repo Map",
		description:
			"Query or rebuild the repository symbol map. Actions: status (check map freshness), rebuild (force regenerate), outline (get symbol outline for a specific file)",
		promptSnippet: "Query the repository symbol map for codebase structure overview",
		promptGuidelines: [
			"The repo map in your context shows a structural overview of the codebase. Use `repomap outline <file>` to see full symbol details for any file, especially files listed in the summary tiers.",
			"Prefer `repomap outline` over `find` or `ls` when exploring code structure. The outline gives you symbols, nesting, and line numbers in one call.",
			"Repo map injection is controlled by refreshStrategy (auto/always/files/manual/never). Use 'auto' (default) for smart refresh balancing context efficiency with freshness.",
		],
		// Schema is small and strict; providers with JSON-schema constrained
		// sampling can enforce it directly.
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		parameters: Type.Object({
			action: StringEnum(["status", "rebuild", "outline"] as const),
			file: Type.Optional(
				Type.String({ description: "File path for outline action" }),
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			switch (params.action) {
				case "status": {
					return {
						content: [{ type: "text", text: getStatus(ctx.cwd) }],
						details: {},
					};
				}

				case "rebuild": {
					const start = Date.now();
					const map = await buildMap(ctx.cwd, true);
					const fileCount = countFiles(map);
					const symbolCount = countSymbols(map);
					const duration = Date.now() - start;
					return {
						content: [
							{
								type: "text",
								text: `Rebuilt repo map: ${fileCount} files, ${symbolCount} symbols (${duration}ms)`,
							},
						],
						details: { fileCount, symbolCount, duration },
					};
				}

				case "outline": {
					if (!params.file) {
						throw new Error("file parameter required for outline action");
					}

					// Normalize path (strip leading @, resolve relative)
					const filePath = params.file.replace(/^@/, "");

					const language = detectLanguage(filePath);
					if (!language) {
						throw new Error(`Unsupported file type: ${filePath}`);
					}

					let fullPath: string;
					try {
						fullPath = fs.realpathSync(path.resolve(ctx.cwd, filePath));
					} catch {
						throw new Error(`Cannot resolve path: ${filePath}`);
					}
					if (!fullPath.startsWith(fs.realpathSync(ctx.cwd) + "/")) {
						throw new Error(`Path escapes project directory: ${filePath}`);
					}
					let content: string;
					try {
						content = fs.readFileSync(fullPath, "utf-8");
					} catch {
						throw new Error(`Cannot read file: ${filePath}`);
					}

					const result = await extractSymbols(content, language);
					if (!result) {
						throw new Error(`Failed to parse: ${filePath}`);
					}

					const outline = formatFileOutline(filePath, {
						mtime: Date.now(),
						language,
						hash: "",
						symbols: result.symbols,
						imports: [],
						refs: [],
					});

					return {
						content: [{ type: "text", text: outline }],
						details: {},
					};
				}

				default:
					throw new Error(`Unknown action: ${String(params.action)}`);
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("repomap "));
			text += theme.fg("muted", args.action);
			if (args.file) text += " " + theme.fg("dim", String(args.file));
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			const msg = text?.type === "text" ? text.text : "";

			// Determine if this is an error result from the message content
			const isError = msg.toLowerCase().includes("error") || msg.toLowerCase().includes("cannot");

			if (isError) {
				return new Text(theme.fg("error", msg), 0, 0);
			}

			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", msg), 0, 0);
		},
	});

	// Build map on session start so the cache is warm before the first
	// prompt, and reset injection state so each session gets a fresh map.
	pi.on("session_start", async (_event, ctx) => {
		lastInjection = null;
		try {
			await buildMap(ctx.cwd);
		} catch {
			// Ignore build errors at startup; before_agent_start will retry
		}
		if (ctx.hasUI) {
			ctx.ui.setStatus("repomap", getStatus(ctx.cwd));
		}
	});
}