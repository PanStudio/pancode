// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Greek articles, prepositions, conjunctions, pronouns and request words, spelled as the skill matchers fold text:
 * accents stripped, lowercase, final sigma as σ. Without them a trigger such as `σύγκριση με tableau` reached two of
 * its three terms in `σύγκριση με το baseline` and offered the wrong skill.
 */
export const GREEK_FUNCTION_WORDS: ReadonlySet<string> = new Set(
	[
		// articles
		"το τα οι του τησ των τον την τουσ τισ ενα ενασ μια μιασ ενοσ",
		// prepositions and their contractions with the article
		"με σε στο στη στην στον στα στουσ στισ στου στησ στων απο για προσ κατα μετα χωρισ ωσ μεχρι παρα αντι",
		// conjunctions and particles
		"και κι αλλα ουτε ειτε οτι πωσ που αν να θα δεν δε μη μην ομωσ οπωσ οταν",
		// pronouns
		"μου σου μασ σασ αυτο αυτα αυτοσ αυτη αυτην αυτον αυτου αυτησ αυτων",
		// question words, as English stops what and how
		"τι ποιοσ ποια ποιο ποιοι ποιεσ ποσο ποσα ποσοι ποσεσ",
		// auxiliary and request words, as English stops do, does, have and help
		"ειναι εχει εχω εχουν κανει κανω κανε θελω παρακαλω βοηθησε χρησιμοποιησε μπορεισ",
	]
		.join(" ")
		.split(" "),
);
