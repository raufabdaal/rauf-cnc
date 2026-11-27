"""3-Stage Deterministic CNC & Contour Image-to-SVG Reconstruction Engine.

Supports two automatic or user-selectable modes:
1. ``cad_centerline`` (Single Stroke):
   - Stage 1: Upscale inputs <2400px by 3x-4x (``cv2.INTER_CUBIC``), smooth with
     ``cv2.bilateralFilter``, and auto-binarize with ``cv2.THRESH_OTSU``.
   - Stage 2: Extract 1px medial centerlines via ``scipy.ndimage.distance_transform_edt``
     ridge-ordered homotopic thinning (zero T-junction flare or slot pinching).
     Fit exact ``<circle>`` elements (circularity > 0.90), snap ``0/45/90`` deg
     straight segments via ``cv2.approxPolyDP``, and fit tangent-enforced ``A`` arcs
     gated against >=24 upscaled px length and straight-polyline error > 1.2px.
2. ``contour_logo`` (Closed Cutout):
   - Auto-triggered by distance-transform stroke-width variance / filled mass
     (or selected explicitly) for typography, logos, and variable-width artwork.
   - Extracts sub-pixel contours via ``skimage.measure.find_contours`` without
     skeletonization, simplifies straight edges via ``cv2.approxPolyDP``
     (epsilon=0.5px) with collinear merging and <0.5 deg H/V snapping, splits
     curves at sharp corners (> 38 deg), and groups each outer contour with its
     immediate child holes into a single compound ``fill-rule="evenodd"`` path.
3. Stage 3 (CAD-Ready SVG Output):
   - Outputs millimeter units (``mm``), matching ``viewBox``, and layered ``<g>``
     groups (``outer_profile``, ``holes``, ``features``) with ``fill="none"``,
     ``stroke="#000000"``, ``stroke-width="0.1"`` in Single Hairline mode, or
     ``fill-rule="evenodd"`` ``fill="#000000"`` ``stroke="none"`` in Contour / Logo mode.
"""

from __future__ import annotations

import heapq
import math
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Literal

import cv2
import numpy as np
from scipy.ndimage import distance_transform_edt
from skimage.measure import find_contours

from preprocessor import ImageSource, PreprocessResult, preprocess_for_cnc

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

LayerName = Literal["outer_profile", "holes", "features"]
EngineMode = Literal["auto", "cad_centerline", "contour_logo"]
ResolvedMode = Literal["cad_centerline", "contour_logo"]
Point = tuple[float, float]

_NEIGHBORS_8: tuple[tuple[int, int], ...] = (
    (-1, -1), (0, -1), (1, -1),
    (-1, 0),           (1, 0),
    (-1, 1),  (0, 1),  (1, 1),
)


@dataclass(frozen=True)
class CncCircle:
    cx: float
    cy: float
    r: float
    layer: LayerName


@dataclass(frozen=True)
class CncPath:
    d: str
    layer: LayerName
    fill: str | None = None
    fill_rule: Literal["evenodd", "nonzero"] | None = None
    stroke: str | None = None


@dataclass(frozen=True)
class CncVectorResult:
    svg: str
    width_mm: float
    height_mm: float
    pixel_width: int
    pixel_height: int
    original_width: int
    original_height: int
    upscale_factor: float
    requested_mode: EngineMode
    resolved_mode: ResolvedMode
    outer_count: int
    hole_count: int
    feature_count: int
    circle_count: int
    arc_count: int
    bezier_count: int
    preprocessed: PreprocessResult


def _fmt(val: float, decimals: int = 3) -> str:
    rounded = round(float(val), decimals)
    if rounded == 0.0:
        return "0"
    text = f"{rounded:.{decimals}f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def _polygon_area(pts: list[Point]) -> float:
    if len(pts) < 3:
        return 0.0
    area = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    return abs(area) * 0.5


def _perimeter(pts: list[Point], closed: bool) -> float:
    if len(pts) < 2:
        return 0.0
    total = 0.0
    limit = len(pts) if closed else len(pts) - 1
    for i in range(limit):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        total += math.hypot(x2 - x1, y2 - y1)
    return total


def _perpendicular_distance(pt: Point, a: Point, b: Point) -> float:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-8:
        return math.hypot(pt[0] - a[0], pt[1] - a[1])
    return abs(dy * pt[0] - dx * pt[1] + b[0] * a[1] - b[1] * a[0]) / math.sqrt(len_sq)


def _point_to_segment_dist(pt: Point, a: Point, b: Point) -> float:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-8:
        return math.hypot(pt[0] - a[0], pt[1] - a[1])
    t = max(0.0, min(1.0, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len_sq))
    proj_x = a[0] + t * dx
    proj_y = a[1] + t * dy
    return math.hypot(pt[0] - proj_x, pt[1] - proj_y)


def _max_polyline_deviation(pts: list[Point], poly: list[Point]) -> float:
    if len(poly) < 2:
        return float("inf")
    max_err = 0.0
    for p in pts:
        best = float("inf")
        for idx in range(len(poly) - 1):
            d = _point_to_segment_dist(p, poly[idx], poly[idx + 1])
            if d < best:
                best = d
        if best > max_err:
            max_err = best
    return max_err


def _fit_circle_kasa(pts: list[Point]) -> tuple[float, float, float, float] | None:
    """Algebraic Kasa circle fit returning (cx, cy, r, max_radial_error)."""
    if len(pts) < 6:
        return None
    arr = np.asarray(pts, dtype=np.float64)
    mx = float(np.mean(arr[:, 0]))
    my = float(np.mean(arr[:, 1]))
    x = arr[:, 0] - mx
    y = arr[:, 1] - my
    a_mat = np.column_stack([x, y, np.ones(len(x))])
    b_vec = -(x * x + y * y)
    sol, _, rank, _ = np.linalg.lstsq(a_mat, b_vec, rcond=None)
    if rank < 3:
        return None
    ucx = -0.5 * sol[0]
    ucy = -0.5 * sol[1]
    rad_sq = ucx * ucx + ucy * ucy - sol[2]
    if rad_sq <= 0:
        return None
    r = math.sqrt(rad_sq)
    cx = ucx + mx
    cy = ucy + my
    dists = np.hypot(arr[:, 0] - cx, arr[:, 1] - cy)
    max_err = float(np.max(np.abs(dists - r)))
    return float(cx), float(cy), float(r), max_err


def _is_simple_8_pixel(mask: np.ndarray, x: int, y: int) -> bool:
    """Return True if deleting foreground pixel (x, y) preserves 8-connected topology."""
    p2 = int(mask[y - 1, x])
    p3 = int(mask[y - 1, x + 1])
    p4 = int(mask[y, x + 1])
    p5 = int(mask[y + 1, x + 1])
    p6 = int(mask[y + 1, x])
    p7 = int(mask[y + 1, x - 1])
    p8 = int(mask[y, x - 1])
    p9 = int(mask[y - 1, x - 1])

    fg_nbrs = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
    if fg_nbrs < 2 or fg_nbrs > 6:
        return False

    # Count 0 -> 1 transitions around the 8-neighborhood ring (A == 1 -> simple pixel).
    transitions = (
        (p2 == 0 and p3 == 1)
        + (p3 == 0 and p4 == 1)
        + (p4 == 0 and p5 == 1)
        + (p5 == 0 and p6 == 1)
        + (p6 == 0 and p7 == 1)
        + (p7 == 0 and p8 == 1)
        + (p8 == 0 and p9 == 1)
        + (p9 == 0 and p2 == 1)
    )
    return transitions == 1


def _extract_edt_ridge_skeleton(binary_mask: np.ndarray, edt: np.ndarray) -> np.ndarray:
    """Distance-transform ridge-ordered homotopic thinning using scipy EDT.

    Peels boundary foreground pixels strictly in ascending Euclidean distance
    order while preserving 8-connected topology, eliminating T-junction flares
    and obround slot pinching.
    """
    h, w = binary_mask.shape
    skel = (binary_mask > 0).astype(np.uint8).copy()
    if h < 3 or w < 3:
        return skel

    # Clear 1px border safely so inner neighborhood indexing has zero bounds checks.
    skel[0, :] = 0
    skel[-1, :] = 0
    skel[:, 0] = 0
    skel[:, -1] = 0

    smooth_edt = cv2.GaussianBlur(edt.astype(np.float32), (3, 3), 0.5)

    # Identify initial boundary foreground pixels that have at least one 4-background neighbor.
    interior = skel[1:-1, 1:-1]
    boundary_mask = (interior == 1) & (
        (skel[:-2, 1:-1] == 0)
        | (skel[2:, 1:-1] == 0)
        | (skel[1:-1, :-2] == 0)
        | (skel[1:-1, 2:] == 0)
    )
    by, bx = np.where(boundary_mask)
    if len(bx) == 0:
        return skel

    in_queue = np.zeros_like(skel, dtype=np.uint8)
    heap: list[tuple[float, int, int]] = []
    for yy, xx in zip((by + 1).tolist(), (bx + 1).tolist()):
        in_queue[yy, xx] = 1
        heap.append((float(smooth_edt[yy, xx]), xx, yy))
    heapq.heapify(heap)

    while heap:
        _, x, y = heapq.heappop(heap)
        in_queue[y, x] = 0
        if skel[y, x] == 0:
            continue
        if not _is_simple_8_pixel(skel, x, y):
            continue

        # Delete boundary pixel and enqueue newly exposed 4-neighbors in EDT order.
        skel[y, x] = 0
        for dx, dy in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            nx, ny = x + dx, y + dy
            if 1 <= nx < w - 1 and 1 <= ny < h - 1:
                if skel[ny, nx] == 1 and in_queue[ny, nx] == 0:
                    in_queue[ny, nx] = 1
                    heapq.heappush(heap, (float(smooth_edt[ny, nx]), nx, ny))

    return skel


