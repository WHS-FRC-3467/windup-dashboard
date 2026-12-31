"""Makes logs of a simulated robot with known faults, and checks that the tool finds those and nothing else.

    python test_logcheck.py
"""
import lzma
import struct
import tempfile
import unittest
from pathlib import Path

import numpy as np

import logcheck

CORNERS = ("front left", "front right", "back left", "back right")


class Writer:
    def __init__(self):
        self.rows, self.ids = [], {}

    def put(self, t, name, kind, data):
        self.rows.append((t, name, kind, data))

    def number(self, t, name, x):
        self.put(t, name, "double", struct.pack("<d", x))

    def flag(self, t, name, x):
        self.put(t, name, "boolean", bytes([bool(x)]))

    def text(self, t, name, x):
        self.put(t, name, "string", x.encode())

    def whole(self, t, name, x):
        self.put(t, name, "int64", struct.pack("<q", x))

    def struct(self, t, name, kind, x):
        self.put(t, name, "struct:" + kind, np.asarray(x, "<f8").tobytes())

    def save(self, path):
        out = [b"WPILOG" + struct.pack("<HI", 0x0100, 0)]
        record = lambda i, t, d: struct.pack("<BIIQ", 0x7F, i, len(d), int(round(t * 1e6))) + d
        s = lambda x: struct.pack("<I", len(x)) + x.encode()
        for t, name, kind, data in sorted(self.rows, key=lambda r: r[0]):
            if name not in self.ids:
                self.ids[name] = len(self.ids) + 1
                out.append(record(0, t, b"\0" + struct.pack("<I", self.ids[name]) + s(name) + s(kind) + s("")))
            out.append(record(self.ids[name], t, data))
        Path(path).write_bytes(b"".join(out))


