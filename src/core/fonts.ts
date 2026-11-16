/**
 * Installed-font catalog + reading-weight helpers (2026-11).
 *
 * Pure and browser-safe (no Node/OS imports): server/fonts.ts populates
 * InstalledFontFamily[] from the host OS and hands it over /api/fonts;
 * components/settings/appearance-section.tsx consumes these helpers to
 * present the family list and the family-specific Reading weight picker.
 */

import type { AppearanceSettings } from "./settings.ts";

export const DEFAULT_PROSE_WEIGHT = 400;

export interface FontWeightOption {
	/** CSS font-weight (100–900). */
	weight: number;
	/** Human cut name from the font ("Ultra Light", "Regular", "Demi Bold", …). */
	label: string;
}

export interface InstalledFontFamily {
	family: string;
	/** Upright weights available in this family, sorted ascending by weight. */
	weights: FontWeightOption[];
}

/** Standard CSS 100–900 weights (fallback when a family's faces are unknown). */
export const STANDARD_FONT_WEIGHTS: readonly FontWeightOption[] = [
	{ weight: 100, label: "Thin" },
	{ weight: 200, label: "Extra Light" },
	{ weight: 300, label: "Light" },
	{ weight: 400, label: "Regular" },
	{ weight: 500, label: "Medium" },
	{ weight: 600, label: "Semi Bold" },
	{ weight: 700, label: "Bold" },
	{ weight: 800, label: "Extra Bold" },
	{ weight: 900, label: "Black" },
];

/** Bundled Source Sans 3 variable axis spans 200–900. */
export const SOURCE_SANS_3_WEIGHTS: readonly FontWeightOption[] = STANDARD_FONT_WEIGHTS.filter(
	(w) => w.weight >= 200,
);

/** Raw member row from macOS NSFontManager.availableMembersOfFontFamily. */
export interface NsFontMember {
	label: string;
	nsWeight: number;
	traits: number;
}

const NS_ITALIC_MASK = 1;
const NS_CONDENSED_MASK = 64;

/** Map a face style name + NSFontManager weight (0–15) to CSS 100–900. */
export function styleToCssWeight(styleLabel: string, nsWeight = 5): number {
	const s = styleLabel.toLowerCase().replace(/[-_]/g, " ").trim();
	if (/\b(hairline|thin)\b/.test(s)) return 100;
	if (/\b(ultra\s*light|extra\s*light)\b/.test(s)) return 200;
	if (/\blight\b/.test(s)) return 300;
	if (/\b(semi\s*bold|demi\s*bold|demi)\b/.test(s)) return 600;
	if (/\b(extra\s*bold|ultra\s*bold|heavy)\b/.test(s)) return 800;
	if (/\bblack\b/.test(s)) return 900;
	if (/\bbold\b/.test(s)) return 700;
	if (/\bmedium\b/.test(s)) return 500;
	if (/\b(regular|normal|roman|book|text)\b/.test(s)) return 400;
	if (nsWeight <= 1) return 100;
	if (nsWeight === 2) return 200;
	if (nsWeight <= 4) return 300;
	if (nsWeight === 5) return 400;
	if (nsWeight === 6) return 500;
	if (nsWeight <= 8) return 600;
	if (nsWeight === 9) return 700;
	if (nsWeight === 10) return 800;
	return 900;
}

