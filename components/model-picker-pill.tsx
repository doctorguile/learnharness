"use client";

import type { ComponentProps } from "react";

/** The core and controlled plugin pickers share the very same trigger renderer. */
/** `compact`: the docked one-row layout (reading-space round, 2026-11-16) —
 *  11px text and tighter padding so the row leaves room for the reading field. */
export function ModelPickerPill({ children, compact = false, ...props }: ComponentProps<"button"> & { compact?: boolean }) {
	const size = compact ? "gap-1 px-2 py-0.5 text-[11px]" : "gap-1.5 px-2.5 py-1 text-xs";
	return <button type="button" {...props}
		className={`flex items-center rounded-full border bg-card/85 font-ui shadow-lg backdrop-blur transition-colors hover:border-border hover:bg-muted ${size}`}>
		<span className="text-card-foreground">{children}</span>
		<span aria-hidden className={`${compact ? "text-[11px]" : "text-xs"} text-muted-foreground`}>▾</span>
	</button>;
}