def detect_engine_mode(binary_mask: np.ndarray, edt: np.ndarray) -> ResolvedMode:
    """Detect whether input is uniform-stroke CAD or filled/variable-width typography/logo."""
    h, w = binary_mask.shape
    min_dim = float(max(1, min(h, w)))
    fg_count = int(np.count_nonzero(binary_mask))
    if fg_count == 0:
        return "cad_centerline"

    fg_ratio = float(fg_count) / float(h * w)
    max_edt = float(np.max(edt))
    max_edt_ratio = max_edt / min_dim

    # Sample local stroke half-widths strictly on medial ridge peaks (>= 2.2px to ignore raster staircases).
    n_up = np.roll(edt, 1, axis=0)
    s_dn = np.roll(edt, -1, axis=0)
    w_lt = np.roll(edt, 1, axis=1)
    e_rt = np.roll(edt, -1, axis=1)
    ridge = (binary_mask > 0) & (
        ((edt > n_up) & (edt >= s_dn))
        | ((edt >= n_up) & (edt > s_dn))
        | ((edt > w_lt) & (edt >= e_rt))
        | ((edt >= w_lt) & (edt > e_rt))
    )
    ridge_vals = edt[ridge]
    filtered_ridge = ridge_vals[ridge_vals >= 2.2]
    if len(filtered_ridge) >= 12:
        ridge_vals = filtered_ridge
    elif len(ridge_vals) < 12:
        ridge_vals = edt[binary_mask > 0]

    mean_w = float(np.mean(ridge_vals))
    std_w = float(np.std(ridge_vals))
    cv_w = std_w / max(1e-4, mean_w)
    p25 = float(np.percentile(ridge_vals, 25))
    p90 = float(np.percentile(ridge_vals, 90))
    ratio_90_25 = p90 / max(1.0, p25)

    # Analyze connected components to spot multi-glyph typography, filled marks, and logos.
    total_comps = 0
    non_dash_comps = 0
    non_ring_glyph_comps = 0
    solid_large_comps = 0
    num_labels, _labels, stats, _centroids = cv2.connectedComponentsWithStats(
        (binary_mask > 0).astype(np.uint8), connectivity=8
    )
    img_area = float(h * w)
    for lbl in range(1, num_labels):
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        if area < 16:
            continue
        total_comps += 1
        fill = float(area) / float(max(1, bw * bh))
        is_tiny_dash = (
            min(bw, bh) <= 0.02 * min_dim
            and max(bw, bh) <= 0.05 * min_dim
            and fill >= 0.70
        )
        is_hollow_frame = max(bw, bh) >= 0.25 * min_dim and fill < 0.22
        is_small_ring = (
            bw <= 0.14 * min_dim
            and bh <= 0.14 * min_dim
            and abs(bw - bh) <= 0.2 * max(bw, bh)
            and 0.28 <= fill <= 0.58
        )
        if not is_tiny_dash:
            non_dash_comps += 1
        if not is_tiny_dash and not is_hollow_frame and (area >= 48 or max(bw, bh) >= 14):
            if not is_small_ring:
                non_ring_glyph_comps += 1
        if not is_tiny_dash and not is_small_ring and area >= 0.003 * img_area and fill >= 0.42:
            solid_large_comps += 1

    if (
        max_edt_ratio > 0.0145
        or fg_ratio > 0.135
        or (cv_w > 0.44 and ratio_90_25 > 2.4)
        or solid_large_comps >= 2
        or non_ring_glyph_comps >= 8
        or (total_comps >= 18 and non_dash_comps >= 10)
    ):
        return "contour_logo"
    return "cad_centerline"


def _extract_skeleton_chains(skel: np.ndarray) -> list[tuple[list[Point], bool]]:
    """Walk an 8-connected 1px skeleton mask into (points, is_closed) chains."""
    height, width = skel.shape
    ys, xs = np.where(skel > 0)
    if len(xs) == 0:
        return []

    fg = set(zip(xs.tolist(), ys.tolist()))
    adj: dict[tuple[int, int], set[tuple[int, int]]] = {}
    for x, y in fg:
        nbrs: set[tuple[int, int]] = set()
        for dx, dy in _NEIGHBORS_8:
            nx, ny = x + dx, y + dy
            if 0 <= nx < width and 0 <= ny < height and (nx, ny) in fg:
                nbrs.add((nx, ny))
        adj[(x, y)] = nbrs

    # Prune redundant diagonal shortcut edges at 90-degree L-corners.
    for x, y in fg:
        has_n = (x, y - 1) in fg
        has_s = (x, y + 1) in fg
        has_w = (x - 1, y) in fg
        has_e = (x + 1, y) in fg
        pairs = (
            (has_n and has_e, (x, y - 1), (x + 1, y)),
            (has_n and has_w, (x, y - 1), (x - 1, y)),
            (has_s and has_e, (x, y + 1), (x + 1, y)),
            (has_s and has_w, (x, y + 1), (x - 1, y)),
        )
        for cond, a, b in pairs:
            if cond and b in adj[a]:
                adj[a].discard(b)
                adj[b].discard(a)

    adj_list: dict[tuple[int, int], list[tuple[int, int]]] = {
        k: sorted(v) for k, v in adj.items()
    }
    visited_edges: set[tuple[tuple[int, int], tuple[int, int]]] = set()

    def edge_key(a: tuple[int, int], b: tuple[int, int]) -> tuple[tuple[int, int], tuple[int, int]]:
        return (a, b) if a <= b else (b, a)

    chains: list[tuple[list[Point], bool]] = []

    nodes = [p for p, nbrs in adj_list.items() if len(nbrs) != 2]
    for start in nodes:
        for nxt in adj_list[start]:
            ek = edge_key(start, nxt)
            if ek in visited_edges:
                continue
            visited_edges.add(ek)
            chain: list[Point] = [(float(start[0]), float(start[1])), (float(nxt[0]), float(nxt[1]))]
            prev, curr = start, nxt
            while len(adj_list[curr]) == 2:
                n0, n1 = adj_list[curr]
                cand = n1 if n0 == prev else n0
                ek2 = edge_key(curr, cand)
                if ek2 in visited_edges:
                    break
                visited_edges.add(ek2)
                chain.append((float(cand[0]), float(cand[1])))
                prev, curr = curr, cand
            is_closed = curr == start and len(chain) >= 4
            if is_closed:
                chain.pop()
            if len(chain) >= 3:
                chains.append((chain, is_closed))

    for start, nbrs in adj_list.items():
        if len(nbrs) != 2:
            continue
        for nxt in nbrs:
            ek = edge_key(start, nxt)
            if ek in visited_edges:
                continue
            visited_edges.add(ek)
            chain = [(float(start[0]), float(start[1])), (float(nxt[0]), float(nxt[1]))]
            prev, curr = start, nxt
            while True:
                if len(adj_list[curr]) != 2:
                    break
                n0, n1 = adj_list[curr]
                cand = n1 if n0 == prev else n0
                if cand == start:
                    visited_edges.add(edge_key(curr, cand))
                    break
                ek2 = edge_key(curr, cand)
                if ek2 in visited_edges:
                    break
                visited_edges.add(ek2)
                chain.append((float(cand[0]), float(cand[1])))
                prev, curr = curr, cand
            if len(chain) >= 4:
                chains.append((chain, True))

    return chains


