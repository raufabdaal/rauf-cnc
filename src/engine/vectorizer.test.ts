import assert from 'node:assert/strict';
import test from 'node:test';
import { preprocessForCnc } from './preprocessor.ts';
import { SAMPLE_FIXTURES } from './samples.ts';
import { RasterBuffer } from './types.ts';
import {
  enforceSlotArcTangency,
  findSharpCorners,
  fitClosedContourHybrid,
  fitContourSegment,
  isSmoothCircularArc,
  snapOrthogonal45,
  vectorizeCncRaster,
} from './vectorizer.ts';

function makeThickSquareBuffer(size = 140): RasterBuffer {
  const data = new Uint8ClampedArray(size * size * 4);
  data.fill(255);
  for (let y = 20; y <= 120; y++) {
    for (let x = 20; x <= 120; x++) {
      const onBorder = x <= 26 || x >= 114 || y <= 26 || y >= 114;
      if (onBorder) {
        const idx = (y * size + x) * 4;
        data[idx] = 15;
        data[idx + 1] = 20;
        data[idx + 2] = 30;
      }
    }
  }
  return { width: size, height: size, data };
}

test('Bug 1: EDT ridge extraction & tangent slot enforcement prevent double-walls and bulging slot caps', () => {
  const buf = makeThickSquareBuffer(140);
  const pre = preprocessForCnc(buf);
  assert.ok(pre.upscaleFactor >= 3, `Expected >=3x cubic upscale, got ${pre.upscaleFactor}`);

  const res = vectorizeCncRaster(buf, 100, 'cad_centerline');
  assert.equal(res.resolvedMode, 'cad_centerline');
  assert.equal(res.outerCount, 1);
  assert.equal(res.holeCount, 0);
  assert.match(res.svg, /width="100mm" height="100mm"/);

  // Verify tangent enforcement on parallel obround slot walls (gap=60 -> exact r=30)
  const tan = enforceSlotArcTangency(
    [{ x: 100, y: 40 }, { x: 200, y: 40 }],
    [{ x: 200, y: 100 }, { x: 100, y: 100 }],
    { x: 200, y: 40 },
    { x: 200, y: 100 },
    36.4,
  );
  assert.ok(Math.abs(tan.rTan - 30) < 1e-4, `Expected exact tangent radius 30, got ${tan.rTan}`);
});

test('Bug 2: Dense Geometric Lattice remains crisp straight L segments with zero fabricated A arcs', () => {
  const lattice = SAMPLE_FIXTURES.find((f) => f.id === 'geometric-lattice');
  assert.ok(lattice);
  const res = vectorizeCncRaster(lattice.buildBuffer(), 120, 'auto');

  assert.equal(res.resolvedMode, 'cad_centerline');
  assert.equal(res.arcCount, 0, `Expected 0 fabricated A arcs on polygonal lattice, got ${res.arcCount}`);
  assert.doesNotMatch(res.svg, /A[0-9.]+ [0-9.]+ /);

  // Verify 24px minimum arc length gate directly
  const shortArc = Array.from({ length: 14 }, (_, i) => ({
    x: 50 + 14 * Math.cos(i * 0.1),
    y: 50 + 14 * Math.sin(i * 0.1),
  }));
  assert.equal(isSmoothCircularArc(shortArc, 50, 50, 14, 40, true), false);
});

