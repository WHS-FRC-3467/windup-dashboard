"""Reads AdvantageKit logs: .wpilog, and .wpilogxz as SystemCore robots write them. Standard library only.

The format: "WPILOG", a version, an extra header, then records. A record is one byte giving the widths of the next
three numbers, then the entry id, the payload size, the time in microseconds, and the payload. Entry 0 holds control
records, which name the other entries.
"""

from __future__ import annotations

import json
import lzma
import struct
import zlib
from pathlib import Path
from typing import Callable, Iterator, NamedTuple

EXTENSIONS = (".wpilog", ".wpilogxz")
# A match log is about 100 MB unpacked. This stops a damaged file from filling the computer's memory.
MAX_BYTES = 1_500_000_000


class NotALog(ValueError):
    pass


class Entry(NamedTuple):
    name: str
    type: str
    unit: str | None


class Record(NamedTuple):
    entry: Entry
    time: float
    data: memoryview


def _unpack(data: bytes, decoder) -> tuple[bytes, bool]:
    """Everything that can be read. A robot that lost power leaves the file without an end."""
    out = bytearray()
    try:
        for i in range(0, len(data), 1 << 20):
            if decoder.eof:
                break
            out += decoder.decompress(data[i : i + (1 << 20)])
            if len(out) > MAX_BYTES:
                raise NotALog("The log is too big to read")
    except (lzma.LZMAError, zlib.error):
        return bytes(out), False
    return bytes(out), decoder.eof


def load(path: Path) -> tuple[bytes, bool]:
    """The log's bytes, and whether the file has its proper end."""
    data = path.read_bytes()
    if path.name.endswith(".wpilogxz"):
        return _unpack(data, lzma.LZMADecompressor())
    if path.name.endswith(".gz"):
        return _unpack(data, zlib.decompressobj(wbits=31))
    return data, True


def _unit(metadata: str) -> str | None:
    try:
        parsed = json.loads(metadata)
    except ValueError:
        return None
    unit = parsed.get("unit") if isinstance(parsed, dict) else None
    return unit if isinstance(unit, str) else None


class Log:
    """`whole` turns False if the log stops partway through a record or can't be read further."""

    def __init__(self, data: bytes, whole: bool = True):
        if data[:6] != b"WPILOG" or len(data) < 12:
            raise NotALog("This isn't a robot log")
        if data[7] != 1:
            raise NotALog(f"This log is a newer format ({data[7]}.{data[6]})")
        self.whole = whole
        self.entries: dict[int, Entry] = {}
        self._data = data

    def records(self, want: Callable[[Entry], bool]) -> Iterator[Record]:
        """Records of the entries that `want` says yes to, in the order they were written."""
        data, view = self._data, memoryview(self._data)
        size = len(data)
        wanted: dict[int, Entry] = {}
        read = int.from_bytes
        pos = 12 + read(data[8:12], "little")
        while pos < size:
            widths = data[pos]
            a = pos + 2 + (widths & 3)
            b = a + 1 + (widths >> 2 & 3)
            c = b + 1 + (widths >> 4 & 7)
            if c > size:
                self.whole = False
                return
            end = c + read(data[a:b], "little")
            if end > size:
                self.whole = False
                return
            entry_id = read(data[pos + 1 : a], "little")
            if entry_id in wanted:
                yield Record(wanted[entry_id], read(data[b:c], "little") / 1e6, view[c:end])
            elif entry_id == 0:
                started = self._control(data[c:end])
                if started:
                    entry_id, entry = started
                    self.entries[entry_id] = entry
                    if want(entry):
                        wanted[entry_id] = entry
            pos = end

    @staticmethod
    def _control(p: bytes) -> tuple[int, Entry] | None:
        if len(p) < 17 or p[0] != 0:
            return None
        texts, at = [], 5
        for _ in range(3):
            length = int.from_bytes(p[at : at + 4], "little")
            texts.append(p[at + 4 : at + 4 + length].decode("utf-8", "replace"))
            at += 4 + length
        # AdvantageKit writes names with a leading slash.
        return int.from_bytes(p[1:5], "little"), Entry(texts[0].lstrip("/"), texts[1], _unit(texts[2]))


_DOUBLE, _FLOAT, _INT = struct.Struct("<d"), struct.Struct("<f"), struct.Struct("<q")


def number(r: Record) -> float | None:
    kind, data = r.entry.type, r.data
    if kind == "double" and len(data) == 8:
        value = _DOUBLE.unpack(data)[0]
    elif kind == "float" and len(data) == 4:
        value = _FLOAT.unpack(data)[0]
    elif kind == "int64" and len(data) == 8:
        return float(_INT.unpack(data)[0])
    else:
        return None
    return value if abs(value) < 1e300 else None  # also drops NaN and infinity


def text(r: Record) -> str:
    return bytes(r.data).decode("utf-8", "replace")


def texts(r: Record) -> list[str]:
    data, out, at = bytes(r.data), [], 4
    for _ in range(min(int.from_bytes(data[:4], "little"), 200)):
        length = int.from_bytes(data[at : at + 4], "little")
        out.append(data[at + 4 : at + 4 + length].decode("utf-8", "replace"))
        at += 4 + length
    return out


def open_log(path: Path) -> Log:
    data, whole = load(path)
    return Log(data, whole)
