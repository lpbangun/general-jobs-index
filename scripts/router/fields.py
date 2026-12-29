"""Word, town and field rules of the index (contract section 1).

src/router/words.ts and towns.ts hold the same word, hash, title-key and town-normalising rules.
"""
import re
import unicodedata
from collections import Counter
from functools import lru_cache

STATES = {
    "AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas", "CA": "California", "CO": "Colorado",
    "CT": "Connecticut", "DE": "Delaware", "DC": "District of Columbia", "FL": "Florida", "GA": "Georgia",
    "HI": "Hawaii", "ID": "Idaho", "IL": "Illinois", "IN": "Indiana", "IA": "Iowa", "KS": "Kansas",
    "KY": "Kentucky", "LA": "Louisiana", "ME": "Maine", "MD": "Maryland", "MA": "Massachusetts",
    "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi", "MO": "Missouri", "MT": "Montana",
    "NE": "Nebraska", "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey", "NM": "New Mexico",
    "NY": "New York", "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio", "OK": "Oklahoma",
    "OR": "Oregon", "PA": "Pennsylvania", "PR": "Puerto Rico", "RI": "Rhode Island", "SC": "South Carolina",
    "SD": "South Dakota", "TN": "Tennessee", "TX": "Texas", "UT": "Utah", "VT": "Vermont", "VA": "Virginia",
    "WA": "Washington", "WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming",
}
PARTITIONS = [*sorted(STATES), "REMOTE", "UNKNOWN"]
TYPES = ["not stated", "full", "part", "contract", "temporary", "intern"]  # position = the flag bits
MAX_STATES = 6

# --- words, hashes, title keys -------------------------------------------------------------------

IGNORED = {"and", "of", "the", "for", "in", "at"}
WORD = re.compile(r"[a-z0-9+#]+")
APOSTROPHES = str.maketrans("", "", "'\u2019")
# JavaScript's \s, spelled out because Python's differs.
SPACE = r"[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
TITLE_SPLIT = re.compile(rf"[,(|/:\u2013\u2014]|{SPACE}-|-{SPACE}")


def words_of(text):
    """The words of a text in order, repeats kept."""
    found = WORD.findall(text.lower().translate(APOSTROPHES))
    singular = [w[:-1] if len(w) > 3 and w[-1] == "s" and w[-2] != "s" else w for w in found]
    return [w for w in singular if w not in IGNORED]


def fnv(text):
    """FNV-1a, 32 bits, over UTF-8."""
    value = 0x811C9DC5
    for byte in text.encode():
        value = ((value ^ byte) * 0x01000193) & 0xFFFFFFFF
    return value


def check_hash(text):
    return fnv(text[::-1])


def title_key(title):
    """(key, full key) of the first part of a title that has a word."""
    for piece in TITLE_SPLIT.split(title.lower()):
        words = words_of(piece)
        if words:
            return words[-1], " ".join(words)
    return "", ""


# --- towns ---------------------------------------------------------------------------------------

SHORT = {"saint": "st", "fort": "ft", "mount": "mt"}


def normalise_town(name):
    text = "".join(c for c in unicodedata.normalize("NFD", name) if unicodedata.category(c)[0] != "M")
    text = re.sub(r"[.'\u2019]", "", text.lower())
    return " ".join(SHORT.get(w, w) for w in re.sub(r"[^a-z0-9]+", " ", text).split())


def split_census_name(name, rules):
    """(names without their designation, designation or "")."""
    name = name.removesuffix(" (balance)")
    designation = max((d for d in rules["designations"] if name.endswith(" " + d)), key=len, default="")
    rest = name.removesuffix(" " + designation) if designation else name
    bracket = re.search(r"\(([^)]*)\)", rest)
    return [rest[: bracket.start()] + rest[bracket.end() :], bracket[1]] if bracket else [rest], designation


def is_used(name, which, rules):
    """All places; of the subdivisions only the kinds that are towns to people."""
    name = name.removesuffix(" (balance)")
    return which == "places" or any(name.endswith(" " + d) for d in rules["subdivision_designations"])


def census_keys(state, name, which, rules):
    """Town keys one Census NAME gives, best first. `which` is "places" or "subdivisions"."""
    if not is_used(name, which, rules):
        return []
    names, designation = split_census_name(name, rules)
    if designation == "city":
        names += [n.strip().removesuffix(" Town") for n in names if n.strip().endswith(" Town")]
    keys = [normalise_town(n) for n in names]
    aliases = rules["aliases"].get(state, {})
    keys += [alias for key in keys for alias in aliases.get(key, [])]
    return [key for key in dict.fromkeys(keys) if key]


