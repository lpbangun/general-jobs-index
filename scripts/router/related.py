"""Related titles from O*NET occupations (contract section 1, `a/` files)."""
from collections import defaultdict

import numpy as np

from fields import words_of

MOST = 12


def read_onet(occupations, alternates):
    """[(occupation code, title)] from the text of the two O*NET files."""
    listed = []
    for text, column in ((occupations, "Title"), (alternates, "Job Title")):
        lines = text.removeprefix("\ufeff").splitlines()
        columns = lines[0].split("\t")
        code, title = columns.index("O*NET-SOC Code"), columns.index(column)
        listed += [(row[code], row[title].strip()) for line in lines[1:] if line and (row := line.split("\t"))]
    return listed


def count_matches(word_sets, job_words, jobs):
    """How many jobs have every word of each set. job_words: a word tuple per distinct job title; jobs: jobs with that title."""
    wanted = set().union(*word_sets) if word_sets else set()
    titles_with = defaultdict(list)
    for number, words in enumerate(job_words):
        for word in wanted.intersection(words):
            titles_with[word].append(number)
    titles_with = {word: np.array(numbers) for word, numbers in titles_with.items()}
    jobs = np.asarray(jobs, dtype=np.int64)
    counts = {}
    for words in word_sets:
        lists = sorted((titles_with.get(w, ()) for w in words), key=len)
        found = lists[0]
        for other in lists[1:]:
            if len(found) == 0:
                break
            at = np.minimum(np.searchsorted(other, found), len(other) - 1)
            found = found[other[at] == found]
        counts[words] = int(jobs[found].sum()) if len(found) else 0
    return counts


def related_titles(listed, job_words, jobs):
    """{title key: up to 12 titles of the same occupations that match jobs in this build}."""
    words = {title: words_of(title) for _, title in listed}
    listed = [(code, title) for code, title in listed if words[title]]
    sets = {title: frozenset(words[title]) for _, title in listed}
    counts = count_matches(set(sets.values()), job_words, jobs)

    occupations, titles = defaultdict(set), defaultdict(set)
    for code, title in listed:
        occupations[" ".join(words[title])].add(code)
        if counts[sets[title]]:
            titles[code].add(title)

    related = {}
    for key, codes in occupations.items():
        key_words = set(key.split())
        pool = set().union(*(titles[code] for code in codes))
        kept = {}
        for title in sorted((t for t in pool if not key_words <= sets[t]), key=lambda t: (-counts[sets[t]], t)):
            kept.setdefault(sets[title], title)
            if len(kept) == MOST:
                break
        if kept:
            related[key] = list(kept.values())
    return related