test('Bug 3: 3DCenter Typography Logo auto-detects Contour / Logo mode with sharp >38° corners and C/L paths', () => {
  const logo = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo');
  assert.ok(logo);
  const res = vectorizeCncRaster(logo.buildBuffer(), 100, 'auto');

  assert.equal(res.resolvedMode, 'contour_logo', 'Stroke-width variance should auto-trigger contour_logo');
  assert.ok(res.outerCount >= 4, `Expected >=4 outer glyph contours (3, D, e, R), got ${res.outerCount}`);
  assert.ok(res.holeCount >= 1, `Expected inner counter holes (D, e, R), got ${res.holeCount}`);
  assert.ok(res.bezierCount >= 4, `Expected smooth cubic Bezier C segments, got ${res.bezierCount}`);
  assert.match(res.svg, /C[0-9.-]+ [0-9.-]+ [0-9.-]+ [0-9.-]+ [0-9.-]+ [0-9.-]+/);

  // Verify sharp corner splitting & L vs C fitting helpers
  const pts = [
    ...Array.from({ length: 16 }, (_, i) => ({ x: 10, y: 20 + i * 5 })),
    ...Array.from({ length: 10 }, (_, i) => ({ x: 14 + i * 5, y: 95 })),
    ...Array.from({ length: 12 }, (_, i) => ({ x: 60, y: 90 - i * 5 })),
  ];
  assert.ok(findSharpCorners(pts, 38).length >= 1);
  const lineRes = fitContourSegment(Array.from({ length: 12 }, (_, i) => ({ x: 0, y: i * 5 })));
  assert.equal(lineRes[0].kind, 'L');
});

test('Flanged Bearing Plate & Slotted Chassis Plate produce clean CNC primitives', () => {
  const bearing = SAMPLE_FIXTURES.find((f) => f.id === 'flanged-bearing')!;
  const resB = vectorizeCncRaster(bearing.buildBuffer(), 120, 'auto');
  assert.equal(resB.resolvedMode, 'cad_centerline');
  assert.ok(resB.circleCount >= 5, `Expected >= 5 circles on bearing plate, got ${resB.circleCount}`);
  assert.ok(resB.arcCount >= 1, `Expected keyed bore A arc, got ${resB.arcCount}`);

  const chassis = SAMPLE_FIXTURES.find((f) => f.id === 'slotted-chassis-plate')!;
  const resC = vectorizeCncRaster(chassis.buildBuffer(), 150, 'auto');
  assert.equal(resC.resolvedMode, 'cad_centerline');
  assert.ok(resC.circleCount >= 4, `Expected >= 4 mounting circles, got ${resC.circleCount}`);
  assert.ok(resC.arcCount >= 4, `Expected 4 obround slot semicircle arcs, got ${resC.arcCount}`);
});

test('Orthogonal 45-degree snapping corrects near-axis segments', () => {
  const snapped = snapOrthogonal45(
    [
      { x: 0, y: 0 },
      { x: 100, y: 3 },
      { x: 150, y: 50 },
      { x: 152, y: 120 },
    ],
    false,
    5,
  );
  assert.ok(Math.abs(snapped[1].y) < 1e-6);
  assert.ok(Math.abs(snapped[3].x - snapped[2].x) < 1e-6);
});

test('Multi-line typography logo (medium strokes + generous whitespace) auto-detects contour_logo without hole fragments', () => {
  // Simulate a 900x520 logo card with medium-stroke wordmark + small tagline glyphs + phone digits
  const w = 900;
  const h = 520;
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  const paintRect = (x0: number, y0: number, rw: number, rh: number, r = 20, g = 24, b = 36) => {
    for (let y = y0; y < y0 + rh; y++) {
      for (let x = x0; x < x0 + rw; x++) {
        if (x < 0 || x >= w || y < 0 || y >= h) continue;
        const p = (y * w + x) * 4;
        data[p] = r;
        data[p + 1] = g;
        data[p + 2] = b;
      }
    }
  };
  // Draw 8 wordmark bars ("3DCenter", medium 10px strokes) + 14 smaller subtext bars ("3D PRINTING" / "0701098494")
  for (let i = 0; i < 8; i++) {
    const x = 140 + i * 76;
    paintRect(x, 150, 12, 72, 0, 145, 220);
    paintRect(x, 150, 44, 12, 0, 145, 220);
    paintRect(x, 210, 44, 12, 0, 145, 220);
  }
  for (let i = 0; i < 14; i++) {
    const x = 150 + i * 42;
    paintRect(x, 290, 5, 28);
    paintRect(x, 290, 20, 5);
    paintRect(x, 313, 20, 5);
  }

  const res = vectorizeCncRaster({ width: w, height: h, data }, 100, 'auto');
  assert.equal(
    res.resolvedMode,
    'contour_logo',
    `Expected contour_logo for multi-glyph colored wordmark + small text, got ${res.resolvedMode}`,
  );
  assert.equal(res.holeCount, 0, `Expected 0 noisy hole fragments, got ${res.holeCount}`);
  assert.ok(res.outerCount >= 18, `Expected clean outer glyph contours, got ${res.outerCount}`);
});