def load_towns(places, subdivisions, rules):
    """{state: {town key: (lat, lon)}} from the text of the two gazetteer files."""
    towns = {state: {} for state in STATES}
    entries = []  # (-land area, GEOID, state, name, which, position)
    for which, text in (("places", places), ("subdivisions", subdivisions)):
        lines = text.removeprefix("\ufeff").splitlines()
        columns = [c.strip() for c in lines[0].split("\t")]
        at = [columns.index(c) for c in ("ALAND", "GEOID", "USPS", "NAME", "INTPTLAT", "INTPTLONG")]
        rows = [[c.strip() for c in line.split("\t")] for line in lines[1:] if line.strip()]
        listed = sorted(
            (-int(land), geoid, state, name, which, (float(lat), float(lon)))
            for land, geoid, state, name, lat, lon in ([row[i] for i in at] for row in rows)
            if state in towns
        )
        for _, _, state, name, _, position in listed:
            for key in census_keys(state, name, which, rules):
                towns[state].setdefault(key, position)
        entries += listed
    for state, extra in rules["extra_towns"].items():
        for key, position in extra.items():
            towns[state].setdefault(key, tuple(position))
    for _, _, state, name, which, position in sorted(entries):
        if is_used(name, which, rules):
            names, designation = split_census_name(name, rules)
            for key in (normalise_town(f"{n} {designation}") for n in names):
                towns[state].setdefault(key, position)
    return towns


COUNTRY = [["united", "states", "of", "america"], ["united", "states"], ["usa"], ["us"]]
ZIP_AT_ENDS = re.compile(r"^\d{5}(?: \d{4})?(?: |$)|(?:^| )\d{5}(?: \d{4})?$")


def part_key(part):
    """A part of a location, normalised, without country words at its ends."""
    words = normalise_town(part).split()
    start, end = 0, len(words)
    # word by word from each end: outside text may repeat them thousands of times
    while name := next((n for n in COUNTRY if words[start : start + len(n)] == n), None):
        start += len(name)
    while name := next((n for n in COUNTRY if end - len(n) >= start and words[end - len(n) : end] == n), None):
        end -= len(name)
    return " ".join(words[start:end])


def cleaned(key, state):
    """The key without ZIP codes, then also without the state's own code or name at its end, its start, or both.

    A ZIP code may stand outside the state or between it and the town.
    """
    key = ZIP_AT_ENDS.sub("", key)
    if state is None:
        return [key]
    own = rf"(?:{state.lower()}|{STATES[state].lower()})"
    end = re.sub(rf"(?:^| ){own}$", "", key)
    start, both = (re.sub(rf"^{own}(?: |$)", "", text) for text in (key, end))
    return [key, *(ZIP_AT_ENDS.sub("", text) for text in (end, start, both))]


def find_town(location, known, state=None, town_state=None):
    """The town of a location in `known` (any container of town keys of `state`), else None.

    Sections that name the state come first, then those that name none.
    """
    sections = read_sections(location, town_state)
    ordered = [s for s, named in sections if state in named] + [s for s, named in sections if not named]
    return next((town for s in ordered if (town := town_in_section(s, known, state))), None)


def town_in_section(section, known, state):
    parts = PARTS.split(section)
    levels = [parts, [q for p in parts for q in p.split("-")]]
    for clean in (False, True):
        for pieces in levels:
            naming = None  # which pieces name the state; worked out once, when first needed
            for i, piece in enumerate(pieces):
                key = part_key(piece)
                for town in cleaned(key, state) if clean else [key]:
                    if town not in known:
                        continue
                    if town not in ONLY_STATE or BY_NAME[town] != state:
                        return town
                    # the state's own full name is a town only when another part names the state
                    if naming is None:
                        naming = [state in codes_in(p) or part_key(p) == town for p in pieces]
                        total = sum(naming)
                    if total > naming[i]:
                        return town
    return None


# --- states and partitions -----------------------------------------------------------------------

SECTIONS = re.compile(r"[;|]")  # several places in one location
PARTS = re.compile(r"[,/()\[\]{}]")
CODE = re.compile(r"(?<![^,\-\s()\[\]{}])(" + "|".join(sorted(STATES)) + r"|D\.C\.)(?!\w)")
NE_BEFORE_ZIP = re.compile(r"(?<![^,\-\s()\[\]{}])NE\s+\d{5}(?!\d)")
BY_NAME = {name.lower(): code for code, name in STATES.items()}
ONLY_STATE = BY_NAME.keys() - {"new york"}  # alone, these are the state and not its town; a bare New York is the city
NAME = re.compile(
    r"\b(" + "|".join(n.replace(" ", r"\s+") for n in sorted(BY_NAME, key=len, reverse=True)) + r")\b", re.I
)
NOT_A_WORKPLACE = {
    "us", "usa", "united", "states", "of", "america", "remote", "hybrid", "onsite",
    # "no place given"
    "any", "anywhere", "nationwide", "only", "location", "locations", "multiple", "various", "other", "unknown", "none",
    "not", "specified", "to", "be", "determined", "tbd", "na", "n", "a",
}


def codes_in(text):
    return {"DC" if code == "D.C." else code for code in CODE.findall(text)}


def without_towns(states):
    """Beside another state, New York and Washington are towns."""
    return states - {"NY", "WA"} or states


