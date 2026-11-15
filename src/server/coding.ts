import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { PATHS } from "../../config.ts";
import { shellToolsEnabled } from "../core/settings-resolution.ts";
import { createCodingTools } from "../agent/tools/coding.ts";
import { effectiveSettings } from "./stores.ts";
import { touchTurn } from "./turn-liveness.ts";

/**
 * Code & shell composition (2026-11, owner): decides IF the tools exist
 * (agent.shell.enabled, default ON) and builds them for one chat:
 *  - working folder: data/labs/<chatId>/, created on first use;
 *  - PATH: the user's LOGIN-shell PATH merged in front of the server's. The
 *    packaged app starts with launchd's minimal PATH (/usr/bin:/bin:…), which
 *    misses Homebrew, nix profiles, ~/bin SDKs — kubectl and gcloud on the
 *    owner's Mac live in /etc/profiles/per-user/<user>/bin and
 *    ~/bin/google-cloud-sdk/bin;
 *  - heartbeat: a running command keeps the chat's turn marked alive.
 */

const PATH_START = "__LH_PATH_START__";
const PATH_END = "__LH_PATH_END__";
const LOGIN_SHELL_TIMEOUT_MS = 10_000;

let loginPathPromise: Promise<string | null> | null = null;

/** The login shell's PATH, read once per process ($SHELL -ilc). Markers
 *  cut it out of whatever the rc files print. null when the shell fails —
 *  commands then run with the server's own PATH. */
export function loginShellPath(): Promise<string | null> {
	loginPathPromise ??= new Promise((resolve) => {
		const shell = process.env.SHELL || "/bin/zsh";
		execFile(
			/* turbopackIgnore: true */ shell,
			["-ilc", `printf '%s%s%s' '${PATH_START}' "$PATH" '${PATH_END}'`],
			{ timeout: LOGIN_SHELL_TIMEOUT_MS, env: process.env },
			(err, stdout) => {
				const out = String(stdout ?? "");
				const start = out.lastIndexOf(PATH_START);
				const end = out.lastIndexOf(PATH_END);
				if (start < 0 || end < start) {
					if (err) console.warn(`[coding] login-shell PATH unavailable: ${err.message}`);
					resolve(null);
					return;
				}
				resolve(out.slice(start + PATH_START.length, end));
			},
		);
	});
	return loginPathPromise;
}

/** Login PATH entries first, then the server's own, without duplicates. */
export function mergePath(login: string | null, current: string | undefined): string {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const dir of [...(login ?? "").split(":"), ...(current ?? "").split(":")]) {
		if (!dir || seen.has(dir)) continue;
		seen.add(dir);
		out.push(dir);
	}
	return out.join(":");
}

/** One chat's working folder. Chat ids are generated (chat_…); anything
 *  else is reduced to safe characters so it can never leave PATHS.labs. */
export function labDir(chatId: string): string {
	// No dots: ".." would leave PATHS.labs. Generated ids never have them.
	return path.join(/* turbopackIgnore: true */ PATHS.labs, chatId.replace(/[^A-Za-z0-9_-]/g, "_") || "_");
}

/** Is the capability on right now? (read fresh: a settings change lands on
 *  the next turn / job). */
export function codingToolsEnabled(): boolean {
	return shellToolsEnabled(effectiveSettings());
}

/** bash / write / edit for one chat, or undefined when the setting is off. */
export function codingToolsFor(chatId: string): Record<string, AgentTool<any>> | undefined {
	if (!codingToolsEnabled()) return undefined;
	const cwd = labDir(chatId);
	return createCodingTools({
		cwd,
		prepare: async () => {
			await fs.mkdir(cwd, { recursive: true });
			return { PATH: mergePath(await loginShellPath(), process.env.PATH) };
		},
		keepAlive: () => touchTurn(chatId),
	});
}
