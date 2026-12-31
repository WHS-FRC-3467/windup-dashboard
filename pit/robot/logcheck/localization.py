"""Checks for where the robot thinks it is: odometry, gyro, cameras and the position estimate.

Nothing in a log says where the robot really was. These compare sensors with each other, so they can't see an error
that all of them share.
"""
import re
from itertools import combinations

import numpy as np

from match import FAIL, INFO, WARN, CannotCheck, Finding, runs, total

# Where each camera is on the robot: metres forward, left and up, then degrees tilted up and turned left.
# From VisionConstants.java. Change it when a camera moves or a new robot has other names.
MOUNTS = {
    "front_left": (0.333, 0.133, 0.322, 25, 0),
    "front_right": (0.333, -0.133, 0.322, 25, 0),
    "left": (0.324, 0.338, 0.426, 20, 90),
    "right": (0.324, -0.338, 0.426, 20, -90),
}
# How far to the side and up or down a camera surely sees, as tangents. A bit less than the 0.58 and 0.45 it can really see
VIEW = (0.5, 0.33)
NORMAL = 0.93  # Share of those tags that cameras saw in 47 matches of 2026

ESTIMATES = ("/RealOutputs/Odometry/EstimatedPose", "/RealOutputs/Odometry/Robot")


def wrap(a):
    return (np.asarray(a) + np.pi) % (2 * np.pi) - np.pi


class Seen:
    """Every robot position that cameras worked out. One row per picture with tags."""

    def __init__(self):
        self.rows = []

    def add(self, cam, logged, captured, pose, tags, distance, accepted):
        if len(pose) == 3:  # Older code logs only x, y and heading
            x, y, yaw = pose
            self.rows.append((cam, logged, captured, x, y, np.nan, np.nan, np.nan, yaw, tags, distance, accepted))
            return
        x, y, z, qw, qx, qy, qz = pose
        yaw = np.arctan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))
        pitch = np.arcsin(np.clip(2 * (qw * qy - qz * qx), -1, 1))
        roll = np.arctan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy))
        self.rows.append((cam, logged, captured, x, y, z, roll, pitch, yaw, tags, distance, accepted))

    def finish(self):
        self.rows.sort(key=lambda r: r[2])
        names = ("cam", "logged", "t", "x", "y", "z", "roll", "pitch", "yaw", "tags", "distance", "accepted")
        for n, col in zip(names, zip(*self.rows)):
            setattr(self, n, np.array(col))
        return self


class Motion:
    """How the robot moved, from the gyro and the wheels only. Starts at 0, 0."""

    def __init__(self, m):
        log = m.log
        if "/Drive/Gyro/OdometryYawTimestamps" in log and "/Drive/Gyro/OdometryYawPositions" in log:
            at = dict(zip(log.times("/Drive/Gyro/OdometryYawPositions"), log.get("/Drive/Gyro/OdometryYawPositions")[1]))
            t, y, last = [], [], None
            for when, stamps in zip(*log.get("/Drive/Gyro/OdometryYawTimestamps")):
                last = at.get(when, last)  # Logged only when it changed
                if last is not None and len(last) == len(stamps):
                    t.append(stamps)
                    y.append(np.ravel(last))
            t, y = (np.concatenate(t), np.concatenate(y)) if t else (np.zeros(0), np.zeros(0))
        else:
            m.need("/Drive/Gyro/YawPosition")
            t, y = log.get("/Drive/Gyro/YawPosition")
        if len(t) < 100:
            raise CannotCheck("no gyro readings")
        keep = np.r_[True, np.diff(t) > 0]
        self.t, self.yaw = t[keep], np.unwrap(y[keep])
        speeds = "/RealOutputs/SwerveChassisSpeeds/Measured"
        self.has_wheels = speeds in log
        if self.has_wheels:
            self.wt = np.arange(self.t[0], self.t[-1], 0.02)
            st, sv = log.get(speeds)
            i = np.searchsorted(st, self.wt, "right") - 1
            v = sv[np.maximum(i, 0)] * (i >= 0)[:, None]
            a = np.interp(self.wt, self.t, self.yaw)
            self.vx, self.vy = v[:, 0] * np.cos(a) - v[:, 1] * np.sin(a), v[:, 0] * np.sin(a) + v[:, 1] * np.cos(a)
            self.speed = np.hypot(self.vx, self.vy)
            self.x, self.y = np.cumsum(self.vx) * 0.02, np.cumsum(self.vy) * 0.02
            self.path = np.cumsum(self.speed) * 0.02

    def turn_rate(self, t):
        return (np.interp(t + 0.05, self.t, self.yaw) - np.interp(t - 0.05, self.t, self.yaw)) / 0.1

    def at(self, t, name):
        return np.interp(t, self.wt, getattr(self, name))


