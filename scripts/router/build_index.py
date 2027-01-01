"""Builds the index files and the new ledger from local input files (contract section 1). No network.

build_index.py --out DIR --ledger-out FILE [--input DIR] [--ledger FILE | --init-ledger] [--summary a|b] [--baseline FILE] [--now TIME]
"""
import argparse
import hashlib
import json
import os
import resource
import shutil
import struct
import sys
import tempfile
import time
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python -I leaves the script's folder out

import duckdb
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

import fields
import ledger as ledgers
from related import read_onet, related_titles

ROOT = Path(__file__).resolve().parents[2]
DAY = 86400
WINDOW = 30 * DAY
REDATED_AFTER = 7 * DAY
KNOWN_BEFORE = 7 * DAY  # how long a source of an employer must have been read before its undated jobs count as new
DATASET_BEGAN = 1_735_689_600  # 2025-01-01, before the dataset's first posting
WHOLE_TEXT = 200  # characters; a shorter text may be only part of a posting
WORD_BUCKETS, TITLE_BUCKETS = 16, 64
ROWS_PER_FILE, EMPLOYERS_PER_FILE = 200, 100
MAX_FILES, MAX_FILE_BYTES = 18_000, 5 * 1024 * 1024
MIN_SOURCE_ROWS = 300_000  # the real file has over a million US rows
COLUMNS = ["url", "title", "company", "location", "is_remote", "workplace_type", "employment_type", "salary_summary",
           "posted_at", "fetched_at", "ats_type", "country_iso", "description", "salary_min", "uuid"]
TEXT = ["description", "salary_min"]  # read for the posting facts only: must never decide which row, date or count is used
NOT_IN_TIES = [*TEXT, "posted_at", "country_iso", "uuid"]
KEYED = ["title", "company", "location"]  # what makes two postings the same job in the same place
REMOTE_FLAG, HYBRID_FLAG, DATE_ONLY_FLAG, REDATED_FLAG, INFERRED_FLAG = 8, 16, 32, 64, 128


class BuildError(Exception):
    pass


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def day(seconds):
    return iso(seconds)[:10]


# --- reading -------------------------------------------------------------------------------------


def open_database(input_dir, spill):
    con = duckdb.connect()
    con.execute("set autoinstall_known_extensions = false")
    con.execute("set autoload_known_extensions = false")
    con.execute("set TimeZone = 'UTC'")
    con.execute("set threads = 4")
    con.execute("set memory_limit = '4GB'")
    con.execute(f"set temp_directory = {quoted(spill)}")
    con.execute(f"set allowed_directories = [{quoted(input_dir)}]")
    con.execute("set enable_external_access = false")
    return con


def quoted(path):
    return "'" + str(path).replace("'", "''") + "'"


def joined(column):
    return f"lower(trim(regexp_replace(coalesce({column}, ''), '[\\s\\x0b]+', ' ', 'g')))"


def states_pay(column):
    pattern, perk = quoted(fields.PAY_STATED), quoted(fields.PERK_AMOUNT)
    return f"(regexp_matches({column}, {pattern}) and regexp_matches(regexp_replace({column}, {perk}, '', 'g'), {pattern}))"


def uuid_time(column, now):
    """The time in a version 7 UUID, in whole seconds: when the dataset first held the posting. Null if it cannot be that."""
    hex_digits = f"replace({column}, '-', '')"
    seconds = f"try_cast('0x' || left({hex_digits}, 12) as bigint) // 1000"
    return f"case when regexp_full_match({hex_digits}, '(?i)[0-9a-f]{{12}}7[0-9a-f]{{19}}') and {seconds} between {DATASET_BEGAN} and {now} then {seconds} end"


