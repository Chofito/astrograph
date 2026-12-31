import { createHash } from "node:crypto";

/**
 * Continuation handles for `rules`: everything a fresh process needs to answer again,
 * written into the handle itself. There is no server state, and nothing in a handle is
 * an index ID, so it survives a rebuild, a new session or another checkout of the same revision.
 *
 * Plain text rather than base64: shorter, and a reader can see what it points at.
 */

/** Bump when fields, item order or line splitting change: old offsets would point elsewhere. */
const VERSION = "ag1";

export const TARGET_KINDS = ["rule", "operation", "symbol"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const VIEWS = ["summary", "cases", "logs", "code"] as const;
export type View = (typeof VIEWS)[number];

/** Short digests of each input the answer was computed from; "" when that input was not given. */
export interface Revisions {
	spec: string;
	source: string;
	bindings: string;
	evidence: string;
}

export interface Handle {
	/** Project-relative paths. */
	spec: string;
	bindings?: string;
	evidence?: string;
	kind: TargetKind;
	/** Rule ID, operation ID or `path:qualifiedName`. */
	target: string;
	view: View;
	/** 1-based position in the ranked list; undefined for every item. */
	item?: number;
	offset: number;
	revisions: Revisions;
}

/** A request the caller has to change. Shown as a message, never as a stack trace. */
export class RulesQueryError extends Error {}

export function digest(text: string, length = 8): string {
	return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** Percent-encodes `~` (the separator) and everything a shell could interpret; keeps `/` and `:` readable. */
function encodeField(text: string): string {
	return encodeURIComponent(text)
		.replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
		.replace(/%2F/g, "/")
		.replace(/%3A/g, ":");
}

export function encodeHandle(h: Handle): string {
	const { spec, source, bindings, evidence } = h.revisions;
	const body = [
		VERSION,
		h.spec,
		h.bindings ?? "",
		h.evidence ?? "",
		h.kind,
		h.target,
		h.view,
		h.item === undefined ? "" : String(h.item),
		String(h.offset),
		[spec, source, bindings, evidence].join("."),
	]
		.map(encodeField)
		.join("~");
	return `${body}~${digest(body, 6)}`;
}

export function decodeHandle(text: string): Handle {
	const raw = text.trim();
	const cut = raw.lastIndexOf("~");
	const body = raw.slice(0, Math.max(0, cut));
	const version = raw.split("~", 1)[0] ?? "";
	if (/^ag\d+$/.test(version) && version !== VERSION) {
		throw new RulesQueryError(
			`resume handle has version ${version}, this Astrograph reads ${VERSION}; query the target again`,
		);
	}
	// The checksum catches a handle that was retyped or truncated: a wrong offset would skip results silently.
	if (version !== VERSION || digest(body, 6) !== raw.slice(cut + 1)) {
		throw new RulesQueryError(
			"invalid resume handle (altered or truncated); copy it exactly or query the target again",
		);
	}
	const [, spec, bindings, evidence, kind, target, view, item, offset, revisions] = body
		.split("~")
		.map(decodeURIComponent);
	const [specRev, sourceRev, bindingsRev, evidenceRev] = (revisions ?? "").split(".");
	return {
		spec: spec ?? "",
		bindings: bindings || undefined,
		evidence: evidence || undefined,
		kind: kind as TargetKind,
		target: target ?? "",
		view: view as View,
		item: item ? Number(item) : undefined,
		offset: Number(offset),
		revisions: {
			spec: specRev ?? "",
			source: sourceRev ?? "",
			bindings: bindingsRev ?? "",
			evidence: evidenceRev ?? "",
		},
	};
}