def _snap_orthogonal_45(pts: list[Point], closed: bool, tol_deg: float = 5.0) -> list[Point]:
    """Snap segments within ``tol_deg`` of 0, 45, 90, 135 deg to exact CAD angles."""
    if len(pts) < 2:
        return pts
    snapped = [list(p) for p in pts]
    n = len(snapped)
    seg_count = n if closed else n - 1

    for i in range(seg_count):
        j = (i + 1) % n
        x0, y0 = snapped[i]
        x1, y1 = snapped[j]
        dx = x1 - x0
        dy = y1 - y0
        length = math.hypot(dx, dy)
        if length < 1e-4:
            continue
        angle_deg = math.degrees(math.atan2(dy, dx))
        nearest_45 = round(angle_deg / 45.0) * 45.0
        if abs(angle_deg - nearest_45) <= tol_deg:
            rad = math.radians(nearest_45)
            if not (closed and j == 0):
                snapped[j][0] = x0 + length * math.cos(rad)
                snapped[j][1] = y0 + length * math.sin(rad)

    return [(p[0], p[1]) for p in snapped]


def _approx_poly_dp(pts: list[Point], closed: bool, epsilon: float) -> list[Point]:
    if len(pts) < 3:
        return pts
    contour = np.asarray(pts, dtype=np.float32).reshape((-1, 1, 2))
    approx = cv2.approxPolyDP(contour, epsilon, closed)
    return [(float(p[0][0]), float(p[0][1])) for p in approx]


