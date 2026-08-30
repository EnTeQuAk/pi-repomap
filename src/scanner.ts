/**
 * Repository scanner.
 *
 * Two-phase scanning:
 * 1. listCandidateFiles(): git-tracked file listing + stat, no parsing.
 *    Cheap enough to run on every prompt for staleness detection.
 * 2. parseFiles(): reads and hashes each file, reuses cached entries whose
 *    content hash is unchanged, and runs tree-sitter extraction on the rest.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { analyzeFile, type Symbol } from "./parser.ts";
import { detectLanguage } from "./languages.ts";
import type { CachedFile } from "./cache.ts";

const MAX_FILES = 2000;
// Skip files larger than 512KB; they're likely generated or vendored.
const MAX_FILE_SIZE = 512 * 1024;

/** Directory names (any depth) we never scan. Matched case-insensitively. */
const SKIP_DIRS = new Set([
	".cache",
	".dart_tool",
	".git",
	".idea",
	".next",
	".nuxt",
	".pi",
	".turbo",
	".venv",
	"__pycache__",
	"bin",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"obj",
	"out",
	"target",
	"vendor",
	"venv",
	"vscode",
]);

/** File suffixes that mark generated code. */
const GENERATED_SUFFIXES = [
	".g.dart",
	".freezed.dart",
	".gr.dart",
	".generated.ts",
	".gen.go",
];

export interface FileMeta {
	/** Relative path from repo root */
	path: string;
	/** File modification time (ms since epoch) */
	mtime: number;
	/** File size in bytes */
	size: number;
}

export interface ScannedFile {
	/** Relative path from repo root */
	path: string;
	/** File modification time (ms since epoch) */
	mtime: number;
	/** Detected language name */
	language: string;
	/** SHA-256 of the file content at scan time */
	hash: string;
	/** Extracted symbols */
	symbols: Symbol[];
	/** Import paths found in this file */
	imports: string[];
	/** Identifier names referenced in this file (for cross-file ranking) */
	refs: string[];
}

/**
 * List candidate files with metadata but without parsing.
 *
 * Walks git-tracked files, filters for supported languages, skips generated
 * files and vendored directories, and stats each file.
 */
export function listCandidateFiles(cwd: string): FileMeta[] {
	const allFiles = listGitFiles(cwd);

	// Resolve once; per-file realpathSync calls below are the expensive part.
	let realCwd: string;
	try {
		realCwd = fs.realpathSync(cwd);
	} catch {
		return [];
	}

	const candidates: FileMeta[] = [];
	for (const relPath of allFiles) {
		const parts = relPath.split("/");
		if (parts.some((p) => SKIP_DIRS.has(p.toLowerCase()))) continue;
		if (relPath.startsWith(".")) continue;
		if (GENERATED_SUFFIXES.some((s) => relPath.endsWith(s))) continue;
		if (!detectLanguage(relPath)) continue;

		let fullPath: string;
		try {
			fullPath = fs.realpathSync(path.resolve(cwd, relPath));
		} catch {
			continue;
		}
		if (!fullPath.startsWith(realCwd + "/")) continue;

		let stat: fs.Stats;
		try {
			stat = fs.statSync(fullPath);
		} catch {
			continue;
		}

		if (stat.isFile() && stat.size > 0 && stat.size <= MAX_FILE_SIZE) {
			candidates.push({ path: relPath, mtime: stat.mtimeMs, size: stat.size });
			if (candidates.length >= MAX_FILES) break;
		}
	}

	return candidates;
}

/**
 * Read and extract symbols from the given files.
 *
 * Each file is read once, hashed, and parsed with a single tree-sitter pass.
 * When an existing cache entry has the same content hash, it is reused and
 * only the mtime is refreshed (branch switches and touches stay cheap).
 *
 * Files that fail to read or parse are skipped; their previous cache entry,
 * if any, is left untouched by the caller.
 */
export async function parseFiles(
	cwd: string,
	metas: FileMeta[],
	existing: Readonly<Record<string, CachedFile>> | undefined,
): Promise<ScannedFile[]> {
	const files: ScannedFile[] = [];

	for (const meta of metas) {
		let content: string;
		try {
			content = fs.readFileSync(path.resolve(cwd, meta.path), "utf-8");
		} catch {
			continue;
		}

		const hash = sha256(content);
		const language = detectLanguage(meta.path);
		if (!language) continue;

		const cached = existing?.[meta.path];
		if (cached?.hash === hash) {
			files.push({
				path: meta.path,
				mtime: meta.mtime,
				language: cached.language,
				hash,
				symbols: cached.symbols,
				imports: cached.imports,
				refs: cached.refs,
			});
			continue;
		}

		const analysis = await analyzeFile(content, language);
		if (!analysis) continue;

		files.push({
			path: meta.path,
			mtime: meta.mtime,
			language,
			hash,
			symbols: analysis.symbols,
			imports: analysis.imports,
			refs: analysis.refs,
		});
	}

	return files;
}

function sha256(content: string): string {
	return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

/**
 * List git-tracked files in the repository.
 *
 * Uses `git ls-files --cached` which respects .gitignore and only
 * returns committed/staged files (no untracked temp files).
 */
function listGitFiles(cwd: string): string[] {
	try {
		const output = execFileSync("git", ["ls-files", "--cached"], {
			cwd,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
			maxBuffer: 10 * 1024 * 1024,
		});
		return output.split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

/**
 * Get the current git HEAD commit hash.
 */
export function getGitHead(cwd: string): string | null {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], {
			cwd,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}