def load_source(con, parquet, now, min_rows):
    """Creates `source`: one row per URL, `posted` in whole seconds or null, `date_only`, the same two for the earliest date stated,
    `source_first_seen` (when the dataset first held it, or null), the posting key, and what the posting's text states. Returns the newest fetched_at."""
    missing = [c for c in COLUMNS if c not in pq.read_schema(parquet).names]
    if missing:
        raise BuildError(f"the source file has no column {', '.join(missing)}")
    con.execute(
        f"""
        create temp table source as
        with chosen as (
          select {', '.join(c if c in ('is_remote', 'country_iso') else f'{c}::varchar as {c}' for c in COLUMNS)}
          from read_parquet({quoted(parquet)})
          where country_iso = 'US' and ats_type <> 'smartrecruiters' and url <> ''),
        read as (
          select * exclude (posted_at, country_iso, description, uuid), posted_at as posted_source, {uuid_time('uuid', now)} as row_first_seen,
                 coalesce(trim(salary_summary), '') <> '' or coalesce(try_cast(salary_min as double), 0) > 0 as pay_field,
                 case when regexp_matches(posted_at, '^\\d{{4}}-\\d\\d-\\d\\d') then posted_at end as posted_text,
                 regexp_full_match(substr(posted_text, 11), '([T ]00:00(:00(\\.0+)?)?\\s*(Z|UTC|[+-]\\d\\d(:?\\d\\d)?)?)?\\s*') as date_only,
                 case when date_only then epoch_us(try_cast(left(posted_text, 10) as timestamp)) // 1000000 + {DAY // 2}
                      else epoch_us(try_cast(posted_text as timestamptz)) // 1000000 end as stated,
                 -- the text is only searched if the dates allow publishing: it is most of the file. No usable date allows it
                 coalesce(stated >= {now - WINDOW - 2 * DAY}, true) and coalesce(row_first_seen >= {now - WINDOW}, true) as recent,
                 case when pay_field or recent and {states_pay('description')} then {fields.STATED}
                      when recent and length(description) >= {WHOLE_TEXT} and not regexp_matches(description, {quoted(fields.PAY_MENTIONED)})
                        then {fields.NOT_STATED}
                      else {fields.NOT_CHECKED} end as pay_seen,
                 coalesce(recent and (regexp_matches(description, {quoted(fields.DUTIES_HEADING)})
                                      or regexp_matches(description, {quoted(fields.DUTIES_PHRASE)})), false) as duties_phrase,
                 case when recent and length(description) <= {WHOLE_TEXT} then description end as short_text,
                 case when recent then md5(description) end as text_hash
          from chosen),
        dated as (
          select * exclude (posted_text, stated),
                 (case when stated is null or stated > {now + DAY} then null  -- least() would skip a null
                       when date_only then stated
                       else least(stated, {now}) end)::bigint as posted
          from read)
        -- the row fetched last is the posting; the ledger gets the earliest date any of its rows states
        select * exclude (salary_min, text_hash, posted_source, row_first_seen), sha256(url) as url_hash,
               case when {' and '.join(f"{joined(c)} <> ''" for c in KEYED)}
                 then left(sha256({" || chr(10) || ".join(map(joined, KEYED))}), 16) end as posting_key,
               min(row_first_seen) over (partition by url) as source_first_seen,
               first_value(posted) over every_row as earliest, first_value(date_only) over every_row as earliest_date_only
        from dated
        window every_row as (partition by url order by posted is null, posted // {DAY}, date_only, posted)
        qualify row_number() over (partition by url order by try_cast(fetched_at as timestamptz) desc nulls last,
                                   {', '.join(c for c in COLUMNS if c not in NOT_IN_TIES)}, posted_source,
                                   -- rows alike in all else: which one it is shows in the posting facts only
                                   salary_min, text_hash) = 1
        """
    )
    [(rows, newest)] = con.execute(
        "select count(*), max(epoch_us(try_cast(fetched_at as timestamptz)) // 1000000) from source"
    ).fetchall()
    if rows < min_rows:
        raise BuildError(f"the source file has only {rows} usable US rows, expected at least {min_rows}")
    if newest is None:
        raise BuildError("the source file has no readable fetched_at")
    return rows, int(newest)


