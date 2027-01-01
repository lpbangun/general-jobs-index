"""The ledger: when each posting URL was first seen (by a build, or earlier by the source) and last seen, the earliest date it ever claimed, and a hash of its title,
employer and place (contract section 1).

One row per URL hash. The build works in whole seconds since 1970; the file holds UTC timestamps.
"""
import pyarrow as pa
import pyarrow.parquet as pq

DAY = 86400
KEEP_DAYS = 180
TIME = pa.timestamp("s", tz="UTC")
SCHEMA = pa.schema(
    [
        ("url_hash", pa.string()),
        ("first_seen", TIME),
        ("first_posted", TIME),
        ("last_seen", TIME),
        ("first_posted_date_only", pa.bool_()),
        ("posting_key", pa.string()),
    ]
)
BEGAN = b"ledger_began"  # file metadata: the first build's time, kept even after its rows are dropped
KEYS_BEGAN = b"keys_began"  # the first build that recorded posting keys
GONE_AFTER = 36 * 3600  # one missed daily collection is not a disappearance
SECONDS = pa.schema([(f.name, pa.int64() if f.type == TIME else f.type) for f in SCHEMA])


def read(path):
    """(rows with times as whole seconds, began, keys began). The last is None for a file from before posting keys."""
    table = pq.read_table(path)
    metadata = table.schema.metadata or {}
    began, keys_began = metadata.get(BEGAN), metadata.get(KEYS_BEGAN)
    if keys_began is None and table.schema.names == SCHEMA.names[:-1]:
        table = table.append_column("posting_key", pa.nulls(len(table), pa.string()))
    elif keys_began is None:
        began = None
    if table.schema.names != SCHEMA.names or began is None:
        raise ValueError(f"{path} is not a router ledger")
    return table.replace_schema_metadata(None).cast(SCHEMA).cast(SECONDS), int(began), keys_began and int(keys_began)


def empty():
    return SECONDS.empty_table()


def write(path, table, began, keys_began):
    metadata = {BEGAN: str(began), KEYS_BEGAN: str(keys_began)}
    pq.write_table(table.cast(SCHEMA).replace_schema_metadata(metadata), path, compression="zstd")


def update(con, old, now):
    """Merge the table `source(url_hash, earliest, earliest_date_only, posting_key, source_first_seen)`, one row per hash, into `old`.

    Creates the table `ledger`, sorted by hash. Its first_posted is the earliest date the posting ever claimed, or null.
    """
    con.register("old_ledger", old)
    con.execute(
        f"""
        create or replace temp table ledger as
        with both_sides as (
          select coalesce(o.url_hash, s.url_hash) as url_hash, least(o.first_seen, s.source_first_seen) as first_seen, o.last_seen,
                 s.url_hash is not null as present,
                 case when s.url_hash is null then o.posting_key else s.posting_key end as posting_key,
                 o.first_posted as old, o.first_posted_date_only as old_date_only, s.earliest as new, s.earliest_date_only as new_date_only,
                 case when o.first_posted is null or s.earliest is null then s.earliest is not null
                      -- the same day once with and once without a time: the time wins
                      when o.first_posted // {DAY} = s.earliest // {DAY} and o.first_posted_date_only <> s.earliest_date_only
                        then o.first_posted_date_only
                      else s.earliest < o.first_posted end as use_new
          from old_ledger o full join source s on o.url_hash = s.url_hash)
        select url_hash,
               least(coalesce(first_seen, {now}), {now})::bigint as first_seen,
               (case when use_new then new else old end)::bigint as first_posted,
               (case when present then greatest(coalesce(last_seen, {now}), {now}) else last_seen end)::bigint as last_seen,
               case when use_new then new_date_only else old_date_only end as first_posted_date_only,
               posting_key
        from both_sides
        where present or last_seen >= {now - KEEP_DAYS * DAY}
        order by url_hash
        """
    )
    con.unregister("old_ledger")


def count_earlier(con, since, now):
    """Creates `earlier(url_hash, earlier)` for the postings of `source`: the earlier ones of the same key now gone, or null."""
    con.execute(
        f"""
        create or replace temp table earlier as
        with listed as (select l.* from ledger l join source s using (url_hash)),
        counts as (
          select n.url_hash, count(*) as gone
          from listed n join ledger o using (posting_key)
          where o.last_seen < {now - GONE_AFTER} and o.first_seen < n.first_seen and o.first_posted // {DAY} < n.first_posted // {DAY}
          group by 1)
        select l.url_hash, case when gone > 0 then gone when l.posting_key is not null and l.first_posted is not null and l.first_seen > {since} then 0 end as earlier
        from listed l left join counts using (url_hash)
        """
    )