class Localization:
    """Reads what several checks need only once."""

    def __init__(self, m):
        self.m = m
        self._made = {}

    def _once(self, name, make):
        if name not in self._made:
            try:
                self._made[name] = make()
            except CannotCheck as e:
                self._made[name] = e
        if isinstance(self._made[name], CannotCheck):
            raise self._made[name]
        return self._made[name]

    @property
    def seen(self):
        return self._once("seen", self._read_cameras)

    @property
    def motion(self):
        return self._once("motion", lambda: Motion(self.m))

    @property
    def delays(self):
        return self._once("delays", self._find_delays)

    def _read_cameras(self):
        log, seen = self.m.log, Seen()
        self.frames = {}  # camera -> when each picture was captured
        for name in log.names(r"/CaptureTimestampsUs$"):
            cam = name.split("/")[1]
            stamps = dict(zip(*log.get(name)))
            self.frames[cam] = np.unique(np.concatenate([np.ravel(v) for v in stamps.values()] or [np.zeros(0)])) / 1e6
            base = f"/RealOutputs/VisionProcessor/{cam}//"
            tags = dict(zip(*log.get(base + "TagPoses/Accepted"))) if base + "TagPoses/Accepted" in log else {}
            for kind in ("Accepted", "Rejected"):
                for t, poses in zip(*log.get(f"{base}Poses/{kind}")):
                    frame = stamps.get(t, ())
                    # Which picture a position belongs to is only certain when there was one of each
                    if len(poses) != 1 or len(frame) != 1:
                        continue
                    near = tags.get(t, np.zeros((0, 7))) if kind == "Accepted" else np.zeros((0, 7))
                    away = float(np.mean(np.linalg.norm(near[:, :2] - poses[0][:2], axis=1))) if len(near) else np.nan
                    seen.add(cam, t, frame[0] / 1e6, poses[0], len(near), away, kind == "Accepted")
        for name in log.names(r"^/Vision/Camera\d+/PoseObservations$"):
            cam = name.split("/")[2]
            out = f"/RealOutputs/Vision/{cam}/RobotPosesRejected"
            bad = dict(zip(*log.get(out))) if out in log else {}
            stamps = []
            for t, group in zip(*log.get(name)):
                rejected = {tuple(np.round(p[:3], 6)) for p in bad.get(t, ())}
                for o in group:
                    p = o["pose"]
                    pose = [float(x) for x in p["translation"].item()] + [float(x) for x in p["rotation"]["q"].item()]
                    seen.add(cam, t, float(o["timestamp"]), pose, int(o["tagCount"]), float(o["averageTagDistance"]),
                             tuple(np.round(pose[:3], 6)) not in rejected)
                    stamps.append(float(o["timestamp"]))
            self.frames[cam] = np.unique(stamps)
        if not self.frames:
            raise CannotCheck("no camera signals that this tool knows")
        if not seen.rows:
            raise CannotCheck("no camera saw a tag")
        return seen.finish()

    def good(self):
        """Pictures that are precise enough to measure with: several near tags, and on the floor."""
        s = self.seen
        return s.accepted & (s.tags >= 2) & (s.distance < 4.5) & ~(np.abs(s.z) > 0.15) & self.m.during(s.t)

    def _find_delays(self):
        """{camera or "all": (delay, how sure, pictures)} in seconds. Turning shifts late headings away from the gyro."""
        s, mo = self.seen, self.motion
        use = self.good()
        rate = np.abs(mo.turn_rate(s.t))
        out = {}
        shifts = np.arange(-0.25, 0.1001, 0.005)

        def fit(k):
            t, yaw, cam = s.t[k], s.yaw[k], s.cam[k]
            part = np.searchsorted(np.unique(cam), cam) * 1000 + (t // 20).astype(int)  # Allows gyro drift and mounting errors
            ids = [np.flatnonzero(part == p) for p in np.unique(part)]
            ids = [i for i in ids if len(i) >= 5]
            if not ids:
                return None
            cost = []
            for d in shifts:
                r = wrap(yaw - np.interp(t + d, mo.t, mo.yaw))
                left = []
                for i in ids:
                    middle = np.angle(np.mean(np.exp(1j * r[i])))
                    e = wrap(r[i] - middle)
                    left.append(np.abs(e - np.median(e)))
                cost.append(np.median(np.concatenate(left)))
            j = int(np.argmin(cost))
            if 0 < j < len(shifts) - 1:  # Between steps
                a, b, c = cost[j - 1:j + 2]
                return shifts[j] + 0.0025 * (a - c) / max(a - 2 * b + c, 1e-9)
            return None  # The best is outside of what was tried

        for who in ["all", *np.unique(s.cam)]:
            k = use & (rate > 0.7) & ((s.cam == who) | (who == "all"))
            if k.sum() < 60:
                continue
            idx = np.flatnonzero(k)
            best = fit(k)
            thirds = [fit(np.isin(np.arange(len(s.t)), g)) for g in np.array_split(idx, 3)] if len(idx) >= 90 else []
            thirds = [x for x in thirds if x is not None]
            if best is not None:
                spread = float(np.ptp(thirds)) / 2 if len(thirds) == 3 else np.nan
                out[who] = (-float(best), spread, int(k.sum()))
        return out

    def corrected(self):
        """What the code adds to capture times, in seconds, from what it logged."""
        name = "/RealOutputs/PoseEstimator/Vision/TimestampSeconds"
        if name not in self.m.log:
            return None
        used = self.m.log.get(name)[1]
        used = used[used > 1]
        every = np.sort(np.concatenate(list(self.frames.values())))
        if len(used) < 50 or not len(every):
            return None
        # The same shift fits every picture, so look for the one that most have in common
        diffs = (used[:, None] - every[np.clip(np.searchsorted(every, used)[:, None] + np.arange(-12, 13), 0, len(every) - 1)]).ravel()
        diffs = diffs[np.abs(diffs) < 0.2]
        if not len(diffs):
            return None
        count, edge = np.histogram(diffs, np.arange(-0.2005, 0.201, 0.001))
        if count.max() < 0.5 * len(used):
            return None
        # With very regular pictures, a shift by a whole picture fits as well. Then the smallest is the likely one
        middle = (edge[:-1] + edge[1:]) / 2
        likely = middle[count > 0.9 * count.max()]
        return float(likely[np.abs(likely).argmin()])

    def delay(self):
        """Seconds that camera times are late. What was measured, or 0."""
        try:
            return self.delays.get("all", (0.0,))[0]
        except CannotCheck:
            return 0.0

    def aligned(self):
        """The wheels' path, turned to fit the field, and how far cameras are from it."""
        def make():
            s, mo, k, d = self.seen, self.motion, self.good(), self.delay()
            if not mo.has_wheels:
                raise CannotCheck("no wheel speeds in the log")
            if k.sum() < 30:
                raise CannotCheck("too few pictures with two near tags")
            t = s.t[k] - d
            turn = np.angle(np.mean(np.exp(1j * (s.yaw[k] - np.interp(t, mo.t, mo.yaw)))))
            c, n = np.cos(turn), np.sin(turn)
            x, y = c * mo.x - n * mo.y, n * mo.x + c * mo.y
            return dict(k=k, t=t, turn=turn, x=x, y=y, dx=s.x[k] - np.interp(t, mo.wt, x), dy=s.y[k] - np.interp(t, mo.wt, y))
        return self._once("aligned", make)

    def reference(self, when):
        """The best guess of the position at these times: cameras within 0.35 s, joined by the wheels. nan without cameras."""
        a, mo = self.aligned(), self.motion
        out = np.full((len(when), 2), np.nan)
        lo, hi = np.searchsorted(a["t"], when - 0.35), np.searchsorted(a["t"], when + 0.35)
        for i in np.flatnonzero(hi - lo >= 4):
            x, y = a["dx"][lo[i]:hi[i]], a["dy"][lo[i]:hi[i]]
            near = np.hypot(x - np.median(x), y - np.median(y)) < 0.25
            if near.sum() >= 4:
                out[i] = x[near].mean(), y[near].mean()
        return out + np.c_[np.interp(when, mo.wt, a["x"]), np.interp(when, mo.wt, a["y"])]


def odometry(m, loc):
    """Wheel motion being used"""
    name = "/RealOutputs/PoseEstimator/Odometry/Accepted"
    if name not in m.log:
        raise CannotCheck("the code doesn't log whether it used wheel motion")
    m.need_driving()
    lost = m.overlap(m.log.spans(name, False))
    share = total(lost) / m.seconds
    data = {"odometry_rejected": share}
    if share < 0.01:
        return [Finding(INFO, "odometry", "Wheel motion used", f"{share:.1%} thrown out.", data=data)]
    where = ""
    if "/RealOutputs/Odometry/OdometryPose" in m.log:
        est = m.log.first(*ESTIMATES)
        t0 = max(lost, key=lambda s: s[1] - s[0])[0] + 0.05
        at = []
        for n in ("/RealOutputs/Odometry/OdometryPose", est):
            t, v = m.log.get(n)
            at.append(v[max(np.searchsorted(t, t0) - 1, 0)])
        where = (f" In the longest one, raw odometry was at ({at[0][0]:.2f}, {at[0][1]:.2f}) while the estimate was "
                 f"({at[1][0]:.2f}, {at[1][1]:.2f}).")
    why = m.latest("/RealOutputs/PoseEstimator/Odometry/Reason", "")
    reasons = sorted({r for r in m.log.get("/RealOutputs/PoseEstimator/Odometry/Reason")[1] if r != "ACCEPTED"}) if why else []
    return [Finding(FAIL if share > 0.03 else WARN, "odometry", f"Wheel motion was thrown out {share:.0%} of the match",
                    f"Reason: {', '.join(reasons) or 'not logged'}.{where} The estimate stands still during this, except for camera corrections.",
                    sorted(lost, key=lambda s: s[0] - s[1]), [name, "/RealOutputs/Odometry/OdometryPose"], data)]


def gyro(m, loc):
    """Gyro drift"""
    mo = loc.motion
    rest = [(a, b) for a, b in m.log.spans("/DriverStation/Enabled", False) if b - a > 20]
    worst = None
    for a, b in rest:
        # Someone may carry the robot. So look for the longest time in which nothing moved
        t = np.arange(max(a, mo.t[0]) + 1, min(b, mo.t[-1]) - 1, 0.5)
        y = np.degrees(np.interp(t, mo.t, mo.yaw))
        quiet = runs(t[1:], np.abs(np.diff(y)) < 0.05, 15, 0.5)
        for c, d in quiet:
            k = (t >= c) & (t <= d)
            drift = abs(np.polyfit(t[k], y[k], 1)[0]) * 60
            if worst is None or drift < worst[0]:  # Real drift is there all the time. More in one part means that someone moved the robot
                worst = drift, c, d
    if worst is None:
        raise CannotCheck("the robot never stood still long enough")
    data = {"gyro_drift_deg_per_min": worst[0]}
    if worst[0] > 0.5:
        return [Finding(WARN, "gyro", f"The gyro drifts {worst[0]:.1f}° per minute while the robot stands still", "", [worst[1:]],
                        ["/Drive/Gyro/YawPosition"], data)]
    return [Finding(INFO, "gyro", "Gyro drift", f"{worst[0]:.2f}° per minute while standing still.", data=data)]


def camera_rate(m, loc):
    """Pictures from each camera"""
    m.need_driving()
    s = loc.seen
    out, data = [], {}
    for cam, t in loc.frames.items():
        rate = m.during(t, m.driving).sum() / m.seconds
        k = (s.cam == cam) & m.during(s.t, m.driving)
        data[cam] = {"per_second": rate, "with_tags_per_second": k.sum() / m.seconds, "rejected": float(np.mean(~s.accepted[k])) if k.any() else 0.0}
    text = ", ".join(f"{c} {d['per_second']:.0f} ({d['with_tags_per_second']:.0f} with a position)" for c, d in data.items())
    data = {"cameras": data}
    if "/Vision/Camera0/PoseObservations" in m.log:  # This robot only logs pictures in which it found tags
        return [Finding(INFO, "camera_rate", "Positions per second", ", ".join(f"{c} {d['per_second']:.0f}" for c, d in data["cameras"].items()) + ".", data=data)]
    slow = [c for c, d in data["cameras"].items() if d["per_second"] < 15]
    if slow:
        same = len(slow) == len(data["cameras"])
        out.append(Finding(WARN, "camera_rate", f"{'Every camera gives' if same else ' and '.join(slow) + ' give'} few pictures per second",
                           text + ". Compare this with the frame rate that the cameras are set to. If it's lower, pictures get lost on the way.",
                           [], [f"/{c}/CaptureTimestampsUs" for c in slow][:2], data))
    else:
        out.append(Finding(INFO, "camera_rate", "Pictures per second", text + ".", data=data))
    return out


def _expected(m, loc, step=0.2):
    """Tags that were surely in front of a camera, and whether it saw them.

    One row per camera, tag and moment: camera, time, place in the picture (side, down), distance, turn rate, speed, seen.
    """
    loc.seen  # Reads the pictures too
    cams = [c for c in loc.frames if c in MOUNTS]
    if not cams:
        raise CannotCheck("where these cameras are on the robot isn't in MOUNTS, in localization.py")
    found = {c: [m.log.get(n) for n in (f"/RealOutputs/VisionProcessor/{c}//TagPoses/{k}" for k in ("Accepted", "Rejected")) if n in m.log] for c in cams}
    every = [v for logged in found.values() for _, values in logged for v in values if len(v)]
    if not every:
        raise CannotCheck("which tags the cameras saw isn't logged")
    # The code logs where each tag is on the field, so the log has its own map
    spots, count = np.unique(np.round(np.concatenate(every), 2), axis=0, return_counts=True)
    tags = []
    for i in np.argsort(-count):
        if count[i] >= 5 and all(np.linalg.norm(spots[i][:3] - k[:3]) > 0.1 for k in tags):
            tags.append(spots[i])
    if not tags:
        raise CannotCheck("no tag was seen often enough to know where it is")
    tags = np.array(tags)
    clear = tags[:, 2] > 0.7  # Other robots often block the lower ones
    w, x, y, z = tags[:, 3:].T
    out_of_tag = np.stack([1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)], -1)

    start = m.grid(step)
    t = start + step / 2
    mo, at = loc.motion, t - loc.delay()
    robot = loc.reference(at)
    known = np.isfinite(robot[:, 0])
    # Where no camera saw anything, the wheels lead from one known place to the next. If they end up elsewhere, they slipped
    wheels = np.c_[np.interp(at, mo.wt, loc.aligned()["x"]), np.interp(at, mo.wt, loc.aligned()["y"])]
    k = np.flatnonzero(known)
    for a, b in zip(k, k[1:]):
        if b - a > 1 and at[b] - at[a] < 8:
            p, q = robot[a] - wheels[a], robot[b] - wheels[b]
            if np.hypot(*(q - p)) < 0.4:
                part = ((at[a + 1:b] - at[a]) / (at[b] - at[a]))[:, None]
                robot[a + 1:b] = wheels[a + 1:b] + p + part * (q - p)
                known[a + 1:b] = True
    start, t, at, robot = start[known], t[known], at[known], robot[known]
    yaw = np.interp(at, mo.t, mo.yaw) + loc.aligned()["turn"]
    rows = []
    for cam in cams:
        mx, my, mz, up, left = MOUNTS[cam]
        c, s = np.cos(yaw), np.sin(yaw)
        lens = np.c_[robot[:, 0] + c * mx - s * my, robot[:, 1] + s * mx + c * my, np.full(len(t), mz)]
        to = tags[None, :, :3] - lens[:, None]
        h, e = (yaw + np.radians(left))[:, None], np.radians(up)
        ahead = to[..., 0] * np.cos(h) + to[..., 1] * np.sin(h)
        deep = np.maximum(ahead * np.cos(e) + to[..., 2] * np.sin(e), 1e-3)
        side = (to[..., 0] * np.sin(h) - to[..., 1] * np.cos(h)) / deep
        down = (ahead * np.sin(e) - to[..., 2] * np.cos(e)) / deep
        away = np.linalg.norm(to, axis=2)
        faces = -(to * out_of_tag[None]).sum(2) / away > np.cos(np.radians(50))
        i, j = np.nonzero((deep > 0.2) & (np.abs(side) < VIEW[0]) & (np.abs(down) < VIEW[1]) & faces & clear & (away > 1) & (away < 6))
        seen = np.zeros((len(t), len(tags)), bool)
        for when, values in found[cam]:  # A value stays until the next one is logged
            a, b = np.maximum(np.searchsorted(when, start, "right") - 1, 0), np.searchsorted(when, start + step)
            for k in np.unique(i):
                for v in values[a[k]:max(b[k], a[k] + 1)]:
                    for tag in v:
                        seen[k, np.argmin(np.linalg.norm(tags[:, :3] - tag[:3], axis=1))] = True
        rows.append((cam, dict(t=t[i], side=side[i, j], down=down[i, j], away=away[i, j], turn=np.abs(mo.turn_rate(at[i])),
                               speed=np.abs(mo.at(at[i], "speed")) if mo.has_wheels else np.zeros(len(i)), seen=seen[i, j])))
    return rows


