/**
 * Tree-sitter parser and query engine.
 *
 * Loads language grammars, runs Zed-derived outline queries,
 * and extracts symbols, imports, and references from query matches.
 */

import Parser from "tree-sitter";
import * as fs from "node:fs";
import * as path from "node:path";

// Grammar imports. Loaded eagerly because dynamic import() of native
// modules is unreliable in jiti. tree-sitter-typescript exports
// { typescript, tsx }; other grammars export the language directly.
import TSGrammar from "tree-sitter-typescript";
import JSGrammar from "tree-sitter-javascript";
import PYGrammar from "tree-sitter-python";
import GOGrammar from "tree-sitter-go";
import RSGrammar from "tree-sitter-rust";
import CSGrammar from "tree-sitter-c-sharp";
import DartGrammar from "tree-sitter-dart";

const GRAMMARS: Record<string, Parser.Language> = {
	typescript: TSGrammar.typescript as unknown as Parser.Language,
	tsx: TSGrammar.tsx as unknown as Parser.Language,
	javascript: JSGrammar as unknown as Parser.Language,
	python: PYGrammar as unknown as Parser.Language,
	go: GOGrammar as unknown as Parser.Language,
	rust: RSGrammar as unknown as Parser.Language,
	csharp: CSGrammar as unknown as Parser.Language,
	dart: DartGrammar as unknown as Parser.Language,
};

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

// Compiled queries, cached after first use. Keyed by "language" or "language.imports".
const queryCache: Map<string, Parser.Query> = new Map();

// One Parser instance per language, reused across files. Allocating a
// parser per file (per query, previously) shows up as GC churn on large repos.
const parserCache: Map<string, Parser> = new Map();

function getParser(language: string): Parser | null {
	const lang = GRAMMARS[language];
	if (!lang) return null;

	let parser = parserCache.get(language);
	if (!parser) {
		parser = new Parser();
		parser.setLanguage(lang);
		parserCache.set(language, parser);
	}
	return parser;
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

/**
 * Load and compile a .scm query file.
 * Supports both outline queries (language.scm) and import queries (language.imports.scm).
 */
function loadQuery(language: string, queryType: string = ""): Parser.Query | null {
	const cacheKey = queryType ? `${language}.${queryType}` : language;
	const cached = queryCache.get(cacheKey);
	if (cached) return cached;

	const lang = GRAMMARS[language];
	if (!lang) return null;

	const filename = queryType ? `${language}.${queryType}.scm` : `${language}.scm`;
	const queryFile = path.join(resolveQueryDir(), filename);

	if (!fs.existsSync(queryFile)) return null;

	try {
		const source = fs.readFileSync(queryFile, "utf-8");
		const query = new Parser.Query(lang, source);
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
export function analyzeFile(content: string, language: string): FileAnalysis | null {
	const parser = getParser(language);
	const symbolQuery = loadQuery(language);
	if (!parser || !symbolQuery) return null;

	let tree: Parser.Tree;
	try {
		tree = parser.parse(content);
	} catch {
		return null;
	}

	const symbols = assignDepths(matchesToSymbols(symbolQuery.matches(tree.rootNode)));

	// Imports are deduped; refs keep duplicates because the formatter
	// weights cross-file edges by reference count.
	const imports = runQuery(tree, language, "imports", "path", (c) => {
		// Strip surrounding quotes (Go's interpreted_string_literal includes them)
		return c.node.text.replace(/^["']|["']$/g, "");
	});
	const refs = runQuery(tree, language, "refs", "name.reference", (c) => c.node.text);

	return { symbols, imports: [...new Set(imports)], refs };
}

/**
 * Run a cached query against an already-parsed tree and collect
 * transformed values of the named capture from each match.
 */
function runQuery(
	tree: Parser.Tree,
	language: string,
	queryType: string,
	captureName: string,
	transform: (capture: Parser.QueryCapture) => string,
): string[] {
	const query = loadQuery(language, queryType);
	if (!query) return [];

	const values: string[] = [];
	for (const match of query.matches(tree.rootNode)) {
		const capture = match.captures.find((c) => c.name === captureName);
		if (!capture) continue;
		const value = transform(capture);
		if (value) values.push(value);
	}
	return values;
}

/**
 * Parse a source file and extract symbols using the outline query.
 *
 * Returns null if the language is unsupported or parsing fails.
 * Never throws; malformed files are silently skipped.
 */
export function extractSymbols(content: string, language: string): FileSymbols | null {
	const parser = getParser(language);
	const query = loadQuery(language);
	if (!parser || !query) return null;

	let tree: Parser.Tree;
	try {
		tree = parser.parse(content);
	} catch {
		return null;
	}

	const symbols = assignDepths(matchesToSymbols(query.matches(tree.rootNode)));
	return { language, symbols };
}

/**
 * Extract flat symbol data from query matches.
 *
 * Each match has captures named @name, @context, @item, @annotation.
 * We pull the symbol name, context keywords, and source range from these.
 */
function matchesToSymbols(matches: Parser.QueryMatch[]): Symbol[] {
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
	return Object.keys(GRAMMARS);
}

/**
 * Check if a language has a grammar and query available.
 */
export function isLanguageAvailable(language: string): boolean {
	return loadQuery(language) !== null;
}