def read_member(path):
    with zipfile.ZipFile(path) as archive:
        names = [n for n in archive.namelist() if n.endswith(".txt")]
        if len(names) != 1:
            raise BuildError(f"{path} should hold one .txt file")
        return archive.read(names[0]).decode("utf-8")


# --- placing -------------------------------------------------------------------------------------


def clear_winners(votes, share, at_least=20):
    """{name: state} for the names whose votes go to one state often enough."""
    winners = {}
    for name, by_state in votes.items():
        total = sum(by_state.values())
        state, top = min(by_state.items(), key=lambda item: (-item[1], item[0]))
        if total >= at_least and top * 100 >= share * total:
            winners[name] = state
    return winners


def place_postings(locations, employers, remotes, towns):
    """For each posting its partitions, whether its state is only inferred from the employer, and whether its location gives one;
    and {town: its state}."""
    named = {text: fields.states_in(text) for text in set(locations)}
    single = Counter((text, employer) for text, employer in zip(locations, employers) if len(named[text]) == 1)
    town_votes, employer_votes = defaultdict(Counter), defaultdict(Counter)
    for (text, employer), count in single.items():
        state = named[text][0]
        if employer:
            employer_votes[employer][state] += count
        if town := fields.find_town(text, towns[state], state):
            town_votes[town][state] += count
    town_state, employer_state = clear_winners(town_votes, 90), clear_winners(employer_votes, 95)

    guessed, workplace = {}, {}
    for text, states in named.items():
        if states:
            named[text] = fields.states_in(text, town_state)
        else:
            town = fields.find_town(text, town_state)
            guessed[text] = (town_state[town],) if town else ()
            workplace[text] = fields.names_workplace(text)
    placed, inferred, names_state = [], [], []
    for text, employer, remote in zip(locations, employers, remotes):
        states = named[text] or guessed[text]
        # a remote row already has a partition, and an inferred state is not one it names
        guess = not states and not remote and workplace[text] and employer in employer_state
        placed.append(fields.partitions((employer_state[employer],) if guess else states, remote))
        inferred.append(guess)
        names_state.append(bool(states))
    return placed, inferred, names_state, town_state


def ranks(values):
    """(the distinct values in order, each value's position in that order)."""
    distinct = sorted(set(values))
    position = {value: i for i, value in enumerate(distinct)}
    return distinct, np.fromiter((position[v] for v in values), dtype=np.int64, count=len(values))


# --- writing -------------------------------------------------------------------------------------


class Site:
    """The output folder; remembers size and hash of every file."""

    def __init__(self, folder):
        self.folder, self.sizes, self.hashes = folder, {}, {}
        folder.mkdir()

    def write(self, path, data):
        if path in self.sizes:
            raise BuildError(f"{path} would be written twice")
        target = self.folder / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        self.sizes[path], self.hashes[path] = len(data), hashlib.sha256(data).hexdigest()

    def digest(self):
        """SHA-256 over "path hash\\n" of every file so far, in path order."""
        return hashlib.sha256("".join(f"{p} {self.hashes[p]}\n" for p in sorted(self.hashes)).encode()).hexdigest()


def to_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def framed(records):
    """u32 count, u32 offset[count + 1] counted from the first JSON byte, then the JSON."""
    offsets = np.cumsum([0, *map(len, records)]).astype("<u4")
    return struct.pack("<I", len(records)) + offsets.tobytes() + b"".join(records)


def write_words(site, partition, title_of_row, vocabulary, word_start, word_ids):
    """Posting lists. Word ids are in order of bucket, then hash, then check hash."""
    hashes, checks, bucket_start = vocabulary
    lengths = word_start[title_of_row + 1] - word_start[title_of_row]
    ends = np.cumsum(lengths)
    row_of = np.repeat(np.arange(len(title_of_row)), lengths)
    words = word_ids[np.arange(len(row_of)) - np.repeat(ends - lengths, lengths) + np.repeat(word_start[title_of_row], lengths)]
    order = np.argsort(words, kind="stable")
    words, row_of = words[order], row_of[order]
    present, first = np.unique(words, return_index=True)
    limits = np.append(first, len(words))
    for bucket in range(WORD_BUCKETS):
        a, b = np.searchsorted(present, bucket_start[bucket : bucket + 2])
        mine = present[a:b]
        site.write(
            f"w/{partition}/{bucket}.bin",
            struct.pack("<I", len(mine)) + hashes[mine].tobytes() + checks[mine].tobytes()
            + (limits[a : b + 1] - limits[a]).astype("<u4").tobytes()
            + row_of[limits[a] : limits[b]].astype("<u4").tobytes(),
        )


