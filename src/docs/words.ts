/** Words that say how a question is asked, not what it is about. */
const COMMON = new Set(
	"a an and are as at be been but by can could did do does for from had has have how i if in into is it its may me my no not of on or our should so such than that the their them then there these they this to us use was we were what when where which who why will with would you your".split(
		" ",
	),
);
/** Longer runs of letters are encoded data, and too long for the patterns of `stem`. */
const MAX_WORD = 64;

/** The words of a text as written, without accents. */
export function wordsOf(text: string): Iterable<string> {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: tells ASCII text, which most lines are, from the rest.
	if (/^[\x00-\x7f]*$/.test(text)) return text.match(/\w+/g) ?? [];
	return (
		text
			.normalize("NFD")
			.replace(/\p{M}/gu, "")
			.match(/[\p{L}\p{N}_]+/gu) ?? []
	);
}

/** What a word is found by: its stem, and the stems of the parts of an identifier like `maxTokens`. */
export function termsOf(word: string): string[] {
	const whole = word.toLowerCase();
	const parts = /[a-z0-9][A-Z]|_/.test(word)
		? word
				.replace(/([a-z0-9])(?=[A-Z])/g, "$1_")
				.toLowerCase()
				.split("_")
		: [];
	return [whole, ...parts.filter((part) => part && part !== whole)].filter((part) => !COMMON.has(part)).map(stem);
}

const consonants = "[^aeiou][^aeiouy]*";
const vowels = "[aeiouy][aeiou]*";
/** Porter's measure: how many vowel-consonant pairs the stem has. */
const measure = (pairs: string) => new RegExp(`^(?:${consonants})?${pairs}`);
const ONE_PAIR = measure(`${vowels}${consonants}`);
const EXACTLY_ONE_PAIR = measure(`${vowels}${consonants}(?:${vowels})?$`);
const TWO_PAIRS = measure(`${vowels}${consonants}${vowels}${consonants}`);
const HAS_VOWEL = measure("[aeiouy]");
const SHORT_END = new RegExp(`^${consonants}[aeiouy][^aeiouwxy]$`);

const STEP_2: Record<string, string> = {
	...{ ational: "ate", tional: "tion", enci: "ence", anci: "ance", izer: "ize", bli: "ble", alli: "al", entli: "ent" },
	...{ eli: "e", ousli: "ous", ization: "ize", ation: "ate", ator: "ate", alism: "al", iveness: "ive", fulness: "ful" },
	...{ ousness: "ous", aliti: "al", iviti: "ive", biliti: "ble", logi: "log" },
};
const STEP_3: Record<string, string> = {
	icate: "ic",
	ative: "",
	alize: "al",
	iciti: "ic",
	ical: "ic",
	ful: "",
	ness: "",
};
const endings = (names: string[]) => new RegExp(`^(.+?)(${names.join("|")})$`);
const STEP_2_END = endings(Object.keys(STEP_2));
const STEP_3_END = endings(Object.keys(STEP_3));
const STEP_4_END = /^(.+?)(?:al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize|(?<=[st])ion)$/;

/** Porter's stemmer (1980): "rescheduled", "reschedules" and "rescheduling" become one term. */
export function stem(word: string): string {
	if (word.length < 3 || word.length > MAX_WORD || !/^[a-z]+$/.test(word)) return word;
	// A leading y is a consonant.
	let w = word.replace(/^y/, "Y");
	w = w.replace(/^(.+?)(ss|i)es$/, "$1$2").replace(/^(.+?)([^s])s$/, "$1$2");

	const past = /^(.+?)(eed|ed|ing)$/.exec(w);
	if (past?.[2] === "eed") {
		if (ONE_PAIR.test(past[1] as string)) w = w.slice(0, -1);
	} else if (past && HAS_VOWEL.test(past[1] as string)) {
		w = past[1] as string;
		if (/(?:at|bl|iz)$/.test(w)) w += "e";
		else if (/([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
		else if (SHORT_END.test(w)) w += "e";
	}
	if (w.endsWith("y") && HAS_VOWEL.test(w.slice(0, -1))) w = `${w.slice(0, -1)}i`;

	for (const [end, replacements] of [
		[STEP_2_END, STEP_2],
		[STEP_3_END, STEP_3],
	] as const) {
		const [, base = "", suffix = ""] = end.exec(w) ?? [];
		if (base && ONE_PAIR.test(base)) w = base + replacements[suffix];
	}
	const base = STEP_4_END.exec(w)?.[1];
	if (base && TWO_PAIRS.test(base)) w = base;
	if (w.endsWith("e")) {
		const rest = w.slice(0, -1);
		if (TWO_PAIRS.test(rest) || (EXACTLY_ONE_PAIR.test(rest) && !SHORT_END.test(rest))) w = rest;
	}
	if (w.endsWith("ll") && TWO_PAIRS.test(w)) w = w.slice(0, -1);
	return w.toLowerCase();
}