def _blind(t, seen):
    """The longest time in which nearly nothing was seen: (first row, last row, how many missed), or None."""
    best, begin, score = (0, 0, 0), 0, 0
    for i, ok in enumerate(seen):
        if score <= 0:
            begin, score = i, 0
        score += -3 if ok else 1  # Up to one in four may be seen
        if score > best[2]:
            best = begin, i, score
    a, b, n = best
    enough = 8 if n == len(seen) else 20  # Nothing in the whole match says more than a gap
    return best if n >= enough and t[b] - t[a] >= 8 else None  # Another robot in the way is shorter


def camera_sight(m, loc):
    """Cameras seeing the tags in front of them"""
    m.need_driving()
    out, data, words, unsure, parts = [], {}, [], [], {}
    moments = lambda d, k: len(np.unique(d["t"][k]))
    for cam, d in _expected(m, loc):
        if moments(d, slice(None)) < (15 if d["seen"].any() else 8):
            unsure.append(cam)
            continue
        parts[cam] = d
        data[cam] = float(d["seen"].mean())
        words.append(f"{cam} {data[cam]:.0%}")
    if not parts:
        raise CannotCheck("too few moments with a tag in front of a camera")

    # Light and exposure depend on distance and motion, and are usually the same for several cameras
    patterns = []
    for hard, easy, verb, title, why in (
            (lambda d: d["away"] > 4, lambda d: d["away"] < 3.5, ("misses", "miss"), "tags that are far away", "Too little light or exposure, or lenses out of focus, usually look like this"),
            (lambda d: (d["turn"] > 1) | (d["speed"] > 1.5), lambda d: (d["turn"] < 0.4) & (d["speed"] < 0.8), ("loses", "lose"), "tags while the robot moves",
             "Pictures that blur because the exposure is too long usually look like this")):
        # A camera that also misses the easy ones has another problem
        some = {c: d for c, d in parts.items() if moments(d, easy(d)) >= 5 and d["seen"][easy(d)].mean() > 0.8}
        if not some:
            continue
        d = {k: np.concatenate([x[k] for x in some.values()]) for k in next(iter(some.values()))}
        if min(moments(d, hard(d)), moments(d, easy(d))) < 25:
            continue
        x, y = d["seen"][hard(d)].mean(), d["seen"][easy(d)].mean()
        if x < 0.6 and y > 0.8:
            who = [c for c, p in some.items() if hard(p).any() and p["seen"][hard(p)].mean() < 0.6]
            patterns.append((y - x, f"{who[0]} {verb[0]}" if len(who) == 1 else f"{' and '.join(who)} {verb[1]}" if len(who) == 2 else f"The cameras {verb[1]}", title,
                             f"They saw {x:.0%} of those tags, and {y:.0%} otherwise. {why}. A saved picture would prove it.", who, hard))
    if patterns:  # Far tags and fast driving can come together. The bigger difference is the likely one
        _, who, title, text, cams, hard = max(patterns, key=lambda p: p[0])
        out.append(Finding(WARN, "camera_sight", f"{who} {title}", text, [], [f"/RealOutputs/VisionProcessor/{c}//TagPoses/Accepted" for c in cams][:2], {}))
        parts = {c: {k: v[~hard(p)] for k, v in p.items()} for c, p in parts.items()}  # Explained, so don't report it again below

    for cam, d in parts.items():
        seen = d["seen"]
        if not len(seen):
            continue
        share = float(seen.mean())
        signals = [f"/RealOutputs/VisionProcessor/{cam}//TagPoses/Accepted", f"/{cam}/CaptureTimestampsUs"]
        blind = _blind(d["t"], seen)
        if blind:
            a, b, _ = blind
            t0, t1 = float(d["t"][a]), float(d["t"][b])
            pictures = ((loc.frames[cam] >= t0) & (loc.frames[cam] <= t1)).sum() / (t1 - t0)
            why = ("It sent almost no pictures, so look at its cable, power and program, not the lens." if pictures < 3 else
                   f"It still sent {pictures:.0f} pictures per second, so the camera ran but found no tags. Something may have covered the lens or knocked the camera, or it's out of focus. "
                   "Look at the lens, and at what moves in front of it at that time.")
            whole = t0 - d["t"][0] < 5 and d["t"][-1] - t1 < 5
            out.append(Finding(FAIL if b - a >= 40 else WARN, "camera_sight", f"{cam} saw almost no tags" + (" the whole match" if whole else f" for {t1 - t0:.0f} s"),
                               f"It saw {seen[a:b + 1].mean():.0%} of the tags that were in front of it then. Normal is about {NORMAL:.0%}. " + why, [(t0, t1)], signals, {}))
            continue
        # Parts of the picture where it misses tags that it sees elsewhere
        bad = []
        for name, k in (("left", d["side"] < -0.17), ("right", d["side"] > 0.17), ("lower", d["down"] > 0.12), ("upper", d["down"] < -0.05)):
            if min(moments(d, k), moments(d, ~k)) >= 25 and seen[k].mean() < 0.4 and seen[~k].mean() > 0.8:
                bad.append((seen[k].mean(), seen[~k].mean(), name))
        if bad:
            here, rest, name = min(bad)
            out.append(Finding(WARN, "camera_sight", f"{cam} misses tags in the {name} part of its picture",
                               f"It saw {here:.0%} of the tags there and {rest:.0%} elsewhere. Something may block that part, or the camera doesn't point where the code thinks.",
                               [], signals, {}))
        elif share < 0.6 and moments(d, slice(None)) >= 40:
            out.append(Finding(WARN, "camera_sight", f"{cam} saw only {share:.0%} of the tags in front of it",
                               f"Normal is about {NORMAL:.0%}. Look for something in the way, a dirty or unfocused lens, or a bad exposure.", [], signals, {}))
    text = "Share of the tags that were clearly in front of each camera: " + ", ".join(words) + f". Normal is about {NORMAL:.0%}."
    if unsure:
        text += f" Too few chances to tell for {', '.join(unsure)}."
    numbers = {"tags_seen": data, "tags_seen_lowest": min(data.values())}
    out.append(Finding(INFO, "camera_sight", "Tags seen", text, data=numbers))
    return out