def most_common(texts, count):
    return sorted(Counter(texts).items(), key=lambda item: (-item[1], item[0]))[:count]


def summary_counts(rows):
    parts = []
    if titles := most_common((r["full_key"] for r in rows if r["full_key"]), 5):
        parts.append("Recent postings: " + ", ".join(f"{n} {text}" for text, n in titles))
    if towns := most_common((r["town"] for r in rows if r["town"]), 5):
        parts.append("Towns: " + ", ".join(f"{n} {text}" for text, n in towns))
    parts.append("Newest: " + day(max(r["effective"] for r in rows)))
    pay = most_common((r["pay"] for r in rows if r["pay"]), 2)
    parts.append("Pay: " + " | ".join(text for text, _ in pay) if pay else "no pay in our index")
    return ". ".join(parts)


def summary_examples(rows):
    newest = sorted(rows, key=lambda r: (-r["effective"], r["group"]))[:8]
    return "Recent postings: " + " | ".join(
        f"{r['title']} ({', '.join(filter(None, [r['town'], day(r['effective'])]))})" for r in newest
    )


SUMMARIES = {"a": summary_counts, "b": summary_examples}


def write_index(site, posts, towns, listed_titles, summary, now):
    """Everything but meta.json and the static files. `posts`: columns of the published postings, sorted by URL."""
    urls, titles, sources = posts["url"], posts["title"], posts["ats_type"]
    locations, pays = posts["location"], [fields.pay_text(p) for p in posts["salary_summary"]]
    count = len(urls)
    effective = np.array(posts["effective"], dtype=np.int64)
    types = np.array([fields.job_type(t) for t in posts["employment_type"]], dtype=np.int64)
    remotes = [fields.is_remote(*r) for r in zip(posts["is_remote"], posts["workplace_type"], locations, titles)]
    hybrids = [fields.is_hybrid(*r) for r in zip(posts["workplace_type"], locations, titles)]

    keys = [fields.employer_key(c) for c in posts["company"]]
    employer_keys, employer = ranks(keys)
    spellings = [[] for _ in employer_keys]
    for number, company in zip(employer.tolist(), posts["company"]):
        spellings[number].append(company)
    names = [fields.shown_name(s) for s in spellings]

    placed, inferred, names_state, town_state = place_postings(locations, keys, remotes, towns)
    location_seen = [fields.location_seen(*r) for r in zip(locations, names_state, remotes)]
    duties_seen = [fields.duties_seen(*r) for r in zip(posts["duties_phrase"], posts["short_text"], titles, posts["company"], locations)]
    # with no place named, an earlier posting cannot be shown to be of the same one
    earlier = [None if seen == fields.NOT_STATED else n for n, seen in zip(posts["earlier"], location_seen)]
    flags = (
        types + REMOTE_FLAG * np.array(remotes, dtype=np.int64) + HYBRID_FLAG * np.array(hybrids, dtype=np.int64)
        + DATE_ONLY_FLAG * np.array(posts["date_only"], dtype=np.int64)
        + REDATED_FLAG * np.array(posts["redated"], dtype=np.int64) + INFERRED_FLAG * np.array(inferred, dtype=np.int64)
    )

    # groups, numbered in order of (title, employer, location, type)
    lower_titles, title = ranks([t.lower() for t in titles])
    _, location = ranks([text.lower() for text in locations])
    _, type_rank = ranks([fields.TYPES[t] for t in types.tolist()])
    order = np.lexsort((type_rank, location, employer, title))
    columns = np.stack([title, employer, location, type_rank])[:, order]
    group = np.empty(count, dtype=np.int64)
    group[order] = np.cumsum(np.append(False, np.any(columns[:, 1:] != columns[:, :-1], axis=0)))
    title_of_group = np.empty(group.max() + 1, dtype=np.int64)
    title_of_group[group] = title

    # words of each distinct title
    words = [tuple(dict.fromkeys(fields.words_of(t))) for t in lower_titles]
    hashed = sorted((h % WORD_BUCKETS, h, fields.check_hash(w), w) for w in set().union(*words) for h in [fields.fnv(w)])
    for (_, h, g, word), (_, next_h, next_g, next_word) in zip(hashed, hashed[1:]):
        if (h, g) == (next_h, next_g):
            raise BuildError(f"the words {word} and {next_word} share both hashes")
    word_id = {entry[3]: i for i, entry in enumerate(hashed)}
    vocabulary = (
        np.array([e[1] for e in hashed], dtype="<u4"),
        np.array([e[2] for e in hashed], dtype="<u4"),
        np.searchsorted([e[0] for e in hashed], np.arange(WORD_BUCKETS + 1)),
    )
    word_start = np.cumsum([0, *map(len, words)])
    word_ids = np.array([word_id[w] for ws in words for w in ws], dtype=np.int64)
    title_keys = [fields.title_key(t) for t in lower_titles]
    _, key_rank = ranks(title_keys)

    related = related_titles(listed_titles, words, np.bincount(title_of_group, minlength=len(words)))
    buckets = [{} for _ in range(TITLE_BUCKETS)]
    for key in sorted(related):
        buckets[fields.fnv(key) % TITLE_BUCKETS][key] = related[key]
    for number, bucket in enumerate(buckets):
        site.write(f"a/{number}.json", to_json(bucket))

    # one row per group and partition: its newest posting, then smallest URL (postings are in URL order)
    number_of = {p: i for i, p in enumerate(fields.PARTITIONS)}
    post = np.repeat(np.arange(count), [len(p) for p in placed])
    partition = np.array([number_of[p] for ps in placed for p in ps], dtype=np.int64)
    order = np.lexsort((post, -effective[post], group[post], partition))
    post, partition = post[order], partition[order]
    starts = np.flatnonzero(
        np.append(True, (partition[1:] != partition[:-1]) | (group[post][1:] != group[post][:-1]))
    )
    postings = np.diff(np.append(starts, len(post)))

    employer_rows = [{} for _ in employer_keys]
    minute = (np.minimum(effective, now) - (now - WINDOW)) // 60
    partition_rows, towns_known = {}, 0
    shown = post[starts]
    rows_of = [np.flatnonzero(partition[starts] == number) for number in range(len(fields.PARTITIONS))]
    towns_of = {
        name: {text: fields.find_town(text, towns[name], name, town_state) for text in {locations[i] for i in shown[mine].tolist()}}
        for name, mine in zip(fields.PARTITIONS, rows_of) if name in towns
    }
    # where each employer has each title: states, and towns told apart by their coordinates
    named_towns = lru_cache(maxsize=None)(lambda text, name: fields.towns_named(text, towns.get(name, {}), name, town_state))
    listed_states, listed_towns = defaultdict(set), defaultdict(set)
    for name, mine in zip(fields.PARTITIONS, rows_of):
        for i in shown[mine].tolist() if name in fields.STATES else ():
            job = (int(employer[i]), int(title[i]))
            if not inferred[i]:
                listed_states[job].add(name)
            listed_towns[job].update((name, *towns[name].get(town.removeprefix("the "), towns[name][town]))
                                     for town in named_towns(locations[i], name))
    for number, name in enumerate(fields.PARTITIONS):
        mine = rows_of[number]
        first = post[starts[mine]]
        mine = mine[np.lexsort((first, -effective[first], key_rank[title[first]]))]
        first = post[starts[mine]]

        known = towns.get(name, {})
        town_keys = sorted(known)
        position = {key: i + 1 for i, key in enumerate(town_keys)}
        found = towns_of.get(name, {})
        row_towns = [found.get(locations[i]) for i in first.tolist()]
        towns_known += sum(t is not None for t in row_towns)
        town_hashes = [fields.fnv(key) for key in town_keys]
        town_checks = [fields.check_hash(key) for key in town_keys]
        if len(set(zip(town_hashes, town_checks))) != len(town_keys) or len(town_keys) > 65_535:
            raise BuildError(f"two towns of {name} share both hashes, or it has too many")
        site.write(
            f"c/{name}.bin",
            struct.pack("<II", len(first), len(town_keys))
            + np.array(town_hashes, dtype="<u4").tobytes()
            + np.array(town_checks, dtype="<u4").tobytes()
            + np.array([known[key] for key in town_keys], dtype="<f4").tobytes()
            + employer[first].astype("<u4").tobytes()
            + group[first].astype("<u4").tobytes()
            + minute[first].astype("<u2").tobytes()
            + np.array([position.get(t, 0) for t in row_towns], dtype="<u2").tobytes()
            + flags[first].astype("u1").tobytes(),
        )
        write_words(site, name, title[first], vocabulary, word_start, word_ids)

        records = []
        by_employer = defaultdict(list)
        for i, at, size, town in zip(first.tolist(), starts[mine].tolist(), postings[mine].tolist(), row_towns):
            when = iso(min(int(effective[i]), now))
            also = [urls[k] for k in post[at + 1 : at + min(size, 4)].tolist()]
            date = day(int(effective[i])) if posts["date_only"][i] else when[:16] + "Z"
            stated = posts["first_posted"][i]
            own_date = (0 if posts["on_posted"][i] else None if stated is None
                        else day(stated) if posts["first_posted_date_only"][i] else iso(stated)[:16] + "Z")
            job = (int(employer[i]), int(title[i])) if employer_keys[employer[i]] else None  # no name is not one employer
            records.append(to_json([
                titles[i], names[employer[i]], locations[i], date, pays[i], sources[i], urls[i], size, also, earlier[i],
                len(listed_towns.get(job, ())), len(listed_states.get(job, ())), posts["pay_seen"][i], location_seen[i], duties_seen[i], own_date,
            ]))
            by_employer[int(employer[i])].append(
                {"title": titles[i], "full_key": title_keys[title[i]][1], "town": town, "pay": pays[i],
                 "effective": int(effective[i]), "group": int(group[i])}
            )
        for at in range(0, len(records), ROWS_PER_FILE):
            site.write(f"r/{name}/{at // ROWS_PER_FILE}.bin", framed(records[at : at + ROWS_PER_FILE]))
        for who, rows in by_employer.items():
            employer_rows[who][name] = [len(rows), SUMMARIES[summary](rows)]
        partition_rows[name] = len(records)

    boards = [Counter() for _ in employer_keys]  # jobs, not postings
    for who, link, _ in {(who, fields.jobs_link(url), job) for who, url, job in zip(employer.tolist(), urls, group.tolist())}:
        if link:
            boards[who][link] += 1
    records = [
        to_json({"name": names[who], "jobs_link": most_common(boards[who].elements(), 1)[0][0] if boards[who] else None,
                 "partitions": employer_rows[who]})
        for who in range(len(employer_keys))
    ]
    for at in range(0, len(records), EMPLOYERS_PER_FILE):
        site.write(f"e/{at // EMPLOYERS_PER_FILE}.bin", framed(records[at : at + EMPLOYERS_PER_FILE]))
    return partition_rows, {"jobs": len(title_of_group), "postings": count, "employers": len(records),
                            "state_inferred_postings": sum(inferred), "rows_with_town": towns_known}


