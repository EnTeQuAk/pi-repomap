/**
 * Web-tree-sitter (WASM) parser and query engine.
 *
 * Loads grammar WASM modules from tree-sitter-wasms and runs Zed-derived
 * outline queries. WASM keeps the extension loadable inside pi's Bun-built
 * binary, where native N-API addons cannot resolve their prebuilds.
 */

import type { Language, Node as TSNode, QueryMatch, Tree as TSTree } from "web-tree-sitter";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

export interface Symbol {
	name: string;
	context: string[]; // Keywords like "async", "export", "pub", "class"
	inherits: string[]; // Superclasses, interfaces, traits
	line: number; // 1-based start line
	endLine: number; // 1-based end line
	depth: number; // Nesting depth (0 = top-level)
}

export interface FileSymbols {
	language: string;
	symbols: Symbol[];
}

/** Full extraction from one file: symbols plus import and reference names. */
export interface FileAnalysis {
	symbols: Symbol[];
	imports: string[];
	refs: string[];
}

/**
 * Grammar WASM files from tree-sitter-wasms, keyed by language name.
 * tree-sitter-typescript exports { typescript, tsx }; the rest are 1:1.
 */
const GRAMMAR_FILES: Record<string, string> = {
	typescript: "tree-sitter-typescript.wasm",
	tsx: "tree-sitter-tsx.wasm",
	javascript: "tree-sitter-javascript.wasm",
	python: "tree-sitter-python.wasm",
	go: "tree-sitter-go.wasm",
	rust: "tree-sitter-rust.wasm",
	csharp: "tree-sitter-c_sharp.wasm",
	dart: "tree-sitter-dart.wasm",
};

type WebTreeSitter = typeof import("web-tree-sitter");
type Query = ReturnType<Language["query"]>;

let treeSitter: WebTreeSitter | null = null;
let initPromise: Promise<void> | null = null;
let wasmDir: string | null = null;

// Loaded grammars and compiled queries, cached after first use.
const languageCache: Map<string, Language> = new Map();
const queryCache: Map<string, Query> = new Map();

/**
 * Initialize the WASM parser runtime. Safe to call repeatedly; concurrent
 * callers share one initialization.
 */
export async function initWasm(): Promise<boolean> {
	if (treeSitter) return true;
	initPromise ??= initialize();
	try {
		await initPromise;
	} catch (err) {
		console.error(`[repomap] failed to initialize web-tree-sitter: ${String(err)}`);
		initPromise = null;
		return false;
	}
	return treeSitter !== null;
}

async function initialize(): Promise<void> {
	const mod = (await import("web-tree-sitter")) as unknown as WebTreeSitter;
	// createRequire works under jiti (pi's loader) and native Node ESM alike.
	const cjsRequire = createRequire(import.meta.url);

	// The default Parser.init() resolve works under Node and jiti/Bun; if it
	// cannot locate the core WASM, point it at the package file explicitly.
	try {
		await mod.Parser.init();
	} catch {
		await mod.Parser.init({
			locateFile: () => cjsRequire.resolve("web-tree-sitter/tree-sitter.wasm"),
		});
	}

	const pkgJson = cjsRequire.resolve("tree-sitter-wasms/package.json");
	const dir = path.join(path.dirname(pkgJson), "out");
	if (!fs.existsSync(dir)) throw new Error(`tree-sitter-wasms not found at ${dir}`);

	treeSitter = mod;
	wasmDir = dir;
}

/**
 * Resolve the queries/ directory relative to this source file.
 * Works with both jiti (pi's loader) and native Node.js ESM.
 */
function resolveQueryDir(): string {
	// jiti sets __dirname; native ESM uses import.meta.url
	if (typeof __dirname !== "undefined") {
		return path.join(__dirname, "queries");
	}
	return path.join(path.dirname(new URL(import.meta.url).pathname), "queries");
}

async function loadLanguage(language: string): Promise<Language | null> {
	const cached = languageCache.get(language);
	if (cached) return cached;

	const wasmFile = GRAMMAR_FILES[language];
	if (!treeSitter || !wasmDir || !wasmFile) return null;

	const wasmPath = path.join(wasmDir, wasmFile);
	if (!fs.existsSync(wasmPath)) return null;

	const lang = await treeSitter.Language.load(wasmPath);
	languageCache.set(language, lang);
	return lang;
}

/**
 * Load and compile a .scm query file.
 * Supports both outline queries (language.scm) and import queries (language.imports.scm).
 */
async function loadQuery(language: string, queryType: string = ""): Promise<Query | null> {
	const cacheKey = queryType ? `${language}.${queryType}` : language;
	const cached = queryCache.get(cacheKey);
	if (cached) return cached;

	const TreeSitter = treeSitter;
	const lang = await loadLanguage(language);
	if (!TreeSitter || !lang) return null;

	const filename = queryType ? `${language}.${queryType}.scm` : `${language}.scm`;
	const queryFile = path.join(resolveQueryDir(), filename);

	if (!fs.existsSync(queryFile)) return null;

	try {
		const source = fs.readFileSync(queryFile, "utf-8");
		const query = new TreeSitter.Query(lang, source);
		queryCache.set(cacheKey, query);
		return query;
	} catch (err) {
		console.error(`Failed to compile ${filename}: ${String(err)}`);
		return null;
	}
}

/**
 * Parse source once and run every available query against the same tree.
 *
 * Returns null if the language is unsupported or parsing fails.
 * Never throws; malformed files are silently skipped.
 */