def camera_delay(m, loc):
    """Camera timestamps"""
    found = loc.delays
    if "all" not in found:
        raise CannotCheck("too few pictures with two near tags while turning")
    late, spread, n = found["all"]
    fixed = loc.corrected()
    left = late + (fixed or 0.0)
    unsure = f" ± {spread * 1000:.0f}" if np.isfinite(spread) else ""
    text = f"Pictures were taken {abs(late) * 1000:.0f}{unsure} ms {'before' if late >= 0 else 'after'} their timestamp ({n} pictures while turning). "
    text += f"The code corrects {-fixed * 1000:.0f} ms, so {left * 1000:.0f} ms are left: {abs(left) * 400:.0f} cm at 4 m/s. " if fixed is not None else \
        "How much the code corrects isn't logged. "
    each = {c: v[0] * 1000 for c, v in found.items() if c != "all"}
    if each:
        text += "Each camera: " + ", ".join(f"{c} {v:.0f}" for c, v in each.items()) + " ms."
    data = {"delay_ms": late * 1000, "delay_left_ms": left * 1000 if fixed is not None else None, "delay_spread_ms": spread * 1000}
    signals = ["/RealOutputs/PoseEstimator/Vision/TimestampSeconds"]
    if np.isfinite(spread) and spread > 0.03:
        return [Finding(INFO, "camera_delay", "Camera delay isn't clear", text + " Parts of the match disagree too much to say more.", data=data)]
    off = abs(left) - (spread if np.isfinite(spread) else 0)
    if off > 0.02:
        return [Finding(FAIL if off > 0.04 else WARN, "camera_delay", f"Camera timestamps are {abs(left) * 1000:.0f} ms {'late' if left > 0 else 'early'}"
                        + ("" if fixed is not None else ", before any correction in the code"), text, [], signals, data)]
    return [Finding(INFO, "camera_delay", "Camera timestamps", text, data=data)]