@lru_cache(maxsize=None)
def named_sections(location):
    """((section, states it names itself), ...)"""
    sections = SECTIONS.split(location)
    named, street_ne = [], []
    for section in sections:
        codes = codes_in(section)
        keys = {part_key(p) for p in re.split(rf"{PARTS.pattern}|-", section)}
        # in "100 NE Main St" it is a direction
        street_ne.append("NE" in codes and "ne" not in keys and not NE_BEFORE_ZIP.search(section))
        if street_ne[-1]:
            codes.remove("NE")
        named.append(codes or without_towns({BY_NAME[key] for key in keys.intersection(BY_NAME)}))
    if not any(named):
        found = [{" ".join(name.lower().split()) for name in NAME.findall(s)} - {"washington"} for s in sections]
        named = [without_towns({BY_NAME[name] for name in names}) for names in found]
    if not any(named):
        named = [{"NE"} if street else set() for street in street_ne]
    return tuple(zip(sections, map(frozenset, named)))


def read_sections(location, town_state=None):
    """named_sections, where sections naming no state beside others that do get the state of their town, if `town_state` has it."""
    sections = named_sections(location)
    if not town_state or not any(named for _, named in sections):
        return sections
    return [
        (s, named or ({town_state[town]} if (town := town_in_section(s, town_state, None)) else named)) for s, named in sections
    ]


def states_in(location, town_state=None):
    """Sorted codes of the states a location names."""
    return tuple(sorted(set().union(*(named for _, named in read_sections(location, town_state)))))


def names_workplace(location):
    return any(w not in NOT_A_WORKPLACE for w in normalise_town(location).split())


def partitions(states, remote):
    if len(states) > MAX_STATES:
        return ["REMOTE"] if remote else ["UNKNOWN"]
    return [*states, *(["REMOTE"] if remote else [])] or ["UNKNOWN"]


# --- other fields --------------------------------------------------------------------------------

TYPE_OF = {"full_time": 1, "part_time": 2, "contract": 3, "contractor": 3, "temporary": 4, "intern": 5}
REMOTE = re.compile(r"\bremote\b", re.I)
# With category "Pd", every character of Unicode's Dash property, and the soft hyphen and hyphen bullet.
DASHES = "\u00ad\u2043\u2053\u207b\u208b\u2212"
NEGATED = re.compile(r"\b(?:not|non|no)$", re.I)
HYBRID = re.compile(r"\bhybrid\b", re.I)


def job_type(employment_type):
    return TYPE_OF.get((employment_type or "").lower(), 0)


def is_dash(char):
    return unicodedata.category(char) == "Pd" or char in DASHES


def says_remote(text):
    for found in REMOTE.finditer(text):
        end = found.start()
        while end and (is_dash(text[end - 1]) or text[end - 1].isspace()):
            end -= 1
        if not NEGATED.search(text[max(0, end - 4) : end]):
            return True
    return False


def is_remote(remote_flag, workplace_type, location, title):
    workplace = (workplace_type or "").lower()
    if workplace in ("onsite", "hybrid"):
        return False
    return workplace in ("remote", "onsite_or_remote") or remote_flag is True or says_remote(location) or says_remote(title)


def is_hybrid(workplace_type, location, title):
    workplace = (workplace_type or "").lower()
    if workplace:
        return workplace == "hybrid"
    return bool(HYBRID.search(location) or HYBRID.search(title))


def pay_text(salary_summary):
    return (salary_summary or "")[:60]


def employer_key(company):
    return " ".join(company.lower().split())


def shown_name(spellings):
    """The commonest spelling, trimmed; on a tie the smallest by code point."""
    counts = Counter(spelling.strip() for spelling in spellings)
    return min(counts, key=lambda name: (-counts[name], name))


# --- jobs_link (contract section 3) --------------------------------------------------------------

ID = r"[A-Za-z0-9_-]{1,100}"
BOARDS = [
    (re.compile(rf"https?://(?:job-)?boards\.(eu\.)?greenhouse\.io/({ID})/jobs/."),
     lambda m: f"https://job-boards.{m[1] or ''}greenhouse.io/{m[2]}"),
    (re.compile(rf"https?://(jobs\.lever\.co|jobs\.ashbyhq\.com)/({ID})/."), lambda m: f"https://{m[1]}/{m[2]}"),
    (re.compile(rf"https?://apply\.workable\.com/({ID})/j/."), lambda m: f"https://apply.workable.com/{m[1]}/"),
    (re.compile(rf"https?://([a-z0-9-]+\.wd[0-9]{{1,3}}\.myworkdayjobs\.com)/(?:[a-z]{{2}}-[A-Z]{{2}}/)?({ID})/job/."),
     lambda m: f"https://{m[1]}/{m[2]}"),
]


def jobs_link(url):
    """The employer's board for a posting address, else None."""
    for pattern, link in BOARDS:
        if m := pattern.match(url):
            return link(m)
    return None
