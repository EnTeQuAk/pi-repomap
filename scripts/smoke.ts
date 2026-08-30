// Smoke test for the repomap pipeline. Not shipped: run with
// node --experimental-strip-types tmp/smoke.ts
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const proj = "/tmp/repomap-smoke";
execFileSync("rm", ["-rf", proj]);
fs.mkdirSync(path.join(proj, "src"), { recursive: true });
fs.mkdirSync(path.join(proj, "docs/build"), { recursive: true });

fs.writeFileSync(
	path.join(proj, "src/main.ts"),
	`import { helper } from "./helper.ts";
export class App {
	run() { return helper(); }
}
`,
);
fs.writeFileSync(
	path.join(proj, "src/helper.ts"),
	`export function helper() {}
`,
);
// Should be skipped: in an excluded dir
fs.writeFileSync(path.join(proj, "docs/build/junk.ts"), `export class Junk {}\n`);
// Should be skipped: generated suffix
fs.writeFileSync(path.join(proj, "src/theme.g.dart"), `class Theme {}\n`);

execFileSync("git", ["init"], { cwd: proj });
fs.mkdirSync(path.join(proj, ".pi"), { recursive: true });
fs.writeFileSync(path.join(proj, ".gitignore"), "docs/build\n");
fs.writeFileSync(path.join(proj, ".pi/repomap.json"), JSON.stringify({ tokenBudget: 2048 }), { recursive: true });
execFileSync("git", ["add", "-A"], { cwd: proj });
execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"], { cwd: proj });

const { initWasm } = await import("../src/parser.ts");
if (!(await initWasm())) throw new Error("wasm init failed");

const { listCandidateFiles, parseFiles, getGitHead } = await import("../src/scanner.ts");
const cache = await import("../src/cache.ts");
const { formatForLLM } = await import("../src/formatter.ts");
const { loadConfig } = await import("../src/config.ts");

// -- candidate listing: skips excluded dirs, generated files; only supported languages
const candidates = listCandidateFiles(proj);
assert.deepEqual(
	candidates.map((c) => c.path).sort(),
	["src/helper.ts", "src/main.ts"],
	"candidates should exclude docs/build, .g.dart, and non-source files",
);
assert.ok(candidates.every((c) => c.size > 0));

// -- parsing: single parse per file, three queries
const parsed = await parseFiles(proj, candidates, undefined);
assert.equal(parsed.length, 2);
const main = parsed.find((f) => f.path === "src/main.ts")!;
assert.equal(main.language, "typescript");
assert.equal(main.symbols.at(0)?.name, "App");
assert.deepEqual(main.symbols.at(0)?.inherits, []);
assert.deepEqual(main.imports, ["./helper.ts"]);
assert.ok(main.refs.length > 0, "should collect identifier refs");
assert.match(main.hash, /^[0-9a-f]{64}$/);

const helper = parsed.find((f) => f.path === "src/helper.ts")!;
assert.ok(helper.symbols.some((s) => s.name === "helper" && s.depth === 0));

// -- hash reuse: second pass reuses entries unchanged in content
const reused = await parseFiles(proj, candidates, existingFrom(parsed));
const reusedMain = reused.find((f) => f.path === "src/main.ts")!;
assert.equal(reusedMain.hash, main.hash);
assert.strictEqual(reusedMain.symbols, main.symbols, "hash match must reuse cached symbol arrays without parsing");

// changed content must re-parse and produce a different hash
fs.writeFileSync(path.join(proj, "src/main.ts"), `export class AppV2 { run() {} }\n`);
const afterEdit = await parseFiles(proj, listCandidateFiles(proj), existingFrom(parsed));
const afterMain = afterEdit.find((f) => f.path === "src/main.ts")!;
assert.notEqual(afterMain.hash, main.hash);
assert.equal(afterMain.symbols.at(0)?.name, "AppV2");

// -- cache roundtrip
const map = {
	version: cache.CACHE_VERSION,
	generated: new Date().toISOString(),
	gitHead: getGitHead(proj),
	files: Object.fromEntries(afterEdit.map((f) => [f.path, {
		mtime: f.mtime, language: f.language, hash: f.hash,
		symbols: f.symbols, imports: f.imports, refs: f.refs,
	}])),
};
cache.save(proj, map);
assert.ok(cache.exists(proj));

// cross-process trust: a fresh module instance has a different session
// token and must reject the cache written by this one
{
	const freshCache = await import(`../src/cache.ts?fresh=${Date.now()}`);
	assert.equal(freshCache.load(proj), null, "cache from another process must be rejected");
}

// -- config: project file wins, invalid refreshStrategy falls back
const cfg = loadConfig(proj);
assert.equal(cfg.tokenBudget, 2048);
assert.equal(cfg.refreshStrategy, "auto");
fs.writeFileSync(path.join(proj, ".pi/repomap.json"), JSON.stringify({ refreshStrategy: "bogus", tokenBudget: 1 }));
const cfg2 = loadConfig(proj);
assert.equal(cfg2.refreshStrategy, "auto", "invalid strategy must fall back to default");
assert.equal(cfg2.tokenBudget, 512, "token budget must be clamped to minimum");

// -- formatter end-to-end
fs.writeFileSync(path.join(proj, ".pi/repomap.json"), "{}");
const formatted = formatForLLM(
	{ ...map, files: { ...map.files, "src/main.ts": { ...map.files["src/main.ts"], symbols: afterMain.symbols } } },
	{ tokenBudget: 1024 },
);
assert.match(formatted, /# Repository Map/);
assert.match(formatted, /src\/main\.ts/);
assert.match(formatted, /class AppV2/);
console.log(formatted.slice(0, 400));
console.log("\nSMOKE OK");

function existingFrom(parsed: { path: string; mtime: number; language: string; hash: string; symbols: unknown[]; imports: string[]; refs: string[] }[]) {
	return Object.fromEntries(parsed.map((f) => [f.path, {
		mtime: f.mtime, language: f.language, hash: f.hash,
		symbols: f.symbols, imports: f.imports, refs: f.refs,
	}]));
}