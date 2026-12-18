#!/usr/bin/env python3
"""
Local Zotero Bridge for NotebookLM Citation Deep Link.

Responsibilities:
- Read Zotero library items and PDF attachments safely via a temporary WAL-aware
  snapshot of zotero.sqlite (zero locking impact on running Zotero).
- Maintain a persistent local SQLite mapping database associating NotebookLM
  source titles with Zotero attachment keys (and parent item keys).
- Match NotebookLM source titles to Zotero PDFs and resolve passage snippets
  to exact PDF page numbers using macOS PDFKit (pdf_page_finder).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

BRIDGE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = BRIDGE_DIR.parent
DEFAULT_DB_PATH = PROJECT_DIR / "data" / "mappings.sqlite"
SWIFT_SRC_PATH = BRIDGE_DIR / "pdf_page_finder.swift"
SWIFT_BIN_PATH = BRIDGE_DIR / "bin" / "pdf_page_finder"

DEFAULT_PORT = int(os.environ.get("NLM_ZOTERO_PORT", "23120"))
ZOTERO_PLUGIN_BASE = os.environ.get("NLM_ZOTERO_PLUGIN_URL", "http://127.0.0.1:23119").rstrip("/")
ZOTERO_URI_RE = re.compile(
    r"^zotero://(?:open-pdf|select)/(?:library|groups/\d+)/items/[A-Za-z0-9]{4,16}(?:\?page=\d{1,5})?$"
)
ATTACHMENT_KEY_RE = re.compile(r"^[A-Za-z0-9]{4,16}$")
YEAR_RE = re.compile(r"\b(19\d{2}|20\d{2})\b")

LIGATURE_MAP = str.maketrans({
    "\ufb00": "ff",
    "\ufb01": "fi",
    "\ufb02": "fl",
    "\ufb03": "ffi",
    "\ufb04": "ffl",
    "\ufb05": "st",
    "\ufb06": "st",
    "\u2018": "'",
    "\u2019": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u2013": "-",
    "\u2014": "-",
    "\u00a0": " ",
})


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_title(text: str) -> str:
    """Normalize source/paper titles for resilient fuzzy comparison."""
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", text).translate(LIGATURE_MAP).lower().strip()
    if s.endswith(".pdf"):
        s = s[:-4]
    s = re.sub(r"[_\-—–:/\\.,;!?()\[\]{}\"'`]+", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def tokenize_title(text: str) -> set[str]:
    norm = normalize_title(text)
    if not norm:
        return set()
    tokens = set(t for t in norm.split(" ") if len(t) >= 2 or t.isdigit())
    # Add CJK bigrams so Chinese/Japanese titles without spaces match reliably.
    cjk_runs = re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+", norm)
    for run in cjk_runs:
        if len(run) == 1:
            tokens.add(run)
        else:
            for i in range(len(run) - 1):
                tokens.add(run[i : i + 2])
    return tokens


def normalize_for_match(text: str) -> tuple[str, str]:
    """Return (normalized_whitespace_text, compact_alnum_cjk_text)."""
    if not text:
        return "", ""
    s = unicodedata.normalize("NFKC", text).translate(LIGATURE_MAP)
    s = re.sub(r"([A-Za-z])-\s+([A-Za-z])", r"\1\2", s)
    s = s.lower()
    norm_text = re.sub(r"\s+", " ", s).strip()
    compact_text = "".join(ch for ch in norm_text if ch.isalnum())
    return norm_text, compact_text


def normalize_raw_for_find(text: str) -> str:
    """Collapse whitespace without altering hyphens so phrases match Zotero PDFFindController verbatim."""
    if not text:
        return ""
    s = unicodedata.normalize("NFKC", text).translate(LIGATURE_MAP)
    return re.sub(r"\s+", " ", s).strip()


def parse_zotero_prefs() -> tuple[Path | None, Path | None]:
    """Inspect Zotero Profiles/*/prefs.js for custom dataDir and baseAttachmentPath."""
    profiles_dir = Path.home() / "Library" / "Application Support" / "Zotero" / "Profiles"
    if not profiles_dir.is_dir():
        return None, None

    data_dir: Path | None = None
    use_data_dir: bool | None = None
    base_attach_dir: Path | None = None

    pref_re = re.compile(r'user_pref\(\s*"([^"]+)"\s*,\s*(.+?)\s*\);')
    for prefs_file in sorted(profiles_dir.glob("*/prefs.js")):
        try:
            content = prefs_file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for match in pref_re.finditer(content):
            key, raw_val = match.group(1), match.group(2).strip()
            if key == "extensions.zotero.dataDir":
                try:
                    data_dir = Path(json.loads(raw_val)).expanduser()
                except Exception:
                    pass
            elif key == "extensions.zotero.useDataDir":
                use_data_dir = raw_val == "true"
            elif key == "extensions.zotero.baseAttachmentPath":
                try:
                    base_attach_dir = Path(json.loads(raw_val)).expanduser()
                except Exception:
                    pass

    if use_data_dir is False:
        data_dir = None
    return data_dir, base_attach_dir


def detect_zotero_dirs() -> tuple[Path, Path | None]:
    env_dir = os.environ.get("ZOTERO_DATA_DIR")
    pref_data_dir, pref_base_attach = parse_zotero_prefs()

    if env_dir:
        candidate = Path(env_dir).expanduser()
        if (candidate / "zotero.sqlite").is_file():
            return candidate, pref_base_attach

    candidates = [
        pref_data_dir,
        Path.home() / "Zotero",
        Path.home() / "Documents" / "Zotero",
    ]
    for cand in candidates:
        if cand and (cand / "zotero.sqlite").is_file():
            return cand, pref_base_attach

    raise FileNotFoundError(
        "Could not locate zotero.sqlite. Set ZOTERO_DATA_DIR or verify Zotero data directory."
    )


