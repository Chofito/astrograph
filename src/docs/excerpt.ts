import { shorten } from "./document";

/** Longer lines are shown in pieces: a decision or a paragraph is often a single line. */
const PIECE = 160;

interface Piece {
	line: number;
	/** Position in the line, in characters. */
	from: number;
	text: string;
	endsLine: boolean;
}

export interface Excerpt {
	/** Numbered lines, with `…` where text is missing. */
	text: string;
	/** What is shown, if it is not everything: "4 of 12 lines". */
	cut?: string;
}

/**
 * Lines `start` to `end`, or the parts of them that fit in `room` characters: the beginning, which often
 * is the title, then what weighs most, then what follows the beginning. Empty if not even a part of the
 * beginning fits.
 */
export function excerpt(
	lines: readonly string[],
	start: number,
	end: number,
	room: number,
	weigh: (text: string) => number,
): Excerpt {
	const width = String(end).length;
	const pieces: Piece[] = [];
	let whole = -1;
	for (let line = start; line <= end; line++) {
		const text = lines[line - 1] as string;
		whole += width + 3 + text.length;
		pieces.push(...split(text, line));
	}
	if (whole <= room) return { text: render(pieces, width) };

	const [first, ...rest] = pieces.map((piece) => ({ piece, weight: weigh(piece.text) }));
	const matching = rest.filter(({ weight }) => weight > 0).sort((a, b) => b.weight - a.weight);
	const total = end - start + 1;
	const unit = total === 1 ? "line" : "lines";
	const beginning = first?.piece as Piece;
	const fits = room - width - 4; // The number of the line and the mark of what is missing.
	if (fits < 1) return { text: "", cut: `0 of ${total} ${unit}` };
	if (beginning.text.length > fits) {
		const text = shorten(beginning.text, fits + 1).slice(0, -1);
		const part = { ...beginning, text, endsLine: false };
		return { text: render([part], width, true), cut: `${total === 1 ? "part of 1" : `1 of ${total}`} ${unit}` };
	}

	const shown = new Set([beginning]);
	// As if each piece had its own line and a gap before it, which is the most that it can take.
	const cost = ({ text }: Piece) => text.length + width + 8;
	let left = fits - beginning.text.length;
	const show = (piece: Piece) => {
		shown.add(piece);
		left -= cost(piece);
	};
	for (const { piece } of matching) if (cost(piece) <= left) show(piece);
	for (const { piece } of rest) {
		if (shown.has(piece)) continue;
		if (cost(piece) > left) break;
		show(piece);
	}
	const kept = pieces.filter((piece) => shown.has(piece));
	const lineCount = new Set(kept.map(({ line }) => line)).size;
	const count = lineCount < total ? `${lineCount} of ${total}` : `part of ${total}`;
	return { text: render(kept, width, kept.at(-1) !== pieces.at(-1)), cut: `${count} ${unit}` };
}

/** Cuts between words, or inside one that is longer than a piece. */
function split(text: string, line: number): Piece[] {
	const pieces: Piece[] = [];
	let from = 0;
	while (text.length - from > PIECE) {
		const space = text.lastIndexOf(" ", from + PIECE - 1);
		let to = space > from ? space + 1 : from + PIECE;
		// Not between the two halves of an emoji.
		if (/[\uD800-\uDBFF]/.test(text[to - 1] as string)) to--;
		pieces.push({ line, from, text: text.slice(from, to), endsLine: false });
		from = to;
	}
	pieces.push({ line, from, text: text.slice(from), endsLine: true });
	return pieces;
}

/** `more`: text is missing after the last piece. */
function render(pieces: Piece[], width: number, more = false): string {
	let out = "";
	let last: Piece | undefined;
	for (const piece of pieces) {
		const { line, from, text } = piece;
		if (last?.line === line) {
			out += from === last.from + last.text.length ? text : ` … ${text}`;
		} else {
			if (last) out += last.endsLine ? "\n" : " …\n";
			if (last && line > last.line + 1) out += "…\n";
			out += `${String(line).padStart(width)}│ ${from > 0 ? "… " : ""}${text}`;
		}
		last = piece;
	}
	return more ? `${out}${last?.endsLine ? "\n…" : " …"}` : out;
}
