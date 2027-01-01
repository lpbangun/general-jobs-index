"""Tests of the index builder. No network, no downloads: everything comes from tests/fixtures/router."""
import socket
import sys
from pathlib import Path


class NoSocket:
    def __init__(self, *_, **__):
        raise OSError("tests must not use the network")


socket.socket = NoSocket
sys.path.insert(0, str(Path(__file__).resolve().parent))

import contextlib
import hashlib
import io
import json
import random
import struct
import tempfile
import time
import unittest
from unittest import mock

import duckdb
import pyarrow.parquet as pq

import build_index
import fields
import ledger as ledgers
import make_fixture
import related
from build_index import BuildError
from make_fixture import FIXTURES, build_fixture, seconds

SOURCE = make_fixture.read_source()
RULES = json.loads((build_index.ROOT / "scripts/router/town-names.json").read_text())
TOWNS = fields.load_towns(*("\n".join(SOURCE["census"][k]) for k in ("places", "subdivisions")), RULES)
NOW = seconds(SOURCE["now"])
DAY = 86400


def cases(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def job(number, title="Cashier", company="Testmart", location="Dayton, OH", posted="2026-12-20T10:00:00Z", **more):
    return {"url": f"https://jobs.example.com/{number}", "title": title, "company": company, "location": location,
            "posted_at": posted, "ats_type": "career_site", **more}


def files_of(folder):
    return {p.relative_to(folder).as_posix(): p.read_bytes() for p in sorted(folder.rglob("*")) if p.is_file()}


class Index:
    """Reads the files back by the layout in the contract, apart from the builder's own code."""

    def __init__(self, folder):
        self.folder, self.meta = folder, json.loads((folder / "meta.json").read_text())

    def framed(self, path):
        data = (self.folder / path).read_bytes()
        (count,) = struct.unpack_from("<I", data)
        offsets = struct.unpack_from(f"<{count + 1}I", data, 4)
        body = data[8 + 4 * count :]
        assert offsets[-1] == len(body)
        return [json.loads(body[a:b]) for a, b in zip(offsets, offsets[1:])]

    def columns(self, partition):
        data = (self.folder / f"c/{partition}.bin").read_bytes()
        n, places = struct.unpack_from("<II", data)
        read, at = {}, 8
        for name, kind, count in (("place_hash", "I", places), ("place_check", "I", places), ("lat_lon", "f", 2 * places),
                                  ("employer", "I", n), ("group", "I", n), ("minute", "H", n), ("place", "H", n), ("flags", "B", n)):
            read[name] = struct.unpack_from(f"<{count}{kind}", data, at)
            at += struct.calcsize(f"<{count}{kind}")
        assert at == len(data)
        return read

    def rows(self, partition):
        count = self.meta["partitions"][partition]
        rows = [r for n in range((count + 199) // 200) for r in self.framed(f"r/{partition}/{n}.bin")]
        names = ("title", "employer", "place", "posted", "pay", "source", "url", "postings", "also",
                 "earlier", "towns", "states", "pay_seen", "location_seen", "duties_seen", "own_date")
        columns = self.columns(partition)
        return [
            {**dict(zip(names, row)), "minute": columns["minute"][i], "flags": columns["flags"][i],
             "group": columns["group"][i], "employer_number": columns["employer"][i], "town": columns["place"][i]}
            for i, row in enumerate(rows)
        ]

    def words(self, partition, bucket):
        data = (self.folder / f"w/{partition}/{bucket}.bin").read_bytes()
        (k,) = struct.unpack_from("<I", data)
        numbers = struct.unpack_from(f"<{(len(data) - 4) // 4}I", data, 4)
        hashes, checks, offsets, rows = numbers[:k], numbers[k : 2 * k], numbers[2 * k : 3 * k + 1], numbers[3 * k + 1 :]
        assert offsets[-1] == len(rows)
        return {(h, g): rows[a:b] for h, g, a, b in zip(hashes, checks, offsets, offsets[1:])}, hashes

    def find(self, partition, word):
        h = fields.fnv(word)
        return list(self.words(partition, h % 16)[0].get((h, fields.check_hash(word)), ()))

    def employers(self):
        count = max(e for p in self.meta["partitions"] for e in self.columns(p)["employer"]) + 1
        return [r for n in range((count + 99) // 100) for r in self.framed(f"e/{n}.bin")]


class BuildCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.builds = Path(folder.name), 0

    def work(self):
        self.builds += 1
        work = self.folder / str(self.builds)
        work.mkdir()
        return work

    def build(self, rows, source=SOURCE, **options):
        """Builds from these rows with an empty ledger unless one is given; keeps the new ledger's path."""
        work = self.work()
        options = {"ledger": None, "init_ledger": "ledger" not in options, **options}
        index, self.figures = build_fixture(source, work, rows, **options)
        self.new_ledger = work / "new.parquet"
        return Index(index)

    def entry(self, url):
        wanted = hashlib.sha256(url.encode()).hexdigest()
        return next((r for r in pq.read_table(self.new_ledger).to_pylist() if r["url_hash"] == wanted), None)


class SharedRules(unittest.TestCase):
    def test_words_and_hashes(self):
        for case in cases("words.json")["words"]:
            self.assertEqual(fields.words_of(case["text"]), case["words"], case)
        for case in cases("words.json")["title_keys"]:
            self.assertEqual(fields.title_key(case["title"]), (case["key"], case["full"]), case)
        for case in cases("words.json")["hashes"]:
            self.assertEqual((fields.fnv(case["text"]), fields.check_hash(case["text"])), (case["h"], case["g"]), case)

    def test_towns(self):
        for case in cases("towns.json")["normalise"]:
            self.assertEqual(fields.normalise_town(case["text"]), case["key"], case)
        for case in cases("towns.json")["census"]:
            keys = fields.census_keys(case["state"], case["name"], case["list"], RULES)
            self.assertEqual(sorted(keys), case["keys"], case)
        for case in cases("towns.json")["lookups"]:
            self.assertEqual(fields.find_town(case["location"], TOWNS[case["state"]], case["state"]), case["town"], case)

    def test_field_table(self):
        for case in cases("fields.json")["rows"]:
            location, title, expect = case["location"] or "", case["title"], case["expect"]
            states = fields.states_in(location)
            remote = fields.is_remote(case["is_remote"], case["workplace_type"], location, title)
            got = {
                "states": list(states), "partitions": fields.partitions(states, remote),
                "towns": {s: fields.find_town(location, TOWNS[s], s) for s in states},
                "type": fields.TYPES[fields.job_type(case["employment_type"])], "remote": remote,
                "hybrid": fields.is_hybrid(case["workplace_type"], location, title), "pay": fields.pay_text(case["salary_summary"]),
            }
            self.assertEqual(got, expect, case)

    def test_state_code_beside_a_bar(self):
        for text in ("Cincinnati, OH|Austin, TX", "OH|TX", "Dayton|OH|TX|Austin"):
            self.assertEqual(fields.states_in(text), ("OH", "TX"), text)
        # Dayton is a town in Texas too
        self.assertEqual([fields.find_town("Dayton, OH|Austin, TX", TOWNS[s], s) for s in ("OH", "TX")], ["dayton", "austin"])

    def test_names_with_designation_come_last(self):
        header = "USPS\tGEOID\tNAME\tALAND\tINTPTLAT\tINTPTLONG"
        places = [header, "OH\t2\tTwin city\t50\t1\t1", "OH\t3\tTwin City city\t9\t2\t2"]
        subdivisions = [header, "OH\t5\tMill township\t9\t5\t5", "OH\t4\tMill township\t9\t4\t4"]
        towns = fields.load_towns("\n".join(places), "\n".join(subdivisions), RULES)["OH"]
        self.assertEqual((towns["twin city"], towns["mill township"]), ((2.0, 2.0), (4.0, 4.0)))

    def test_nebraska_or_northeast(self):
        for text, states in {
            "100 NE Main St, Bend, OR": ("OR",), "450 110th Ave NE, Bellevue, Washington": ("WA",), "Omaha NE": ("NE",),
            "US-NE-Omaha | Dayton, OH": ("NE", "OH"), "Omaha NE 68102 | Dayton, OH": ("NE", "OH"), "NE USA; OH": ("NE", "OH"),
        }.items():
            self.assertEqual(fields.states_in(text), states, text)

    def test_state_names_inside_a_longer_part(self):
        for text, states in {
            "Offices in Texas": ("TX",), "Offices in Texas; Dayton, OH": ("OH",), "Offices in Texas | Ohio": ("OH",),
            "Washington University": (), "Washington, United States": ("WA",), "Washington State | Ohio Valley": ("OH",),
        }.items():
            self.assertEqual(fields.states_in(text), states, text)

    def test_town_clean_up(self):
        for text, state, town in (
            ("Dayton OH", "OH", "dayton"), ("OH Dayton 45402", "OH", "dayton"), ("45402-1234 Dayton Ohio USA", "OH", "dayton"),
            ("USA-OH Dayton OH", "OH", "dayton"), ("Ohio 45402", "OH", None), ("Dayton TX", "OH", None), ("NY 10001", "NY", None),
        ):
            self.assertEqual(fields.find_town(text, TOWNS[state], state), town, text)

    def test_sections_naming_no_state(self):
        guesses = {"san francisco": "CA", "new york": "NY"}
        text = "San Francisco; New York, NY; Dayton"
        self.assertEqual((fields.states_in(text), fields.states_in(text, guesses)), (("NY",), ("CA", "NY")))
        self.assertEqual(fields.find_town(text, TOWNS["CA"], "CA", guesses), "san francisco")
        self.assertEqual(fields.states_in("San Francisco; Dayton", guesses), ())

    def test_employer_names(self):
        for case in cases("fields.json")["employers"]:
            spellings = {}
            for name in case["names"]:
                spellings.setdefault(fields.employer_key(name), []).append(name)
            got = [{"key": key, "name": fields.shown_name(spellings[key])} for key in sorted(spellings)]
            self.assertEqual(got, case["expect"])

    def test_larger_place_claims_the_key_first(self):
        header = "USPS\tGEOID\tNAME\tALAND\tINTPTLAT\tINTPTLONG"
        places = [header, "OH\t2\tTwin city\t50\t1\t1", "OH\t3\tTwin village\t90\t2\t2", "OH\t1\tTwin CDP\t90\t3\t3"]
        subdivisions = [header, "OH\t4\tTwin township\t999\t4\t4", "OH\t5\tLone township\t9\t5\t5", "OH\t6\tOther CCD\t9\t6\t6"]
        towns = fields.load_towns("\n".join(places), "\n".join(subdivisions), RULES)
        self.assertEqual(towns["OH"], {
            "twin": (3.0, 3.0), "lone": (5.0, 5.0),
            "twin city": (1.0, 1.0), "twin village": (2.0, 2.0), "twin cdp": (3.0, 3.0), "twin township": (4.0, 4.0), "lone township": (5.0, 5.0),
        })
        self.assertEqual(towns["NY"]["the bronx"], (40.8501, -73.8662))

    def test_jobs_link(self):
        for url, link in {
            "https://boards.greenhouse.io/acme/jobs/1": "https://job-boards.greenhouse.io/acme",
            "https://job-boards.greenhouse.io/acme/jobs/1?x=2": "https://job-boards.greenhouse.io/acme",
            "https://boards.eu.greenhouse.io/acme/jobs/1": "https://job-boards.eu.greenhouse.io/acme",
            "https://job-boards.eu.greenhouse.io/acme/jobs/1": "https://job-boards.eu.greenhouse.io/acme",
            "https://jobs.lever.co/acme/1-2": "https://jobs.lever.co/acme",
            "https://jobs.ashbyhq.com/acme/1-2": "https://jobs.ashbyhq.com/acme",
            "https://apply.workable.com/acme/j/A1/": "https://apply.workable.com/acme/",
            "https://acme.wd12.myworkdayjobs.com/en-US/Careers/job/Dayton/Cook_1": "https://acme.wd12.myworkdayjobs.com/Careers",
            "https://acme.wd1.myworkdayjobs.com/Careers/job/Dayton/Cook_1": "https://acme.wd1.myworkdayjobs.com/Careers",
            "http://boards.greenhouse.io/acme/jobs/1": "https://job-boards.greenhouse.io/acme",
            "http://jobs.lever.co/acme/1-2": "https://jobs.lever.co/acme",
            "http://apply.workable.com/acme/j/A1/": "https://apply.workable.com/acme/",
            "http://acme.wd1.myworkdayjobs.com/Careers/job/Dayton/Cook_1": "https://acme.wd1.myworkdayjobs.com/Careers",
            "ftp://jobs.lever.co/acme/1-2": None,
            "https://apply.workable.com/j/A1": None,
            "https://jobs.eu.lever.co/acme/1-2": None,
            "https://jobs.lever.co.example.com/acme/1-2": None,
            "https://acme.com/careers?gh_jid=1": None,
        }.items():
            self.assertEqual(fields.jobs_link(url), link, url)

    def test_related_titles(self):
        listed = [
            ("1", "Nurses"), ("1", "Charge Nurse"), ("1", "Planner"), ("1", "Care Giver"), ("1", "Giver of Care"),
            ("1", "Healer"), ("1", "Nobody Has This"), ("2", "Nurse"), ("2", "Medic"), ("3", "Baker"),
        ]
        jobs = [("nurse",), ("care", "giver"), ("medic",), ("healer",), ("planner",), ("healer", "night")]
        found = related.related_titles(listed, jobs, [5, 2, 3, 2, 2, 1])
        # healer 3, medic 3, then care giver 2 and planner 2; "Giver of Care" has the same words as "Care Giver"
        self.assertEqual(found["nurse"], ["Healer", "Medic", "Care Giver", "Planner"])
        self.assertEqual(found["medic"], ["Nurse"])
        self.assertNotIn("baker", found)
        many = [("1", "Boss")] + [("1", f"Helper {i:02d}") for i in range(20)]
        found = related.related_titles(many, [("helper", f"{i:02d}") for i in range(20)], [1] * 20)
        self.assertEqual(found["boss"], [f"Helper {i:02d}" for i in range(12)])


class Fixture(BuildCase):
    @classmethod
    def setUpClass(cls):
        cls.index = Index(FIXTURES / "index")

    def by_slug(self, partition, start):
        found = {r["url"].rsplit("/", 1)[1]: r for r in self.index.rows(partition)}
        return {slug: r for slug, r in found.items() if slug.startswith(start)}

    def test_committed_index_is_current_and_order_of_source_rows_does_not_matter(self):
        committed = files_of(FIXTURES / "index")
        for seed in (None, 1, 2):
            rows = list(SOURCE["rows"])
            if seed:
                random.Random(seed).shuffle(rows)
            index, _ = build_fixture(SOURCE, self.work(), rows)
            self.assertEqual(files_of(index), committed)

    def test_meta(self):
        meta = self.index.meta
        self.assertEqual(list(meta["partitions"]), fields.PARTITIONS)
        self.assertEqual(len(meta["partitions"]), 54)
        self.assertEqual({p: n for p, n in meta["partitions"].items() if n},
                         {"CA": 16, "FL": 16, "ID": 1, "MO": 3, "NV": 3, "NY": 5, "OH": 62, "REMOTE": 10, "TX": 227, "UNKNOWN": 7,
                          "UT": 5, "WY": 4})
        self.assertEqual(meta["rows"], 359)
        self.assertEqual((meta["built_at"], meta["source_snapshot_at"], meta["ledger_began"], meta["summary"]),
                         ("2026-12-29T08:00:00Z", "2026-12-29T06:30:00Z", "2026-12-01T08:00:00Z", "a"))
        self.assertEqual(meta["earlier_since"], "2026-12-01T08:00:00Z")
        others = {p: d for p, d in files_of(FIXTURES / "index").items() if p != "meta.json"}
        text = "".join(f"{p} {hashlib.sha256(others[p]).hexdigest()}\n" for p in sorted(others))
        self.assertEqual(meta["build_id"], "20261229T080000-" + hashlib.sha256(text.encode()).hexdigest()[:12])

    def test_flags(self):
        rows = self.by_slug("OH", "flags-")
        self.assertEqual({slug: r["flags"] for slug, r in rows.items()}, {
            "flags-type-1": 1, "flags-type-2": 2, "flags-type-3": 3, "flags-type-4": 3, "flags-type-5": 4, "flags-type-6": 5,
            "flags-type-7": 0, "flags-type-8": 0, "flags-remote": 1 + 8, "flags-hybrid": 1 + 16, "flags-onsite": 1,
            "flags-date-only": 1 + 32, "flags-redated": 1 + 64,
        })
        self.assertEqual(rows["flags-redated"]["posted"], "2026-12-05T09:30Z")
        self.assertEqual(rows["flags-date-only"]["posted"], "2026-12-20")
        stock = next(r for r in self.index.rows("OH") if r["title"] == "Stock Clerk")
        self.assertEqual((stock["flags"], stock["town"]), (2 + 128, 0))
        baker = self.by_slug("OH", "baker")["baker-dayton"]
        self.assertEqual((baker["flags"], baker["town"]), (2, self.by_slug("OH", "welder-1")["welder-1"]["town"]))

    def test_dates(self):
        rows = self.by_slug("FL", "guide-")
        self.assertEqual({slug: (r["minute"], r["posted"]) for slug, r in rows.items()}, {
            "guide-today": (43200, "2026-12-29"), "guide-ahead-3h": (43200, "2026-12-29T08:00Z"),
            "guide-30d": (0, "2026-11-29T08:00Z"), "guide-14d": (23040, "2026-12-15T08:00Z"),
            "guide-14d-1m": (23039, "2026-12-15T07:59Z"), "guide-13d-23h59": (23041, "2026-12-15T08:01Z"),
        })

    def test_first_seen(self):
        rows = self.by_slug("WY", "seen-")
        self.assertEqual({slug: (r["posted"], r["own_date"], r["flags"]) for slug, r in rows.items()}, {
            "seen-undated": ("2026-12-27T15:20Z", None, 1), "seen-redated": ("2026-12-12T06:30Z", "2026-12-28T09:00Z", 1 + 64),
            "seen-two-days-before": ("2026-12-18T21:15Z", "2026-12-20", 1), "seen-same-day": ("2026-12-22", 0, 1 + 32),
        })

    def test_groups(self):
        first, second = [], []
        for partition in ("OH", "TX", "REMOTE"):
            rows = [r for r in self.index.rows(partition) if r["employer"] == "Numbers Up"]
            self.assertEqual([r["postings"] for r in rows], [6, 1])
            self.assertEqual(rows[0]["url"], "https://jobs.example.com/groups-1")
            self.assertEqual(rows[0]["also"], [f"https://jobs.example.com/groups-{n}" for n in (2, 3, 4)])
            self.assertEqual(rows[0]["title"], "Data Analyst")
            self.assertEqual(rows[1]["also"], [])
            first.append(rows[0]["group"])
            second.append(rows[1]["group"])
        self.assertEqual((len(set(first)), len(set(second))), (1, 1))
        self.assertEqual(second[0] + 1, first[0])  # "contract" sorts before "full"

    def test_numbers_are_in_order(self):
        employers = self.index.employers()
        self.assertEqual([e["name"] for e in employers[:5]],
                         ["Acme Widgets", "Calendar Tours 13d-23h59", "Calendar Tours 14d", "Calendar Tours 14d-1m", "Calendar Tours 30d"])
        groups = {}
        for partition in fields.PARTITIONS:
            for r in self.index.rows(partition):
                self.assertEqual(employers[r["employer_number"]]["name"], r["employer"])
                kind = fields.TYPES[r["flags"] & 7]
                key = (r["title"].lower(), " ".join(r["employer"].lower().split()), r["place"].lower(), kind)
                self.assertEqual(groups.setdefault(r["group"], key), key)
        self.assertEqual(sorted(groups), list(range(353)))
        self.assertEqual([groups[n] for n in range(353)], sorted(groups.values()))

    def test_row_order_and_files(self):
        self.assertEqual([len(self.index.framed(f"r/TX/{n}.bin")) for n in (0, 1)], [200, 27])
        for partition in ("CA", "OH", "TX"):
            rows = self.index.rows(partition)
            order = [(*fields.title_key(r["title"]), -r["minute"]) for r in rows]
            self.assertEqual(order, sorted(order))
        cooks = [r["url"][-6:] for r in self.index.rows("OH") if r["title"] == "Line Cook"]
        self.assertEqual(cooks, ["cook-2", "cook-3", "cook-1"])  # one minute, seconds 50, 30, 10

    def test_words_are_complete(self):
        for partition in fields.PARTITIONS:
            expected = {}
            for number, r in enumerate(self.index.rows(partition)):
                for word in sorted(set(fields.words_of(r["title"]))):
                    expected.setdefault((fields.fnv(word), fields.check_hash(word)), []).append(number)
            found = {}
            for bucket in range(16):
                words, hashes = self.index.words(partition, bucket)
                self.assertEqual(list(words), sorted(words))
                self.assertTrue(all(h % 16 == bucket for h in hashes))
                found |= {pair: list(rows) for pair, rows in words.items()}
            self.assertEqual(found, expected)

    def test_words_match_on_both_hashes(self):
        self.assertEqual(fields.fnv("costarring"), fields.fnv("liquid"))
        self.assertEqual([self.index.rows("CA")[n]["title"] for n in self.index.find("CA", "costarring")], ["Costarring Dancer"])
        self.assertEqual(self.index.find("CA", "liquid"), [])
        titles = [r["title"] for r in self.index.rows("NY")]
        self.assertEqual([[titles[n] for n in self.index.find("NY", w)] for w in ("costarring", "liquid")],
                         [["Costarring Singer"], ["Liquid Waste Driver", "Liquid Handler"]])
        self.assertEqual((len(self.index.find("CA", "nurse")), len(self.index.find("CA", "registered"))), (8, 4))

    def test_place_table_holds_towns_without_jobs(self):
        columns = self.index.columns("OH")
        position = columns["place_hash"].index(fields.fnv("yellow springs"))
        self.assertEqual(columns["place_check"][position], fields.check_hash("yellow springs"))
        self.assertNotIn(position + 1, columns["place"])
        line = next(l.split("\t") for l in SOURCE["census"]["places"] if "\tYellow Springs village\t" in l)
        for got, stated in zip(columns["lat_lon"][2 * position : 2 * position + 2], line[-2:]):
            self.assertAlmostEqual(got, float(stated), places=5)
        self.assertEqual(self.index.columns("REMOTE")["place_hash"], ())
        self.assertGreater(len(self.index.columns("NC")["place_hash"]), 0)

    def test_employers(self):
        employers = {e["name"]: e for e in self.index.employers()}
        self.assertEqual(employers["Acme Widgets"], {
            "name": "Acme Widgets", "jobs_link": "https://job-boards.greenhouse.io/acmewidgets",
            "partitions": {
                "OH": [3, "Recent postings: 3 machinist. Towns: 1 cincinnati, 1 cleveland, 1 columbus. Newest: 2026-12-25. Pay: $25 - $32 per hour"],
                "TX": [2, "Recent postings: 2 machinist. Towns: 1 austin, 1 dallas. Newest: 2026-12-26. no pay in our index"],
            },
        })
        self.assertEqual(list(employers["Examplemart"]["partitions"]), ["OH", "UNKNOWN"])
        self.assertEqual(employers["Examplemart"]["partitions"]["OH"][0], 26)
        self.assertIsNone(employers["Tenfold Hotels"]["jobs_link"])

    def test_pay_and_unknown_town(self):
        cafe = self.by_slug("NY", "cafe")["cafe"]
        self.assertEqual((cafe["title"], cafe["pay"]), ("Café Server ☕", "$17.00 per hour plus tips, paid weekly, with a further yearl"))
        buses = self.by_slug("MO", "bus-")
        self.assertEqual(len({r["town"] for r in buses.values()}), 1)
        welders = self.by_slug("OH", "welder-")
        self.assertEqual([slug for slug, r in sorted(welders.items()) if r["town"] == 0], ["welder-7", "welder-8"])


class Guesses(BuildCase):
    def test_employer_guess_uses_published_rows_only(self):
        old = [job(f"old-{i}", location="Fresno, CA", posted="2026-10-01T10:00:00Z") for i in range(200)]
        new = [job(f"new-{i}", location="Dallas, TX") for i in range(20)]
        index = self.build([*old, *new, job("guess", location="Store 9"), job("us", location="US"), job("blank", location=None)])
        self.assertEqual({p: n for p, n in index.meta["partitions"].items() if n}, {"TX": 2, "UNKNOWN": 2})
        # 20 postings of one title are one job but 20 votes
        self.assertEqual(sorted((r["place"], r["postings"], r["flags"]) for r in index.rows("TX")), [("Dallas, TX", 20, 0), ("Store 9", 1, 128)])

    def guess(self, votes, **asked):
        rows = [job(f"{place}-{i}", title=f"Job {i}", company=company, location=place)
                for company, place, count in votes for i in range(count)]
        index = self.build([*rows, job("guess", **asked)])
        return [p for p in fields.PARTITIONS for r in index.rows(p) if r["url"].endswith("/guess")]

    def test_employer_guess_limits(self):
        asked = {"location": "Store 9"}
        self.assertEqual(self.guess([("Testmart", "Dallas, TX", 19)], **asked), ["UNKNOWN"])
        self.assertEqual(self.guess([("Testmart", "Dallas, TX", 20)], **asked), ["TX"])
        self.assertEqual(self.guess([("Testmart", "Dallas, TX", 19), ("Testmart", "Fresno, CA", 1)], **asked), ["TX"])
        self.assertEqual(self.guess([("Testmart", "Dallas, TX", 18), ("Testmart", "Fresno, CA", 1)], **asked), ["UNKNOWN"])
        self.assertEqual(self.guess([("Testmart", "Dallas, TX", 37), ("Testmart", "Fresno, CA", 3)], **asked), ["UNKNOWN"])

    def test_town_guess_limits(self):
        asked = {"location": "Springfield", "company": "Elsewhere"}
        ohio, illinois = ("Testmart", "Springfield, OH"), ("Testmart", "Springfield, IL")
        self.assertEqual(self.guess([(*ohio, 19)], **asked), ["UNKNOWN"])
        self.assertEqual(self.guess([(*ohio, 18), (*illinois, 2)], **asked), ["OH"])
        self.assertEqual(self.guess([(*ohio, 17), (*illinois, 3)], **asked), ["UNKNOWN"])

    def test_section_without_a_state_gets_its_towns_state(self):
        rows = [job(i, title=f"Job {i}", location="Los Angeles, CA") for i in range(20)]
        index = self.build([*rows, job("two", title="Two Places", location="Los Angeles; Dayton, OH")])
        [ohio] = index.rows("OH")
        [california] = [r for r in index.rows("CA") if r["title"] == "Two Places"]
        self.assertEqual((ohio["group"], california["flags"]), (california["group"], 0))
        self.assertEqual({r["town"] for r in index.rows("CA")}, {california["town"]})
        self.assertGreater(california["town"], 0)

    def test_no_place_given_is_no_workplace(self):
        rows = [job(i, title=f"Role {i}", location="Dayton, OH") for i in range(20)]
        places = {"N/A": 0, "Unknown": 0, "Not specified": 0, "To Be Determined": 0, "Multiple Locations": 0, "USA only": 0, "Any location": 0, "TBD": 0,
                  "Store 9": 1, "Main campus": 1, "A Street": 1}
        for place, inferred in places.items():
            with self.subTest(place):
                index = self.build([*rows, job(99, title="Clerk", location=place)])
                found = {p: [r["flags"] & 128 for r in index.rows(p) if r["url"].endswith("/99")] for p in ("OH", "UNKNOWN")}
                self.assertEqual(found, {"OH": [128], "UNKNOWN": []} if inferred else {"OH": [], "UNKNOWN": [0]})

    def test_a_remote_row_gets_no_inferred_state(self):
        rows = [job(i, title=f"Role {i}", location="Dayton, OH") for i in range(20)] + [job(99, title="Clerk", location="Store 9", workplace_type="remote")]
        index = self.build(rows)
        self.assertEqual([(r["url"], r["flags"] & 128) for r in index.rows("REMOTE")], [("https://jobs.example.com/99", 0)])
        self.assertNotIn("https://jobs.example.com/99", [r["url"] for r in index.rows("OH")])

    def test_rows_naming_two_states_do_not_vote(self):
        self.assertEqual(self.guess([("Testmart", "Dallas, TX; Fresno, CA", 30)], location="Store 9"), ["UNKNOWN"])


class LongText(unittest.TestCase):
    def test_outside_text_is_read_in_steady_time(self):
        # 200,000 characters: a rule that starts over at every match needs half a minute or more here
        for text in ("not remote ", "US ", "Ohio, ", "NE ", "new ", "- ", "remote - ", "united states of ", "OH | ", "Ohio 45402, ", "Ohio 45402-", "Ohio 45402; "):
            for long in ("Dayton " + text * (200_000 // len(text)) + "X", text * (200_000 // len(text))):
                with self.subTest(text):
                    began = time.process_time()
                    fields.is_remote(None, None, long, long)
                    fields.is_hybrid(None, long, long)
                    fields.states_in(long)
                    fields.find_town(long, {"dayton"}, "OH")
                    fields.find_town(long, {"ohio", "york"}, "OH")
                    fields.states_in(long, {"zz": "OH"})
                    fields.names_workplace(long)
                    fields.title_key(long)
                    self.assertLess(time.process_time() - began, 8)

    def test_country_words_at_the_ends(self):
        for part, key in (("US Dayton USA", "dayton"), ("United States of America", ""), ("United States of", "of"), ("USA US Dayton United States US", "dayton"),
                          ("Dayton US X", "dayton us x"), ("us", ""), ("Columbus", "columbus")):
            self.assertEqual(fields.part_key(part), key, part)


class Dates(BuildCase):
    def row(self, index, partition="OH"):
        rows = index.rows(partition)
        self.assertEqual(len(rows), 1)
        return rows[0]

    def test_date_only_today_is_found_now_and_later(self):
        index = self.build([job(1, posted="2026-12-29")])
        self.assertEqual((self.row(index)["minute"], self.row(index)["posted"], self.row(index)["flags"]), (43200, "2026-12-29", 32))
        entry = self.entry("https://jobs.example.com/1")
        self.assertEqual((entry["first_posted"].isoformat(), entry["first_posted_date_only"]), ("2026-12-29T12:00:00+00:00", True))
        # 14 days later at 10:00: noon is 16 days and 2 hours after that build's start of window
        index = self.build([job(1, posted="2026-12-29")], ledger=self.new_ledger, now=seconds("2027-01-12T10:00:00Z"))
        self.assertEqual(self.row(index)["minute"], (16 * 24 + 2) * 60)

    def test_date_forms(self):
        forms = {
            "2026-12-20T00:00:00": "2026-12-20", "2026-12-20T00:00:00-08:00": "2026-12-20", "2026-12-20 00:00:00.000+00": "2026-12-20",
            "2026-12-20": "2026-12-20", "2026-12-20T22:30:00-05:00": "2026-12-21T03:30Z", "2026-12-20T22:30:00": "2026-12-20T22:30Z",
            "2026-12-20T00:00:01.5+00:00": "2026-12-20T00:00Z", "2026-12-20T10:15:59.999Z": "2026-12-20T10:15Z",
        }
        for text, shown in forms.items():
            with self.subTest(text):
                self.assertEqual(self.row(self.build([job(1, posted=text)]))["posted"], shown)
        with self.assertRaisesRegex(BuildError, "no posting"):
            self.build([job(1, posted="soon"), job(2, posted="2026-13-40"), job(3, posted=None)])

    def test_same_day_the_time_wins(self):
        for first, second in (("2026-12-20", "2026-12-20T15:30:00Z"), ("2026-12-20T15:30:00Z", "2026-12-20")):
            self.build([job(1, posted=first)])
            row = self.row(self.build([job(1, posted=second)], ledger=self.new_ledger))
            self.assertEqual((row["posted"], row["flags"]), ("2026-12-20T15:30Z", 0))
            self.assertFalse(self.entry("https://jobs.example.com/1")["first_posted_date_only"])

    def test_redated_after_more_than_seven_days(self):
        for posted, flags in (("2026-12-17T10:00:00Z", 0), ("2026-12-17T10:00:01Z", 64)):
            self.build([job(1, posted="2026-12-10T10:00:00Z")], now=seconds("2026-12-11T00:00:00Z"))
            row = self.row(self.build([job(1, posted=posted)], ledger=self.new_ledger))
            self.assertEqual((row["posted"], row["flags"]), ("2026-12-10T10:00Z", flags))

    def test_hybrid_is_read_from_words_only_when_the_workplace_is_empty(self):
        for workplace, flag in ((None, 16), ("", 16), ("hybrid", 16), ("unknown", 0), ("onsite", 0)):
            with self.subTest(workplace):
                row = self.row(self.build([dict(job(1, posted="2026-12-20T10:00:00Z"), title="Hybrid Analyst", workplace_type=workplace)]))
                self.assertEqual(row["flags"] & 16, flag)

    def test_a_date_corrected_to_an_earlier_day_is_taken(self):
        rows = [job(1, posted="2026-12-20T10:00:00Z"), job(2, title="Cook")]
        for posted, shown in (("2026-12-15T09:00:00Z", "2026-12-15T09:00Z"), ("2026-12-14", "2026-12-14")):
            self.build([job(1, posted="2026-12-20T10:00:00Z"), job(2, title="Cook")])
            rows[0]["posted_at"] = posted
            index = self.build(rows, ledger=self.new_ledger)
            self.assertIn((shown, 32 if len(shown) == 10 else 0), [(r["posted"], r["flags"]) for r in index.rows("OH") if r["url"].endswith("/1")])
            self.assertEqual(self.entry("https://jobs.example.com/1")["first_posted"].strftime("%Y-%m-%d"), shown[:10])
        rows[0]["posted_at"] = "2026-11-20T10:00:00Z"
        self.build([job(1, posted="2026-12-20T10:00:00Z"), job(2, title="Cook")])
        self.assertEqual(self.row(self.build(rows, ledger=self.new_ledger))["url"], "https://jobs.example.com/2", "now over 30 days old")
        self.assertEqual(self.entry("https://jobs.example.com/1")["first_posted"].strftime("%Y-%m-%d"), "2026-11-20")

    def test_the_earliest_date_of_repeated_rows_counts(self):
        def twice(first, last):
            return [job(1, posted=first, fetched_at="2026-12-28T01:00:00Z"), job(1, posted=last, fetched_at="2026-12-29T01:00:00Z")]
        for first, last, shown, flags in (
            ("2026-12-05T10:00:00Z", "2026-12-27T10:00:00Z", "2026-12-05T10:00Z", 64), ("2026-12-27T10:00:00Z", "2026-12-26T10:00:00Z", "2026-12-26T10:00Z", 0),
            ("2026-12-20", "2026-12-20T15:30:00Z", "2026-12-20T15:30Z", 0), ("2026-12-20T15:30:00Z", "2026-12-20", "2026-12-20T15:30Z", 0),
            (None, "2026-12-20", "2026-12-20", 32),
        ):
            with self.subTest((first, last)):
                row = self.row(self.build(twice(first, last)))
                self.assertEqual((row["posted"], row["flags"], row["postings"]), (shown, flags, 1))
        for first, last in (("2026-12-29T02:00:00+02:00", "2026-12-29T01:00:00+00:00"), ("2026-12-29T01:00:00Z", "2026-12-29T01:00:00.500Z"), ("soon", "2026-12-28T01:00:00Z")):
            for order in (1, -1):
                rows = [job(1, title="Earlier Clerk", fetched_at=first), job(1, title="Latest Clerk", fetched_at=last)][::order]
                self.assertEqual(self.row(self.build(rows))["title"], "Latest Clerk", (first, last))
        self.build([*twice("2026-11-05", "2026-12-27"), job(2, title="Cook")])
        self.assertEqual(self.entry("https://jobs.example.com/1")["first_posted"].strftime("%Y-%m-%d"), "2026-11-05")

    def test_old_job_with_a_new_date_stays_out(self):
        rows = [job(1, posted="2026-10-01T10:00:00Z"), job(2)]
        self.build(rows)
        rows[0]["posted_at"] = "2026-12-28T10:00:00Z"
        self.assertEqual(self.row(self.build(rows, ledger=self.new_ledger))["url"], "https://jobs.example.com/2")

    def test_known_row_that_loses_its_date(self):
        self.build([job(1), job(2)], now=NOW - DAY)
        for posted in (None, "2027-02-01"):
            index = self.build([job(1, posted=posted), job(2), job(3, posted=None)], ledger=self.new_ledger)
            self.assertEqual(self.row(index)["url"], "https://jobs.example.com/2")
            entry = self.entry("https://jobs.example.com/1")
            self.assertEqual([entry[k].isoformat() for k in ("first_seen", "last_seen", "first_posted")],
                             ["2026-12-28T08:00:00+00:00", "2026-12-29T08:00:00+00:00", "2026-12-20T10:00:00+00:00"])
            undated = self.entry("https://jobs.example.com/3")
            self.assertEqual((undated["first_seen"].isoformat(), undated["first_posted"]), ("2026-12-29T08:00:00+00:00", None))

    def test_unchanged_snapshot_rebuilt_for_four_days(self):
        options = {}
        for day in range(4):
            index = self.build([job(1)], now=NOW + day * DAY, **options)
            options = {"ledger": self.new_ledger}
            self.assertEqual(index.meta["source_snapshot_at"], "2026-12-29T06:30:00Z")
            self.assertEqual(index.meta["ledger_began"], "2026-12-29T08:00:00Z")
        self.assertEqual(index.meta["built_at"], "2027-01-01T08:00:00Z")
        entry = self.entry("https://jobs.example.com/1")
        self.assertEqual((entry["first_seen"].day, entry["last_seen"].day), (29, 1))


class FirstSeen(BuildCase):
    """Contract section 1, "First seen", "Effective date" and "Undated postings"."""

    OLD = {"title": "Old Clerk", "posted": "2026-10-01T09:00:00Z"}  # too old to publish

    def dates(self, rows, **options):
        return {r["url"].rsplit("/", 1)[1]: (r["posted"], r["own_date"], r["flags"]) for r in self.build(rows, **options).rows("OH")}

    def first_seen(self, number=1):
        return self.entry(f"https://jobs.example.com/{number}")["first_seen"].strftime("%Y-%m-%dT%H:%M:%SZ")

    def test_the_time_in_the_uuid(self):
        for uuid, seen in {
            "01a28b23-9659-75a7-a6ee-1e760a8b11f6": "2026-12-18T21:51:35Z",  # a real one: 0x01a28b239659 ms
            "01A28B23965975A7A6EE1E760A8B11F6": "2026-12-18T21:51:35Z",
            "01a28b23-9659-45a7-a6ee-1e760a8b11f6": None,  # version 4
            "01941f29-7818-75a7-a6ee-1e760a8b11f6": None,  # 2024-12-31T23:59:59Z
            "01a2c0d0-37e8-75a7-a6ee-1e760a8b11f6": None,  # a second after the build
            "01a28b23-9659-75a7": None, "not a uuid": None, "": None, None: None,
        }.items():
            with self.subTest(uuid):
                self.build([job(1, uuid=uuid)])
                self.assertEqual(self.first_seen(), seen or "2026-12-29T08:00:00Z")

    def test_the_earliest_of_ledger_build_and_source(self):
        self.build([job(1, seen="2026-12-20T12:00:00Z"), job(2, title="Cook")])
        self.assertEqual((self.first_seen(1), self.first_seen(2)), ("2026-12-20T12:00:00Z", "2026-12-29T08:00:00Z"))
        rows = [job(1, seen="2026-12-25T12:00:00Z"), job(2, title="Cook", seen="2026-12-21T12:00:00Z")]
        self.build(rows, ledger=self.new_ledger, now=NOW + DAY)
        self.assertEqual((self.first_seen(1), self.first_seen(2)), ("2026-12-20T12:00:00Z", "2026-12-21T12:00:00Z"))
        twice = [job(1, seen="2026-12-25T12:00:00Z"), job(1, seen="2026-12-23T12:00:00Z", fetched_at="2026-12-28T06:30:00Z")]
        self.build(twice)
        self.assertEqual(self.first_seen(), "2026-12-23T12:00:00Z")

    def test_the_earlier_of_the_date_and_first_seen(self):
        for posted, seen, wanted in (
            ("2026-12-20T10:00:00Z", "2026-12-20T12:00:00Z", ("2026-12-20T10:00Z", 0, 0)),
            ("2026-12-20T10:00:00Z", "2026-12-19T12:00:00Z", ("2026-12-19T12:00Z", "2026-12-20T10:00Z", 0)),
            ("2026-12-27T10:00:00Z", "2026-12-20T10:00:00Z", ("2026-12-20T10:00Z", "2026-12-27T10:00Z", 0)),
            ("2026-12-27T10:00:00Z", "2026-12-20T09:59:59Z", ("2026-12-20T09:59Z", "2026-12-27T10:00Z", 64)),
            # a date without a time: noon only stands in for it
            ("2026-12-20", "2026-12-20T00:00:00Z", ("2026-12-20", 0, 32)), ("2026-12-20", "2026-12-19T23:59:59Z", ("2026-12-19T23:59Z", "2026-12-20", 0)),
        ):
            with self.subTest((posted, seen)):
                self.assertEqual(self.dates([job(1, posted=posted, seen=seen)]), {"1": wanted})

    def test_a_job_first_seen_over_30_days_ago_stays_out_whatever_its_date(self):
        rows = [job(1, posted="2026-12-28T10:00:00Z", seen="2026-11-29T07:59:59Z"), job(2, title="Cook", posted="2026-12-28T10:00:00Z", seen="2026-11-29T08:00:00Z")]
        self.assertEqual(self.dates(rows), {"2": ("2026-11-29T08:00Z", "2026-12-28T10:00Z", 64)})

    def test_undated_jobs_need_a_source_read_for_over_seven_days(self):
        undated = job(1, posted=None, seen="2026-12-27T10:00:00Z")
        known = {**self.OLD, "seen": "2026-12-20T09:59:59Z"}
        other = job(3, title="Cook", company="Other")
        shown = ("2026-12-27T10:00Z", None, 0)
        for row, published in (
            (job(2, **known), True), (job(2, **known, company=" TESTMART "), True),
            (job(2, **known, company="\u00a0testmart\u2003"), True),  # any white space, as for the employer key
            (job(2, **{**known, "seen": "2026-12-20T10:00:00Z"}), False),  # exactly 7 days
            (job(2, **{**known, "posted": None}), True),  # the other row needs no date either
            (job(2, **known, company="Testmart Two"), False), (job(2, **known, ats_type="workday"), False),
        ):
            with self.subTest(row):
                self.assertEqual(self.dates([undated, row, other]).get("1"), shown if published else None)
        nameless = [job(1, posted=None, company="", seen="2026-12-27T10:00:00Z"), job(2, **known, company=""), other]
        self.assertNotIn("1", self.dates(nameless))

    def test_an_undated_job_keeps_its_first_day_and_then_ages_out(self):
        rows = [job(1, posted=None, seen="2026-12-27T10:00:00Z"), job(2, **self.OLD, seen="2026-10-01T10:00:00Z"), job(3, title="Cook", posted="2027-01-10")]
        self.build([rows[0], rows[1], job(4, title="Baker")])
        self.assertEqual(self.dates(rows, ledger=self.new_ledger, now=seconds("2027-01-26T10:00:00Z"))["1"], ("2026-12-27T10:00Z", None, 0))
        self.assertNotIn("1", self.dates(rows, ledger=self.new_ledger, now=seconds("2027-01-26T10:00:01Z")))

    def test_an_undated_job_that_gets_a_date_or_loses_it(self):
        old = job(2, **self.OLD, seen="2026-10-01T10:00:00Z")
        undated, dated = job(1, posted=None, seen="2026-12-20T10:00:00Z"), job(1, posted="2026-12-28T10:00:00Z", seen="2026-12-20T10:00:00Z")
        self.build([undated, old, job(3, title="Cook")])
        self.assertEqual(self.dates([dated, old], ledger=self.new_ledger), {"1": ("2026-12-20T10:00Z", "2026-12-28T10:00Z", 64)})
        # the date it once gave is still the employer's
        self.build([job(1, posted="2026-12-19T10:00:00Z", seen="2026-12-20T10:00:00Z"), old])
        self.assertEqual(self.dates([undated, old], ledger=self.new_ledger), {"1": ("2026-12-19T10:00Z", 0, 0)})

    def test_facts_of_an_undated_job(self):
        self.build([job(1, seen="2026-12-20T12:00:00Z")])
        rows = [job(2, posted=None, seen="2027-01-02T07:00:00Z", description="Pays $20 per hour. Responsibilities: bake"), job(3, **self.OLD, seen="2026-10-01T10:00:00Z")]
        old = self.new_ledger
        [row] = self.build(rows, ledger=old, now=NOW + 5 * DAY).rows("OH")
        for unusable in ("", "soon", "0000-00-00", "2025-13-40", "2027-03-01"):
            rows[0]["posted_at"] = unusable
            [same] = self.build(rows, ledger=old, now=NOW + 5 * DAY).rows("OH")
            self.assertEqual(same, row, unusable)
        # job 1 is gone, but without a date it cannot be told whether 2 is the same posting at a new address
        self.assertEqual((row["earlier"], row["pay_seen"], row["duties_seen"]), (None, 1, 1))


class Ledger(BuildCase):
    def update(self, old, now, seen):
        """seen: {hash: (earliest, date only)}"""
        con = duckdb.connect()
        con.execute("create table source(url_hash varchar, earliest bigint, earliest_date_only boolean, posting_key varchar, source_first_seen bigint)")
        for name, (earliest, earliest_date_only) in seen.items():
            con.execute("insert into source values (?, ?, ?, null, null)", [name, earliest, earliest_date_only])
        ledgers.update(con, old, now)
        return con.sql("select * from ledger order by url_hash").to_arrow_table()

    def test_present_for_200_days_then_redated(self):
        table, start = ledgers.empty(), 1_000_000_000
        for day in range(0, 201, 10):
            table = self.update(table, start + day * DAY, {"b": (start - DAY, False), **({"a": (start, False)} if day == 0 else {})})
            self.assertEqual("a" in table.column("url_hash").to_pylist(), day <= 180)
        table = self.update(table, start + 201 * DAY, {"b": (start + 200 * DAY, False)})
        self.assertEqual(table.to_pylist(), [{"url_hash": "b", "first_seen": start, "first_posted": start - DAY,
                                              "last_seen": start + 201 * DAY, "first_posted_date_only": False, "posting_key": None}])

    def test_file_format(self):
        self.build([job(2), job(1), job(3, posted=None)])
        table = pq.read_table(self.new_ledger)
        self.assertEqual(table.schema.names, ["url_hash", "first_seen", "first_posted", "last_seen", "first_posted_date_only", "posting_key"])
        hashes = table.column("url_hash").to_pylist()
        self.assertEqual(hashes, sorted(hashlib.sha256(f"https://jobs.example.com/{n}".encode()).hexdigest() for n in (1, 2, 3)))

    def test_began_is_kept(self):
        index, _ = build_fixture(SOURCE, self.work())
        self.assertEqual(Index(index).meta["ledger_began"], "2026-12-01T08:00:00Z")

    def test_other_files_are_refused(self):
        make_fixture.write_input(SOURCE, self.folder / "input")
        with self.assertRaisesRegex(ValueError, "not a router ledger"):
            self.build([job(1)], ledger=self.folder / "input/all.parquet")


LONG = "Our kitchen opens at five and closes at two. Uniforms and meals are free. " * 3  # 225 characters, no pay, no duties


class PostingFacts(BuildCase):
    """Contract section 1, "Posting facts"."""

    def later(self, days, rows):
        """Another build, `days` after the fixture's, on the ledger of the one before."""
        return self.build(rows, ledger=self.new_ledger, now=NOW + round(days * DAY))

    def earlier(self, index, partition="OH"):
        return {r["url"].rsplit("/", 1)[1]: r["earlier"] for r in index.rows(partition)}

    def test_fixture(self):
        index = Index(FIXTURES / "index")
        facts = {r["url"].rsplit("/", 1)[1]: (r["earlier"], r["towns"], r["states"], r["pay_seen"], r["location_seen"], r["duties_seen"])
                 for p in ("UT", "NV", "UNKNOWN") for r in index.rows(p) if r["employer"] == "Factual Foods"}
        self.assertEqual(facts, {
            "facts-again": (1, 1, 1, 2, 1, 1), "facts-twin-1": (0, 1, 1, 1, 1, 0), "facts-start": (None, 1, 1, 0, 1, 2),
            "facts-baker-1": (0, 4, 2, 0, 1, 1), "facts-baker-2": (0, 4, 2, 0, 1, 0), "facts-baker-3": (0, 4, 2, 0, 1, 0),
            "facts-baker-4": (0, 4, 2, 0, 1, 0), "facts-baker-5": (0, 4, 2, 0, 1, 0),
            "facts-nowhere": (None, 4, 2, 0, 2, 0), "facts-unknown": (0, 4, 2, 0, 0, 0),
        })

    def test_no_history_yet(self):
        index = self.build([job(1), job(2, title="Baker")])
        self.assertEqual(self.earlier(index), {"1": None, "2": None})
        self.assertEqual(index.meta["earlier_since"], "2026-12-29T08:00:00Z")
        index = self.later(1, [job(1), job(3, title="Cook", posted="2026-12-30T07:00:00Z")])
        # 1 was there when watching began; 3 came later and nothing was seen before it
        self.assertEqual(self.earlier(index), {"1": None, "3": 0})
        self.assertEqual(index.meta["earlier_since"], "2026-12-29T08:00:00Z")

    def test_new_url_after_a_gap(self):
        self.build([job(1)])
        self.later(3, [job(9, title="Baker")])
        again = job(2, title=" CASHIER ", company="testmart", location="Dayton,  OH", posted="2027-01-03T07:00:00Z", employment_type="PART_TIME")
        self.assertEqual(self.earlier(self.later(5, [again])), {"2": 1})
        third = job(3, posted="2027-01-08T07:00:00Z")
        self.assertEqual(self.earlier(self.later(10, [third])), {"3": 2})

    def test_other_title_employer_or_place_is_another_posting(self):
        self.build([job(1)])
        new = {"posted": "2027-01-02T07:00:00Z"}
        index = self.later(5, [job(2, title="Head Cashier", **new), job(3, company="Other", **new), job(4, location="Columbus, OH", **new)])
        self.assertEqual(self.earlier(index), {"2": 0, "3": 0, "4": 0})

    def test_openings_listed_at_the_same_time_are_not_earlier_ones(self):
        self.build([job(1)])
        both = [job(1), job(2, posted="2026-12-31T07:00:00Z")]
        [row] = self.later(3, both).rows("OH")
        self.assertEqual((row["url"][-1], row["postings"], row["earlier"]), ("2", 2, 0))
        # once the older one is gone it counts; the newer one going leaves the older with nothing before it
        self.assertEqual(self.earlier(self.later(6, both[1:])), {"2": 1})
        self.build([job(1)])
        self.later(3, both)
        self.assertEqual(self.earlier(self.later(6, both[:1])), {"1": None})

    def test_one_missed_collection_is_not_a_disappearance(self):
        self.build([job(1)])
        new = job(2, posted="2026-12-30T07:00:00Z")
        self.assertEqual(self.earlier(self.later(1.5, [new])), {"2": 0})  # exactly 36 hours
        self.assertEqual(self.earlier(self.later(1.6, [new])), {"2": 1})
        [row] = self.later(2, [job(1), new]).rows("OH")
        self.assertEqual(row["earlier"], 0)

    def test_a_posting_that_only_moved_address_keeps_its_date(self):
        self.build([job(1), job(3, title="Baker", posted=None)])
        index = self.later(5, [job(2), job(4, title="Baker", posted="2027-01-02T07:00:00Z")])
        self.assertEqual(self.earlier(index), {"2": 0, "4": 0})  # the same day; and an earlier one without a date

    def test_no_place_or_employer_cannot_be_compared(self):
        self.build([job(1, location="Multiple Locations"), job(2, company=""), job(3, location="Plant 9")])
        new = {"posted": "2027-01-02T07:00:00Z"}
        index = self.later(5, [job(4, location="Multiple Locations", **new), job(5, company="", **new), job(6, location="Plant 9", **new)])
        self.assertEqual(self.earlier(index, "UNKNOWN"), {"4": None, "6": 1})
        self.assertEqual(self.earlier(index), {"5": None})
        self.assertEqual([(r["towns"], r["states"]) for r in index.rows("OH")], [(0, 0)])

    def test_a_ledger_from_before_keys(self):
        self.build([job(1), job(2, title="Baker")])
        table = pq.read_table(self.new_ledger).drop_columns(["posting_key"])
        old = self.folder / "old-format.parquet"
        pq.write_table(table.replace_schema_metadata({"ledger_began": str(NOW)}), old)
        index = self.build([job(2, title="Baker"), job(3, posted="2026-12-31T07:00:00Z")], ledger=old, now=NOW + 3 * DAY)
        # 1 had gone before keys were kept, so nothing is claimed about 3
        self.assertEqual(self.earlier(index), {"2": None, "3": None})
        self.assertEqual((index.meta["ledger_began"], index.meta["earlier_since"]), ("2026-12-29T08:00:00Z", "2027-01-01T08:00:00Z"))
        index = self.later(8, [job(3, posted="2026-12-31T07:00:00Z"), job(4, title="Baker", posted="2027-01-05T07:00:00Z")])
        self.assertEqual(self.earlier(index), {"3": None, "4": 1})
        self.assertEqual(index.meta["earlier_since"], "2027-01-01T08:00:00Z")

    def test_history_reaches_back_180_days_at_most(self):
        self.build([job(1), job(2, title="Baker")])
        self.later(100, [job(2, title="Baker"), job(9, title="Cook", posted="2027-04-01T07:00:00Z")])
        index = self.later(200, [job(3, posted="2027-07-16T07:00:00Z")])
        self.assertEqual(index.meta["earlier_since"], "2027-01-18T08:00:00Z")
        self.assertEqual(self.earlier(index), {"3": 0})  # 1 was dropped 180 days after it was last seen

    def test_places_of_one_title(self):
        places = ["Dayton, OH", "Columbus, OH", "Boise, ID; Austin, TX", "Remote", "Dayton, Ohio", "OH"]
        rows = [job(n, location=place) for n, place in enumerate(places)]
        rows += [job(10, title="Baker"), job(11, company="Other"), job(12, title="cashier", location="Houston, TX", employment_type="PART_TIME")]
        index = self.build(rows)
        found = {r["url"].rsplit("/", 1)[1]: (r["towns"], r["states"]) for p in ("OH", "ID", "TX", "REMOTE") for r in index.rows(p)}
        # Dayton, Columbus, Boise, Austin and Houston, in OH, ID and TX
        self.assertEqual(found, {**{str(n): (5, 3) for n in (0, 1, 2, 3, 4, 5, 12)}, "10": (1, 1), "11": (1, 1)})

    def test_a_town_of_two_names_counts_once_and_a_guessed_state_not_at_all(self):
        rows = [job(n, location=place, company="Twice") for n, place in enumerate(["Ventura, CA", "San Buenaventura, CA"])]
        rows += [job(100 + n, title=f"Clerk {n}", location="OH") for n in range(20)] + [job(200, location="Store 5")]
        index = self.build(rows)
        self.assertEqual({(r["towns"], r["states"]) for r in index.rows("CA")}, {(1, 1)})
        [guessed] = [r for r in index.rows("OH") if r["title"] == "Cashier"]
        self.assertEqual((guessed["flags"] & 128, guessed["towns"], guessed["states"], guessed["location_seen"]), (128, 0, 0, 0))

    def test_every_town_a_posting_names_counts(self):
        wanted = {
            "Columbus, OH; Dayton, OH": (2, 1), "Dayton / Kettering, OH": (2, 1), "Dayton, OH, Columbus, OH, Austin, TX": (3, 2),
            "Austin, TX, Dayton, OH": (2, 2), "Dayton, OH; Dayton, Ohio": (1, 1), "The Bronx, Bronx, NY": (1, 1), "Brooklyn, New York, NY": (1, 1),
            "New York, NY; Brooklyn, NY": (2, 1), "Winston-Salem, NC": (1, 1), "Dayton, OH | Boise, ID": (2, 2), "Ohio": (0, 1),
            # towns that hold the name of a state
            "Kansas City, MO, St. Louis, MO, Dallas, TX": (3, 2), "Washington, MO, St. Louis, MO, Dallas, TX": (3, 2),
        }
        index = self.build([job(n, title=f"Cashier {n}", location=place) for n, place in enumerate(wanted)])
        found = {r["place"]: (r["towns"], r["states"]) for p in ("OH", "TX", "NY", "NC", "ID", "MO") for r in index.rows(p)}
        self.assertEqual(found, wanted)
        # the one town that near and the summaries use is still the first
        self.assertEqual(fields.find_town("Columbus, OH; Dayton, OH", TOWNS["OH"], "OH"), "columbus")

    def test_posting_key_joins_white_space_as_the_contract_says(self):
        def key(text):
            return hashlib.sha256(text.encode()).hexdigest()[:16]

        plain = key("cashier\ntest mart\ndayton, oh")
        spaced = {"title": "\x0b Cashier\t", "company": "Test\x0b\x0c \r\nMart", "location": " Dayton,  OH\n"}
        self.build([job(1, company="Test Mart"), job(2, **spaced), job(3, title="\x0b"), job(4, location=" \t")])
        self.assertEqual([self.entry(f"https://jobs.example.com/{n}")["posting_key"] for n in (1, 2, 3, 4)], [plain, plain, None, None])
        self.assertEqual(make_fixture.posting_key("Cashier", "Test Mart", "Dayton, OH"), plain)
        self.assertEqual(make_fixture.posting_key(*spaced.values()), plain)
        self.assertIsNone(make_fixture.posting_key("\x0b", "Test Mart", "Dayton, OH"))

    def details(self, texts, **more):
        """What is seen in each text; 1 posting in 20 of the job system has a pay field, which is just enough."""
        rows = [job(n, title=f"Baker {n}", description=text) for n, text in enumerate(texts)]
        rows += [job(100 + n, title=f"Other {n}") for n in range(18 * len(texts))]
        rows += [job(5000 + n, title=f"Paid {n}", salary_summary="$20 an hour") for n in range(len(texts))]
        found = {r["title"]: r for r in self.build(rows).rows("OH")}
        return [found[f"Baker {n}"] for n in range(len(texts))]

    def test_pay_stated_not_stated_not_checked(self):
        wanted = [
            ("Pays $18.50 per hour.", 1), ("$18-$21/hr", 1), ("From $52,000 a year", 1), ("$90k - $110k annually", 1),
            ("Pay Range: $15.16 - $22.00", 1), ("The base salary range for this role is $188,000 to $275,000.", 1),
            (LONG, 2),
            ("Pay: 15.50 hourly.", 1), ("Salary: 50,000 a year.", 1), ("Salary: 50,000 US dollars a year.", 1), ("Salary: USD 50,000 per year.", 1),
            ("$20 hourly", 1), ("$1,000,000 per year", 1), ("$5k a year", 1), ("14.90 USD to 16.13 USD per hour", 1), ("USD 20.08/hour", 1),
            *((LONG + perk, 0) for perk in (
                "Pay plus a $2.00 an hour travel bonus", "Night shift differential: $5.00 per hour", "$10,000 annual benefit allocation",
                "Your eligible pay, plus 50 cents on every $1", "Tuition reimbursement up to $12,000 per year", "Great pay! Sign-on bonus up to $5,000")),
            ("Pay rate: $21.40 per hour\nBonus eligible: No", 1),
            ("$20.00 per hour + $2 shift differential", 1), ("Pay $19.72 - $24.79 per hour (+ Shift Differential)", 1),
            (LONG + "$5,000 sign-on bonus", 0), (LONG + "Up to $1,600 a year for gym costs", 0), (LONG + "Between 14.90 USD and 16.13 USD", 0),
            *((LONG + hint, 0) for hint in (
                "Competitive hourly wage", "Starting at $XX per hour", "Compensation: 65% of billed services", "a base of \u00a332,957", "20 dollars",
                "USD20", "50,000 annually", "60k", "800 a week", "Salary\n52,000", "52,000 starting salary", "55 cents a mile", "Salary band: 01B")),
            # a line break between the word and the amount; earn and earnings; but not the hours, a bonus, meals or tuition
            ("Salary:\n$50,000 - $60,000", 1), ("Earn up to $1,200 a week", 1), ("Weekly earnings\nof $900", 1),
            *((LONG + perk, 0) for perk in ("Pay type: 40 hour week", "Tuition benefit: $10,000 per year", "Competitive pay. Free $15 meals daily.",
                                            "Pay in full, $200 uniform allowance")),
            # any word of pay, any currency and any number like money is enough not to call pay missing
            *((LONG + hint, 0) for hint in (
                "Commission: 65% of billings.", "Sign-on bonus offered.", "Competitive pay, 401(k)", "Competitive salary", "Tips", "Paid weekly", "Unpaid",
                "Earn more with us", "A stipend", "Incentives", "Rates vary", "Overtime", "20 \u20ac", "20.50", "50,000", "50000", "Sueldo", "Grade 7",
                "Compensaci\u00f3n", "See the attached file", "Top drivers make 1500 weekly.", "Time and a half after 40 hours.")),
            (LONG + "Learn to operate 2 ovens in corporate kitchens, 40 hours. Since 1998.", 2),
            (LONG + "24.25 per hour", 0), (LONG + "Pay rate: depends on experience", 0), ("We bake bread.", 0), ("", 0), (None, 0),
        ]
        rows = self.details([text for text, _ in wanted])
        self.assertEqual([(text, r["pay_seen"]) for (text, _), r in zip(wanted, rows)], wanted)
        self.assertEqual({r["pay"] for r in rows}, {""})

    def test_the_text_must_be_long_enough_to_say_pay_is_missing(self):
        letters = "x" * 199
        self.assertEqual([r["pay_seen"] for r in self.details([letters, letters + "x"])], [0, 2])

    def test_pay_is_not_called_missing_where_the_source_has_no_pay_field(self):
        rows = [job(n, title=f"Baker {n}", description=LONG, ats_type="nofield") for n in range(30)]
        # 1 in 20 with a pay field, but only 19 rows; and 1 in 21
        rows += [job(100 + n, title=f"Cook {n}", description=LONG, ats_type="small", salary_min="0" if n else "15") for n in range(19)]
        rows += [job(200 + n, title=f"Clerk {n}", description=LONG, ats_type="rare", salary_min=None if n else "15") for n in range(21)]
        seen = {(r["source"], r["pay_seen"]) for r in self.build(rows).rows("OH")}
        self.assertEqual(seen, {("nofield", 0), ("small", 0), ("small", 1), ("rare", 0), ("rare", 1)})

    def test_duties_stated_not_stated_not_checked(self):
        wanted = [
            ("Responsibilities: mix dough", 1), ("ESSENTIAL FUNCTIONS\nMix dough", 1), ("Job Summary Mixes dough", 1),
            ("What you\u2019ll do: mix dough", 1), ("You will prepare dough", 1), ("The baker is responsible for the ovens", 1),
            ("responsibilities: bake bread.", 1), ("duties: bake", 1), ("- key responsibilities\nbake", 1), ("job summary: bakes", 1),
            ("Packing orders/Labeling products", 0), ("Mix dough.", 0), ("Stock shelves", 0), ("Teaching students", 0), ("Morning shift", 0), ("\u70e4\u9762\u5305", 0), ("see JD", 0),
            ("Description Not Found", 0), ("[[listingLayout]]", 0), ("Now Hiring!", 0), ("a", 0),
            ("**Baker**", 2), ("BAKER - Testmart, Dayton, OH", 2), (" \n", 2),
            ("Click here to view the full job description", 0), (LONG, 0), ("", 2), (None, 0),
            (LONG + "able to perform the essential functions of the job, with or without accommodation", 0), (LONG + "no family responsibilities test", 0),
        ]
        rows = self.details([text for text, _ in wanted])
        self.assertEqual([(text, r["duties_seen"]) for (text, _), r in zip(wanted, rows)], wanted)

    def test_the_text_never_decides_which_row_of_a_url_is_used(self):
        """Rows fetched at the same time: only `details` may change with the text, or with what is looked for in it."""
        pays, silent = "Pays $20 per hour. Responsibilities: bake", "Baker"
        def built(first, second, **patterns):
            rows = [job(1, posted="2026-12-20T10:00:00Z", description=first), job(1, posted="2027-03-01T10:00:00Z", description=second),
                    job(2, title="Baker", location="Austin, TX", description=first), job(2, title="Baker", description=second), job(3, title="Cook")]
            with mock.patch.multiple(fields, STATED=1, **patterns):
                index = self.build(rows)
            found = {(p, r["url"], r["title"], r["posted"], r["group"], r["postings"]) for p in ("OH", "TX") for r in index.rows(p) if index.meta["partitions"].get(p)}
            files = {path: data for path, data in files_of(index.folder).items() if path[:2] != "r/" and path != "meta.json"}
            return found, files, self.new_ledger.read_bytes()
        wanted = built(pays, silent)
        self.assertEqual({row[1][-1] for row in wanted[0]}, {"1", "2", "3"})
        self.assertEqual(built(silent, pays), wanted)
        for pattern in ("(?s).*", "zzzz"):
            self.assertEqual(built(pays, silent, PAY_STATED=pattern, PAY_MENTIONED=pattern, DUTIES_HEADING=pattern, DUTIES_PHRASE=pattern), wanted)

    def test_rows_alike_but_for_the_text_build_the_same_in_any_order(self):
        rows = [job(1, description=text, salary_min=pay) for text in ("Responsibilities: bake", "Bread", None) for pay in ("0", "15", None)]
        self.assertEqual(files_of(self.build(rows).folder), files_of(self.build(rows[::-1]).folder))

    def test_location_stated_not_stated_not_checked(self):
        wanted = {"Dayton, OH": 1, "Ohio": 1, "Remote": 1, "US": 2, "Multiple Locations": 2, "Plant 9": 0, "": 0,
                  "TX, OK, KS, NE, SD, ND, MN": 1}
        index = self.build([job(n, location=place) for n, place in enumerate(wanted)])
        self.assertEqual({r["place"]: r["location_seen"] for p in ("OH", "REMOTE", "UNKNOWN") for r in index.rows(p)}, wanted)

    def test_posting_text_is_not_published(self):
        index = self.build([job(1, description="Responsibilities: guard the zanzibar door")])
        for path, data in files_of(index.folder).items():
            self.assertNotIn(b"zanzibar", data, path)
        self.assertNotIn(b"zanzibar", self.new_ledger.read_bytes())


class Summaries(BuildCase):
    def test_counts(self):
        rows = [job(i, title="Stock Clerk", salary_summary=pay) for i, pay in enumerate(["$9", "$9", "$8", "$8", "$7"])]
        rows = [{**r, "location": f"{i} Main St, Dayton, OH"} for i, r in enumerate(rows)]
        rows += [job(f"t{n}", title=f"Trade{n}", location="Montgomery County, OH") for n in (5, 4, 3, 2, 1)] + [job("symbols", title="***")]
        [employer] = self.build(rows).employers()
        self.assertEqual(employer["partitions"]["OH"], [11, (
            "Recent postings: 5 stock clerk, 1 trade1, 1 trade2, 1 trade3, 1 trade4. Towns: 6 dayton. Newest: 2026-12-20. Pay: $8 | $9")])

    def test_ten_jobs_with_one_date(self):
        rows = [job(i, title=f"Role {9 - i}", posted="2026-12-20", location="Dayton, OH" if i else "Montgomery County, OH") for i in range(10)]
        [employer] = self.build(rows, summary="b").employers()
        shown = " | ".join(f"Role {n} (dayton, 2026-12-20)" for n in range(8))
        self.assertEqual(employer["partitions"]["OH"], [10, f"Recent postings: {shown}"])
        rows[0] = {**rows[0], "posted_at": "2026-12-21"}
        [employer] = self.build(rows, summary="b").employers()
        self.assertTrue(employer["partitions"]["OH"][1].startswith("Recent postings: Role 9 (2026-12-21) | Role 0 (dayton, 2026-12-20) | "))

    def test_summary_choice_changes_nothing_else(self):
        a, b = (files_of(build_fixture(SOURCE, self.work(), summary=s)[0]) for s in "ab")
        self.assertEqual({p for p in a if a[p] != b[p]}, {"e/0.bin", "e/1.bin", "meta.json"})

    def test_the_board_with_most_jobs_wins_not_most_postings(self):
        at = "https://boards.greenhouse.io/{}/jobs/{}".format
        rows = [dict(job(i), url=at("a", i)) for i in range(3)] + [dict(job(9, title=title), url=at("b", i)) for i, title in enumerate(("Cook", "Welder"))]
        self.assertEqual([(e["name"], e["jobs_link"]) for e in self.build(rows).employers()], [("Testmart", "https://job-boards.greenhouse.io/b")])

    def test_name_and_board_ties(self):
        rows = [job(1, company="testmart"), job(2, company="Testmart"), job(3, company=" TESTMART "), job(4, company="Test  Mart")]
        rows[0]["url"], rows[1]["url"] = "https://jobs.lever.co/zeta/1", "https://jobs.lever.co/alpha/1"
        self.assertEqual([(e["name"], e["jobs_link"]) for e in self.build(rows).employers()],
                         [("Test  Mart", None), ("TESTMART", "https://jobs.lever.co/alpha")])


class Failures(BuildCase):
    def refuse(self, message, rows=None, source=SOURCE, **options):
        work = self.work()
        with self.assertRaisesRegex(BuildError, message):
            build_fixture(source, work, rows, **options)
        self.assertEqual(sorted(p.name for p in work.iterdir()), ["input", "old.parquet"])  # nothing left behind

    def baseline(self, rows):
        path = self.folder / "deployed.json"
        path.write_text(json.dumps({"build_id": "x", "rows": rows}))
        return path

    def test_limits(self):
        with mock.patch.object(build_index, "MAX_FILES", 995):
            self.refuse("998 files, the limit is 995")
        with mock.patch.object(build_index, "MAX_FILE_BYTES", 10_000):
            self.refuse(r"r/TX/0.bin has \d+ bytes, the limit is 10000")
        self.assertEqual((build_index.MAX_FILES, build_index.MAX_FILE_BYTES), (18_000, 5_242_880))

    def test_baseline(self):
        rows = [job(i, title=f"Role {i}") for i in range(7)]
        self.refuse("over 30% below", rows, baseline=self.baseline(11))
        self.assertEqual(self.build(rows, baseline=self.baseline(10)).meta["rows"], 7)

    def test_words_sharing_one_hash_are_neighbours(self):
        rows = [job(1, title="Liquid Handler"), job(2, title="Costarring Dancer"), job(3, title="Liquid Dancer")]
        index = self.build(rows)
        # by title key: dancer (costarring dancer, liquid dancer), then handler
        self.assertEqual((index.find("OH", "costarring"), index.find("OH", "liquid")), ([0], [1, 2]))
        h = fields.fnv("liquid")
        words, hashes = index.words("OH", h % 16)
        self.assertEqual(hashes.count(h), 2)
        pairs = list(words)
        self.assertEqual(pairs, sorted(pairs))

    def test_words_sharing_both_hashes_fail(self):
        with mock.patch.object(fields, "check_hash", lambda text: 7):
            self.refuse("the words costarring and liquid share both hashes", [job(1, title="Costarring Dancer"), job(2, title="Liquid Handler")],
                        source={**SOURCE, "census": {k: v[:1] for k, v in SOURCE["census"].items()}})
        # a real pair, in two states: a search for one in the other's state would find it
        self.refuse("the words 005785587500 and 00cf5995fc00 share both hashes",
                    [job(1, title="005785587500", location="Fresno, CA"), job(2, title="00cf5995fc00", location="Dallas, TX")])

    def test_source_checks(self):
        self.refuse("only 366 usable US rows, expected at least 1000", min_rows=1000)
        with mock.patch.object(make_fixture, "SCHEMA", make_fixture.SCHEMA.remove(4)):
            self.refuse("no column is_remote")

    def test_inputs_and_places(self):
        work = self.work()
        make_fixture.write_input(SOURCE, work / "input")
        options = {"init_ledger": True, "now": NOW, "min_rows": 1, "static_root": None}
        with self.assertRaisesRegex(BuildError, "no ledger found"):
            build_index.build(work / "input", work / "index", work / "new.parquet", **{**options, "init_ledger": False})
        with self.assertRaisesRegex(BuildError, "no ledger found"):
            build_index.build(work / "input", work / "index", work / "new.parquet", ledger=work / "gone.parquet", **{**options, "init_ledger": False})
        with self.assertRaisesRegex(BuildError, "inside the published folder"):
            build_index.build(work / "input", work / "index", work / "index/new.parquet", **options)
        (work / "index").mkdir()
        (work / "index/old.txt").write_text("keep")
        with self.assertRaisesRegex(BuildError, "not an empty folder"):
            build_index.build(work / "input", work / "index", work / "new.parquet", **options)
        self.assertEqual((work / "index/old.txt").read_text(), "keep")
        (work / "index/old.txt").unlink()
        (work / "input/cousub.zip").unlink()
        with self.assertRaisesRegex(BuildError, "lacks cousub.zip"):
            build_index.build(work / "input", work / "index", work / "new.parquet", **options)
        (work / "input/input.json").unlink()
        with self.assertRaisesRegex(BuildError, "input.json is missing"):
            build_index.build(work / "input", work / "index", work / "new.parquet", **options)

    def test_command_line(self):
        work = self.work()
        make_fixture.write_input(SOURCE, work / "input")
        command = ["--input", str(work / "input"), "--out", str(work / "index"), "--ledger-out", str(work / "new.parquet"),
                   "--init-ledger", "--now", SOURCE["now"]]
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            self.assertEqual(build_index.main(command), 1)
        self.assertRegex(said.getvalue(), "build failed: the source file has only 366")
        self.assertFalse((work / "index").exists())
        with mock.patch.object(build_index, "MIN_SOURCE_ROWS", 1), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(build_index.main(command), 0)
        self.assertTrue((work / "index/meta.json").is_file())


class Surroundings(BuildCase):
    def test_static_files_are_published(self):
        root = self.folder / "root"
        for path, text in (("skills/us-jobs/SKILL.md", "skill"), ("scripts/router/static/index.html", "page"), ("scripts/router/static/llms.txt", "text")):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(text)
        with_static, without = self.build([job(1)], static_root=root), self.build([job(1)])
        self.assertEqual([(with_static.folder / n).read_text() for n in ("skill.md", "index.html", "llms.txt")], ["skill", "page", "text"])
        self.assertNotEqual(with_static.meta["build_id"], without.meta["build_id"])

    def test_nothing_outside_the_input_folder_is_read(self):
        with self.assertRaises(OSError):
            socket.socket()
        (self.folder / "in").mkdir()
        (self.folder / "secret.csv").write_text("a\n1\n")
        con = build_index.open_database(self.folder / "in", self.folder / "spill")
        for query in (f"from read_csv('{self.folder}/secret.csv')", "install httpfs", "set enable_external_access = true"):
            with self.assertRaises(duckdb.Error):
                con.execute(query)


if __name__ == "__main__":
    unittest.main()
