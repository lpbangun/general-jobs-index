#!/usr/bin/env python3
"""Download the source files for the US jobs router index build."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

USER_AGENT = "us-jobs-router-build/1"
STAPPLY_URL = "https://storage.stapply.ai/jobs/v1/all.parquet"

CENSUS_PLACES_URL = (
    "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/"
    "2024_Gazetteer/2024_Gaz_place_national.zip"
)
CENSUS_PLACES_SHA256 = (
    "cf262fc92b2326f7a8c62a89d156a60eb17d64d6d35f7a62310c43bb08972c06"
)
CENSUS_COUSUB_URL = (
    "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/"
    "2024_Gazetteer/2024_Gaz_cousubs_national.zip"
)
CENSUS_COUSUB_SHA256 = (
    "5b9404979bdd978f6eaf6b37dc2bd995f9aedbdbfac1fe7c98c407bc1a337f75"
)
ONET_URL = "https://www.onetcenter.org/dl_files/database/db_31_1_text.zip"
ONET_SHA256 = "9758c1c78f148c5bf7f2f05508794c272897b79ffaba49b79a784812f85dd623"

# Output name, pinned URL, pinned SHA-256.
PINNED = (
    ("places.zip", CENSUS_PLACES_URL, CENSUS_PLACES_SHA256),
    ("cousub.zip", CENSUS_COUSUB_URL, CENSUS_COUSUB_SHA256),
)

# Output name, exact member name in the pinned O*NET text database zip.
ONET_MEMBERS = (
    ("onet-occupations.txt", "db_31_1_text/Occupation Data.txt"),
    ("onet-alternate-titles.txt", "db_31_1_text/Job Titles.txt"),
)

CHUNK_SIZE = 1 << 20
TIMEOUT_SECONDS = 60
MAX_TRIES = 3
RETRY_WAITS = (1.0, 2.0)


class FetchError(Exception):
    pass


class RetryableError(Exception):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def ensure_https(url: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise FetchError(f"not an https URL: {url}")


class HTTPSOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        ensure_https(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


OPENER = urllib.request.build_opener(HTTPSOnlyRedirectHandler())


def _url_filename(url: str) -> str:
    name = Path(urllib.parse.urlsplit(url).path).name
    if not name:
        raise FetchError(f"URL has no file name: {url}")
    return name


def _download_once(
    url: str,
    directory: Path,
    prefix: str,
    expected_sha256: str | None,
    parquet: bool,
) -> tuple[Path, dict]:
    ensure_https(url)
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Encoding": "identity",
        },
    )
    try:
        response = OPENER.open(request, timeout=TIMEOUT_SECONDS)
    except urllib.error.HTTPError as exc:
        code = exc.code
        exc.close()
        if 500 <= code < 600:
            raise RetryableError(f"HTTP {code} from {url}") from None
        raise FetchError(f"HTTP {code} from {url}") from None
    except (
        urllib.error.URLError,
        TimeoutError,
        ConnectionError,
        http.client.HTTPException,
        OSError,
    ) as exc:
        raise RetryableError(f"{url}: {exc}") from None

    with response:
        status = getattr(response, "status", None)
        if status is None:
            status = response.getcode()
        if status != 200:
            raise FetchError(f"HTTP {status} from {url}")

        length_header = response.headers.get("Content-Length")
        if length_header is None:
            raise FetchError(f"missing Content-Length from {url}")
        try:
            content_length = int(length_header)
        except ValueError:
            raise FetchError(
                f"bad Content-Length from {url}: {length_header!r}"
            ) from None
        if content_length < 0:
            raise FetchError(f"bad Content-Length from {url}: {length_header!r}")

        last_modified = response.headers.get("Last-Modified")
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{prefix}.", suffix=".tmp", dir=directory
        )
        tmp = Path(tmp_name)
        digest = hashlib.sha256()
        total = 0
        try:
            with os.fdopen(fd, "wb") as handle:
                while True:
                    try:
                        chunk = response.read(CHUNK_SIZE)
                    except (
                        urllib.error.URLError,
                        TimeoutError,
                        ConnectionError,
                        http.client.HTTPException,
                        OSError,
                    ) as exc:
                        raise RetryableError(f"{url}: {exc}") from None
                    if not chunk:
                        break
                    handle.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
                handle.flush()
                os.fsync(handle.fileno())

            if total != content_length:
                raise RetryableError(
                    f"{url}: got {total} bytes, Content-Length is {content_length}"
                )

            actual_sha256 = digest.hexdigest()
            if expected_sha256 is not None and actual_sha256 != expected_sha256:
                raise FetchError(
                    f"{url}: SHA-256 {actual_sha256} does not match {expected_sha256}"
                )

            if parquet:
                if total < 8:
                    raise FetchError(f"{url}: parquet file is too short")
                with tmp.open("rb") as handle:
                    if handle.read(4) != b"PAR1":
                        raise FetchError(f"{url}: parquet file does not start with PAR1")
                    handle.seek(-4, os.SEEK_END)
                    if handle.read(4) != b"PAR1":
                        raise FetchError(f"{url}: parquet file does not end with PAR1")

            return tmp, {
                "bytes": total,
                "sha256": actual_sha256,
                "last_modified": last_modified,
            }
        except BaseException:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise


def download_temp(
    url: str,
    directory: Path,
    prefix: str,
    expected_sha256: str | None = None,
    parquet: bool = False,
) -> tuple[Path, dict]:
    directory.mkdir(parents=True, exist_ok=True)
    last_error: Exception | None = None
    for attempt in range(MAX_TRIES):
        try:
            return _download_once(
                url, directory, prefix, expected_sha256, parquet
            )
        except RetryableError as exc:
            last_error = exc
            if attempt + 1 < MAX_TRIES:
                time.sleep(RETRY_WAITS[attempt])
    raise FetchError(str(last_error))


def download_atomic(
    url: str,
    dest: Path,
    expected_sha256: str | None = None,
    parquet: bool = False,
) -> dict:
    tmp, meta = download_temp(
        url, dest.parent, dest.name, expected_sha256, parquet
    )
    try:
        os.replace(tmp, dest)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return meta


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(CHUNK_SIZE)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def copy_atomic(src: Path, dest: Path) -> tuple[int, str]:
    digest = hashlib.sha256()
    total = 0
    with src.open("rb") as inp:
        fd, tmp_name = tempfile.mkstemp(
            prefix=f".{dest.name}.", suffix=".tmp", dir=dest.parent
        )
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as out:
                while True:
                    chunk = inp.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    out.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, dest)
        except BaseException:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise
    return total, digest.hexdigest()


def extract_member(zip_path: Path, member_name: str, dest: Path) -> tuple[int, str]:
    try:
        with zipfile.ZipFile(zip_path) as archive:
            matches = [
                info for info in archive.infolist() if info.filename == member_name
            ]
            if len(matches) != 1:
                raise FetchError(
                    f"{zip_path}: expected one member {member_name!r}, found {len(matches)}"
                )
            if matches[0].is_dir():
                raise FetchError(f"{zip_path}: {member_name!r} is a directory")
            fd, tmp_name = tempfile.mkstemp(
                prefix=f".{dest.name}.", suffix=".tmp", dir=dest.parent
            )
            tmp = Path(tmp_name)
            digest = hashlib.sha256()
            total = 0
            try:
                with os.fdopen(fd, "wb") as out, archive.open(matches[0]) as src:
                    while True:
                        chunk = src.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        out.write(chunk)
                        digest.update(chunk)
                        total += len(chunk)
                    out.flush()
                    os.fsync(out.fileno())
                os.replace(tmp, dest)
            except BaseException:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
                raise
    except FetchError:
        raise
    except (zipfile.BadZipFile, KeyError, RuntimeError, OSError) as exc:
        raise FetchError(f"{zip_path}: {exc}") from None
    return total, digest.hexdigest()


def write_json_atomic(dest: Path, value: dict) -> None:
    data = (json.dumps(value, indent=2) + "\n").encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{dest.name}.", suffix=".tmp", dir=dest.parent
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, dest)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _file_record(name: str, url: str, meta: dict) -> dict:
    return {
        "name": name,
        "url": url,
        "bytes": meta["bytes"],
        "sha256": meta["sha256"],
        "fetched_at": now_iso(),
        "last_modified": meta["last_modified"],
    }


def _cache_matches(path: Path, expected_sha256: str) -> bool:
    if not path.is_file():
        return False
    try:
        return sha256_file(path) == expected_sha256
    except OSError:
        return False


def run(out_dir: Path, cache_dir: Path | None) -> None:
    if out_dir.exists():
        if not out_dir.is_dir():
            raise FetchError(f"output path is not a directory: {out_dir}")
        if any(out_dir.iterdir()):
            raise FetchError(f"output directory is not empty: {out_dir}")
    else:
        out_dir.mkdir(parents=True)
    if cache_dir is not None:
        cache_dir.mkdir(parents=True, exist_ok=True)

    created: list[Path] = []
    records: list[dict] = []
    try:
        meta = download_atomic(
            STAPPLY_URL, out_dir / "all.parquet", parquet=True
        )
        created.append(out_dir / "all.parquet")
        records.append(_file_record("all.parquet", STAPPLY_URL, meta))

        for name, url, expected_sha256 in PINNED:
            if cache_dir is not None:
                cached = cache_dir / _url_filename(url)
                if _cache_matches(cached, expected_sha256):
                    last_modified = None
                else:
                    cached_meta = download_atomic(
                        url, cached, expected_sha256
                    )
                    last_modified = cached_meta["last_modified"]
                size, digest = copy_atomic(cached, out_dir / name)
                meta = {
                    "bytes": size,
                    "sha256": digest,
                    "last_modified": last_modified,
                }
            else:
                meta = download_atomic(url, out_dir / name, expected_sha256)
            created.append(out_dir / name)
            records.append(_file_record(name, url, meta))

        zip_tmp: Path | None = None
        if cache_dir is not None:
            cached_zip = cache_dir / _url_filename(ONET_URL)
            if _cache_matches(cached_zip, ONET_SHA256):
                zip_path = cached_zip
                onet_last_modified = None
            else:
                zip_meta = download_atomic(ONET_URL, cached_zip, ONET_SHA256)
                zip_path = cached_zip
                onet_last_modified = zip_meta["last_modified"]
        else:
            zip_path, zip_meta = download_temp(
                ONET_URL, out_dir, "onet-database", ONET_SHA256
            )
            zip_tmp = zip_path
            onet_last_modified = zip_meta["last_modified"]

        try:
            for name, member_name in ONET_MEMBERS:
                size, digest = extract_member(
                    zip_path, member_name, out_dir / name
                )
                created.append(out_dir / name)
                records.append(
                    _file_record(
                        name,
                        ONET_URL,
                        {
                            "bytes": size,
                            "sha256": digest,
                            "last_modified": onet_last_modified,
                        },
                    )
                )
        finally:
            if zip_tmp is not None:
                zip_tmp.unlink(missing_ok=True)

        manifest = {"fetched_at": now_iso(), "files": records}
        input_path = out_dir / "input.json"
        write_json_atomic(input_path, manifest)
        created.append(input_path)
    except BaseException:
        for path in reversed(created):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch US jobs router build inputs."
    )
    parser.add_argument("--out", default="dist-router/input")
    parser.add_argument("--cache", default=None)
    args = parser.parse_args(argv)
    try:
        run(
            Path(args.out),
            Path(args.cache) if args.cache is not None else None,
        )
    except Exception as exc:
        print(f"fetch failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