/** Normalize raw NSFontManager members of one family into sorted upright CSS weights. */
export function normalizeNsFamilyWeights(members: readonly NsFontMember[]): FontWeightOption[] {
	const upright = members.filter((m) => (m.traits & NS_ITALIC_MASK) === 0 && m.label.trim() !== "");
	if (upright.length === 0) return [{ weight: DEFAULT_PROSE_WEIGHT, label: "Regular" }];

	// Keep width-consistent faces: e.g. Helvetica Neue includes stray Condensed Bold
	// faces (NSCondensedFontMask = 64) even though Regular is uncondensed (0), whereas
	// Avenir Next Condensed has NSCondensedFontMask on every face including Regular.
	const anchor = upright.find((m) => m.nsWeight === 5) ?? upright[0]!;
	const anchorCondensed = anchor.traits & NS_CONDENSED_MASK;
	const sameWidth = upright.filter((m) => (m.traits & NS_CONDENSED_MASK) === anchorCondensed);
	const pool = sameWidth.length > 0 ? sameWidth : upright;

	// Disambiguate families like Helvetica Neue where UltraLight (nsWeight 2) is lighter
	// than Thin (nsWeight 3): styleToCssWeight gives UltraLight=200 and Thin=100, which
	// would invert their true order unless checked against nsWeight.
	const hasUltraLight = pool.some((m) => /\bultra\s*light\b/i.test(m.label) && m.nsWeight <= 2);
	const hasThin = pool.some((m) => /\bthin\b/i.test(m.label) && m.nsWeight >= 3);

	const byWeight = new Map<number, { label: string; regularRank: number }>();
	for (const m of pool) {
		const label = m.label.trim();
		let weight = styleToCssWeight(label, m.nsWeight);
		if (hasUltraLight && hasThin) {
			if (/\bultra\s*light\b/i.test(label) && m.nsWeight <= 2) weight = 100;
			else if (/\bthin\b/i.test(label) && m.nsWeight >= 3) weight = 200;
		}
		const regularRank = /^regular$/i.test(label) ? 2 : /\b(roman|normal|book)\b/i.test(label) ? 1 : 0;
		const prev = byWeight.get(weight);
		if (!prev || regularRank > prev.regularRank) {
			byWeight.set(weight, { label, regularRank });
		}
	}

	const out = [...byWeight.entries()]
		.map(([weight, { label }]) => ({ weight, label }))
		.sort((a, b) => a.weight - b.weight);
	return out.length > 0 ? out : [{ weight: DEFAULT_PROSE_WEIGHT, label: "Regular" }];
}

/** Weight choices for the active reading family. Ensures 400 (default) is always
 *  reachable so the user can return to the unset default from the dropdown. */
export function weightsForFamily(
	family: string | null | undefined,
	catalog: readonly InstalledFontFamily[] | null | undefined,
): FontWeightOption[] {
	const trimmed = family?.trim() || null;
	if (trimmed === null) return [...SOURCE_SANS_3_WEIGHTS];
	const entry = catalog?.find((f) => f.family === trimmed);
	if (!entry || entry.weights.length === 0) return [...STANDARD_FONT_WEIGHTS];
	if (entry.weights.some((w) => w.weight === DEFAULT_PROSE_WEIGHT)) return [...entry.weights];
	return [...entry.weights, { weight: DEFAULT_PROSE_WEIGHT, label: "Regular" }].sort(
		(a, b) => a.weight - b.weight,
	);
}

/** Format the trigger caption for the active reading weight. */
export function formatWeightTrigger(
	weight: number | undefined,
	options: readonly FontWeightOption[],
): string {
	const effective = weight ?? DEFAULT_PROSE_WEIGHT;
	const match = options.find((o) => o.weight === effective);
	if (effective === DEFAULT_PROSE_WEIGHT && weight === undefined) {
		return match ? match.label : "Regular";
	}
	return match ? `${match.label} · ${effective}` : String(effective);
}

/** Compose the reading-weight pick: null or 400 = unset (factory Regular);
 *  otherwise store the explicit integer weight. Pure — exported for tests. */
export function composeFontWeight(
	appearance: AppearanceSettings | undefined,
	weight: number | null,
): AppearanceSettings {
	if (weight === null || weight === DEFAULT_PROSE_WEIGHT) {
		const { proseFontWeight: _omit, ...rest } = appearance ?? {};
		return rest;
	}
	return { ...appearance, proseFontWeight: weight };
}