def ensure_pdf_helper() -> Path | None:
    """Ensure native Swift PDFKit extractor is compiled and up to date."""
    if SWIFT_BIN_PATH.is_file():
        if not SWIFT_SRC_PATH.is_file() or SWIFT_BIN_PATH.stat().st_mtime >= SWIFT_SRC_PATH.stat().st_mtime:
            return SWIFT_BIN_PATH

    if not SWIFT_SRC_PATH.is_file():
        return None

    swiftc = shutil.which("swiftc")
    if not swiftc:
        return None

    SWIFT_BIN_PATH.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [swiftc, "-O", str(SWIFT_SRC_PATH), "-o", str(SWIFT_BIN_PATH)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and SWIFT_BIN_PATH.is_file():
        return SWIFT_BIN_PATH
    return None


class ZoteroCatalog:
    """Thread-safe, WAL-aware snapshot reader for Zotero's SQLite database."""

    def __init__(self, data_dir: Path, base_attachment_dir: Path | None = None) -> None:
        self.data_dir = data_dir
        self.base_attachment_dir = base_attachment_dir
        self._lock = threading.Lock()
        self._last_sig: tuple[tuple[int, int], tuple[int, int]] | None = None
        self._last_check_ts = 0.0
        self._items: list[dict[str, Any]] = []
        self._by_key: dict[str, dict[str, Any]] = {}

    def _file_sig(self, path: Path) -> tuple[int, int]:
        try:
            st = path.stat()
            return (st.st_mtime_ns, st.st_size)
        except FileNotFoundError:
            return (0, 0)

    def get_items(self) -> list[dict[str, Any]]:
        with self._lock:
            now = time.monotonic()
            if self._items and (now - self._last_check_ts) < 2.0:
                return self._items
            self._last_check_ts = now
            sig = (
                self._file_sig(self.data_dir / "zotero.sqlite"),
                self._file_sig(self.data_dir / "zotero.sqlite-wal"),
            )
            if sig != self._last_sig or not self._items:
                self._reload_locked()
                self._last_sig = sig
            return self._items

    def get_by_key(self, attachment_key: str) -> dict[str, Any] | None:
        self.get_items()
        return self._by_key.get(attachment_key)

    def _resolve_pdf_path(self, attachment_key: str, raw_path: str | None) -> tuple[str | None, str]:
        if raw_path:
            if raw_path.startswith("storage:"):
                rel = raw_path[len("storage:") :]
                filename = os.path.basename(rel)
                exact = self.data_dir / "storage" / attachment_key / rel
                if exact.is_file():
                    return str(exact), filename
                storage_folder = self.data_dir / "storage" / attachment_key
                if storage_folder.is_dir():
                    pdfs = sorted(storage_folder.glob("*.pdf"))
                    if pdfs:
                        return str(pdfs[0]), filename or pdfs[0].name
                return None, filename

            if raw_path.startswith("attachments:") and self.base_attachment_dir:
                rel = raw_path[len("attachments:") :]
                candidate = self.base_attachment_dir / rel
                filename = os.path.basename(rel)
                return (str(candidate) if candidate.is_file() else None), filename

            p = Path(raw_path).expanduser()
            if p.is_absolute():
                return (str(p) if p.is_file() else None), p.name

        storage_folder = self.data_dir / "storage" / attachment_key
        if storage_folder.is_dir():
            pdfs = sorted(storage_folder.glob("*.pdf"))
            if pdfs:
                return str(pdfs[0]), pdfs[0].name
        return None, ""

    def _reload_locked(self) -> None:
        with tempfile.TemporaryDirectory(prefix="zotero_snap_") as tmpdir:
            tmp_path = Path(tmpdir)
            for name in ("zotero.sqlite", "zotero.sqlite-wal", "zotero.sqlite-shm"):
                src = self.data_dir / name
                if src.is_file():
                    shutil.copy2(src, tmp_path / name)

            conn = sqlite3.connect(str(tmp_path / "zotero.sqlite"))
            conn.row_factory = sqlite3.Row
            try:
                rows = conn.execute(
                    """
                    SELECT
                        att.itemID AS att_id,
                        att_item.key AS attachment_key,
                        att.parentItemID AS parent_id,
                        par_item.key AS parent_key,
                        att.linkMode AS link_mode,
                        att.contentType AS content_type,
                        att.path AS raw_path,
                        lib.type AS library_type,
                        grp.groupID AS group_id
                    FROM itemAttachments att
                    JOIN items att_item ON att_item.itemID = att.itemID
                    JOIN libraries lib ON lib.libraryID = att_item.libraryID
                    LEFT JOIN groups grp ON grp.libraryID = att_item.libraryID
                    LEFT JOIN items par_item ON par_item.itemID = att.parentItemID
                    WHERE (att.contentType = 'application/pdf' OR LOWER(COALESCE(att.path, '')) LIKE '%.pdf')
                      AND att.itemID NOT IN (SELECT itemID FROM deletedItems)
                      AND (att.parentItemID IS NULL OR att.parentItemID NOT IN (SELECT itemID FROM deletedItems))
                    """
                ).fetchall()

                wanted_fields = ("title", "date", "DOI", "shortTitle", "publicationTitle")
                field_rows = conn.execute(
                    f"SELECT fieldID, fieldName FROM fields WHERE fieldName IN ({','.join('?' for _ in wanted_fields)})",
                    wanted_fields,
                ).fetchall()
                field_id_to_name = {r["fieldID"]: r["fieldName"] for r in field_rows}

                target_ids: set[int] = set()
                for r in rows:
                    target_ids.add(r["att_id"])
                    if r["parent_id"] is not None:
                        target_ids.add(r["parent_id"])

                fields_by_item: dict[int, dict[str, str]] = {}
                creators_by_item: dict[int, list[str]] = {}

                if target_ids and field_id_to_name:
                    id_list = list(target_ids)
                    f_ids = list(field_id_to_name.keys())
                    # Chunk queries well below SQLite variable limit.
                    for i in range(0, len(id_list), 500):
                        chunk = id_list[i : i + 500]
                        placeholders_items = ",".join("?" for _ in chunk)
                        placeholders_fields = ",".join("?" for _ in f_ids)
                        meta_rows = conn.execute(
                            f"""
                            SELECT idata.itemID, idata.fieldID, val.value
                            FROM itemData idata
                            JOIN itemDataValues val ON val.valueID = idata.valueID
                            WHERE idata.itemID IN ({placeholders_items})
                              AND idata.fieldID IN ({placeholders_fields})
                            """,
                            chunk + f_ids,
                        ).fetchall()
                        for mr in meta_rows:
                            fname = field_id_to_name.get(mr["fieldID"])
                            if fname and mr["value"] is not None:
                                fields_by_item.setdefault(mr["itemID"], {})[fname] = str(mr["value"])

                        creator_rows = conn.execute(
                            f"""
                            SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode
                            FROM itemCreators ic
                            JOIN creators c ON c.creatorID = ic.creatorID
                            WHERE ic.itemID IN ({placeholders_items})
                            ORDER BY ic.itemID, ic.orderIndex
                            """,
                            chunk,
                        ).fetchall()
                        for cr in creator_rows:
                            last = (cr["lastName"] or "").strip()
                            first = (cr["firstName"] or "").strip()
                            display = last if cr["fieldMode"] == 1 or not first else f"{last}, {first}" if last else first
                            if display:
                                creators_by_item.setdefault(cr["itemID"], []).append(display)
            finally:
                conn.close()

        items: list[dict[str, Any]] = []
        by_key: dict[str, dict[str, Any]] = {}
        for r in rows:
            att_key = r["attachment_key"]
            parent_id = r["parent_id"]
            parent_key = r["parent_key"] or att_key
            att_meta = fields_by_item.get(r["att_id"], {})
            par_meta = fields_by_item.get(parent_id, {}) if parent_id is not None else {}

            pdf_path, filename = self._resolve_pdf_path(att_key, r["raw_path"])
            if not filename:
                filename = att_meta.get("title") or f"{att_key}.pdf"

            title = par_meta.get("title") or att_meta.get("title") or os.path.splitext(filename)[0]
            date_str = par_meta.get("date") or ""
            year_m = YEAR_RE.search(date_str)
            year = year_m.group(1) if year_m else ""
            authors = creators_by_item.get(parent_id, []) if parent_id is not None else []
            first_author = authors[0].split(",")[0].strip() if authors else ""

            label_parts = []
            if first_author:
                label_parts.append(first_author)
            if year:
                label_parts.append(f"({year})")
            prefix = " ".join(label_parts)
            citation_label = f"{prefix} — {title}" if prefix else title

            record = {
                "attachmentKey": att_key,
                "parentItemKey": parent_key,
                "libraryType": r["library_type"] or "user",
                "groupId": r["group_id"],
                "title": title,
                "shortTitle": par_meta.get("shortTitle") or "",
                "filename": filename,
                "authors": authors,
                "year": year,
                "doi": par_meta.get("DOI") or "",
                "publicationTitle": par_meta.get("publicationTitle") or "",
                "citationLabel": citation_label,
                "hasPdfFile": bool(pdf_path),
                "_pdfPath": pdf_path,
                "_normFilename": normalize_title(filename),
                "_normTitle": normalize_title(title),
                "_tokens": tokenize_title(f"{filename} {title} {' '.join(authors)} {year}"),
            }
            items.append(record)
            by_key[att_key] = record

        items.sort(key=lambda x: x["title"].lower())
        self._items = items
        self._by_key = by_key


def public_item_view(item: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in item.items() if not k.startswith("_")}


class MappingStore:
    """Persistent SQLite storage for NotebookLM <-> Zotero mappings & PDF page text cache."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS mappings (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        notebook_id TEXT NOT NULL DEFAULT '*',
                        source_title TEXT NOT NULL,
                        source_norm TEXT NOT NULL,
                        attachment_key TEXT NOT NULL,
                        parent_item_key TEXT,
                        library_type TEXT NOT NULL DEFAULT 'user',
                        group_id INTEGER,
                        match_type TEXT NOT NULL DEFAULT 'manual',
                        confidence REAL NOT NULL DEFAULT 1.0,
                        updated_at TEXT NOT NULL,
                        UNIQUE(notebook_id, source_title)
                    );
                    CREATE INDEX IF NOT EXISTS idx_mappings_norm ON mappings(source_norm);

                    CREATE TABLE IF NOT EXISTS page_cache_meta (
                        attachment_key TEXT PRIMARY KEY,
                        file_mtime_ns INTEGER NOT NULL,
                        total_pages INTEGER NOT NULL,
                        indexed_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS pdf_pages (
                        attachment_key TEXT NOT NULL,
                        page_num INTEGER NOT NULL,
                        raw_text TEXT NOT NULL DEFAULT '',
                        norm_text TEXT NOT NULL,
                        compact_text TEXT NOT NULL,
                        PRIMARY KEY (attachment_key, page_num)
                    );
                    """
                )
                cols = {r[1] for r in conn.execute("PRAGMA table_info(pdf_pages)").fetchall()}
                if "raw_text" not in cols:
                    conn.execute("ALTER TABLE pdf_pages ADD COLUMN raw_text TEXT NOT NULL DEFAULT ''")
                    conn.execute("DELETE FROM page_cache_meta")
                conn.commit()
            finally:
                conn.close()

    def count_mappings(self) -> int:
        with self._lock:
            conn = self._connect()
            try:
                return int(conn.execute("SELECT COUNT(*) FROM mappings").fetchone()[0])
            finally:
                conn.close()

    def list_mappings(self, notebook_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                if notebook_id:
                    rows = conn.execute(
                        """
                        SELECT * FROM mappings
                        WHERE notebook_id = ? OR notebook_id = '*'
                        ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END, updated_at DESC
                        """,
                        (notebook_id, notebook_id),
                    ).fetchall()
                else:
                    rows = conn.execute("SELECT * FROM mappings ORDER BY updated_at DESC").fetchall()
                return [self._row_to_dict(r) for r in rows]
            finally:
                conn.close()

    def find_mapping(self, source_title: str, notebook_id: str = "*") -> dict[str, Any] | None:
        source_norm = normalize_title(source_title)
        with self._lock:
            conn = self._connect()
            try:
                # 1. Exact title in current notebook, then global '*'
                row = conn.execute(
                    """
                    SELECT * FROM mappings
                    WHERE source_title = ? AND notebook_id IN (?, '*')
                    ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END
                    LIMIT 1
                    """,
                    (source_title, notebook_id, notebook_id),
                ).fetchone()
                if row:
                    return self._row_to_dict(row)

                # 2. Normalized title fallback
                if source_norm:
                    row = conn.execute(
                        """
                        SELECT * FROM mappings
                        WHERE source_norm = ? AND notebook_id IN (?, '*')
                        ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END
                        LIMIT 1
                        """,
                        (source_norm, notebook_id, notebook_id),
                    ).fetchone()
                    if row:
                        return self._row_to_dict(row)
                return None
            finally:
                conn.close()

    def upsert_mapping(
        self,
        source_title: str,
        attachment_key: str,
        parent_item_key: str | None = None,
        library_type: str = "user",
        group_id: int | None = None,
        notebook_id: str = "*",
        match_type: str = "manual",
        confidence: float = 1.0,
    ) -> dict[str, Any]:
        source_title = source_title.strip()
        if not source_title:
            raise ValueError("sourceTitle must not be empty")
        if not ATTACHMENT_KEY_RE.match(attachment_key):
            raise ValueError("Invalid attachmentKey format")
        nb_id = (notebook_id or "*").strip() or "*"
        norm = normalize_title(source_title)
        ts = now_iso()

        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    INSERT INTO mappings (
                        notebook_id, source_title, source_norm, attachment_key,
                        parent_item_key, library_type, group_id, match_type, confidence, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(notebook_id, source_title) DO UPDATE SET
                        source_norm = excluded.source_norm,
                        attachment_key = excluded.attachment_key,
                        parent_item_key = excluded.parent_item_key,
                        library_type = excluded.library_type,
                        group_id = excluded.group_id,
                        match_type = excluded.match_type,
                        confidence = excluded.confidence,
                        updated_at = excluded.updated_at
                    """,
                    (
                        nb_id,
                        source_title,
                        norm,
                        attachment_key,
                        parent_item_key or attachment_key,
                        library_type or "user",
                        group_id,
                        match_type,
                        float(confidence),
                        ts,
                    ),
                )
                conn.commit()
                row = conn.execute(
                    "SELECT * FROM mappings WHERE notebook_id = ? AND source_title = ?",
                    (nb_id, source_title),
                ).fetchone()
                return self._row_to_dict(row)
            finally:
                conn.close()

    def delete_mapping(self, source_title: str, notebook_id: str = "*") -> bool:
        nb_id = (notebook_id or "*").strip() or "*"
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "DELETE FROM mappings WHERE notebook_id = ? AND source_title = ?",
                    (nb_id, source_title.strip()),
                )
                conn.commit()
                return cur.rowcount > 0
            finally:
                conn.close()

    def get_cached_pages(self, attachment_key: str, file_mtime_ns: int) -> list[dict[str, Any]] | None:
        with self._lock:
            conn = self._connect()
            try:
                meta = conn.execute(
                    "SELECT file_mtime_ns FROM page_cache_meta WHERE attachment_key = ?",
                    (attachment_key,),
                ).fetchone()
                if not meta or meta["file_mtime_ns"] != file_mtime_ns:
                    return None
                rows = conn.execute(
                    "SELECT page_num, raw_text, norm_text, compact_text FROM pdf_pages WHERE attachment_key = ? ORDER BY page_num",
                    (attachment_key,),
                ).fetchall()
                return [
                    {
                        "page": r["page_num"],
                        "raw": r["raw_text"],
                        "norm": r["norm_text"],
                        "compact": r["compact_text"],
                    }
                    for r in rows
                ]
            finally:
                conn.close()

    def save_cached_pages(
        self, attachment_key: str, file_mtime_ns: int, pages: list[dict[str, Any]]
    ) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("DELETE FROM pdf_pages WHERE attachment_key = ?", (attachment_key,))
                conn.executemany(
                    "INSERT INTO pdf_pages (attachment_key, page_num, raw_text, norm_text, compact_text) VALUES (?, ?, ?, ?, ?)",
                    [(attachment_key, p["page"], p.get("raw", ""), p["norm"], p["compact"]) for p in pages],
                )
                conn.execute(
                    """
                    INSERT INTO page_cache_meta (attachment_key, file_mtime_ns, total_pages, indexed_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(attachment_key) DO UPDATE SET
                        file_mtime_ns = excluded.file_mtime_ns,
                        total_pages = excluded.total_pages,
                        indexed_at = excluded.indexed_at
                    """,
                    (attachment_key, file_mtime_ns, len(pages), now_iso()),
                )
                conn.commit()
            finally:
                conn.close()

    @staticmethod
    def _row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "notebookId": row["notebook_id"],
            "sourceTitle": row["source_title"],
            "sourceNorm": row["source_norm"],
            "attachmentKey": row["attachment_key"],
            "parentItemKey": row["parent_item_key"],
            "libraryType": row["library_type"],
            "groupId": row["group_id"],
            "matchType": row["match_type"],
            "confidence": row["confidence"],
            "updatedAt": row["updated_at"],
        }


def score_source_candidates(
    source_title: str, items: list[dict[str, Any]], limit: int = 5
) -> list[dict[str, Any]]:
    """Rank Zotero PDF items for a given NotebookLM source title."""
    norm_src = normalize_title(source_title)
    if not norm_src:
        return []
    src_tokens = tokenize_title(source_title)
    compact_src = re.sub(r"\s+", "", norm_src)

    scored: list[tuple[float, str, dict[str, Any]]] = []
    for item in items:
        nf = item["_normFilename"]
        nt = item["_normTitle"]
        score = 0.0
        reason = "token"

        if nf and norm_src == nf:
            score = 1.0
            reason = "exact_filename"
        elif nt and norm_src == nt:
            score = 0.98
            reason = "exact_title"
        elif len(compact_src) >= 8:
            cf = re.sub(r"\s+", "", nf)
            ct = re.sub(r"\s+", "", nt)
            if cf and (compact_src in cf or cf in compact_src):
                ratio = min(len(compact_src), len(cf)) / max(len(compact_src), len(cf))
                score = max(score, 0.72 + 0.24 * ratio)
                reason = "substring_filename"
            if ct and (compact_src in ct or ct in compact_src):
                ratio = min(len(compact_src), len(ct)) / max(len(compact_src), len(ct))
                cand_score = 0.70 + 0.24 * ratio
                if cand_score > score:
                    score = cand_score
                    reason = "substring_title"

        if score < 0.95 and src_tokens and item["_tokens"]:
            overlap = len(src_tokens & item["_tokens"])
            if overlap > 0:
                coverage = overlap / len(src_tokens)
                jaccard = overlap / len(src_tokens | item["_tokens"])
                tok_score = 0.65 * coverage + 0.35 * jaccard
                if tok_score > score:
                    score = tok_score
                    reason = "tokens"

        if score >= 0.32:
            scored.append((round(score, 3), reason, item))

    scored.sort(key=lambda x: (-x[0], 0 if x[2]["hasPdfFile"] else 1, x[2]["title"].lower()))
    return [
        {"item": public_item_view(it), "score": sc, "reason": rsn}
        for sc, rsn, it in scored[:limit]
    ]


def extract_fallback_highlight_query(snippet: str) -> str:
    """Fallback short phrase from snippet when no raw PDF page match is available."""
    if not snippet:
        return ""
    cleaned = normalize_raw_for_find(re.split(r"\.{3,}|…+", snippet)[0])
    if not cleaned:
        return ""
    words = cleaned.split(" ")
    if len(words) >= 6:
        mid = max(0, len(words) // 2 - 3)
        return " ".join(words[mid : mid + 6]).strip(".,;:!?\"'()[]")
    if len(cleaned) > 32:
        return cleaned[:24].strip()
    return cleaned.strip(".,;:!?\"'()[]")


def pick_highlight_query(snippet: str, target_page_num: int, pages: list[dict[str, Any]]) -> str:
    """
    Pick a verbatim contiguous phrase from the target PDF page's raw text that
    matches the NotebookLM snippet and is ideally unique to that page so Zotero's
    PDFFindController highlights the exact cited region without jumping away.
    """
    target = next((p for p in pages if p["page"] == target_page_num), None)
    if not target:
        return extract_fallback_highlight_query(snippet)

    raw_text = target.get("raw") or target.get("norm") or ""
    if not raw_text:
        return extract_fallback_highlight_query(snippet)

    snip_norm, snip_compact = normalize_for_match(snippet)
    snip_words = set(w for w in snip_norm.split(" ") if len(w) >= 3)
    other_raws = [(p.get("raw") or p.get("norm") or "").lower() for p in pages if p["page"] != target_page_num]

    candidates: list[tuple[float, str]] = []
    # 1. Word-window candidates (great for English & space-delimited languages)
    raw_words = raw_text.split(" ")
    if len(raw_words) >= 4:
        for win_len in (7, 6, 5, 4):
            if len(raw_words) < win_len:
                continue
            for i in range(0, len(raw_words) - win_len + 1):
                chunk_words = raw_words[i : i + win_len]
                # Skip chunks containing broken hyphenation artifacts from PDF line wraps
                if any(w.endswith("-") for w in chunk_words[:-1]):
                    continue
                phrase = " ".join(chunk_words).strip(".,;:!?\"'()[]")
                if len(phrase) < 16 or len(phrase) > 95:
                    continue
                pl = phrase.lower()
                # Score overlap with snippet
                phrase_words = [w.strip(".,;:!?\"'()[]") for w in pl.split(" ") if len(w) >= 3]
                if not phrase_words:
                    continue
                matched_w = sum(1 for w in phrase_words if w in snip_words)
                overlap = matched_w / len(phrase_words)
                if pl in snip_norm:
                    overlap += 1.0
                if overlap < 0.65:
                    continue
                is_unique = 1.0 if all(pl not in o for o in other_raws) else 0.0
                candidates.append((overlap + 2.0 * is_unique + 0.01 * win_len, phrase))

    # 2. CJK contiguous run candidates (for Chinese/Japanese PDFs without spaces)
    cjk_runs = re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，、：（）《》“”A-Za-z0-9]{8,}", raw_text)
    for run in cjk_runs:
        if len(run) < 8:
            continue
        for win_len in (20, 14, 10):
            if len(run) < win_len:
                continue
            for i in range(0, len(run) - win_len + 1):
                phrase = run[i : i + win_len].strip("，、：（）《》“” ")
                if len(phrase) < 8:
                    continue
                _, p_compact = normalize_for_match(phrase)
                if len(p_compact) < 8:
                    continue
                if p_compact in snip_compact:
                    pl = phrase.lower()
                    is_unique = 1.0 if all(pl not in o for o in other_raws) else 0.0
                    candidates.append((1.8 + 2.0 * is_unique + 0.02 * len(phrase), phrase))

    if candidates:
        candidates.sort(key=lambda x: (-x[0], -len(x[1])))
        return candidates[0][1]

    return extract_fallback_highlight_query(snippet)


def match_snippet_to_page(snippet: str, pages: list[dict[str, Any]]) -> dict[str, Any]:
    """Find the most likely 1-based PDF page matching a NotebookLM passage quote."""
    if not pages or not snippet:
        return {"page": None, "confidence": 0.0, "method": "none", "totalPages": len(pages), "highlightQuery": ""}

    # Split multi-part snippets separated by ellipses so each contiguous quote can match.
    raw_segments = [seg.strip() for seg in re.split(r"\.{3,}|…+", snippet) if seg.strip()]
    if not raw_segments:
        raw_segments = [snippet]

    seg_pairs = [normalize_for_match(seg) for seg in raw_segments]
    full_norm, full_compact = normalize_for_match(snippet)
    if len(full_compact) < 12:
        return {"page": None, "confidence": 0.0, "method": "too_short", "totalPages": len(pages), "highlightQuery": ""}

    # Pass 1: Direct contiguous slice matching on compact_text (immune to line wraps/spaces).
    probe_slices: list[str] = []
    for _, seg_compact in seg_pairs:
        if len(seg_compact) >= 18:
            if len(seg_compact) <= 90:
                probe_slices.append(seg_compact)
            else:
                step = max(30, len(seg_compact) // 4)
                for pos in range(0, len(seg_compact) - 45 + 1, step):
                    probe_slices.append(seg_compact[pos : pos + 55])
                probe_slices.append(seg_compact[-55:])

    if not probe_slices and len(full_compact) >= 12:
        probe_slices.append(full_compact)

    if probe_slices:
        best_page = None
        best_hits = 0
        best_len = 0
        for p in pages:
            c = p["compact"]
            if not c:
                continue
            hits = 0
            max_slice_len = 0
            for sl in probe_slices:
                if sl in c:
                    hits += 1
                    max_slice_len = max(max_slice_len, len(sl))
            if hits > best_hits or (hits == best_hits and max_slice_len > best_len):
                best_hits = hits
                best_len = max_slice_len
                best_page = p["page"]

        if best_page is not None and best_hits > 0:
            conf = min(1.0, 0.78 + 0.22 * (best_hits / len(probe_slices)))
            return {
                "page": best_page,
                "confidence": round(conf, 3),
                "method": "exact_phrase",
                "totalPages": len(pages),
                "highlightQuery": pick_highlight_query(snippet, best_page, pages),
            }

    # Pass 2: Word 4-grams + compact 10-char shingles for partial/noisy quotes & CJK text.
    words = [w for w in full_norm.split(" ") if len(w) >= 2]
    word_shingles: list[str] = []
    if len(words) >= 5:
        word_shingles = [" ".join(words[i : i + 4]) for i in range(len(words) - 3)]

    char_shingles: list[str] = []
    if len(full_compact) >= 20:
        char_shingles = [full_compact[i : i + 10] for i in range(0, len(full_compact) - 9, 3)]

    if not word_shingles and not char_shingles:
        return {"page": None, "confidence": 0.0, "method": "no_shingles", "totalPages": len(pages), "highlightQuery": ""}

    # Deduplicate while preserving reasonable count.
    word_shingles = list(dict.fromkeys(word_shingles))[:40]
    char_shingles = list(dict.fromkeys(char_shingles))[:50]
    total_shingles = len(word_shingles) + len(char_shingles)

    scores: list[tuple[float, int, int]] = []
    for p in pages:
        n_txt, c_txt = p["norm"], p["compact"]
        hits = 0
        for ws in word_shingles:
            if ws in n_txt:
                hits += 1
        for cs in char_shingles:
            if cs in c_txt:
                hits += 1
        if hits > 0:
            scores.append((hits / total_shingles, hits, p["page"]))

    if not scores:
        return {"page": None, "confidence": 0.0, "method": "no_match", "totalPages": len(pages), "highlightQuery": ""}

    scores.sort(key=lambda x: (-x[0], -x[1], x[2]))
    top_score, top_hits, top_page = scores[0]
    if top_hits >= 2 and top_score >= 0.24:
        return {
            "page": top_page,
            "confidence": round(min(0.95, top_score), 3),
            "method": "shingle",
            "totalPages": len(pages),
            "highlightQuery": pick_highlight_query(snippet, top_page, pages),
        }

    return {"page": None, "confidence": round(top_score, 3), "method": "low_confidence", "totalPages": len(pages), "highlightQuery": ""}


class BridgeService:
    """Coordinates Zotero catalog, mapping database, and PDFKit page resolution."""

    def __init__(
        self,
        catalog: ZoteroCatalog,
        store: MappingStore,
        pdf_helper_bin: Path | None = None,
    ) -> None:
        self.catalog = catalog
        self.store = store
        self.pdf_helper_bin = pdf_helper_bin

    def load_pdf_pages(self, attachment_key: str) -> list[dict[str, Any]]:
        item = self.catalog.get_by_key(attachment_key)
        if not item or not item.get("_pdfPath"):
            return []
        pdf_path = Path(item["_pdfPath"])
        if not pdf_path.is_file():
            return []

        mtime_ns = pdf_path.stat().st_mtime_ns
        cached = self.store.get_cached_pages(attachment_key, mtime_ns)
        if cached is not None:
            return cached

        helper = self.pdf_helper_bin or ensure_pdf_helper()
        if not helper or not helper.is_file():
            return []
        self.pdf_helper_bin = helper

        proc = subprocess.run(
            [str(helper), str(pdf_path)],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            return []

        try:
            raw_pages = json.loads(proc.stdout)
        except json.JSONDecodeError:
            return []

        normalized_pages = []
        for entry in raw_pages:
            raw_txt = entry.get("text", "")
            norm_txt, compact_txt = normalize_for_match(raw_txt)
            normalized_pages.append({
                "page": int(entry["page"]),
                "raw": normalize_raw_for_find(raw_txt),
                "norm": norm_txt,
                "compact": compact_txt,
            })

        self.store.save_cached_pages(attachment_key, mtime_ns, normalized_pages)
        return normalized_pages

    def resolve_sources(self, notebook_id: str, sources: list[str]) -> dict[str, Any]:
        items = self.catalog.get_items()
        results: dict[str, Any] = {}

        for src in sources:
            src_clean = (src or "").strip()
            if not src_clean:
                continue

            saved = self.store.find_mapping(src_clean, notebook_id=notebook_id)
            if saved:
                zitem = self.catalog.get_by_key(saved["attachmentKey"])
                results[src_clean] = {
                    "status": "mapped",
                    "mapping": saved,
                    "item": public_item_view(zitem) if zitem else None,
                    "candidates": [],
                }
                continue

            candidates = score_source_candidates(src_clean, items, limit=5)
            if candidates and candidates[0]["score"] >= 0.90:
                best = candidates[0]
                best_item = best["item"]
                # Persist confident auto-match globally so subsequent lookups are instant,
                # while keeping matchType='auto' so users can override anytime.
                saved_auto = self.store.upsert_mapping(
                    source_title=src_clean,
                    attachment_key=best_item["attachmentKey"],
                    parent_item_key=best_item["parentItemKey"],
                    library_type=best_item["libraryType"],
                    group_id=best_item["groupId"],
                    notebook_id="*",
                    match_type="auto",
                    confidence=best["score"],
                )
                results[src_clean] = {
                    "status": "auto",
                    "mapping": saved_auto,
                    "item": best_item,
                    "candidates": candidates,
                }
            else:
                results[src_clean] = {
                    "status": "unmapped",
                    "mapping": None,
                    "item": None,
                    "candidates": candidates,
                }

        return results

    def resolve_page(self, attachment_key: str, snippet: str) -> dict[str, Any]:
        if not ATTACHMENT_KEY_RE.match(attachment_key or ""):
            return {"page": None, "confidence": 0.0, "method": "invalid_key", "totalPages": 0}
        pages = self.load_pdf_pages(attachment_key)
        if not pages:
            return {"page": None, "confidence": 0.0, "method": "no_pdf_text", "totalPages": 0}
        return match_snippet_to_page(snippet, pages)


def check_zotero_highlighter_plugin() -> bool:
    """Check if the optional Zotero Companion Highlighter plugin is installed and running."""
    req = urllib.request.Request(
        f"{ZOTERO_PLUGIN_BASE}/notebooklm-deeplink/ping",
        headers={"Zotero-Allowed-Request": "1"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=0.35) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode("utf-8"))
            return bool(data.get("ok"))
    except Exception:
        return False


def call_zotero_highlighter_plugin(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Open PDF at page and highlight cited phrase natively via Zotero Companion Plugin."""
    req = urllib.request.Request(
        f"{ZOTERO_PLUGIN_BASE}/notebooklm-deeplink/open",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Zotero-Allowed-Request": "1",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None
    return None


def trigger_macos_find_highlight(query: str) -> bool:
    """Fallback on macOS when Companion Plugin isn't installed: Cmd+F + paste into Zotero."""
    if sys.platform != "darwin" or not query:
        return False
    prev_clip: bytes | None = None
    try:
        pb_out = subprocess.run(["pbpaste"], capture_output=True, check=False)
        if pb_out.returncode == 0:
            prev_clip = pb_out.stdout
    except Exception:
        prev_clip = None

    try:
        subprocess.run(["pbcopy"], input=query.encode("utf-8"), check=True)
        # Allow Zotero time to focus and open/jump to target page
        time.sleep(0.85)
        script = (
            'tell application "Zotero" to activate\n'
            'delay 0.15\n'
            'tell application "System Events"\n'
            '  tell process "Zotero"\n'
            '    keystroke "f" using {command down}\n'
            '    delay 0.15\n'
            '    keystroke "v" using {command down}\n'
            '    delay 0.1\n'
            '    key code 36\n'
            '  end tell\n'
            'end tell\n'
        )
        proc = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, check=False)
        time.sleep(0.25)
        return proc.returncode == 0
    except Exception:
        return False
    finally:
        if prev_clip is not None:
            try:
                subprocess.run(["pbcopy"], input=prev_clip, check=False)
            except Exception:
                pass


def parse_zotero_uri_parts(uri: str) -> tuple[str | None, str, int | None, int | None]:
    """Extract (attachment_key, library_type, group_id, page) from a validated open-pdf/select URI."""
    m = re.match(
        r"^zotero://(?:open-pdf|select)/(library|groups/(\d+))/items/([A-Za-z0-9]{4,16})(?:\?page=(\d{1,5}))?$",
        uri,
    )
    if not m:
        return None, "user", None, None
    lib_type = "group" if m.group(2) else "user"
    group_id = int(m.group(2)) if m.group(2) else None
    att_key = m.group(3)
    page = int(m.group(4)) if m.group(4) else None
    return att_key, lib_type, group_id, page


def make_handler(service: BridgeService):
    class BridgeHandler(BaseHTTPRequestHandler):
        server_version = "NotebookLMZoteroBridge/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Keep stdout quiet unless DEBUG=1.
            if os.environ.get("NLM_ZOTERO_DEBUG") == "1":
                super().log_message(fmt, *args)

        def _allowed_origin(self) -> str | None:
            origin = self.headers.get("Origin")
            if not origin:
                return ""
            if origin.startswith("chrome-extension://") or origin.startswith("http://127.0.0.1:") or origin.startswith("http://localhost:"):
                return origin
            return None

        def _send_json(self, status: int, payload: Any) -> None:
            origin = self._allowed_origin()
            if origin is None:
                self.send_response(403)
                self.end_headers()
                return
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-NLM-Zotero-Client")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0 or length > 2 * 1024 * 1024:
                return {}
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}

        def do_OPTIONS(self) -> None:
            origin = self._allowed_origin()
            if origin is None:
                self.send_response(403)
                self.end_headers()
                return
            self.send_response(204)
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-NLM-Zotero-Client")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)

            if parsed.path == "/api/health":
                items = service.catalog.get_items()
                self._send_json(200, {
                    "ok": True,
                    "zoteroDataDir": str(service.catalog.data_dir),
                    "pdfCount": len(items),
                    "pdfHelperReady": bool(service.pdf_helper_bin and service.pdf_helper_bin.is_file()),
                    "highlighterPluginReady": check_zotero_highlighter_plugin(),
                    "mappingCount": service.store.count_mappings(),
                })
                return

            if parsed.path == "/api/items":
                q = (qs.get("q", [""])[0] or "").strip().lower()
                limit = min(500, max(1, int(qs.get("limit", ["100"])[0] or "100")))
                items = service.catalog.get_items()
                if q:
                    tokens = [t for t in q.split() if t]
                    filtered = []
                    for it in items:
                        hay = f"{it['title']} {it['filename']} {' '.join(it['authors'])} {it['year']} {it['doi']} {it['attachmentKey']}".lower()
                        if all(t in hay for t in tokens):
                            filtered.append(public_item_view(it))
                    self._send_json(200, {"items": filtered[:limit], "total": len(filtered)})
                else:
                    self._send_json(200, {
                        "items": [public_item_view(it) for it in items[:limit]],
                        "total": len(items),
                    })
                return

            if parsed.path == "/api/mappings":
                notebook_id = qs.get("notebookId", [None])[0]
                self._send_json(200, {"mappings": service.store.list_mappings(notebook_id)})
                return

            if parsed.path == "/api/mappings/export":
                self._send_json(200, {"version": 1, "exportedAt": now_iso(), "mappings": service.store.list_mappings()})
                return

            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            try:
                body = self._read_json_body()
            except Exception:
                self._send_json(400, {"error": "Invalid JSON body"})
                return

            if parsed.path == "/api/resolve-sources":
                notebook_id = str(body.get("notebookId") or "*")
                sources = body.get("sources") or []
                if not isinstance(sources, list):
                    self._send_json(400, {"error": "sources must be an array"})
                    return
                resolved = service.resolve_sources(notebook_id, [str(s) for s in sources[:200]])
                self._send_json(200, {"results": resolved})
                return

            if parsed.path == "/api/resolve-page":
                att_key = str(body.get("attachmentKey") or "")
                snippet = str(body.get("snippet") or "")
                self._send_json(200, service.resolve_page(att_key, snippet))
                return

            if parsed.path == "/api/mappings":
                try:
                    att_key = str(body.get("attachmentKey") or "")
                    zitem = service.catalog.get_by_key(att_key)
                    saved = service.store.upsert_mapping(
                        source_title=str(body.get("sourceTitle") or ""),
                        attachment_key=att_key,
                        parent_item_key=str(body.get("parentItemKey") or (zitem["parentItemKey"] if zitem else att_key)),
                        library_type=str(body.get("libraryType") or (zitem["libraryType"] if zitem else "user")),
                        group_id=body.get("groupId") if body.get("groupId") is not None else (zitem["groupId"] if zitem else None),
                        notebook_id=str(body.get("notebookId") or "*"),
                        match_type=str(body.get("matchType") or "manual"),
                        confidence=float(body.get("confidence") or 1.0),
                    )
                    self._send_json(200, {"mapping": saved, "item": public_item_view(zitem) if zitem else None})
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)})
                return

            if parsed.path == "/api/mappings/import":
                entries = body.get("mappings")
                if not isinstance(entries, list):
                    self._send_json(400, {"error": "mappings must be an array"})
                    return
                imported = 0
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    try:
                        service.store.upsert_mapping(
                            source_title=str(entry.get("sourceTitle") or ""),
                            attachment_key=str(entry.get("attachmentKey") or ""),
                            parent_item_key=entry.get("parentItemKey"),
                            library_type=str(entry.get("libraryType") or "user"),
                            group_id=entry.get("groupId"),
                            notebook_id=str(entry.get("notebookId") or "*"),
                            match_type=str(entry.get("matchType") or "manual"),
                            confidence=float(entry.get("confidence") or 1.0),
                        )
                        imported += 1
                    except ValueError:
                        continue
                self._send_json(200, {"imported": imported})
                return

            if parsed.path == "/api/open-zotero":
                if self.headers.get("X-NLM-Zotero-Client") != "1":
                    self._send_json(403, {"error": "Missing X-NLM-Zotero-Client header"})
                    return
                uri = str(body.get("uri") or "")
                if not ZOTERO_URI_RE.match(uri):
                    self._send_json(400, {"error": "Invalid Zotero URI"})
                    return

                raw_query = re.sub(r"[\x00-\x1f\x7f]+", " ", str(body.get("highlightQuery") or "")).strip()
                highlight_query = raw_query[:160]
                highlight_mode = str(body.get("highlightMode") or "auto")
                auto_clear_ms = max(0, min(120000, int(body.get("autoClearMs") or 0)))

                att_key, lib_type, group_id, page = parse_zotero_uri_parts(uri)
                att_key = str(body.get("attachmentKey") or att_key or "")
                page_num = body.get("page") if body.get("page") is not None else page

                if highlight_query and highlight_mode != "off" and uri.startswith("zotero://open-pdf/") and att_key:
                    plugin_res = call_zotero_highlighter_plugin({
                        "attachmentKey": att_key,
                        "libraryType": str(body.get("libraryType") or lib_type),
                        "groupId": body.get("groupId") if body.get("groupId") is not None else group_id,
                        "page": page_num,
                        "query": highlight_query,
                        "highlightAll": True,
                        "autoClearMs": auto_clear_ms,
                    })
                    if plugin_res and plugin_res.get("ok"):
                        self._send_json(200, {
                            "ok": True,
                            "uri": uri,
                            "method": "zotero_plugin",
                            "highlighted": bool(plugin_res.get("highlighted")),
                        })
                        return

                subprocess.run(["open", uri], check=False)

                if highlight_query and highlight_mode == "auto" and uri.startswith("zotero://open-pdf/"):
                    highlighted = trigger_macos_find_highlight(highlight_query)
                    self._send_json(200, {
                        "ok": True,
                        "uri": uri,
                        "method": "applescript_find" if highlighted else "uri_only",
                        "highlighted": highlighted,
                        "needsPluginOrAccessibility": not highlighted,
                    })
                    return

                self._send_json(200, {"ok": True, "uri": uri, "method": "uri_only", "highlighted": False})
                return

            self._send_json(404, {"error": "Not found"})

        def do_DELETE(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/api/mappings":
                self._send_json(404, {"error": "Not found"})
                return
            try:
                body = self._read_json_body()
            except Exception:
                self._send_json(400, {"error": "Invalid JSON body"})
                return
            deleted = service.store.delete_mapping(
                source_title=str(body.get("sourceTitle") or ""),
                notebook_id=str(body.get("notebookId") or "*"),
            )
            self._send_json(200, {"deleted": deleted})

    return BridgeHandler


def main() -> None:
    data_dir, base_attach_dir = detect_zotero_dirs()
    db_path = Path(os.environ.get("NLM_ZOTERO_DB", str(DEFAULT_DB_PATH))).expanduser()
    helper_bin = ensure_pdf_helper()

    catalog = ZoteroCatalog(data_dir, base_attach_dir)
    items = catalog.get_items()
    store = MappingStore(db_path)
    service = BridgeService(catalog, store, helper_bin)

    server = ThreadingHTTPServer(("127.0.0.1", DEFAULT_PORT), make_handler(service))
    print(f"[Zotero Bridge] Listening on http://127.0.0.1:{DEFAULT_PORT}")
    print(f"[Zotero Bridge] Data dir: {data_dir} ({len(items)} PDFs)")
    print(f"[Zotero Bridge] Mapping DB: {db_path}")
    print(f"[Zotero Bridge] PDFKit helper: {helper_bin or 'unavailable'}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[Zotero Bridge] Shutting down.")
        server.server_close()


if __name__ == "__main__":
    main()
