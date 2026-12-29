import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkHash, hash, titleKey, wordsOf } from "../src/router/words";
import { milesBetween, normaliseTown } from "../src/router/towns";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/router/${name}`, import.meta.url), "utf8")) as T;
}

interface WordsFixture {
  words: { text: string; words: string[] }[];
  title_keys: { title: string; key: string; full: string }[];
  hashes: { text: string; h: number; g: number }[];
}

interface TownsFixture {
  normalise: { text: string; key: string }[];
  census: unknown[];
  lookups: unknown[];
}

interface FieldsFixture {
  rows: unknown[];
  employers: unknown[];
}

const words = fixture<WordsFixture>("words.json");
const towns = fixture<TownsFixture>("towns.json");
const fields = fixture<FieldsFixture>("fields.json");

test("word, title-key and hash examples match the contract", () => {
  assert.ok(words.words.length >= 40, `expected at least 40 word cases, got ${words.words.length}`);
  assert.ok(words.title_keys.length >= 25, `expected at least 25 title keys, got ${words.title_keys.length}`);
  assert.equal(words.hashes.length, 12);

  for (const item of words.words) {
    assert.deepEqual(wordsOf(item.text), item.words, `wordsOf(${JSON.stringify(item.text)})`);
  }
  for (const item of words.title_keys) {
    assert.deepEqual(titleKey(item.title), { key: item.key, full: item.full }, `titleKey(${JSON.stringify(item.title)})`);
  }
  for (const item of words.hashes) {
    assert.equal(hash(item.text), item.h, `hash(${JSON.stringify(item.text)})`);
    assert.equal(checkHash(item.text), item.g, `checkHash(${JSON.stringify(item.text)})`);
  }
});

test("town normalising examples match the contract", () => {
  assert.ok(towns.normalise.length >= 30, `expected at least 30 normalise cases, got ${towns.normalise.length}`);

  for (const item of towns.normalise) {
    assert.equal(normaliseTown(item.text), item.key, `normaliseTown(${JSON.stringify(item.text)})`);
  }
});

test("fixture sizes cover the shared and field cases", () => {
  assert.ok(towns.census.length >= 35, `expected at least 35 census cases, got ${towns.census.length}`);
  assert.ok(towns.lookups.length >= 35, `expected at least 35 lookups, got ${towns.lookups.length}`);
  assert.ok(fields.rows.length >= 70, `expected at least 70 field rows, got ${fields.rows.length}`);
  assert.ok(fields.employers.length >= 5, `expected at least 5 employer cases, got ${fields.employers.length}`);
});

test("milesBetween matches known distances within 0.5%", () => {
  const checks: { label: string; a: [number, number]; b: [number, number]; miles: number }[] = [
    { label: "one degree of longitude at the equator", a: [0, 0], b: [0, 1], miles: 69.09 },
    { label: "half way round the equator pins the 3,958.8 mile radius", a: [0, 0], b: [0, 180], miles: 12436.94 },
    { label: "New York to Boston", a: [40.7128, -74.006], b: [42.3601, -71.0589], miles: 190.3 },
    { label: "New York to Los Angeles", a: [40.7128, -74.006], b: [34.0522, -118.2437], miles: 2451.5 }
  ];
  for (const check of checks) {
    const actual = milesBetween(...check.a, ...check.b);
    const error = Math.abs(actual - check.miles) / check.miles;
    assert.ok(error <= (check.miles > 12000 ? 0.00001 : 0.005), `${check.label}: expected about ${check.miles}, got ${actual}`);
  }
});