test('Contour segment cubic Bezier fitting tracks curved arc tightly (<0.65px)', () => {
  const seg = Array.from({ length: 41 }, (_, i) => {
    const a = (i / 40) * (Math.PI * 0.75);
    return { x: 100 + 60 * Math.cos(a), y: 100 + 60 * Math.sin(a) };
  });
  const cmds = fitContourSegment(seg, 0.65, 0, 6);
  assert.ok(cmds.length >= 1 && cmds.every((c) => c.kind === 'C'));
});

test('Contour / Logo groups outer + inner holes into compound fill-rule="evenodd" paths with empty #holes', () => {
  const logo = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo')!;
  const res = vectorizeCncRaster(logo.buildBuffer(), 100, 'contour_logo');

  assert.match(res.svg, /<g id="outer_profile" fill-rule="evenodd" fill="#000000" stroke="none">/);
  assert.match(res.svg, /<g id="holes"[^>]*\/>/);
  assert.match(res.svg, /<path fill-rule="evenodd" fill="#000000" stroke="none" d="M[^"]+Z M[^"]+Z"/);
  assert.equal(res.outerCount, 4);
  assert.equal(res.holeCount, 3);
});

test('Contour / Logo merges collinear straight edges, snaps <0.5° tilt, and emits single H/V commands', () => {
  // 1) Crisp 500x300 hollow rectangular frame -> 1 compound evenodd path, 0 Beziers, crisp H/V edges
  const w = 500;
  const h = 300;
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  for (let y = 30; y <= 270; y++) {
    for (let x = 40; x <= 460; x++) {
      const onFrame = x < 54 || x > 446 || y < 44 || y > 256;
      if (onFrame) {
        const p = (y * w + x) * 4;
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
      }
    }
  }
  const res = vectorizeCncRaster({ width: w, height: h, data }, 100, 'contour_logo');
  assert.equal(res.outerCount, 1, 'Outer + inner rectangle border must merge into 1 compound evenodd path');
  assert.equal(res.holeCount, 1);
  assert.equal(res.bezierCount, 0, 'Straight rectangle frame must emit 0 cubic Bezier C micro-segments');
  assert.match(res.svg, /<g id="holes"[^>]*\/>/);
  assert.match(res.svg, /[HV][0-9.]+/);

  // 2) Slightly tilted (0.3 deg) dense polygon loop -> snaps to exact H/V and emits 4 straight commands
  const tiltRad = (0.3 * Math.PI) / 180;
  const rectPts = [
    ...Array.from({ length: 40 }, (_, i) => {
      const t = i / 40;
      return { x: 100 + t * 800, y: 100 + t * 800 * Math.tan(tiltRad) };
    }),
    ...Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      return { x: 900 - t * 400 * Math.tan(tiltRad), y: 104 + t * 400 };
    }),
    ...Array.from({ length: 40 }, (_, i) => {
      const t = i / 40;
      return { x: 898 - t * 800, y: 504 - t * 800 * Math.tan(tiltRad) };
    }),
    ...Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      return { x: 98 + t * 400 * Math.tan(tiltRad), y: 500 - t * 400 };
    }),
  ];
  const hybrid = fitClosedContourHybrid(rectPts, 0.1);
  assert.equal(hybrid.bezierCount, 0);
  const cmdCount = (hybrid.d.match(/[HVL]/g) ?? []).length;
  assert.ok(cmdCount <= 4 && cmdCount >= 3, `Expected <=4 H/V/L edges for tilted rectangle, got ${cmdCount} (${hybrid.d})`);
});