def copy_static(site, root):
    skill, static = root / "skills/us-jobs/SKILL.md", root / "scripts/router/static"
    if skill.is_file():
        site.write("skill.md", skill.read_bytes())
    for path in sorted(static.rglob("*")):
        if path.is_file():
            site.write(path.relative_to(static).as_posix(), path.read_bytes())


# --- the build -----------------------------------------------------------------------------------


def build(input_dir, out, ledger_out, ledger=None, init_ledger=False, summary="a", baseline=None, now=None,
          min_rows=None, static_root=ROOT):
    """Writes `out` and `ledger_out`, or raises and leaves neither. Returns figures about the build."""
    started = time.monotonic()
    input_dir, out, ledger_out = Path(input_dir).resolve(), Path(out).resolve(), Path(ledger_out).resolve()
    now = int(time.time() if now is None else now)
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise BuildError(f"{out} exists and is not an empty folder")
    if ledger_out == out or out in ledger_out.parents:
        raise BuildError("the ledger must not be inside the published folder")
    if not (input_dir / "input.json").is_file():
        raise BuildError(f"{input_dir}/input.json is missing; run router:fetch first")
    needed = ["all.parquet", "places.zip", "cousub.zip", "onet-occupations.txt", "onet-alternate-titles.txt"]
    if missing := [n for n in needed if not (input_dir / n).is_file()]:
        raise BuildError(f"{input_dir} lacks {', '.join(missing)}")
    if ledger is not None and Path(ledger).is_file():
        old, began, keys_began = ledgers.read(ledger)
    elif init_ledger:
        old, began, keys_began = ledgers.empty(), now, None
    else:
        raise BuildError("no ledger found; only a first build may start one, with --init-ledger")
    keys_began = now if keys_began is None else keys_began
    earlier_since = max(keys_began, now - ledgers.KEEP_DAYS * DAY)
    before = json.loads(Path(baseline).read_text())["rows"] if baseline else None

    out.parent.mkdir(parents=True, exist_ok=True)
    ledger_out.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f".{out.name}-", dir=out.parent))
    new_ledger = ledger_out.with_name(f".{ledger_out.name}-{os.getpid()}.tmp")
    try:
        con = open_database(input_dir, work / "spill")
        source_rows, snapshot = load_source(con, input_dir / "all.parquet", now, min_rows or MIN_SOURCE_ROWS)
        ledgers.update(con, old, now)
        del old
        ledgers.count_earlier(con, earlier_since, now)
        ledgers.write(new_ledger, con.sql("select * from ledger order by url_hash").to_arrow_table(), began, keys_began)
        companies = [c for (c,) in con.execute("select distinct company from source where company is not null").fetchall()]
        con.register("employers", pa.table({"company": companies, "employer": [fields.employer_key(c) for c in companies]},
                                           schema=pa.schema([("company", pa.string()), ("employer", pa.string())])))
        table = con.sql(
            f"""
            with collects_pay as (
              select ats_type from source group by 1 having count(*) >= 20 and count(*) filter (where pay_field) * 20 >= count(*)),
            boards as (
              select ats_type, employer, min(first_seen) as began
              from source join ledger using (url_hash) join employers using (company) where employer <> '' group by all),
            dated as (
              select *,
                     -- a date without a time is kept as noon, so it stands if the posting was first seen that day
                     coalesce(first_seen >= first_posted or first_posted_date_only and first_seen // {DAY} = first_posted // {DAY}, false) as on_posted,
                     case when on_posted then first_posted else first_seen end as effective
              from ledger)
            select s.url, coalesce(s.title, '') as title, coalesce(s.company, '') as company, coalesce(s.location, '') as location,
                   s.is_remote, s.workplace_type, s.employment_type, s.salary_summary, s.ats_type,
                   l.effective, l.on_posted, l.on_posted and l.first_posted_date_only as date_only,
                   l.first_posted, l.first_posted_date_only, coalesce(s.posted - l.effective > {REDATED_AFTER}, false) as redated, e.earlier, s.duties_phrase, s.short_text,
                   case when s.pay_seen = {fields.NOT_STATED} and s.ats_type not in (from collects_pay) then {fields.NOT_CHECKED}
                        else s.pay_seen end as pay_seen
            from source s join dated l using (url_hash) join earlier e using (url_hash)
            left join employers c on c.company = s.company
            left join boards b on b.ats_type = s.ats_type and b.employer = c.employer
            -- without a date, only from a source that was read long before: else an old job of a new source would look new
            where l.effective >= {now - WINDOW} and (s.posted is not null or b.began < l.first_seen - {KNOWN_BEFORE})
            order by s.url
            """
        ).to_arrow_table()
        con.close()
        if table.num_rows == 0:
            raise BuildError("no posting is dated within the last 30 days")
        posts = {name: table.column(name).to_pylist() for name in table.column_names}
        del table

        rules = json.loads((Path(__file__).resolve().parent / "town-names.json").read_text())
        towns = fields.load_towns(read_member(input_dir / "places.zip"), read_member(input_dir / "cousub.zip"), rules)
        onet = read_onet(*((input_dir / f"onet-{n}.txt").read_text(encoding="utf-8") for n in ("occupations", "alternate-titles")))
        site = Site(work / "site")
        partition_rows, figures = write_index(site, posts, towns, onet, summary, now)
        if static_root:
            copy_static(site, Path(static_root))

        rows = sum(partition_rows.values())
        if before is not None and rows * 10 < before * 7:
            raise BuildError(f"{rows} rows is over 30% below the deployed build's {before}")
        inputs = json.loads((input_dir / "input.json").read_text())
        build_id = f"{datetime.fromtimestamp(now, timezone.utc):%Y%m%dT%H%M%S}-{site.digest()[:12]}"
        meta = {
            "build_id": build_id, "built_at": iso(now), "source_snapshot_at": iso(snapshot), "ledger_began": iso(began),
            "earlier_since": iso(earlier_since),
            "rows": rows, "partitions": partition_rows, "summary": summary,
            "sources": [{"name": f["name"], "url": f["url"]} for f in inputs["files"]],
        }
        site.write("meta.json", to_json(meta))
        largest = max(site.sizes, key=site.sizes.get)
        if len(site.sizes) > MAX_FILES:
            raise BuildError(f"{len(site.sizes)} files, the limit is {MAX_FILES}")
        if site.sizes[largest] > MAX_FILE_BYTES:
            raise BuildError(f"{largest} has {site.sizes[largest]} bytes, the limit is {MAX_FILE_BYTES}")
        os.replace(new_ledger, ledger_out)
        os.rename(site.folder, out)  # last: only a finished build has this name
    finally:
        shutil.rmtree(work, ignore_errors=True)
        new_ledger.unlink(missing_ok=True)
    return {
        "build_id": build_id, "source_rows": source_rows, **figures, "rows": rows, "files": len(site.sizes),
        "bytes": sum(site.sizes.values()), "largest": [largest, site.sizes[largest]],
        "seconds": round(time.monotonic() - started, 1),
        "peak_memory_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1024,
    }


def main(arguments=None):
    parser = argparse.ArgumentParser(description="Build the index files and the new ledger from local input files.")
    parser.add_argument("--input", default=str(ROOT / "dist-router/input"))
    parser.add_argument("--out", required=True, help="must not exist, or be empty")
    parser.add_argument("--ledger", help="the newest ledger")
    parser.add_argument("--init-ledger", action="store_true", help="allow a first build without a ledger")
    parser.add_argument("--ledger-out", required=True)
    parser.add_argument("--summary", choices=sorted(SUMMARIES), default="a")
    parser.add_argument("--baseline", help="deployed.json of the live build")
    parser.add_argument("--now", help="build time, for tests, such as 2026-12-29T08:00:00Z")
    given = parser.parse_args(arguments)
    try:
        now = datetime.fromisoformat(given.now) if given.now else None
        if now and now.tzinfo is None:
            raise BuildError("--now needs a time zone")
        figures = build(given.input, given.out, given.ledger_out, given.ledger, given.init_ledger, given.summary,
                        given.baseline, now and now.timestamp())
    except (BuildError, OSError, ValueError, KeyError, duckdb.Error, zipfile.BadZipFile) as error:
        print(f"build failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(figures, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