def simulate(path, *, delay=0.0, code_fixes=0.0, turned=0.0, slip=1.0, brownouts=0, unplugged=(), flicker=0, blocked=None, frozen=False, slow_loops=0.0, crash=False,
             reject=(), bad_module=None, controller_lost=False, covered=None, off=None, half=None, far=9.0, blurred=False):
    """A robot that drives curves, sees tags with three cameras and has the faults that are asked for."""
    w, rng = Writer(), np.random.default_rng(3467)
    start, auto_end, tele, end = 30.0, 50.0, 53.0, 193.0
    on = lambda t: start <= t < auto_end or tele <= t < end
    for name, schema in {"Translation2d": "double x;double y", "Rotation2d": "double value", "Pose2d": "Translation2d translation;Rotation2d rotation",
                         "Translation3d": "double x;double y;double z", "Quaternion": "double w;double x;double y;double z", "Rotation3d": "Quaternion q",
                         "Pose3d": "Translation3d translation;Rotation3d rotation", "ChassisSpeeds": "double vx;double vy;double omega",
                         "SwerveModuleState": "double speed;Rotation2d angle"}.items():
        w.put(1, f"/.schema/struct:{name}", "structschema", schema.encode())
    for t, enabled, auto in ((1, 0, 0), (start, 1, 1), (auto_end, 0, 0), (tele, 1, 0), (end, 0, 0)):
        if not (crash and t == end):
            w.flag(t, "/DriverStation/Enabled", enabled)
            w.flag(t, "/DriverStation/Autonomous", auto)
    w.flag(1, "/DriverStation/DSAttached", 1), w.flag(1, "/DriverStation/FMSAttached", 1)
    w.text(1, "/DriverStation/Joystick0/Name", "Xbox")
    if controller_lost:
        w.text(100, "/DriverStation/Joystick0/Name", ""), w.text(104, "/DriverStation/Joystick0/Name", "Xbox")
    w.whole(1, "/DriverStation/MatchType", 2), w.whole(1, "/DriverStation/MatchNumber", 7)
    w.text(1, "/RadioStatus/Status", '{"networkStatus6": {"isLinked": true, "hashedWpaKey": "SECRET1", "wpaKeySalt": "SECRET2"}}')
    w.flag(1, "/SystemStats/BrownedOut", 0)
    for i in range(brownouts):
        t = 60 + i * 5
        w.flag(t, "/SystemStats/BrownedOut", 1), w.number(t, "/SystemStats/BatteryVoltage", 6.3)
        w.flag(t + 0.2, "/SystemStats/BrownedOut", 0), w.number(t + 0.2, "/SystemStats/BatteryVoltage", 11.5)
    names = ["/Drive/Gyro/Connected", "/Flywheel/Connected"] + [f"/Drive/Module{i}/{p}Connected" for i in range(4) for p in ("Drive", "Turn")]
    for n in names:
        w.flag(1, n, 1)
    for n in unplugged:
        w.flag(120, n, 0), w.flag(121, n, 1)
    for i in range(flicker):
        w.flag(80 + 7 * i, names[0], 0), w.flag(80.1 + 7 * i, names[0], 1)
    if reject:
        for a, b in ((1, reject[0]), (reject[1], None)):
            w.flag(a, "/RealOutputs/PoseEstimator/Odometry/Accepted", 1)
        w.flag(reject[0], "/RealOutputs/PoseEstimator/Odometry/Accepted", 0)

    # Where it really is
    t = np.arange(1, 200 if not crash else 120, 0.02)
    moving = np.array([on(x) for x in t])
    if blocked is not None:
        moving &= ~((t >= 40) & (t < 45))
    if blurred:  # Stops now and then, to compare with
        moving &= t % 10 < 6
    rate = np.where(moving, 1.8 * np.sin(t * 0.9), 0)
    speed = np.where(moving, 1.8 + 0.6 * np.sin(t * 0.23), 0)
    yaw = np.cumsum(rate) * 0.02
    heading = np.cumsum(np.where(moving, 0.5, 0)) * 0.02
    x, y = 8 + np.cumsum(speed * np.cos(heading)) * 0.02, 4 + np.cumsum(speed * np.sin(heading)) * 0.02
    for i, k in enumerate(t):
        if i % 3 == 0:
            w.number(k, "/SystemStats/BatteryVoltage", 12.6 - 0.8 * moving[i] + rng.normal(0, 0.02))
        w.number(k, "/RealOutputs/LoggedRobot/FullCycleMS", 30 if rng.random() < slow_loops else 12)
        lost = frozen and 90 <= k < 90.2
        if not lost:
            w.number(k, "/Drive/Gyro/YawPosition", yaw[i])
        for j in range(4):
            if not (lost and j < 2):
                w.number(k, f"/Drive/Module{j}/DriveVelocityRadPerSec", speed[i] * 20 + rng.normal(0, 0.1))
                w.number(k, f"/Drive/Module{j}/DriveCurrentAmps", (90 if j == blocked and 40 <= k < 45 else 20) + rng.normal(0, 1))
        side = heading[i] - yaw[i]
        vx, vy = speed[i] * slip * np.cos(side), speed[i] * slip * np.sin(side)
        w.struct(k, "/RealOutputs/SwerveChassisSpeeds/Measured", "ChassisSpeeds", [vx, vy, rate[i]])
        want = np.tile([speed[i], 0.3], (4, 1))
        got = want.copy()
        if blocked is not None and 40 <= k < 45:
            want[:, 0], got[:, 0] = 2.0, 2.0
            got[blocked, 0] = 0
        if bad_module is not None:
            got[bad_module, 1] += np.radians(12)
        w.struct(k, "/RealOutputs/SwerveStates/SetpointsOptimized", "SwerveModuleState[]", want)
        w.struct(k, "/RealOutputs/SwerveStates/Measured", "SwerveModuleState[]", got)
        w.struct(k, "/RealOutputs/Odometry/EstimatedPose", "Pose2d", [x[i], y[i], yaw[i]])
    # Tags all around, facing the middle of the circle that the robot drives
    middle = np.array([np.mean(x[moving]), np.mean(y[moving])])
    a = np.radians(np.arange(0, 360, 8))
    ring = np.c_[middle[0] + 6.6 * np.cos(a), middle[1] + 6.6 * np.sin(a), a + np.pi]
    for c, (cam, points) in enumerate((("left", 90), ("right", -90), ("front_left", 0))):
        for shot in np.arange(1.5 + c * 0.011, t[-1] - 0.5, 0.05) + rng.uniform(-0.008, 0.008, len(np.arange(1.5 + c * 0.011, t[-1] - 0.5, 0.05))):
            a = np.interp(shot, t, yaw) + rng.normal(0, 0.004) + (np.radians(turned) if cam == "front_left" else 0)
            px, py = np.interp(shot, t, x) + rng.normal(0, 0.01), np.interp(shot, t, y) + rng.normal(0, 0.01)
            pose = [px, py, 0, np.cos(a / 2), 0, 0, np.sin(a / 2)]
            stamp, log = shot + delay, shot + delay + 0.03
            base = f"/RealOutputs/VisionProcessor/{cam}//"
            if cam == "right" and off and off[0] <= shot < off[1]:
                continue
            to = ring[:, :2] - [px, py]
            away, way = np.hypot(*to.T), np.arctan2(to[:, 1], to[:, 0])
            side = np.degrees(np.angle(np.exp(1j * (way - np.interp(shot, t, yaw) - np.radians(points)))))
            k = (np.abs(side) < 29) & (-np.cos(way - ring[:, 2]) > 0.4) & (away < far)
            if blurred and np.interp(shot, t, speed) > 0.5:
                k &= rng.random(len(k)) < 0.05
            if cam == half:
                k &= side <= 0
            if cam == "right" and covered and covered[0] <= shot < covered[1]:
                k &= False
            view = ring[k][np.argsort(away[k])]
            w.put(log, f"/{cam}/CaptureTimestampsUs", "int64[]", struct.pack("<q", int(round(stamp * 1e6))))
            w.struct(log, base + "Poses/Accepted", "Pose3d[]", pose if len(view) else [])
            w.struct(log, base + "TagPoses/Accepted", "Pose3d[]", [[tx, ty, 1.0, np.cos(f / 2), 0, 0, np.sin(f / 2)] for tx, ty, f in view])
            if on(shot):
                w.number(log, "/RealOutputs/PoseEstimator/Vision/TimestampSeconds", stamp - code_fixes)
        w.flag(1, f"/{cam}/Connected", 1)
    w.save(path)


