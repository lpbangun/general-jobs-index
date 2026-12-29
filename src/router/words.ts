// Word, hash and title-key rules (contract section 1). scripts/router/fields.py holds the same
// rules in Python; tests/fixtures/router/words.json pins both.

const IGNORED = new Set(["and", "of", "the", "for", "in", "at"]);

/** The words of a text in order, repeats kept. */
export function wordsOf(text: string): string[] {
  const found = text.toLowerCase().replace(/['\u2019]/g, "").match(/[a-z0-9+#]+/g) ?? [];
  return found
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
    .filter((word) => !IGNORED.has(word));
}

const encoder = new TextEncoder();

/** FNV-1a, 32 bits, over UTF-8. */
export function hash(text: string): number {
  let value = 0x811c9dc5;
  for (const byte of encoder.encode(text)) value = Math.imul(value ^ byte, 0x01000193);
  return value >>> 0;
}

/** Second hash: the same text reversed by code point. A match needs both. */
export function checkHash(text: string): number {
  return hash([...text].reverse().join(""));
}

/** The first part of a title that has a word: its last word, and all its words in order. */
export function titleKey(title: string): { key: string; full: string } {
  for (const piece of title.toLowerCase().split(/[,(|/:\u2013\u2014]|\s-|-\s/)) {
    const words = wordsOf(piece);
    if (words.length > 0) return { key: words[words.length - 1]!, full: words.join(" ") };
  }
  return { key: "", full: "" };
}
