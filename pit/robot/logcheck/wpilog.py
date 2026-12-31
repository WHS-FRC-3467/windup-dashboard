"""Reads WPILib .wpilog files (also .wpilog.gz and .wpilogxz) without WPILib. Needs only numpy.

    log = Log("match.wpilog")
    t, v = log.get("/SystemStats/BatteryVoltage")   # times in seconds, values

AdvantageKit writes a signal only when it changes, so the time between two samples says nothing about how
often it was updated. Use `sample` to look up the value at any time.
"""
import lzma
import re
import struct
import zlib
from array import array

import numpy as np

_FIXED = {"double": "<f8", "float": "<f4", "int64": "<i8", "boolean": "?"}
_ARRAY = {"double[]": "<f8", "float[]": "<f4", "int64[]": "<i8", "boolean[]": "?"}
_NUMBERS = {"double": "<f8", "float": "<f4", "float64": "<f8", "float32": "<f4", "bool": "?", "char": "S1",
            **{f"{u}int{n}": f"<{'u' if u else 'i'}{n // 8}" for u in ("", "u") for n in (8, 16, 32, 64)}}


# SystemCore robots (2027) log these under other names. The checks look for the roboRIO's names.
_RENAMED = {"/SystemStats/BrownedOut": "/SystemStats/Faults/Brownout"}
MAX_BYTES = 1_500_000_000  # A match is about 100 MB unpacked. This stops a damaged file from filling the memory


class LogError(Exception):
    pass


def _unpack(raw, d, kind):
    """Unpacks as much as possible, so a cut off file still gives its first part."""
    out = []
    size = 0
    try:
        for i in range(0, len(raw), 1 << 20):
            if d.eof:
                break
            out.append(d.decompress(raw[i:i + (1 << 20)]))
            size += len(out[-1])
            if size > MAX_BYTES:
                raise LogError("the log is too big to read")
        return b"".join(out), None if d.eof else f"the {kind} file is cut off"
    except (zlib.error, lzma.LZMAError) as e:
        return b"".join(out), f"the {kind} file is damaged ({e})"