class Faults(unittest.TestCase):
    def report(self, **faults):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sim.wpilog"
            simulate(path, **faults)
            r = logcheck.check(path)
        self.assertEqual([x for x in r["not_checked"] if "bug" in x["why"]], [])
        return r

    def expect(self, r, *checks):
        """Exactly these checks complain."""
        self.assertEqual({f["check"] for f in r["findings"] if f["level"] != "INFO"}, set(checks), logcheck.text(r))

    def test_healthy(self):
        r = self.report()
        self.expect(r)
        self.assertEqual(r["match"], "Q7")
        self.assertLess(abs(r["numbers"]["delay_ms"]), 8)
        self.assertLess(r["numbers"]["estimate_p90_cm"], 10)

    def test_brownouts(self):
        r = self.report(brownouts=8)
        self.expect(r, "brownouts")
        self.assertEqual(r["numbers"]["brownouts"], 8)
        self.assertAlmostEqual(r["numbers"]["brownout_seconds"], 1.6, 2)

    def test_devices_lost_together(self):
        r = self.report(unplugged=[f"/Drive/Module{i}/DriveConnected" for i in range(4)])
        self.expect(r, "devices")
        f = r["findings"][0]
        self.assertIn("one cause", f["detail"])
        self.assertEqual((f["times"][0]["from"], f["times"][0]["to"]), (120, 121))

    def test_frozen_values(self):
        r = self.report(frozen=True)
        self.expect(r, "frozen")
        self.assertAlmostEqual(r["findings"][0]["times"][0]["from"], 90, delta=0.05)
        self.assertIn("together", r["findings"][0]["detail"])

    def test_flickering_gyro(self):
        r = self.report(flicker=5)
        self.expect(r, "devices")
        self.assertIn("5 times", r["findings"][0]["title"])

    def test_controller(self):
        self.expect(self.report(controller_lost=True), "communication")

    def test_slow_code(self):
        r = self.report(slow_loops=0.6)
        self.expect(r, "loop_time")
        self.assertAlmostEqual(r["numbers"]["late_loops"], 0.6, 1)

    def test_log_that_ends_while_enabled(self):
        self.expect(self.report(crash=True), "log_file")

    def test_camera_delay(self):
        for ms, fixed in ((60, 0), (90, 22), (-35, 0)):
            r = self.report(delay=ms / 1000, code_fixes=fixed / 1000)
            self.expect(r, "camera_delay")
            self.assertLess(abs(r["numbers"]["delay_ms"] - ms), 8)
            self.assertLess(abs(r["numbers"]["delay_left_ms"] - (ms - fixed)), 8)

    def test_delay_that_the_code_fixes(self):
        self.expect(self.report(delay=0.06, code_fixes=0.06))

    def test_turned_camera(self):
        r = self.report(turned=2.5)
        self.expect(r, "camera_angles")
        self.assertTrue(r["findings"][0]["title"].startswith("front_left "))
        self.assertAlmostEqual(r["numbers"]["camera_heading_deg"]["front_left"], 2.5, delta=0.3)

    def test_covered_camera(self):
        r = self.report(covered=(100, 150))
        self.expect(r, "camera_sight")
        f = r["findings"][0]
        self.assertTrue(f["title"].startswith("right saw almost no tags for"), f["title"])
        self.assertIn("still sent", f["detail"])
        self.assertAlmostEqual(f["times"][0]["from"], 100, delta=10)
        self.assertAlmostEqual(f["times"][0]["to"], 150, delta=10)

    def test_camera_that_sees_nothing(self):
        r = self.report(covered=(0, 999))
        self.expect(r, "camera_sight")
        self.assertIn("the whole match", r["findings"][0]["title"])
        self.assertEqual(r["numbers"]["tags_seen_lowest"], 0)

    def test_camera_that_stops(self):
        r = self.report(off=(100, 192))
        self.assertIn("almost no pictures", " ".join(f["detail"] for f in r["findings"]))

    def test_half_covered_camera(self):
        r = self.report(half="front_left")
        self.expect(r, "camera_sight")
        self.assertIn("front_left misses tags in the left part", r["findings"][0]["title"])

    def test_dark_pictures(self):
        r = self.report(far=4.2)
        self.expect(r, "camera_sight")
        self.assertIn("far away", r["findings"][0]["title"])

    def test_blurred_pictures(self):
        r = self.report(blurred=True)
        self.assertIn("The cameras lose tags while the robot moves", [f["title"] for f in r["findings"]])

    def test_wheel_size(self):
        r = self.report(slip=1.2)
        self.expect(r, "wheels")
        self.assertAlmostEqual(r["numbers"]["wheel_over_camera"], 1.2, delta=0.03)

    def test_blocked_wheel(self):
        r = self.report(blocked=1)
        self.expect(r, "swerve")
        self.assertIn("Front right wheel didn't turn", r["findings"][0]["title"])
        self.assertIn("It pushed", r["findings"][0]["detail"])

    def test_module_that_points_wrong(self):
        r = self.report(bad_module=2)
        self.expect(r, "swerve")
        self.assertIn("back left module points 12°", r["findings"][0]["title"])

    def test_rejected_odometry(self):
        r = self.report(reject=(100, 116))
        self.expect(r, "odometry")
        self.assertAlmostEqual(r["numbers"]["odometry_rejected"], 0.1, 2)