def _rotate_closed_for_arcs(pts: list[Point]) -> list[Point]:
    """Rotate a closed loop to sharpest corner (>44 deg) or flattest wall midpoint."""
    n = len(pts)
    if n < 8:
        return pts
    step = max(3, min(18, n // 18))
    sharpest_idx = 0
    sharpest_dot = 2.0
    flattest_idx = 0
    flattest_dot = -2.0
    for i in range(n):
        p_prev = pts[(i - step) % n]
        p_curr = pts[i]
        p_next = pts[(i + step) % n]
        v1x, v1y = p_curr[0] - p_prev[0], p_curr[1] - p_prev[1]
        v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
        l1 = math.hypot(v1x, v1y)
        l2 = math.hypot(v2x, v2y)
        if l1 < 1e-4 or l2 < 1e-4:
            continue
        dot = (v1x * v2x + v1y * v2y) / (l1 * l2)
        if dot < sharpest_dot:
            sharpest_dot = dot
            sharpest_idx = i
        if dot > flattest_dot:
            flattest_dot = dot
            flattest_idx = i
    best_idx = sharpest_idx if sharpest_dot < 0.72 else flattest_idx
    return pts[best_idx:] + pts[:best_idx]


def _is_smooth_circular_arc(
    segment: list[Point],
    cx: float,
    cy: float,
    r: float,
    min_sweep_deg: float = 40.0,
    check_poly_gate: bool = True,
    min_radius_px: float = 12.0,
) -> bool:
    """Strict gate ensuring arcs are >=24 upscaled px, smooth, and non-polygonal."""
    seg_len = _perimeter(segment, closed=False)
    if len(segment) < 12 or r < min_radius_px:
        return False
    if check_poly_gate and seg_len < 24.0:
        return False

    p0 = segment[0]
    p1 = segment[-1]
    chord_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
    max_sagitta = max((_perpendicular_distance(p, p0, p1) for p in segment[1:-1]), default=0.0)
    if max_sagitta < (3.0 if min_sweep_deg >= 35.0 else 0.35):
        return False

    angles = [math.atan2(p[1] - cy, p[0] - cx) for p in segment]
    total_sweep = 0.0
    pos_steps = 0
    neg_steps = 0
    for idx in range(1, len(angles)):
        da = angles[idx] - angles[idx - 1]
        while da > math.pi:
            da -= 2.0 * math.pi
        while da < -math.pi:
            da += 2.0 * math.pi
        total_sweep += da
        if da > 0.004:
            pos_steps += 1
        elif da < -0.004:
            neg_steps += 1

    abs_sweep_deg = math.degrees(abs(total_sweep))
    if abs_sweep_deg < min_sweep_deg:
        return False
    if pos_steps > 0 and neg_steps > 0 and min(pos_steps, neg_steps) > 3:
        return False

    if check_poly_gate:
        # Gate: never emit an arc if a straight polyline (approxPolyDP with eps=0.008*L) fits within 1.2px.
        eps = max(0.4, 0.008 * seg_len)
        poly = _approx_poly_dp(segment, closed=False, epsilon=eps)
        poly_err = _max_polyline_deviation(segment, poly)
        if poly_err <= 1.2:
            return False

    if len(segment) >= 16:
        step = max(4, min(12, len(segment) // 8))
        for k in range(step, len(segment) - step):
            a = segment[k - step]
            b = segment[k]
            c = segment[k + step]
            v1x, v1y = b[0] - a[0], b[1] - a[1]
            v2x, v2y = c[0] - b[0], c[1] - b[1]
            l1 = math.hypot(v1x, v1y)
            l2 = math.hypot(v2x, v2y)
            if l1 > 2.0 and l2 > 2.0:
                cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
                if math.degrees(math.acos(cos_t)) > 34.0:
                    return False

    if min_sweep_deg >= 35.0:
        if check_poly_gate and seg_len < min_radius_px * 2.4 and abs_sweep_deg < 75.0:
            return False

        if len(segment) >= 24:
            q1 = len(segment) // 4
            q3 = (3 * len(segment) + 3) // 4
            mid50_sagitta = max(
                (_perpendicular_distance(segment[idx], segment[q1], segment[q3]) for idx in range(q1 + 1, min(q3, len(segment)))),
                default=0.0,
            )
            if mid50_sagitta < max(1.2, r * 0.015):
                return False

        mid_idx = len(segment) // 2
        left_bulge = max(
            (_perpendicular_distance(p, p0, segment[mid_idx]) for p in segment[1:mid_idx]),
            default=0.0,
        )
        right_bulge = max(
            (_perpendicular_distance(p, segment[mid_idx], p1) for p in segment[mid_idx + 1 : -1]),
            default=0.0,
        )
        if chord_len > 4.0 and (
            left_bulge < max(1.0, r * 0.012) or right_bulge < max(1.0, r * 0.012)
        ):
            return False

    return True


def _enforce_slot_arc_tangency(
    in_seg: list[Point] | None,
    out_seg: list[Point] | None,
    p_start: Point,
    p_end: Point,
    r: float,
    arc_len: float | None = None,
) -> tuple[Point, Point, float]:
    """Enforce G1 tangency between an arc and adjacent straight walls (zero cap bulge)."""
    if in_seg and len(in_seg) >= 2 and out_seg and len(out_seg) >= 2:
        p_in0, p_in1 = in_seg[-2], in_seg[-1]
        p_out0, p_out1 = out_seg[0], out_seg[1]
        ux1, uy1 = p_in1[0] - p_in0[0], p_in1[1] - p_in0[1]
        ux2, uy2 = p_out1[0] - p_out0[0], p_out1[1] - p_out0[1]
        l1 = math.hypot(ux1, uy1)
        l2 = math.hypot(ux2, uy2)
        if l1 > 2.0 and l2 > 2.0:
            ux1, uy1 = ux1 / l1, uy1 / l1
            ux2, uy2 = ux2 / l2, uy2 / l2
            # Parallel opposite walls (obround slot cap): force r = wall_spacing / 2
            if ux1 * ux2 + uy1 * uy2 < -0.92:
                # Normal vector from p_in1 across to line out_seg
                nx, ny = -uy1, ux1
                signed_gap = (p_out0[0] - p_in1[0]) * nx + (p_out0[1] - p_in1[1]) * ny
                wall_gap = abs(signed_gap)
                half_gap = wall_gap * 0.5
                is_slot_semicircle = (
                    wall_gap > 4.0
                    and abs(r - half_gap) <= wall_gap * 0.35
                    and (arc_len is None or arc_len <= 1.25 * math.pi * r)
                )
                if is_slot_semicircle:
                    r_tan = half_gap
                    # Align p_start and p_end perpendicularly across the walls
                    t_proj = ((p_out0[0] - p_in1[0]) * ux1 + (p_out0[1] - p_in1[1]) * uy1) * 0.5
                    new_start = (p_in1[0] + t_proj * ux1, p_in1[1] + t_proj * uy1)
                    sign_n = 1.0 if signed_gap >= 0 else -1.0
                    new_end = (new_start[0] + sign_n * wall_gap * nx, new_start[1] + sign_n * wall_gap * ny)
                    return new_start, new_end, r_tan

    chord = math.hypot(p_end[0] - p_start[0], p_end[1] - p_start[1])
    return p_start, p_end, max(r, chord * 0.5 + 1e-4)


def _build_path_with_arcs(
    raw_pts: list[Point],
    closed: bool,
    scale_mm: float,
    epsilon_px: float,
    upscale_factor: float = 1.0,
) -> tuple[str, int]:
    """Simplify a skeleton chain and emit straight ``L`` and tangent-enforced ``A`` arcs."""
    pts_work = _rotate_closed_for_arcs(raw_pts) if closed else raw_pts
    if closed and len(pts_work) >= 3:
        pts_work = [*pts_work, pts_work[0]]

    n = len(pts_work)
    if n < 2:
        return "", 0

    min_radius_px = max(12.0, 5.0 * upscale_factor)
    base_seed = max(24, round(12.0 * upscale_factor))
    seed_spans = (base_seed * 3, base_seed * 2, base_seed)

    arc_spans: list[tuple[int, int, float, float, float]] = []
    i = 0
    while i < n - 14:
        probe_end = min(n - 1, i + base_seed)
        pa, pb = pts_work[i], pts_work[probe_end]
        probe_sagitta = max(
            (_perpendicular_distance(pts_work[k], pa, pb) for k in range(i + 1, probe_end)),
            default=0.0,
        )

        if probe_sagitta < 0.45 and i + base_seed * 2 < n:
            pc = pts_work[i + base_seed * 2]
            wide_sagitta = max(
                (_perpendicular_distance(pts_work[k], pa, pc) for k in range(i + 1, i + base_seed * 2, 2)),
                default=0.0,
            )
            if wide_sagitta < 0.7:
                i += base_seed
                continue

        wide_end = min(n, i + base_seed)
        init_fit: tuple[float, float, float, float] | None = None
        for span_len in seed_spans:
            if i + span_len > n and span_len > base_seed:
                continue
            cand_end = min(n, i + span_len)
            seg_cand = pts_work[i:cand_end]
            if len(seg_cand) < 14:
                continue
            fit = _fit_circle_kasa(seg_cand)
            if (
                fit is not None
                and fit[2] >= min_radius_px
                and fit[3] <= min(2.2, max(1.3, fit[2] * 0.02))
                and (probe_sagitta >= 0.45 or len(seg_cand) >= 24)
                and _is_smooth_circular_arc(seg_cand, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
            ):
                wide_end = cand_end
                init_fit = fit
                break

        if init_fit is None:
            i += 8 if probe_sagitta < 0.45 else 3
            continue

        best_end = wide_end
        best_fit = init_fit
        step_end = wide_end + 12
        while step_end <= n:
            seg = pts_work[i:step_end]
            fit = _fit_circle_kasa(seg)
            if (
                fit is not None
                and fit[2] >= min_radius_px
                and fit[3] <= max(2.4, fit[2] * 0.035)
                and _is_smooth_circular_arc(seg, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
            ):
                best_end = step_end
                best_fit = fit
                if step_end == n:
                    break
                step_end = min(n, step_end + 12)
            else:
                break

        while best_end < n:
            seg = pts_work[i : best_end + 1]
            fit = _fit_circle_kasa(seg)
            if (
                fit is not None
                and fit[2] >= min_radius_px
                and fit[3] <= max(2.4, fit[2] * 0.035)
                and _is_smooth_circular_arc(seg, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
            ):
                best_end += 1
                best_fit = fit
            else:
                break

        final_seg = pts_work[i:best_end]
        if _is_smooth_circular_arc(final_seg, best_fit[0], best_fit[1], best_fit[2], 40.0, True, min_radius_px):
            arc_spans.append((i, best_end - 1, best_fit[0], best_fit[1], best_fit[2]))
            i = best_end - 1
        else:
            i += 3

    if not arc_spans:
        base_pts = raw_pts if closed else pts_work
        poly = _approx_poly_dp(base_pts, closed=closed, epsilon=epsilon_px)
        poly = _snap_orthogonal_45(poly, closed=closed)
        if len(poly) < 2:
            return "", 0
        cmds = [f"M{_fmt(poly[0][0] * scale_mm)} {_fmt(poly[0][1] * scale_mm)}"]
        for px, py in poly[1:]:
            cmds.append(f"L{_fmt(px * scale_mm)} {_fmt(py * scale_mm)}")
        if closed:
            cmds.append("Z")
        return "".join(cmds), 0

    # Pre-simplify straight segments between arcs so we can enforce G1 tangency on slots/fillets.
    straight_pieces: list[list[Point]] = []
    cursor = 0
    for start_idx, end_idx, _cx, _cy, _r in arc_spans:
        if start_idx > cursor:
            seg_poly = _approx_poly_dp(pts_work[cursor : start_idx + 1], closed=False, epsilon=epsilon_px)
            seg_poly = _snap_orthogonal_45(seg_poly, closed=False)
        else:
            seg_poly = [pts_work[cursor]]
        straight_pieces.append(seg_poly)
        cursor = end_idx

    if cursor < n - 1:
        tail_poly = _approx_poly_dp(pts_work[cursor:], closed=False, epsilon=epsilon_px)
        tail_poly = _snap_orthogonal_45(tail_poly, closed=False)
    else:
        tail_poly = [pts_work[-1]]

    # Enforce tangency at every arc span using adjacent straight segments.
    adj_arcs: list[tuple[Point, Point, float, int, int]] = []
    for idx, (start_idx, end_idx, _cx, _cy, r) in enumerate(arc_spans):
        in_seg = straight_pieces[idx]
        out_seg = straight_pieces[idx + 1] if idx + 1 < len(straight_pieces) else tail_poly
        arc_len = _perimeter(pts_work[start_idx : end_idx + 1], closed=False)
        p_s, p_e, r_tan = _enforce_slot_arc_tangency(
            in_seg if len(in_seg) >= 2 else None,
            out_seg if len(out_seg) >= 2 else None,
            pts_work[start_idx],
            pts_work[end_idx],
            r,
            arc_len,
        )
        if len(in_seg) >= 2:
            in_seg[-1] = p_s
        if len(out_seg) >= 2:
            out_seg[0] = p_e
        p_mid = pts_work[(start_idx + end_idx) // 2]
        v1x, v1y = p_mid[0] - p_s[0], p_mid[1] - p_s[1]
        v2x, v2y = p_e[0] - p_mid[0], p_e[1] - p_mid[1]
        sweep_flag = 1 if (v1x * v2y - v1y * v2x) > 0 else 0
        large_arc_flag = 1 if arc_len > math.pi * r_tan else 0
        adj_arcs.append((p_s, p_e, r_tan, large_arc_flag, sweep_flag))

    cmds: list[str] = []
    first_pt = straight_pieces[0][0] if straight_pieces[0] else pts_work[0]
    cmds.append(f"M{_fmt(first_pt[0] * scale_mm)} {_fmt(first_pt[1] * scale_mm)}")

    for idx, (p_s, p_e, r_tan, large_flag, sweep_flag) in enumerate(adj_arcs):
        seg_poly = straight_pieces[idx]
        for px, py in seg_poly[1:]:
            cmds.append(f"L{_fmt(px * scale_mm)} {_fmt(py * scale_mm)}")
        r_mm = _fmt(r_tan * scale_mm)
        cmds.append(f"A{r_mm} {r_mm} 0 {large_flag} {sweep_flag} {_fmt(p_e[0] * scale_mm)} {_fmt(p_e[1] * scale_mm)}")

    if len(tail_poly) >= 2:
        tail_end = tail_poly[1:-1] if closed and len(tail_poly) > 2 else tail_poly[1:]
        for px, py in tail_end:
            cmds.append(f"L{_fmt(px * scale_mm)} {_fmt(py * scale_mm)}")

    if closed:
        cmds.append("Z")
    return "".join(cmds), len(adj_arcs)


# ==============================================================================
# Contour / Logo Mode (Sub-pixel find_contours -> Corner Split >38° -> C / L)
# ==============================================================================

def _point_in_polygon(pt: Point, poly: list[Point]) -> bool:
    x, y = pt
    inside = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if ((y1 > y) != (y2 > y)) and (x < (x2 - x1) * (y - y1) / ((y2 - y1) + 1e-12) + x1):
            inside = not inside
    return inside


def _dedupe_contour(pts: list[Point], min_step: float = 0.28) -> list[Point]:
    if len(pts) <= 4:
        return pts
    cleaned: list[Point] = [pts[0]]
    for pt in pts[1:]:
        if math.hypot(pt[0] - cleaned[-1][0], pt[1] - cleaned[-1][1]) >= min_step:
            cleaned.append(pt)
    if len(cleaned) > 3 and math.hypot(cleaned[0][0] - cleaned[-1][0], cleaned[0][1] - cleaned[-1][1]) < min_step:
        cleaned.pop()
    return cleaned


def _find_sharp_corners(pts: list[Point], angle_threshold_deg: float = 38.0) -> list[int]:
    """Identify sharp corners along a closed contour using arc-length windows."""
    n = len(pts)
    if n < 8:
        return []

    total_perim = _perimeter(pts, closed=True)
    window_px = max(3.5, min(10.0, total_perim * 0.045))
    angles = [0.0] * n

    for i in range(n):
        acc = 0.0
        idx_b = i
        steps = 0
        while acc < window_px and steps < n // 3:
            nxt_b = (idx_b - 1) % n
            acc += math.hypot(pts[idx_b][0] - pts[nxt_b][0], pts[idx_b][1] - pts[nxt_b][1])
            idx_b = nxt_b
            steps += 1

        acc = 0.0
        idx_f = i
        steps = 0
        while acc < window_px and steps < n // 3:
            nxt_f = (idx_f + 1) % n
            acc += math.hypot(pts[nxt_f][0] - pts[idx_f][0], pts[nxt_f][1] - pts[idx_f][1])
            idx_f = nxt_f
            steps += 1

        p_prev = pts[idx_b]
        p_curr = pts[i]
        p_next = pts[idx_f]
        v1x, v1y = p_curr[0] - p_prev[0], p_curr[1] - p_prev[1]
        v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
        l1 = math.hypot(v1x, v1y)
        l2 = math.hypot(v2x, v2y)
        if l1 > 1e-4 and l2 > 1e-4:
            cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
            angles[i] = math.degrees(math.acos(cos_t))

    corners: list[int] = []
    nms_px = window_px * 0.65
    for i in range(n):
        if angles[i] <= angle_threshold_deg:
            continue
        is_peak = True
        for direction in (-1, 1):
            acc = 0.0
            j = i
            steps = 0
            while acc < nms_px and steps < n // 3:
                nj = (j + direction) % n
                acc += math.hypot(pts[nj][0] - pts[j][0], pts[nj][1] - pts[j][1])
                j = nj
                steps += 1
                if j == i:
                    break
                if angles[j] > angles[i] or (angles[j] == angles[i] and direction < 0):
                    is_peak = False
                    break
            if not is_peak:
                break
        if is_peak:
            corners.append(i)
    return corners


def _unit_vec(dx: float, dy: float) -> Point:
    mag = math.hypot(dx, dy)
    if mag < 1e-8:
        return (1.0, 0.0)
    return (dx / mag, dy / mag)


def _eval_cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    mt2 = mt * mt
    t2 = t * t
    return (
        mt2 * mt * p0[0] + 3.0 * mt2 * t * p1[0] + 3.0 * mt * t2 * p2[0] + t2 * t * p3[0],
        mt2 * mt * p0[1] + 3.0 * mt2 * t * p1[1] + 3.0 * mt * t2 * p2[1] + t2 * t * p3[1],
    )


def _eval_cubic_d1(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    return (
        3.0 * mt * mt * (p1[0] - p0[0]) + 6.0 * mt * t * (p2[0] - p1[0]) + 3.0 * t * t * (p3[0] - p2[0]),
        3.0 * mt * mt * (p1[1] - p0[1]) + 6.0 * mt * t * (p2[1] - p1[1]) + 3.0 * t * t * (p3[1] - p2[1]),
    )


def _eval_cubic_d2(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    return (
        6.0 * mt * (p2[0] - 2.0 * p1[0] + p0[0]) + 6.0 * t * (p3[0] - 2.0 * p2[0] + p1[0]),
        6.0 * mt * (p2[1] - 2.0 * p1[1] + p0[1]) + 6.0 * t * (p3[1] - 2.0 * p2[1] + p1[1]),
    )


def _chord_params(seg: list[Point]) -> list[float]:
    n = len(seg)
    u = [0.0] * n
    for i in range(1, n):
        u[i] = u[i - 1] + math.hypot(seg[i][0] - seg[i - 1][0], seg[i][1] - seg[i - 1][1])
    total = u[-1]
    if total < 1e-6:
        return [float(i) / float(max(1, n - 1)) for i in range(n)]
    return [val / total for val in u]


def _estimate_endpoint_tangents(seg: list[Point]) -> tuple[Point, Point]:
    n = len(seg)
    p0, p1 = seg[0], seg[-1]
    span = max(1, min(7, n // 4))
    dx1, dy1 = 0.0, 0.0
    dx2, dy2 = 0.0, 0.0
    for k in range(1, span + 1):
        w = 1.0 / float(k)
        dx1 += w * (seg[k][0] - p0[0])
        dy1 += w * (seg[k][1] - p0[1])
        dx2 += w * (seg[n - 1 - k][0] - p1[0])
        dy2 += w * (seg[n - 1 - k][1] - p1[1])
    return _unit_vec(dx1, dy1), _unit_vec(dx2, dy2)


def _fit_cubic_bezier_single(
    seg: list[Point],
    t_hat1: Point,
    t_hat2: Point,
    u: list[float] | None = None,
) -> tuple[Point, Point, Point, Point]:
    """Chord-length parameterized Schneider least-squares cubic Bezier fit."""
    p0 = seg[0]
    p3 = seg[-1]
    n = len(seg)
    if n <= 3:
        chord = math.hypot(p3[0] - p0[0], p3[1] - p0[1]) / 3.0
        return (
            p0,
            (p0[0] + t_hat1[0] * chord, p0[1] + t_hat1[1] * chord),
            (p3[0] + t_hat2[0] * chord, p3[1] + t_hat2[1] * chord),
            p3,
        )

    params = u if u is not None else _chord_params(seg)
    c = [[0.0, 0.0], [0.0, 0.0]]
    x = [0.0, 0.0]
    for i in range(n):
        ti = params[i]
        mt = 1.0 - ti
        b0 = mt * mt * mt
        b1 = 3.0 * mt * mt * ti
        b2 = 3.0 * mt * ti * ti
        b3 = ti * ti * ti

        a1 = (t_hat1[0] * b1, t_hat1[1] * b1)
        a2 = (t_hat2[0] * b2, t_hat2[1] * b2)

        c[0][0] += a1[0] * a1[0] + a1[1] * a1[1]
        c[0][1] += a1[0] * a2[0] + a1[1] * a2[1]
        c[1][0] = c[0][1]
        c[1][1] += a2[0] * a2[0] + a2[1] * a2[1]

        tmp_x = seg[i][0] - (p0[0] * (b0 + b1) + p3[0] * (b2 + b3))
        tmp_y = seg[i][1] - (p0[1] * (b0 + b1) + p3[1] * (b2 + b3))
        x[0] += a1[0] * tmp_x + a1[1] * tmp_y
        x[1] += a2[0] * tmp_x + a2[1] * tmp_y

    det = c[0][0] * c[1][1] - c[0][1] * c[1][0]
    alpha1 = 0.0
    alpha2 = 0.0
    if abs(det) > 1e-8:
        alpha1 = (x[0] * c[1][1] - x[1] * c[0][1]) / det
        alpha2 = (c[0][0] * x[1] - c[1][0] * x[0]) / det

    chord = math.hypot(p3[0] - p0[0], p3[1] - p0[1])
    if alpha1 < 1e-4 or alpha2 < 1e-4 or alpha1 > chord * 1.5 or alpha2 > chord * 1.5:
        alpha1 = chord / 3.0
        alpha2 = chord / 3.0

    cp1 = (p0[0] + t_hat1[0] * alpha1, p0[1] + t_hat1[1] * alpha1)
    cp2 = (p3[0] + t_hat2[0] * alpha2, p3[1] + t_hat2[1] * alpha2)
    return p0, cp1, cp2, p3


def _reparameterize_cubic(
    seg: list[Point],
    b0: Point,
    b1: Point,
    b2: Point,
    b3: Point,
    u: list[float],
) -> list[float]:
    out = list(u)
    for i in range(1, len(seg) - 1):
        ui = out[i]
        q = _eval_cubic(b0, b1, b2, b3, ui)
        q1 = _eval_cubic_d1(b0, b1, b2, b3, ui)
        q2 = _eval_cubic_d2(b0, b1, b2, b3, ui)
        dx, dy = q[0] - seg[i][0], q[1] - seg[i][1]
        num = dx * q1[0] + dy * q1[1]
        den = q1[0] * q1[0] + q1[1] * q1[1] + dx * q2[0] + dy * q2[1]
        if abs(den) > 1e-8:
            out[i] = max(0.0, min(1.0, ui - num / den))
    return out


def _fit_contour_segment(
    seg: list[Point],
    max_error_px: float = 0.65,
    depth: int = 0,
    max_depth: int = 6,
) -> list[tuple[Literal["L", "C"], list[Point]]]:
    """Fit straight ``L`` or tight Newton-Raphson refined cubic Bezier ``C`` segments."""
    if len(seg) < 2:
        return []
    p0, p1 = seg[0], seg[-1]
    max_line_err = max((_perpendicular_distance(p, p0, p1) for p in seg[1:-1]), default=0.0)
    if len(seg) <= 2 or max_line_err <= 0.35:
        return [("L", [p1])]

    t_hat1, t_hat2 = _estimate_endpoint_tangents(seg)
    u = _chord_params(seg)
    b0, b1, b2, b3 = _fit_cubic_bezier_single(seg, t_hat1, t_hat2, u)

    def max_dev(c0: Point, c1: Point, c2: Point, c3: Point, params: list[float]) -> tuple[float, int]:
        best_e = 0.0
        best_i = len(seg) // 2
        for idx in range(1, len(seg) - 1):
            ep = _eval_cubic(c0, c1, c2, c3, params[idx])
            err = math.hypot(seg[idx][0] - ep[0], seg[idx][1] - ep[1])
            if err > best_e:
                best_e = err
                best_i = idx
        return best_e, best_i

    max_err, split_idx = max_dev(b0, b1, b2, b3, u)
    if max_err > max_error_px and len(seg) >= 6:
        for _ in range(2):
            u_next = _reparameterize_cubic(seg, b0, b1, b2, b3, u)
            c0, c1, c2, c3 = _fit_cubic_bezier_single(seg, t_hat1, t_hat2, u_next)
            err_next, idx_next = max_dev(c0, c1, c2, c3, u_next)
            if err_next < max_err:
                u = u_next
                b0, b1, b2, b3 = c0, c1, c2, c3
                max_err, split_idx = err_next, idx_next
                if max_err <= max_error_px:
                    break
            else:
                break

    if max_err <= max_error_px or depth >= max_depth or len(seg) < 6:
        return [("C", [b1, b2, b3])]

    split_idx = max(2, min(len(seg) - 3, split_idx))
    left = _fit_contour_segment(seg[: split_idx + 1], max_error_px, depth + 1, max_depth)
    right = _fit_contour_segment(seg[split_idx:], max_error_px, depth + 1, max_depth)
    return left + right


def _slice_cyclic(pts: list[Point], start_idx: int, end_idx: int) -> list[Point]:
    n = len(pts)
    if n == 0:
        return []
    if end_idx > start_idx:
        return pts[start_idx : end_idx + 1]
    return pts[start_idx:] + pts[: end_idx + 1]


def _match_dp_indices(pts: list[Point], poly: list[Point]) -> list[int]:
    """Map approxPolyDP vertices monotonically back onto indices of closed contour ``pts``."""
    n = len(pts)
    used: set[int] = set()
    matched: list[int] = []
    for vx, vy in poly:
        best_idx = -1
        best_d2 = float("inf")
        for idx, (px, py) in enumerate(pts):
            if idx in used:
                continue
            d2 = (px - vx) ** 2 + (py - vy) ** 2
            if d2 < best_d2:
                best_d2 = d2
                best_idx = idx
                if d2 < 1e-8:
                    break
        if best_idx >= 0:
            used.add(best_idx)
            matched.append(best_idx)
    matched.sort()
    if len(matched) < 3 and n >= 3:
        return [0, n // 3, (2 * n) // 3]
    return matched


def _fit_closed_contour_hybrid(
    pts: list[Point],
    scale_mm: float,
) -> tuple[str, int]:
    """Merge collinear DP straight edges (<0.5 deg H/V snap) and fit tight C/L curves."""
    n = len(pts)
    if n < 3:
        return "", 0

    dp_poly = _approx_poly_dp(pts, closed=True, epsilon=0.5)
    indices = _match_dp_indices(pts, dp_poly)

    # Step 1: Merge consecutive collinear DP chords (turn < 3.5 deg, combined max dev <= 0.55px).
    changed = True
    while changed and len(indices) > 3:
        changed = False
        m = len(indices)
        for k in range(m):
            if len(indices) <= 3:
                break
            prev_idx = indices[(k - 1) % m]
            curr_idx = indices[k]
            next_idx = indices[(k + 1) % m]
            pa = pts[prev_idx]
            pb = pts[curr_idx]
            pc = pts[next_idx]
            v1x, v1y = pb[0] - pa[0], pb[1] - pa[1]
            v2x, v2y = pc[0] - pb[0], pc[1] - pb[1]
            l1 = math.hypot(v1x, v1y)
            l2 = math.hypot(v2x, v2y)
            if l1 < 1e-4 or l2 < 1e-4:
                indices.pop(k)
                changed = True
                break
            cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
            turn_deg = math.degrees(math.acos(cos_t))
            if turn_deg < 3.5:
                sub = _slice_cyclic(pts, prev_idx, next_idx)
                max_dev = max((_perpendicular_distance(p, pa, pc) for p in sub[1:-1]), default=0.0)
                if max_dev <= 0.55:
                    indices.pop(k)
                    changed = True
                    break

    m = len(indices)
    chord_dirs: list[tuple[float, float, float]] = []
    for k in range(m):
        pa = pts[indices[k]]
        pb = pts[indices[(k + 1) % m]]
        dx, dy = pb[0] - pa[0], pb[1] - pa[1]
        length = math.hypot(dx, dy)
        if length < 1e-6:
            chord_dirs.append((1.0, 0.0, 0.0))
        else:
            chord_dirs.append((dx / length, dy / length, length))

    def _turn_between(c_a: int, c_b: int) -> float:
        ux1, uy1, l1 = chord_dirs[c_a % m]
        ux2, uy2, l2 = chord_dirs[c_b % m]
        if l1 < 1e-4 or l2 < 1e-4:
            return 0.0
        cos_t = max(-1.0, min(1.0, ux1 * ux2 + uy1 * uy2))
        return math.degrees(math.acos(cos_t))

    # Step 2: Classify straight edges using curve-safe gate (rejects circular chords).
    is_straight = [False] * m
    for k in range(m):
        ux, uy, chord_len = chord_dirs[k]
        if chord_len < 10.0:
            continue
        pa = pts[indices[k]]
        sub = _slice_cyclic(pts, indices[k], indices[(k + 1) % m])
        interior = sub[1:-1]
        max_dev = 0.0
        sum_signed = 0.0
        for px, py in interior:
            signed = (px - pa[0]) * (-uy) + (py - pa[1]) * ux
            abs_d = abs(signed)
            if abs_d > max_dev:
                max_dev = abs_d
            sum_signed += signed
        mean_signed = abs(sum_signed / float(len(interior))) if interior else 0.0
        in_turn = _turn_between(k - 1, k)
        out_turn = _turn_between(k, k + 1)
        if (
            max_dev <= 0.55
            and mean_signed <= 0.24
            and (chord_len >= 36.0 or in_turn >= 18.0 or out_turn >= 18.0)
        ):
            is_straight[k] = True

    # Step 2.5: Collapse tiny (<=9px) anti-aliased corner rounding between adjacent straight edges
    # to their exact line-intersection corner so sharp rectangular borders emit zero C micro-segments.
    adj_corners: list[list[float]] = [list(pts[idx]) for idx in indices]

    def _line_intersection(a1: Point, a2: Point, b1: Point, b2: Point) -> Point | None:
        d1x, d1y = a2[0] - a1[0], a2[1] - a1[1]
        d2x, d2y = b2[0] - b1[0], b2[1] - b1[1]
        det = d1x * d2y - d1y * d2x
        if abs(det) < 1e-6:
            return None
        rx, ry = b1[0] - a1[0], b1[1] - a1[1]
        t = (rx * d2y - ry * d2x) / det
        return (a1[0] + t * d1x, a1[1] + t * d1y)

    collapsed = True
    while collapsed and len(indices) >= 4:
        collapsed = False
        cm = len(indices)
        for k in range(cm):
            if is_straight[k]:
                continue
            # Find previous straight edge
            prev_k = (k - 1) % cm
            if not is_straight[prev_k]:
                continue
            # Walk forward across consecutive non-straight chords (at most 3 tiny chords)
            run_end = k
            steps = 0
            while not is_straight[run_end] and steps < 4:
                run_end = (run_end + 1) % cm
                steps += 1
            if not is_straight[run_end] or run_end == prev_k or steps >= 4:
                continue

            p_gap_start = (adj_corners[k][0], adj_corners[k][1])
            p_gap_end = (adj_corners[run_end][0], adj_corners[run_end][1])
            gap_pts = _slice_cyclic(pts, indices[k], indices[run_end])
            gap_len = _perimeter(gap_pts, closed=False)
            if gap_len > 9.0:
                continue

            a1 = (adj_corners[prev_k][0], adj_corners[prev_k][1])
            a2 = p_gap_start
            b1 = p_gap_end
            b2 = (adj_corners[(run_end + 1) % cm][0], adj_corners[(run_end + 1) % cm][1])
            l1 = math.hypot(a2[0] - a1[0], a2[1] - a1[1])
            l2 = math.hypot(b2[0] - b1[0], b2[1] - b1[1])
            if l1 < 1e-4 or l2 < 1e-4:
                continue
            cos_t = max(-1.0, min(1.0, ((a2[0] - a1[0]) * (b2[0] - b1[0]) + (a2[1] - a1[1]) * (b2[1] - b1[1])) / (l1 * l2)))
            turn_deg = math.degrees(math.acos(cos_t))
            if turn_deg < 18.0 or turn_deg > 155.0:
                continue

            inter = _line_intersection(a1, a2, b1, b2)
            if inter is None:
                continue
            if math.hypot(inter[0] - p_gap_start[0], inter[1] - p_gap_start[1]) > 6.0:
                continue
            if math.hypot(inter[0] - p_gap_end[0], inter[1] - p_gap_end[1]) > 6.0:
                continue

            # Replace run_end corner with exact intersection and drop the non-straight chord nodes (0..steps-1).
            adj_corners[run_end][0], adj_corners[run_end][1] = inter[0], inter[1]
            to_remove = sorted(((k + off) % cm for off in range(steps)), reverse=True)
            for r_idx in to_remove:
                indices.pop(r_idx)
                is_straight.pop(r_idx)
                adj_corners.pop(r_idx)
            collapsed = True
            break

    m = len(indices)

    # Step 3: Snap near-horizontal / near-vertical straight edges (< 0.5 deg tilt).
    tan_half_deg = math.tan(math.radians(0.5))
    for k in range(m):
        if not is_straight[k]:
            continue
        nk = (k + 1) % m
        p0 = adj_corners[k]
        p1 = adj_corners[nk]
        dx = p1[0] - p0[0]
        dy = p1[1] - p0[1]
        adx = abs(dx)
        ady = abs(dy)
        if adx > 1e-4 and ady <= adx * tan_half_deg:
            y_mid = 0.5 * (p0[1] + p1[1])
            p0[1] = y_mid
            p1[1] = y_mid
        elif ady > 1e-4 and adx <= ady * tan_half_deg:
            x_mid = 0.5 * (p0[0] + p1[0])
            p0[0] = x_mid
            p1[0] = x_mid

    snapped_pts: list[Point] = [(c[0], c[1]) for c in adj_corners]

    # Precompute sharp corners (>38 deg) for curve segments.
    sharp_corners = set(_find_sharp_corners(pts, angle_threshold_deg=38.0))
    if not any(is_straight) and not sharp_corners:
        sharp_corners = {0, n // 2}

    # Build ordered geometric segments in pixel coords before mm formatting & collinear post-merge.
    raw_ops: list[tuple[Literal["L", "C"], list[Point]]] = []
    if not any(is_straight):
        sorted_sc = sorted(sharp_corners)
        start_c = sorted_sc[0]
        pts_rot = pts[start_c:] + pts[:start_c]
        corners_rot = sorted((c - start_c) % n for c in sorted_sc)
        start_pt = pts_rot[0]
        for ci in range(len(corners_rot)):
            a = corners_rot[ci]
            b = corners_rot[(ci + 1) % len(corners_rot)]
            span = pts_rot[a : b + 1] if b > a else (pts_rot[a:] + pts_rot[: b + 1])
            raw_ops.extend(_fit_contour_segment(span, max_error_px=0.65, depth=0, max_depth=6))
    else:
        first_s = is_straight.index(True)
        if first_s > 0:
            indices = indices[first_s:] + indices[:first_s]
            is_straight = is_straight[first_s:] + is_straight[:first_s]
            snapped_pts = snapped_pts[first_s:] + snapped_pts[:first_s]

        start_pt = snapped_pts[0]
        k = 0
        while k < m:
            if is_straight[k]:
                end_pt = snapped_pts[(k + 1) % m]
                raw_ops.append(("L", [end_pt]))
                k += 1
            else:
                run_start_k = k
                while k < m and not is_straight[k]:
                    k += 1
                run_end_k = k % m
                idx_start = indices[run_start_k]
                idx_end = indices[run_end_k]
                curve_pts = _slice_cyclic(pts, idx_start, idx_end)
                if len(curve_pts) >= 2:
                    curve_pts[0] = snapped_pts[run_start_k]
                    curve_pts[-1] = snapped_pts[run_end_k]

                    # Split curve run internally at any sharp corners (>38 deg) strictly away from ends.
                    internal_splits: list[int] = []
                    for pos in range(4, len(curve_pts) - 4):
                        orig_idx = (idx_start + pos) % n
                        if orig_idx in sharp_corners:
                            internal_splits.append(pos)

                    split_bounds = [0, *internal_splits, len(curve_pts) - 1]
                    for s_i in range(len(split_bounds) - 1):
                        sub_span = curve_pts[split_bounds[s_i] : split_bounds[s_i + 1] + 1]
                        raw_ops.extend(_fit_contour_segment(sub_span, max_error_px=0.65, depth=0, max_depth=6))

    # Post-pass: merge consecutive collinear L commands (< 0.5 deg turn, <= 0.3px deviation).
    merged_ops: list[tuple[Literal["L", "C"], list[Point]]] = []
    cur = start_pt
    for kind, args in raw_ops:
        if (
            kind == "L"
            and merged_ops
            and merged_ops[-1][0] == "L"
        ):
            prev_end = merged_ops[-1][1][0]
            # Find start of the previous L segment
            if len(merged_ops) >= 2:
                prev_start = merged_ops[-2][1][-1]
            else:
                prev_start = start_pt
            nxt_end = args[0]
            v1x, v1y = prev_end[0] - prev_start[0], prev_end[1] - prev_start[1]
            v2x, v2y = nxt_end[0] - prev_end[0], nxt_end[1] - prev_end[1]
            l1 = math.hypot(v1x, v1y)
            l2 = math.hypot(v2x, v2y)
            if l1 > 1e-4 and l2 > 1e-4:
                cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
                if math.degrees(math.acos(cos_t)) < 0.5 and _perpendicular_distance(prev_end, prev_start, nxt_end) <= 0.3:
                    merged_ops[-1] = ("L", [nxt_end])
                    cur = nxt_end
                    continue
        merged_ops.append((kind, args))
        cur = args[-1]

    # Emit clean SVG commands with H / V / L for straight segments.
    sx_mm = start_pt[0] * scale_mm
    sy_mm = start_pt[1] * scale_mm
    cur_fx = _fmt(sx_mm)
    cur_fy = _fmt(sy_mm)
    cmds: list[str] = [f"M{cur_fx} {cur_fy}"]
    bezier_count = 0

    for kind, args in merged_ops:
        if kind == "L":
            px_mm = args[0][0] * scale_mm
            py_mm = args[0][1] * scale_mm
            nx = _fmt(px_mm)
            ny = _fmt(py_mm)
            if nx == cur_fx and ny == cur_fy:
                continue
            if ny == cur_fy:
                cmds.append(f"H{nx}")
            elif nx == cur_fx:
                cmds.append(f"V{ny}")
            else:
                cmds.append(f"L{nx} {ny}")
            cur_fx, cur_fy = nx, ny
        else:
            c1, c2, p = args
            nx = _fmt(p[0] * scale_mm)
            ny = _fmt(p[1] * scale_mm)
            cmds.append(
                f"C{_fmt(c1[0] * scale_mm)} {_fmt(c1[1] * scale_mm)} "
                f"{_fmt(c2[0] * scale_mm)} {_fmt(c2[1] * scale_mm)} "
                f"{nx} {ny}"
            )
            cur_fx, cur_fy = nx, ny
            bezier_count += 1

    cmds.append("Z")
    return "".join(cmds), bezier_count


def _vectorize_contour_logo_mode(
    preprocessed: PreprocessResult,
    scale_mm: float,
) -> tuple[list[CncPath], list[CncPath], int, int]:
    """Sub-pixel find_contours -> DP straight merge + H/V snap -> compound evenodd outer+hole paths."""
    # Pad by 1px with 0 so glyphs touching image borders still emit closed contours.
    padded = np.pad(preprocessed.ink_field.astype(np.float32), pad_width=1, mode="constant", constant_values=0.0)
    raw_contours = find_contours(padded, level=preprocessed.iso_level)

    min_perim = max(18.0, 8.0 * preprocessed.upscale_factor)
    min_area = max(24.0, 6.0 * preprocessed.upscale_factor * preprocessed.upscale_factor)

    valid_loops: list[tuple[list[Point], float]] = []
    for rc in raw_contours:
        # Remove 1px pad offset and add +0.5 so pixel-center coordinates align identically to [0, W]x[0, H] raster.
        pts = _dedupe_contour([(float(c[1]) - 0.5, float(c[0]) - 0.5) for c in rc])
        if len(pts) < 6 or _perimeter(pts, closed=True) < min_perim:
            continue
        area = _polygon_area(pts)
        if area < min_area:
            continue
        valid_loops.append((pts, area))

    num_loops = len(valid_loops)
    depths = [0] * num_loops
    enclosing_lists: list[list[int]] = [[] for _ in range(num_loops)]
    fitted_d: list[str] = [""] * num_loops
    bezier_count = 0

    for i, (pts, area) in enumerate(valid_loops):
        probe = pts[0]
        enc: list[int] = []
        for j, (other_pts, other_area) in enumerate(valid_loops):
            if i == j or other_area <= area:
                continue
            if _point_in_polygon(probe, other_pts):
                enc.append(j)
        enclosing_lists[i] = enc
        depths[i] = len(enc)

        d_str, b_cnt = _fit_closed_contour_hybrid(pts, scale_mm)
        fitted_d[i] = d_str
        bezier_count += b_cnt

    # Group each outer contour (depth % 2 == 0) with its immediate child holes (depth == parent_depth + 1).
    children_by_outer: dict[int, list[str]] = {
        i: [] for i in range(num_loops) if depths[i] % 2 == 0 and fitted_d[i]
    }
    embedded_hole_count = 0

    for i in range(num_loops):
        if depths[i] % 2 != 1 or not fitted_d[i]:
            continue
        parent_depth = depths[i] - 1
        candidates = [j for j in enclosing_lists[i] if depths[j] == parent_depth and j in children_by_outer]
        if not candidates:
            # Fallback to smallest even-depth container if hierarchy depth had slight rounding quirk
            candidates = [j for j in enclosing_lists[i] if j in children_by_outer]
        if candidates:
            owner = min(candidates, key=lambda j: valid_loops[j][1])
            children_by_outer[owner].append(fitted_d[i])
            embedded_hole_count += 1

    outer_paths: list[CncPath] = []
    for i in range(num_loops):
        if i not in children_by_outer:
            continue
        subpaths = [fitted_d[i], *children_by_outer[i]]
        outer_paths.append(
            CncPath(
                d=" ".join(subpaths),
                layer="outer_profile",
                fill="#000000",
                fill_rule="evenodd",
                stroke="none",
            )
        )

    return outer_paths, [], bezier_count, embedded_hole_count


def vectorize_cnc(
    source: ImageSource,
    target_width_mm: float = 100.0,
    mode: EngineMode = "auto",
) -> CncVectorResult:
    """Run the 3-stage deterministic CNC / Contour vectorization pipeline."""
    if target_width_mm <= 0:
        raise ValueError("target_width_mm must be > 0.")

    # Stage 1: 3x-4x INTER_CUBIC upscale (<2400px), bilateralFilter, Otsu threshold
    preprocessed = preprocess_for_cnc(source)
    edt = distance_transform_edt(preprocessed.binary_mask > 0)

    resolved_mode: ResolvedMode = (
        detect_engine_mode(preprocessed.binary_mask, edt) if mode == "auto" else mode
    )

    scale_mm = float(target_width_mm) / float(preprocessed.width)
    height_mm = float(preprocessed.height) * scale_mm

    outer_circles: list[CncCircle] = []
    outer_paths: list[CncPath] = []
    hole_circles: list[CncCircle] = []
    hole_paths: list[CncPath] = []
    feature_paths: list[CncPath] = []
    arc_count = 0
    bezier_count = 0

    embedded_hole_count = 0

    if resolved_mode == "contour_logo":
        outer_paths, hole_paths, bezier_count, embedded_hole_count = _vectorize_contour_logo_mode(
            preprocessed, scale_mm
        )
    else:
        # Stage 2 (CAD Centerline): Distance-transform ridge extraction + primitive snapping
        skel = _extract_edt_ridge_skeleton(preprocessed.binary_mask, edt)
        chains = _extract_skeleton_chains(skel)

        closed_loops: list[tuple[list[Point], float]] = []
        open_chains: list[list[Point]] = []
        min_len_px = max(6.0, 4.0 * preprocessed.upscale_factor)
        for pts, is_closed in chains:
            if _perimeter(pts, closed=is_closed) < min_len_px:
                continue
            if is_closed:
                closed_loops.append((pts, _polygon_area(pts)))
            else:
                open_chains.append(pts)

        outer_idx = -1
        if closed_loops:
            outer_idx = max(range(len(closed_loops)), key=lambda idx: closed_loops[idx][1])

        eps_closed = max(1.4, 0.9 * preprocessed.upscale_factor)
        eps_open = max(1.2, 0.8 * preprocessed.upscale_factor)

        for idx, (pts, _area) in enumerate(closed_loops):
            smooth_poly = _approx_poly_dp(pts, closed=True, epsilon=max(0.75, 0.45 * preprocessed.upscale_factor))
            smooth_area = _polygon_area(smooth_poly)
            smooth_perim = _perimeter(smooth_poly, closed=True)
            circularity = (4.0 * math.pi * smooth_area) / (smooth_perim * smooth_perim) if smooth_perim > 0 else 0.0
            target_layer: LayerName = "outer_profile" if idx == outer_idx else "holes"

            if circularity > 0.90:
                fit = _fit_circle_kasa(pts)
                if fit is not None and fit[3] <= max(2.2, fit[2] * 0.05):
                    cx, cy, r, _ = fit
                    circle = CncCircle(
                        cx=cx * scale_mm,
                        cy=cy * scale_mm,
                        r=r * scale_mm,
                        layer=target_layer,
                    )
                    if target_layer == "outer_profile":
                        outer_circles.append(circle)
                    else:
                        hole_circles.append(circle)
                    continue

            d_str, arcs = _build_path_with_arcs(
                pts,
                closed=True,
                scale_mm=scale_mm,
                epsilon_px=eps_closed,
                upscale_factor=preprocessed.upscale_factor,
            )
            arc_count += arcs
            if d_str:
                path_obj = CncPath(d=d_str, layer=target_layer)
                if target_layer == "outer_profile":
                    outer_paths.append(path_obj)
                else:
                    hole_paths.append(path_obj)

        for pts in open_chains:
            d_str, arcs = _build_path_with_arcs(
                pts,
                closed=False,
                scale_mm=scale_mm,
                epsilon_px=eps_open,
                upscale_factor=preprocessed.upscale_factor,
            )
            arc_count += arcs
            if d_str:
                feature_paths.append(CncPath(d=d_str, layer="features"))

    # Stage 3: CAD-Ready SVG Output via xml.etree.ElementTree
    w_str = _fmt(target_width_mm)
    h_str = _fmt(height_mm)
    root = ET.Element(
        f"{{{SVG_NS}}}svg",
        {
            "viewBox": f"0 0 {w_str} {h_str}",
            "width": f"{w_str}mm",
            "height": f"{h_str}mm",
        },
    )

    is_contour_filled = len(outer_paths) > 0 and all(
        p.fill is not None and p.fill != "none" for p in outer_paths
    )

    def append_layer(
        layer_id: LayerName,
        circles: list[CncCircle],
        paths: list[CncPath],
        filled_contour: bool = False,
    ) -> int:
        if filled_contour:
            group_attrs = {
                "id": layer_id,
                "fill-rule": "evenodd",
                "fill": "#000000",
                "stroke": "none",
            }
        else:
            group_attrs = {
                "id": layer_id,
                "fill": "none",
                "stroke": "#000000",
                "stroke-width": "0.1",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
            }
        group = ET.SubElement(root, f"{{{SVG_NS}}}g", group_attrs)
        for c in circles:
            ET.SubElement(
                group,
                f"{{{SVG_NS}}}circle",
                {
                    "cx": _fmt(c.cx),
                    "cy": _fmt(c.cy),
                    "r": _fmt(c.r),
                },
            )
        for p in paths:
            if p.fill is not None and p.fill != "none":
                p_attrs: dict[str, str] = {}
                if p.fill_rule:
                    p_attrs["fill-rule"] = p.fill_rule
                p_attrs["fill"] = p.fill
                p_attrs["stroke"] = p.stroke or "none"
                p_attrs["d"] = p.d
                ET.SubElement(group, f"{{{SVG_NS}}}path", p_attrs)
            else:
                ET.SubElement(group, f"{{{SVG_NS}}}path", {"d": p.d})
        return len(circles) + len(paths)

    outer_count = append_layer("outer_profile", outer_circles, outer_paths, filled_contour=is_contour_filled)
    hole_svg_count = append_layer("holes", hole_circles, hole_paths)
    hole_count = embedded_hole_count if resolved_mode == "contour_logo" else hole_svg_count
    feature_count = append_layer("features", [], feature_paths)

    ET.indent(root, space="  ")
    svg_xml = f'<?xml version="1.0" encoding="UTF-8"?>\n{ET.tostring(root, encoding="unicode")}\n'

    return CncVectorResult(
        svg=svg_xml,
        width_mm=float(w_str),
        height_mm=float(h_str),
        pixel_width=preprocessed.width,
        pixel_height=preprocessed.height,
        original_width=preprocessed.original_width,
        original_height=preprocessed.original_height,
        upscale_factor=preprocessed.upscale_factor,
        requested_mode=mode,
        resolved_mode=resolved_mode,
        outer_count=outer_count,
        hole_count=hole_count,
        feature_count=feature_count,
        circle_count=len(outer_circles) + len(hole_circles),
        arc_count=arc_count,
        bezier_count=bezier_count,
        preprocessed=preprocessed,
    )