def camera_angles(m, loc):
    """Cameras agreeing with each other"""
    s, mo, k = loc.seen, loc.motion, loc.good()
    d = loc.delay()
    slow = np.abs(mo.turn_rate(s.t - d)) < 1.5
    k = k & slow
    cams = [c for c in np.unique(s.cam) if (s.cam[k] == c).sum() >= 30]
    if not cams:
        raise CannotCheck("too few pictures with two near tags")
    off = wrap(s.yaw - np.interp(s.t - d, mo.t, mo.yaw))
    part = (s.t // 10).astype(int)
    out, data, words, pairs = [], {}, [], []
    for a, b in combinations(cams, 2):
        each = []
        for p in np.unique(part[k]):
            u, v = (off[k & (part == p) & (s.cam == c)] for c in (a, b))
            if len(u) >= 5 and len(v) >= 5:
                each.append(np.degrees(wrap(_middle(u) - _middle(v))))
        if len(each) >= 3:
            gap, spread = float(np.median(each)), float(np.percentile(each, 75) - np.percentile(each, 25)) / 2
            data[f"{a} - {b}"] = gap
            words.append(f"{a} and {b} {gap:+.1f}°")
            pairs.append((a, b, gap, spread))
    turned = _odd_ones(pairs)
    for c, (off_by, unsure) in turned.items():
        if abs(off_by) > 1.0 and abs(off_by) > 2 * unsure:
            others = len(turned) > 2
            out.append(Finding(FAIL if abs(off_by) > 3 else WARN, "camera_angles", f"{c} gives a heading {off_by:+.1f}° away from the other camera{'s' * others}",
                               f"Give or take {unsure:.1f}°. " + ("It probably doesn't point where the code thinks." if others else "One of the two doesn't point where the code thinks."),
                               [], [f"/RealOutputs/VisionProcessor/{c}//Poses/Accepted"]))
    flat = k & _level(m, s.t - d)
    lean = {}
    for c in cams:
        i = flat & (s.cam == c)
        if i.sum() >= 20:
            pitch, roll, z = (float(np.median(x[i])) for x in (np.degrees(s.pitch), np.degrees(s.roll), s.z))
            lean[c] = {"pitch_deg": pitch, "roll_deg": roll, "height_cm": z * 100}
    for c, (pitch, roll, z) in {c: tuple(v.values()) for c, v in lean.items()}.items():
        # If all of them see the same, it's the floor or the gyro
        if max(abs(pitch), abs(roll)) > 2.5 and any(abs(pitch - v["pitch_deg"]) > 2 or abs(roll - v["roll_deg"]) > 2 for d, v in lean.items() if d != c):
            out.append(Finding(WARN, "camera_angles", f"{c} thinks the robot leans {max(abs(pitch), abs(roll)):.1f}° on a flat floor",
                               f"Pitch {pitch:+.1f}°, roll {roll:+.1f}°, height {z:+.0f} cm. Its angle in the code is wrong by about that much, "
                               "or its calibration is.", [], [f"/RealOutputs/VisionProcessor/{c}//Poses/Accepted"]))
    data = {"heading_gaps_deg": data, "camera_heading_deg": {c: v[0] for c, v in turned.items()}, "lean": lean}
    text = ("Differences in heading: " + ", ".join(words) + "." if words else "No two cameras saw tags at nearly the same time.")
    out.append(Finding(INFO, "camera_angles", "Camera agreement", text, data=data))
    return out


def _odd_ones(pairs):
    """{camera: (degrees away from the middle camera, how unsure)} from the differences between pairs."""
    cams = sorted({c for p in pairs for c in p[:2]})
    if not cams:
        return {}
    if len(cams) == 2:
        return {cams[0]: pairs[0][2:]}
    rows = np.array([[(c == a) - (c == b) for c in cams] for a, b, _, _ in pairs], float)
    own = np.linalg.lstsq(rows, np.array([p[2] for p in pairs]), rcond=None)[0]
    # The cameras that agree with the most others are taken as right
    near = np.abs(own[:, None] - own[None, :]) < 0.8
    best = max(range(len(own)), key=lambda i: (near[i].sum(), -np.abs(own - own[i])[near[i]].sum()))
    own -= np.median(own[near[best]])
    return {c: (float(o), float(np.median([p[3] for p in pairs if c in p[:2]]))) for c, o in zip(cams, own)}


def _middle(angles):
    c = np.angle(np.mean(np.exp(1j * angles)))
    return c + np.median(wrap(angles - c))


def _level(m, t):
    names = ["/Drive/Gyro/PitchPosition", "/Drive/Gyro/RollPosition"]
    if any(n not in m.log for n in names):
        return np.ones(len(t), bool)
    start = m.log.sample(names[0], [m.driving[0][0]])[0], m.log.sample(names[1], [m.driving[0][0]])[0]
    return np.all([np.abs(wrap(m.log.sample(n, t, 0.0) - (z if np.isfinite(z) else 0))) < np.radians(1.5) for n, z in zip(names, start)], 0)


def camera_heights(m, loc):
    """Camera positions above or below the floor"""
    s = loc.seen
    k = m.during(s.t) & s.accepted
    if not np.isfinite(s.z[k]).any():
        raise CannotCheck("no heights of accepted camera positions while enabled")
    wrong = k & (np.abs(s.z) > 0.15) & _level(m, s.t)
    share = wrong.sum() / k.sum()
    data = {"bad_heights": int(wrong.sum()), "bad_height_share": float(share)}
    if wrong.sum() < 5 or share < 0.025:
        return [Finding(INFO, "camera_heights", "Heights", f"{wrong.sum()} of {k.sum()} used positions are over 15 cm from the floor.", data=data)]
    far = s.distance[wrong]
    who = {c: int((s.cam[wrong] == c).sum()) for c in np.unique(s.cam[wrong])}
    return [Finding(WARN, "camera_heights", f"{wrong.sum()} camera positions that were used are over 15 cm above or below the floor",
                    f"{share:.1%} of all. The tags were {np.nanmedian(far):.1f} m away (middle). By camera: "
                    + ", ".join(f"{c} {n}" for c, n in who.items()) + ". The robot can't fly, so their x and y are wrong too.",
                    runs(np.sort(s.t[wrong]), np.ones(wrong.sum(), bool), gap=0.5), [f"/RealOutputs/VisionProcessor/{next(iter(who))}//Poses/Accepted"], data)]


def wheels(m, loc):
    """Wheel slip"""
    a, mo = loc.aligned(), loc.motion
    ref_t = m.grid(0.1)
    ref = loc.reference(ref_t)
    step = 10  # 1 s
    ok = np.zeros(len(ref_t), bool)
    ok[:-step] = np.isfinite(ref[:-step, 0]) & np.isfinite(ref[step:, 0]) & (np.abs(ref_t[step:] - ref_t[:-step] - step / 10) < 0.01)
    i = np.flatnonzero(ok)
    if len(i) < 50:
        raise CannotCheck("cameras saw tags too rarely to compare with the wheels")
    real = np.hypot(*(ref[i + step] - ref[i]).T)
    wheel = np.hypot(mo.at(ref_t[i + step], "x") - mo.at(ref_t[i], "x"), mo.at(ref_t[i + step], "y") - mo.at(ref_t[i], "y"))
    steady = np.ptp(np.array([mo.at(ref_t[i] + d, "speed") for d in (0, 0.25, 0.5, 0.75, 1.0)]), 0) < 1.0
    out, data = [], {}
    use = steady & (wheel > 1.0) & (real > 0.6 * wheel)
    if use.sum() >= 15:
        ratio = float(np.median(wheel[use] / np.maximum(real[use], 0.05)))
        data["wheel_over_camera"] = ratio
        if ratio > 1.1 or ratio < 0.93:
            out.append(Finding(WARN, "wheels", f"Wheels report {abs(ratio - 1):.0%} {'more' if ratio > 1 else 'less'} distance than cameras",
                               f"At a steady speed over 1 m/s, in {use.sum()} pieces of 1 s that overlap. Worn tread or a wrong wheel size gives the same error "
                               "at every speed. Slip grows with speed.", [], ["/RealOutputs/SwerveChassisSpeeds/Measured"], dict(data)))
    stuck = (wheel > 0.8) & (real < 0.25 * wheel)
    spans = runs(ref_t[i], stuck, 0.0, 0.3)
    spans = [(x, y + 1.0) for x, y in spans]
    lost = total(m.overlap(spans))
    data["stuck_seconds"] = lost
    if spans:
        bad = m.overlap(spans, m.auto) or max(b - a for a, b in spans) > 1.5  # Shorter ones happen in every match, against a wall or a robot
        out.append(Finding(WARN if bad else INFO, "wheels", f"Wheels turned but the robot hardly moved, {len(spans)} time{'s' * (len(spans) > 1)}",
                           f"{lost:.1f} s in all, going by the cameras. It was stuck, or pushing against something.", sorted(spans, key=lambda s: s[0] - s[1]),
                           ["/RealOutputs/SwerveChassisSpeeds/Measured"], dict(data)))
    return out or [Finding(INFO, "wheels", "Wheels against cameras", f"Wheels report {data['wheel_over_camera'] - 1:+.0%} distance."
                           if "wheel_over_camera" in data else "Never stuck, but too little steady driving to measure slip.", data=data)]


def tilt(m, loc):
    """Tipping"""
    names = ["/Drive/Gyro/PitchPosition", "/Drive/Gyro/RollPosition"]
    m.need(*names)
    m.need_driving()
    t = m.grid(0.02)
    both = [np.degrees(wrap(m.log.sample(n, t, 0.0) - m.log.sample(n, [m.driving[0][0] - 0.5], 0.0)[0])) for n in names]
    lean = np.hypot(*both)
    spans = runs(t, lean > 10, 0.1, 0.3)
    auto_spans = m.overlap(spans, m.auto)
    data = {"max_tilt_deg": float(lean.max()), "tilt_seconds": total(spans)}
    long = [s for s in spans if s[1] - s[0] > 1.5]
    if long or lean.max() > 30:
        return [Finding(WARN, "tilt", f"The robot leaned up to {lean.max():.0f}°" + (f", and stayed over 10° for up to {max(b - a for a, b in long):.1f} s" if long else ""),
                        f"Over 10° for {total(spans):.1f} s in all, {total(auto_spans):.1f} s of it in auto. A short lean on the bump is normal. A long one can mean it "
                        "sat on something. Odometry is wrong while wheels are in the air.", sorted(long or spans, key=lambda s: s[0] - s[1]), names, data)]
    return [Finding(INFO, "tilt", "Tilt", f"Up to {lean.max():.0f}°, over 10° for {total(spans):.1f} s.", data=data)]


def estimate(m, loc):
    """Position estimate"""
    name = m.log.first(*ESTIMATES)
    if not name:
        raise CannotCheck("no position estimate in the log")
    m.need_driving()
    when = m.grid(0.1)
    ref = loc.reference(when)
    t, v = m.log.get(name)
    pose = v[np.maximum(np.searchsorted(t, when + 1e-7, "right") - 1, 0)]
    off = np.hypot(pose[:, 0] - ref[:, 0], pose[:, 1] - ref[:, 1])
    k = np.isfinite(off)
    if k.sum() < 50:
        raise CannotCheck("cameras saw tags too rarely to judge it")
    part = m.during(when, m.auto) & k
    data = {"estimate_median_cm": float(np.median(off[k]) * 100), "estimate_p90_cm": float(np.percentile(off[k], 90) * 100),
            "estimate_max_cm": float(off[k].max() * 100), "estimate_checked": float(k.mean())}
    text = (f"Compared with the cameras, corrected for their delay: {data['estimate_median_cm']:.0f} cm off (middle), {data['estimate_p90_cm']:.0f} cm "
            f"(worst 10 %), {data['estimate_max_cm']:.0f} cm at most.")
    if part.sum() >= 20:
        data["auto_estimate_median_cm"] = float(np.median(off[part]) * 100)
        text += f" In auto {data['auto_estimate_median_cm']:.0f} cm (middle) and {off[part].max() * 100:.0f} cm at most."
    text += f" Cameras covered {k.mean():.0%} of the match."
    rejected = "/RealOutputs/PoseEstimator/Odometry/Accepted"
    if rejected in m.log:
        near = m.during(when, [(a, b + 1) for a, b in m.log.spans(rejected, False)])
        if (k & near).sum() > 20 and (k & ~near).sum() > 20:
            text += (f" It was over 50 cm off {np.mean(off[k & near] > 0.5):.0%} of the time around moments when wheel motion was thrown out, and "
                     f"{np.mean(off[k & ~near] > 0.5):.0%} of the time otherwise.")
    far = runs(when, np.nan_to_num(off) > 0.5, 0.0, 0.3)
    bad = float(np.mean(off[k] > 0.5))
    if data["estimate_p90_cm"] > 30 or bad > 0.03:
        return [Finding(FAIL if bad > 0.05 else WARN, "estimate", f"The position estimate was over 50 cm off {bad:.0%} of the time", text,
                        sorted(far, key=lambda s: -np.nanmax(off[(when >= s[0]) & (when <= s[1])])), [name], data)]
    return [Finding(INFO, "estimate", "Position estimate", text, data=data)]


CHECKS = [estimate, odometry, wheels, gyro, tilt, camera_rate, camera_sight, camera_delay, camera_angles, camera_heights]
