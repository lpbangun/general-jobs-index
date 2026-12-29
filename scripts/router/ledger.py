"""The ledger: when each posting URL was first and last seen, and the earliest date it ever claimed (contract section 1).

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
    ]
)
BEGAN = b"ledger_began"  # file metadata: the first build's time, kept even after its rows are dropped
SECONDS = pa.schema([(f.name, pa.int64() if f.type == TIME else f.type) for f in SCHEMA])


def read(path):
    """(rows with times as whole seconds, began)."""
    table = pq.read_table(path)
    began = (table.schema.metadata or {}).get(BEGAN)
    if table.schema.names != SCHEMA.names or began is None:
        raise ValueError(f"{path} is not a router ledger")
    return table.replace_schema_metadata(None).cast(SCHEMA).cast(SECONDS), int(began)


def empty():
    return SECONDS.empty_table()


def write(path, table, began):
    pq.write_table(table.cast(SCHEMA).replace_schema_metadata({BEGAN: str(began)}), path, compression="zstd")


def update(con, old, now):
    """Merge the table `source(url_hash, earliest, earliest_date_only)`, one row per hash, into `old`.

    Creates the table `ledger`, sorted by hash. Its first_posted is each posting's effective date.
    """
    con.register("old_ledger", old)
    con.execute(
        f"""
        create or replace temp table ledger as
        with both_sides as (
          select coalesce(o.url_hash, s.url_hash) as url_hash, o.first_seen, o.last_seen,
                 s.url_hash is not null as present,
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
               case when use_new then new_date_only else old_date_only end as first_posted_date_only
        from both_sides
        where present or last_seen >= {now - KEEP_DAYS * DAY}
        order by url_hash
        """
    )
    con.unregister("old_ledger")