export async function analyzeFile(content: string, language: string): Promise<FileAnalysis | null> {
	const TreeSitter = treeSitter;
	if (!TreeSitter) return null;

	const symbolQuery = await loadQuery(language);
	if (!symbolQuery) return null;

	const parser = new TreeSitter.Parser();
	const lang = await loadLanguage(language);
	if (!lang) {
		parser.delete();
		return null;
	}
	parser.setLanguage(lang);

	let tree: TSTree | null = null;
	try {
		tree = parser.parse(content);
		if (!tree) return null;
		const rootNode = tree.rootNode;

		const symbols = assignDepths(matchesToSymbols(symbolQuery.matches(rootNode)));

		// Imports are deduped; refs keep duplicates because the formatter
		// weights cross-file edges by reference count.
		const [importsQuery, refsQuery] = await Promise.all([
			loadQuery(language, "imports"),
			loadQuery(language, "refs"),
		]);
		const imports = collectCaptures(
			rootNode,
			importsQuery,
			"path",
			(node) =>
				// Strip surrounding quotes (Go's interpreted_string_literal includes them)
				node.text.replace(/^["']|["']$/g, ""),
		);
		const refs = collectCaptures(rootNode, refsQuery, "name.reference", (node) => node.text);

		return { symbols, imports: [...new Set(imports)], refs };
	} catch (err) {
		// web-tree-sitter can end up in an irrecoverable state after malformed
		// parses; failing closed here only leaves symbols missing for one file.
		console.error(`[repomap] parse failed for ${language}: ${String(err)}`);
		return null;
	} finally {
		tree?.delete();
		parser.delete();
	}
}

/**
 * Parse a source file and extract symbols using the outline query.
 *
 * Returns null if the language is unsupported or parsing fails.
 */
export async function extractSymbols(content: string, language: string): Promise<FileSymbols | null> {
	const TreeSitter = treeSitter;
	if (!TreeSitter) return null;

	const symbolQuery = await loadQuery(language);
	if (!symbolQuery) return null;

	const parser = new TreeSitter.Parser();
	const lang = await loadLanguage(language);
	if (!lang) {
		parser.delete();
		return null;
	}
	parser.setLanguage(lang);

	let tree: TSTree | null = null;
	try {
		tree = parser.parse(content);
		if (!tree) return null;
		return { language, symbols: assignDepths(matchesToSymbols(symbolQuery.matches(tree.rootNode))) };
	} catch (err) {
		console.error(`[repomap] parse failed for ${language}: ${String(err)}`);
		return null;
	} finally {
		tree?.delete();
		parser.delete();
	}
}

/**
 * Run a query against an already-parsed tree and collect transformed values
 * of the named capture from each match.
 */
function collectCaptures(
	rootNode: TSNode,
	query: Query | null,
	captureName: string,
	transform: (node: TSNode) => string,
): string[] {
	if (!query) return [];

	const values: string[] = [];
	for (const match of query.matches(rootNode)) {
		const capture = match.captures.find((c) => c.name === captureName);
		if (!capture) continue;
		const value = transform(capture.node);
		if (value) values.push(value);
	}
	return values;
}

/**
 * Extract flat symbol data from query matches.
 *
 * Each match has captures named @name, @context, @item, @annotation.
 * We pull the symbol name, context keywords, and source range from these.
 */
function matchesToSymbols(matches: QueryMatch[]): Symbol[] {
	// Multiple query patterns can match the same node (e.g., a class pattern
	// plus an inheritance pattern). We key by the @item node's start position
	// and merge captures across matches.
	const byKey = new Map<string, Symbol>();

	for (const match of matches) {
		const nameCapture = match.captures.find((c) => c.name === "name");
		const itemCapture = match.captures.find((c) => c.name === "item");

		if (!nameCapture) continue;

		const contextCaptures = match.captures.filter((c) => c.name === "context");
		const context = contextCaptures.map((c) => c.node.text).filter((t) => t !== "(" && t !== ")");

		const inheritCaptures = match.captures.filter((c) => c.name === "inherit");
		const inherits = inheritCaptures.map((c) => c.node.text);

		const startRow = itemCapture?.node.startPosition.row ?? nameCapture.node.startPosition.row;
		const endRow = itemCapture?.node.endPosition.row ?? nameCapture.node.endPosition.row;

		const key = `${nameCapture.node.text}:${startRow}`;
		const existing = byKey.get(key);

		if (existing) {
			for (const c of context) {
				if (!existing.context.includes(c)) existing.context.push(c);
			}
			for (const i of inherits) {
				if (!existing.inherits.includes(i)) existing.inherits.push(i);
			}
		} else {
			byKey.set(key, {
				name: nameCapture.node.text,
				context,
				inherits,
				line: startRow + 1,
				endLine: endRow + 1,
				depth: 0,
			});
		}
	}

	return [...byKey.values()];
}

/**
 * Assign nesting depths based on line ranges.
 *
 * A symbol is nested inside another if its line range falls within
 * the parent's range. We sort by start line and use a stack to track
 * the current nesting level.
 */
function assignDepths(symbols: Symbol[]): Symbol[] {
	if (symbols.length === 0) return symbols;

	// Sort by start line, then by range size descending (parents first).
	symbols.sort((a, b) => {
		if (a.line !== b.line) return a.line - b.line;
		return (b.endLine - b.line) - (a.endLine - a.line);
	});

	// Stack of parent end lines. When a symbol starts after the
	// stack top's end line, pop to find the right nesting level.
	const stack: number[] = [];

	for (const sym of symbols) {
		while (stack.length > 0 && sym.line > stack[stack.length - 1]) {
			stack.pop();
		}
		sym.depth = stack.length;
		stack.push(sym.endLine);
	}

	return symbols;
}

/**
 * List supported language names.
 */
export function supportedLanguages(): string[] {
	return Object.keys(GRAMMAR_FILES);
}