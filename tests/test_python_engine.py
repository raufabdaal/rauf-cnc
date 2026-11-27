"""Unit tests for CNC EDT ridge extraction, arc gating/tangency, and Boundary Contour Bezier fitting."""

from __future__ import annotations

import math
import sys
import types
import unittest
import xml.etree.ElementTree as ET


def _install_c_ext_stubs_if_missing() -> None:
    """Provide minimal stdlib fallbacks when C-extensions aren't installed."""
    for mod_name in (
        "cv2",
        "numpy",
        "scipy",
        "scipy.ndimage",
        "skimage",
        "skimage.measure",
        "PIL",
        "PIL.Image",
        "PIL.ImageOps",
    ):
        if mod_name in sys.modules:
            continue
        try:
            __import__(mod_name)
        except ImportError:
            stub = types.ModuleType(mod_name)
            if mod_name == "numpy":
                class _FakeCoords:
                    def __init__(self, vals: list[int]) -> None:
                        self._vals = vals

                    def __len__(self) -> int:
                        return len(self._vals)

                    def tolist(self) -> list[int]:
                        return list(self._vals)

                class _FakeArray:
                    def __init__(self, rows: list[list[int]]) -> None:
                        self._rows = rows
                        self.shape = (len(rows), len(rows[0]) if rows else 0)

                def _where(cond):  # type: ignore[no-untyped-def]
                    ys: list[int] = []
                    xs: list[int] = []
                    for y, row in enumerate(cond._rows):
                        for x, v in enumerate(row):
                            if v:
                                ys.append(y)
                                xs.append(x)
                    return _FakeCoords(ys), _FakeCoords(xs)

                class _FakeReshaped:
                    def __init__(self, pts: list[list[list[float]]]) -> None:
                        self._pts = pts

                    def __iter__(self):  # type: ignore[no-untyped-def]
                        return iter(self._pts)

                    def __len__(self) -> int:
                        return len(self._pts)

                class _FakePointsArray:
                    def __init__(self, pts: list[tuple[float, float]]) -> None:
                        self._pts = pts

                    def reshape(self, _shape):  # type: ignore[no-untyped-def]
                        return _FakeReshaped([[[float(p[0]), float(p[1])]] for p in self._pts])

                def _asarray(data, dtype=None):  # type: ignore[no-untyped-def]
                    return _FakePointsArray(list(data))

                stub.ndarray = _FakeArray  # type: ignore[attr-defined]
                stub.uint8 = int  # type: ignore[attr-defined]
                stub.float32 = float  # type: ignore[attr-defined]
                stub.float64 = float  # type: ignore[attr-defined]
                stub.where = _where  # type: ignore[attr-defined]
                stub.asarray = _asarray  # type: ignore[attr-defined]
            elif mod_name == "cv2":
                # Provide simple fallback approxPolyDP for stdlib unit test execution
                def _fallback_approx(contour, epsilon, closed):  # type: ignore[no-untyped-def]
                    pts = [(float(p[0][0]), float(p[0][1])) for p in contour]
                    if len(pts) <= 2:
                        return [[[p[0], p[1]]] for p in pts]
                    if closed:
                        n = len(pts)
                        best_d = -1.0
                        split_a, split_b = 0, n // 2
                        for i in range(n):
                            opp = (i + n // 2) % n
                            d = math.hypot(pts[opp][0] - pts[i][0], pts[opp][1] - pts[i][1])
                            if d > best_d:
                                best_d = d
                                split_a, split_b = i, opp
                        rotated = pts[split_a:] + pts[:split_a]
                        b_idx = (split_b - split_a) % n
                        half1 = _fallback_approx([[[p[0], p[1]]] for p in rotated[: b_idx + 1]], epsilon, False)
                        half2 = _fallback_approx([[[p[0], p[1]]] for p in (rotated[b_idx:] + [rotated[0]])], epsilon, False)
                        combined = half1[:-1] + half2[:-1]
                        return combined if len(combined) >= 3 else [[[p[0], p[1]]] for p in pts[:3]]
                    first, last = pts[0], pts[-1]
                    dx, dy = last[0] - first[0], last[1] - first[1]
                    l2 = dx * dx + dy * dy
                    best_i = 0
                    best_d = -1.0
                    for i in range(1, len(pts) - 1):
                        if l2 < 1e-8:
                            d = math.hypot(pts[i][0] - first[0], pts[i][1] - first[1])
                        else:
                            d = abs(dy * pts[i][0] - dx * pts[i][1] + last[0] * first[1] - last[1] * first[0]) / math.sqrt(l2)
                        if d > best_d:
                            best_d = d
                            best_i = i
                    if best_d > epsilon:
                        left = _fallback_approx([[[p[0], p[1]]] for p in pts[: best_i + 1]], epsilon, False)
                        right = _fallback_approx([[[p[0], p[1]]] for p in pts[best_i:]], epsilon, False)
                        return left[:-1] + right
                    return [[[first[0], first[1]]], [[last[0], last[1]]]]

                stub.approxPolyDP = _fallback_approx  # type: ignore[attr-defined]
                stub.CC_STAT_WIDTH = 2  # type: ignore[attr-defined]
                stub.CC_STAT_HEIGHT = 3  # type: ignore[attr-defined]
                stub.CC_STAT_AREA = 4  # type: ignore[attr-defined]
                stub.connectedComponentsWithStats = lambda m, connectivity=8: (1, m, [[0, 0, 0, 0, 0]], [[0.0, 0.0]])  # type: ignore[attr-defined]
            elif mod_name == "scipy":
                stub.ndimage = types.ModuleType("scipy.ndimage")  # type: ignore[attr-defined]
            elif mod_name == "scipy.ndimage":
                stub.distance_transform_edt = lambda m: m  # type: ignore[attr-defined]
            elif mod_name == "skimage":
                stub.measure = types.ModuleType("skimage.measure")  # type: ignore[attr-defined]
            elif mod_name == "skimage.measure":
                stub.find_contours = lambda m, level=0.5: []  # type: ignore[attr-defined]
            elif mod_name == "PIL":
                stub.Image = types.ModuleType("PIL.Image")  # type: ignore[attr-defined]
                stub.ImageOps = types.ModuleType("PIL.ImageOps")  # type: ignore[attr-defined]
            elif mod_name == "PIL.Image":
                stub.Image = type("Image", (), {})  # type: ignore[attr-defined]
            sys.modules[mod_name] = stub


_install_c_ext_stubs_if_missing()

import numpy as np  # noqa: E402
from vectorizer import (  # noqa: E402
    SVG_NS,
    _enforce_slot_arc_tangency,
    _extract_skeleton_chains,
    _find_sharp_corners,
    _fit_closed_contour_hybrid,
    _fit_contour_segment,
    _fmt,
    _is_smooth_circular_arc,
    _snap_orthogonal_45,
    vectorize_cnc,
)


class _MaskWrapper:
    def __init__(self, rows: list[list[int]]) -> None:
        self._rows = rows
        self.shape = (len(rows), len(rows[0]))

    def __gt__(self, other: int) -> "_MaskWrapper":
        return _MaskWrapper([[1 if v > other else 0 for v in r] for r in self._rows])


class TestCncUpgrades(unittest.TestCase):
    def test_fmt_and_orthogonal_snap(self) -> None:
        self.assertEqual(_fmt(-0.0001), "0")
        snapped = _snap_orthogonal_45([(0.0, 0.0), (100.0, 2.0), (100.5, 90.0)], closed=False)
        self.assertAlmostEqual(snapped[1][1], 0.0, places=4)
        self.assertAlmostEqual(snapped[2][0], snapped[1][0], places=4)

    def test_arc_gate_rejects_short_segments_under_24px(self) -> None:
        short_arc = [
            (50.0 + 14.0 * math.cos(t), 50.0 + 14.0 * math.sin(t))
            for t in [i * 0.1 for i in range(14)]
        ]
        self.assertFalse(_is_smooth_circular_arc(short_arc, 50.0, 50.0, 14.0, 40.0, True))

    def test_slot_arc_tangency_matches_parallel_wall_radius(self) -> None:
        in_seg = [(100.0, 40.0), (200.0, 40.0)]
        out_seg = [(200.0, 100.0), (100.0, 100.0)]
        p_s, p_e, r_tan = _enforce_slot_arc_tangency(
            in_seg, out_seg, (200.0, 40.0), (200.0, 100.0), 34.5
        )
        # Parallel walls are 60px apart -> exact tangent radius MUST be 30.0 (no bulge!)
        self.assertAlmostEqual(r_tan, 30.0, places=4)
        self.assertAlmostEqual(math.hypot(p_e[0] - p_s[0], p_e[1] - p_s[1]), 60.0, places=4)

    def test_find_sharp_corners_splits_at_over_38_degrees(self) -> None:
        # Rounded D-like contour: straight vertical left edge meeting two 90-degree corners
        pts = (
            [(10.0, float(y)) for y in range(20, 100, 4)]
            + [(float(x), 100.0) for x in range(14, 50, 4)]
            + [(50.0 + 40.0 * math.cos(t), 60.0 + 40.0 * math.sin(t)) for t in [math.pi / 2 - i * 0.15 for i in range(1, 21)]]
            + [(float(x), 20.0) for x in range(46, 10, -4)]
        )
        corners = _find_sharp_corners(pts, angle_threshold_deg=38.0)
        self.assertGreaterEqual(len(corners), 2)

    def test_fit_contour_segment_emits_L_for_straight_and_C_for_curve(self) -> None:
        straight = [(0.0, float(y)) for y in range(0, 60, 5)]
        res_line = _fit_contour_segment(straight)
        self.assertEqual(len(res_line), 1)
        self.assertEqual(res_line[0][0], "L")

        curve = [(40.0 * math.cos(t), 40.0 * math.sin(t)) for t in [i * 0.08 for i in range(20)]]
        res_curve = _fit_contour_segment(curve)
        self.assertGreaterEqual(len(res_curve), 1)
        self.assertEqual(res_curve[0][0], "C")

    def test_extract_skeleton_chains_closed_rect(self) -> None:
        grid = [[0 for _ in range(8)] for _ in range(8)]
        for x in range(1, 7):
            grid[1][x] = 1
            grid[6][x] = 1
        for y in range(1, 7):
            grid[y][1] = 1
            grid[y][6] = 1
        arr = np.array(grid) if hasattr(np, "array") else _MaskWrapper(grid)
        chains = _extract_skeleton_chains(arr)  # type: ignore[arg-type]
        self.assertEqual(len(chains), 1)
        self.assertTrue(chains[0][1])

    def test_vectorize_cnc_rejects_non_positive_width(self) -> None:
        with self.assertRaises(ValueError):
            vectorize_cnc(b"fake", target_width_mm=-5.0)

    def test_svg_namespace_clean(self) -> None:
        root = ET.Element(f"{{{SVG_NS}}}svg", {"width": "100mm", "height": "50mm", "viewBox": "0 0 100 50"})
        xml = ET.tostring(root, encoding="unicode")
        self.assertIn('width="100mm"', xml)

    def test_hybrid_contour_merges_collinear_edges_and_snaps_tilted_rect(self) -> None:
        tilt = math.tan(math.radians(0.3))
        rect_pts = (
            [(100.0 + (i / 40.0) * 800.0, 100.0 + (i / 40.0) * 800.0 * tilt) for i in range(40)]
            + [(900.0 - (i / 30.0) * 400.0 * tilt, 104.0 + (i / 30.0) * 400.0) for i in range(30)]
            + [(898.0 - (i / 40.0) * 800.0, 504.0 - (i / 40.0) * 800.0 * tilt) for i in range(40)]
            + [(98.0 + (i / 30.0) * 400.0 * tilt, 500.0 - (i / 30.0) * 400.0) for i in range(30)]
        )
        d_str, b_cnt = _fit_closed_contour_hybrid(rect_pts, scale_mm=0.1)
        self.assertEqual(b_cnt, 0)
        self.assertNotIn("C", d_str)
        hv_count = sum(1 for ch in d_str if ch in ("H", "V", "L"))
        self.assertGreaterEqual(hv_count, 3)
        self.assertLessEqual(hv_count, 4)

    def test_hybrid_contour_preserves_smooth_circle_beziers(self) -> None:
        circle_pts = [
            (300.0 + 200.0 * math.cos(2.0 * math.pi * i / 120.0), 300.0 + 200.0 * math.sin(2.0 * math.pi * i / 120.0))
            for i in range(120)
        ]
        d_str, b_cnt = _fit_closed_contour_hybrid(circle_pts, scale_mm=0.1)
        self.assertGreaterEqual(b_cnt, 2)
        self.assertIn("C", d_str)


if __name__ == "__main__":
    unittest.main()