class Files(unittest.TestCase):
    def test_damaged(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "a.wpilog"
            for data in (b"", b"this is not a log", b"WPILOG\x00\x01"):
                path.write_bytes(data)
                with self.assertRaises(logcheck.LogError):
                    logcheck.check(path)
            simulate(path)
            whole = path.read_bytes()
            path.write_bytes(whole[:len(whole) * 2 // 3 + 5])
            self.assertTrue(logcheck.check(path)["ending"])

    def test_systemcore(self):
        """2027 robots pack logs as .wpilogxz, and name brownouts and CAN buses differently."""
        w = Writer()
        w.flag(1, "/DriverStation/Enabled", 0), w.flag(10, "/DriverStation/Enabled", 1), w.flag(150, "/DriverStation/Enabled", 0)
        w.number(1, "/SystemStats/BatteryVoltage", 12.6), w.number(50, "/SystemStats/BatteryVoltage", 6.2), w.number(51, "/SystemStats/BatteryVoltage", 11)
        w.flag(1, "/SystemStats/Faults/Brownout", 0), w.flag(50, "/SystemStats/Faults/Brownout", 1), w.flag(50.4, "/SystemStats/Faults/Brownout", 0)
        for bus, load, errors in ((0, 55, 30), (1, 95, 0)):
            base = f"/SystemStats/Network/CAN{bus}"
            w.number(1, f"{base}/Utilization", load)
            w.whole(1, f"{base}/RX/Errors", 500), w.whole(70, f"{base}/RX/Errors", 500 + errors)
        w.number(160, "/SystemStats/BatteryVoltage", 12)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "a.wpilog"
            w.save(path)
            packed = Path(folder) / "a.wpilogxz"
            packed.write_bytes(lzma.compress(path.read_bytes()))
            self.assertEqual(len(logcheck.files([folder])), 2)
            plain, r = logcheck.check(path), logcheck.check(packed)
        self.assertEqual([x for x in r["not_checked"] if "bug" in x["why"]], [])
        self.assertEqual(r["findings"], plain["findings"])
        self.assertEqual(r["ending"], [])
        self.assertEqual({f["title"] for f in r["findings"] if f["level"] != "INFO"}, {"1 brownout", "CAN bus s0 had 30 errors", "CAN bus s1 is 95% full"})

    def test_names_that_git_bash_changed(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "a.wpilog"
            simulate(path)
            log = logcheck.Log(path)
            for name in ("/Drive/Gyro/YawPosition", "Drive/Gyro/YawPosition", "C:/Program Files/Git/Drive/Gyro/YawPosition", "Gyro/Yaw"):
                self.assertEqual(logcheck.find(log, name), ["/Drive/Gyro/YawPosition"])

    def test_radio_keys_are_hidden(self):
        full = '{"networkStatus6": {"isLinked": true, "hashedWpaKey": "SECRET1", "wpaKeySalt": "SECRET2"}}'
        self.assertNotIn("SECRET", logcheck._word(full))
        self.assertIn("isLinked", logcheck._word(full))
        self.assertNotIn("SECRET", logcheck._word(full[:-3]))


if __name__ == "__main__":
    unittest.main()