class Log:
    def __init__(self, path):
        self.path = str(path)
        with open(path, "rb") as f:
            raw = f.read()
        self.problems = []
        if raw[:2] == b"\x1f\x8b":
            raw, problem = _unpack(raw, zlib.decompressobj(31), ".gz")
            if problem:
                self.problems.append(problem)
        elif raw[:6] == b"\xfd7zXZ\0":
            raw, problem = _unpack(raw, lzma.LZMADecompressor(), ".wpilogxz")
            if problem:
                self.problems.append(problem)
        if raw[:6] != b"WPILOG" or len(raw) < 12:
            raise LogError("not a .wpilog file" if raw else "the file is empty")
        self._b = raw
        self.types = {}
        self._rec = {}  # name -> (times, offsets, sizes)
        self._cache = {}
        self._structs = {}
        self._index()
        for name, new in _RENAMED.items():
            if name not in self and new in self:
                self._rec[name], self.types[name] = self._rec[new], self.types[new]

    def _index(self):
        b = self._b
        n = len(b)
        p = 12 + struct.unpack_from("<I", b, 8)[0]
        frm = int.from_bytes
        entries = {}
        last = 0
        first = None
        while p < n:
            h = b[p]
            q = p + 2 + (h & 3)
            r = q + 1 + ((h >> 2) & 3)
            s = r + 1 + ((h >> 4) & 7)
            if s > n:
                self.problems.append("the last record is cut off")
                break
            entry = frm(b[p + 1:q], "little")
            size = frm(b[q:r], "little")
            ts = frm(b[r:s], "little")
            if s + size > n:
                self.problems.append(f"the log is cut off or damaged after {last / 1e6:.1f} s")
                break
            if entry:
                rec = entries.get(entry)
                if rec is None:
                    self.problems.append(f"the log is damaged after {last / 1e6:.1f} s (byte {p} of {n})")
                    break
                rec[0].append(ts)
                rec[1].append(s)
                rec[2].append(size)
                if first is None:
                    first = ts
                last = ts
            elif size and b[s] == 0:
                try:
                    eid, ln = struct.unpack_from("<II", b, s + 1)
                    name = b[s + 9:s + 9 + ln].decode()
                    o = s + 9 + ln
                    ln = struct.unpack_from("<I", b, o)[0]
                    typ = b[o + 4:o + 4 + ln].decode()
                except (struct.error, UnicodeDecodeError):
                    self.problems.append(f"the log is damaged after {last / 1e6:.1f} s (byte {p} of {n})")
                    break
                self.types[name] = typ
                # A signal can be started twice. Then both parts belong to it
                entries[eid] = self._rec.setdefault(name, (array("q"), array("q"), array("q")))
            p = s + size
        self.start = (first or 0) / 1e6
        self.end = last / 1e6
        self.records = sum(len(r[0]) for r in self._rec.values())

    # ---- finding signals

    def __contains__(self, name):
        return name in self._rec and len(self._rec[name][0]) > 0

    def names(self, pattern=""):
        """Names that contain this regular expression, in alphabetical order."""
        rx = re.compile(pattern, re.I)
        return sorted(k for k in self._rec if rx.search(k) and len(self._rec[k][0]) and not k.startswith("/.schema"))

    def first(self, *names):
        """The first of these signals that the log has, or None."""
        return next((n for n in names if n in self), None)

    def count(self, name):
        return len(self._rec[name][0]) if name in self._rec else 0

    # ---- reading them

    def times(self, name):
        return np.frombuffer(self._rec[name][0], "<i8") / 1e6 if name in self else np.zeros(0)

    def raw(self, name):
        if name not in self:
            return []
        _, o, z = self._rec[name]
        return [self._b[a:a + c] for a, c in zip(o, z)]

    def get(self, name):
        """Times in seconds, and values: a numpy array for numbers and structs, a list for everything else."""
        if name in self._cache:
            return self._cache[name]
        t = self.times(name)
        result = t, self._decode(self.types.get(name, ""), self.raw(name))
        self._cache[name] = result
        return result

    def _dtype(self, name):
        """How a struct is stored, from the schema that is in the log. None if that isn't there or isn't simple."""
        if name in self._structs:
            return self._structs[name]
        self._structs[name] = None
        schema = self.raw(f"/.schema/struct:{name}") or self.raw(f"NT:/.schema/struct:{name}")
        fields = []
        for part in (schema[-1].decode(errors="replace").split(";") if schema else []):
            words = part.split()
            if not words:
                continue
            inner = _NUMBERS.get(words[0]) or self._dtype(words[0])
            if inner is None or len(words) != 2 or not words[1].isidentifier():
                return None
            fields.append((words[1], inner))
        if fields:
            self._structs[name] = np.dtype(fields)
        return self._structs[name]

    def _decode(self, typ, raw):
        if typ in _FIXED:
            dt = np.dtype(_FIXED[typ])
            v = np.frombuffer(b"".join(r[:dt.itemsize].ljust(dt.itemsize, b"\0") for r in raw), dt)
            return v if typ in ("boolean", "int64") else v.astype(float)
        if typ in _ARRAY:
            dt = np.dtype(_ARRAY[typ])
            return [np.frombuffer(r[:len(r) // dt.itemsize * dt.itemsize], dt) for r in raw]
        if typ in ("string", "json"):
            return [r.decode(errors="replace") for r in raw]
        if typ == "string[]":
            return [_strings(r) for r in raw]
        if typ.startswith("struct:"):
            name = typ[7:]
            many = name.endswith("[]")
            dt = self._dtype(name.removesuffix("[]"))
            if dt is None:
                return raw
            k = dt.itemsize // 8
            plain = _only_doubles(dt)  # Then rows of numbers are easier to work with than named fields
            if many:
                rows = [np.frombuffer(r[:len(r) // dt.itemsize * dt.itemsize], "<f8" if plain else dt) for r in raw]
                return [r.reshape(-1, k) for r in rows] if plain else rows
            joined = b"".join(r[:dt.itemsize].ljust(dt.itemsize, b"\0") for r in raw)
            if not plain:
                return np.frombuffer(joined, dt)
            v = np.frombuffer(joined, "<f8").reshape(-1, k)
            return v[:, 0] if k == 1 else v
        return raw

    def sample(self, name, when, default=np.nan):
        """The value of a number signal at each of these times: the last one written before it."""
        t, v = self.get(name)
        when = np.atleast_1d(np.asarray(when, float))
        if not len(t):
            return np.full(len(when), default)
        i = np.searchsorted(t, when + 1e-7, "right") - 1
        out = np.asarray(v, float)[np.maximum(i, 0)].copy()
        out[i < 0] = default
        return out

    def spans(self, name, value=True, end=None):
        """[(from, to)] in seconds during which a signal had this value."""
        t, v = self.get(name)
        out = []
        for i in range(len(t)):
            if v[i] == value:
                stop = t[i + 1] if i + 1 < len(t) else (end or self.end)
                if out and out[-1][1] == t[i]:
                    out[-1][1] = stop
                else:
                    out.append([t[i], stop])
        return [tuple(s) for s in out]


def _only_doubles(dt):
    if dt.names is None:
        return dt == np.dtype("<f8")
    return all(_only_doubles(dt[n]) for n in dt.names)


def _strings(r):
    try:
        n, o, out = struct.unpack_from("<I", r)[0], 4, []
        for _ in range(n):
            ln = struct.unpack_from("<I", r, o)[0]
            out.append(r[o + 4:o + 4 + ln].decode(errors="replace"))
            o += 4 + ln
        return out
    except struct.error:
        return []
