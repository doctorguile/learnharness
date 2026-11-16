/**
 * Host OS font enumeration behind GET /api/fonts (2026-11).
 *
 * Electron 44's window.queryLocalFonts() resolves to an empty list on macOS
 * even with the "local-fonts" permission granted, and localhost web browsers
 * omit or gate the API. Enumerating from the local Node server works in both
 * Electron and browser mode with zero native dependencies:
 *
 *  - macOS: AppKit NSFontManager via osascript -l JavaScript (~150–400 ms once)
 *  - Linux: fontconfig fc-list
 *  - Windows: System.Drawing.Text.InstalledFontCollection via PowerShell
 *
 * Cached per server process on globalThis; never throws (returns [] on error).
 */

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import {
	normalizeNsFamilyWeights,
	styleToCssWeight,
	type FontWeightOption,
	type InstalledFontFamily,
	type NsFontMember,
} from "../core/fonts.ts";

const execFileAsync = promisify(execFileCb);

export type ExecFontRunner = (file: string, args: readonly string[]) => Promise<string>;

const defaultRunner: ExecFontRunner = async (file, args) => {
	const { stdout } = await execFileAsync(file, [...args], {
		timeout: 8_000,
		maxBuffer: 8 * 1024 * 1024,
	});
	return stdout;
};

const MACOS_JXA_SCRIPT = [
	'ObjC.import("AppKit");',
	"const fm = $.NSFontManager.sharedFontManager;",
	"const families = ObjC.deepUnwrap(fm.availableFontFamilies) || [];",
	"const out = [];",
	"for (const family of families) {",
	'  if (typeof family !== "string" || !family || family.startsWith(".")) continue;',
	"  const raw = ObjC.deepUnwrap(fm.availableMembersOfFontFamily(family)) || [];",
	"  const members = raw",
	'    .filter(m => Array.isArray(m) && typeof m[1] === "string")',
	"    .map(m => ({ label: m[1], nsWeight: Number(m[2]) || 5, traits: Number(m[3]) || 0 }));",
	"  out.push({ family, members });",
	"}",
	"JSON.stringify(out);",
].join("\n");

/** Parse macOS JXA JSON output into sorted InstalledFontFamily entries. */
export function parseMacOsFontsJson(stdout: string): InstalledFontFamily[] {
	const parsed = JSON.parse(stdout.trim()) as unknown;
	if (!Array.isArray(parsed)) return [];
	const byFamily = new Map<string, FontWeightOption[]>();
	for (const row of parsed) {
		if (!row || typeof row !== "object") continue;
		const r = row as { family?: unknown; members?: unknown };
		if (typeof r.family !== "string") continue;
		const family = r.family.trim();
		if (!family || family.startsWith(".")) continue;
		const members = Array.isArray(r.members) ? (r.members as NsFontMember[]) : [];
		byFamily.set(family, normalizeNsFamilyWeights(members));
	}
	return [...byFamily.entries()]
		.map(([family, weights]) => ({ family, weights }))
		.sort((a, b) => a.family.localeCompare(b.family));
}

/** Parse Linux `fc-list --format=%{family[0]}\t%{style[0]}\n` lines. */
export function parseFcListOutput(stdout: string): InstalledFontFamily[] {
	const map = new Map<string, Map<number, string>>();
	for (const line of stdout.split(/\r?\n/)) {
		const [rawFam, rawStyle = "Regular"] = line.split("\t");
		const family = rawFam?.trim() ?? "";
		const style = rawStyle.trim();
		if (!family || family.startsWith(".")) continue;
		if (/\b(italic|oblique)\b/i.test(style)) continue;
		const w = styleToCssWeight(style);
		let weights = map.get(family);
		if (!weights) {
			weights = new Map();
			map.set(family, weights);
		}
		if (!weights.has(w) || /^regular$/i.test(style)) weights.set(w, style || "Regular");
	}
	return [...map.entries()]
		.map(([family, weights]) => ({
			family,
			weights: weights.size
				? [...weights.entries()].map(([weight, label]) => ({ weight, label })).sort((a, b) => a.weight - b.weight)
				: [{ weight: 400, label: "Regular" }],
		}))
		.sort((a, b) => a.family.localeCompare(b.family));
}

/** Enumerate installed fonts once (uncached; platform + runner injectable for tests). */
export async function enumerateSystemFonts(
	platform: NodeJS.Platform = process.platform,
	run: ExecFontRunner = defaultRunner,
): Promise<InstalledFontFamily[]> {
	try {
		if (platform === "darwin") {
			const out = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MACOS_JXA_SCRIPT]);
			return parseMacOsFontsJson(out);
		}
		if (platform === "linux") {
			const out = await run("fc-list", ["--format=%{family[0]}\t%{style[0]}\n"]);
			return parseFcListOutput(out);
		}
		if (platform === "win32") {
			const out = await run("powershell.exe", [
				"-NoProfile",
				"-Command",
				"[System.Reflection.Assembly]::LoadWithPartialName('System.Drawing') | Out-Null; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }",
			]);
			const families = [...new Set(out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith(".")))].sort(
				(a, b) => a.localeCompare(b),
			);
			return families.map((family) => ({ family, weights: [] }));
		}
		return [];
	} catch {
		return [];
	}
}

interface FontCacheGlobal {
	__lhInstalledFontsPromise?: Promise<InstalledFontFamily[]>;
}

export function resetInstalledFontsCache(): void {
	delete (globalThis as typeof globalThis & FontCacheGlobal).__lhInstalledFontsPromise;
}

/** Cached server-wide list of installed OS font families and their upright weights. */
export function listInstalledFonts(): Promise<InstalledFontFamily[]> {
	const g = globalThis as typeof globalThis & FontCacheGlobal;
	return (g.__lhInstalledFontsPromise ??= enumerateSystemFonts());
}
