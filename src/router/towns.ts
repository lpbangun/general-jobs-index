// Town names and distance (contract section 1). scripts/router/fields.py holds the same normalising
// rule in Python; tests/fixtures/router/towns.json pins both.

const SHORT = new Map([["saint", "st"], ["fort", "ft"], ["mount", "mt"]]);

export function normaliseTown(name: string): string {
  // Most names are plain ASCII, and loading the Unicode tables costs a cold Worker about half a millisecond.
  const plain = /^[\x00-\x7f]*$/.test(name) ? name : name.normalize("NFD").replace(/\p{M}/gu, "");
  return plain
    .toLowerCase()
    .replace(/[.'\u2019]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .map((word) => SHORT.get(word) ?? word)
    .join(" ");
}

const EARTH_RADIUS_MILES = 3958.8;

/** Haversine distance in miles; positions in degrees. */
export function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}
