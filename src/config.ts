/**
 * Configuration loading.
 *
 * Reads repomap.json from the global agent directory (~/.pi/agent/repomap.json)
 * and project config (<cwd>/.pi/repomap.json); project values override global
 * ones. Missing or invalid files fall back to defaults.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export interface RepoMapConfig {
	refreshStrategy: "auto" | "always" | "files" | "manual" | "never";
	/** Max tokens for the injected map. Auto-scales when unset. */
	tokenBudget?: number;
}

export const DEFAULT_CONFIG: RepoMapConfig = {
	refreshStrategy: "auto",
};

const REFRESH_STRATEGIES = new Set(["auto", "always", "files", "manual", "never"]);
const MIN_TOKEN_BUDGET = 512;
const MAX_TOKEN_BUDGET = 65536;

export function loadConfig(cwd: string): RepoMapConfig {
	const global = readConfigFile(path.join(getAgentDir(), "repomap.json"));
	const project = readConfigFile(path.join(cwd, CONFIG_DIR_NAME, "repomap.json"));

	const config: RepoMapConfig = { ...DEFAULT_CONFIG, ...global, ...project };

	if (!REFRESH_STRATEGIES.has(config.refreshStrategy)) {
		config.refreshStrategy = DEFAULT_CONFIG.refreshStrategy;
	}
	if (config.tokenBudget !== undefined) {
		const budget = Math.floor(config.tokenBudget);
		config.tokenBudget = Number.isFinite(budget) && budget > 0
			? Math.min(MAX_TOKEN_BUDGET, Math.max(MIN_TOKEN_BUDGET, budget))
			: undefined;
	}

	return config;
}

function readConfigFile(filePath: string): Partial<RepoMapConfig> {
	if (!fs.existsSync(filePath)) return {};
	try {
		const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
		if (raw === null || typeof raw !== "object") {
			console.error(`[repomap] Ignoring invalid config: ${filePath}`);
			return {};
		}
		return raw as Partial<RepoMapConfig>;
	} catch (err) {
		console.error(`[repomap] Failed to read config ${filePath}: ${String(err)}`);
		return {};
	}
}