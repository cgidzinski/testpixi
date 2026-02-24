import { useState, useCallback, useMemo, useRef } from "react";
import { Application, Graphics, Text, Container, useApp, useTick } from "@pixi/react";
// ─────────────────────────────────────────────
//  VIEWPORT IMPORT — swap this line to match your actual package:
//
//  Option A (pixi-viewport with extend already set up elsewhere):
//    import { Viewport } from "pixi-viewport";
//
//  Option B (a pre-wrapped component in your codebase):
//    import { Viewport } from "@your-org/pixi-components";
//
//  Either way the usage below is identical.
// ─────────────────────────────────────────────
import { Viewport } from "pixi-viewport";

// No extend() needed — Viewport is used as a plain React component

// ─────────────────────────────────────────────
//  TRACK CONFIG
//  Edit this to define your conveyor layout.
//  Segments are walked in order to form a closed loop.
// ─────────────────────────────────────────────
const TRACK_CONFIG = {
  trackWidth: 50,       // mm  (total width of rail, ±25 from centerline)
  straightLength: 1000, // mm
  curveRadius: 300,     // mm  (centerline radius)

  scale: 0.18,          // px per mm  (tune to fit your viewport)

  // Segment list — the walker builds a loop from these in order.
  // 'left' curve turns CCW, 'right' turns CW.
  segments: [
    { id: 1,  type: "straight" },
    { id: 2,  type: "straight" },
    { id: 3,  type: "straight" },
    { id: 4,  type: "curve",   direction: "left"  },
    { id: 5,  type: "straight" },
    { id: 6,  type: "straight" },
    { id: 7,  type: "straight" },
    { id: 8,  type: "curve",   direction: "right" },
  ],

  // Shuttles: { segmentId, mm } — position along the track
  shuttles: [
    { id: "A", segmentId: 1, mm: 200 },
    { id: "B", segmentId: 5, mm: 600 },
  ],
};

// ─────────────────────────────────────────────
//  VISUAL CONSTANTS
// ─────────────────────────────────────────────
const COLORS = {
  bg:           0xf0f0f0,
  trackFill:    0xaaaaaa,  // solid grey track body
  trackOutline: 0x000000,  // black outer edge + segment dividers
  shuttle:      0xe63946,
  shuttleBody:  0xc1121f,
  label:        0xffffff,
};

const OUTLINE_W  = 2;   // px — outer path stroke width
const DIVIDER_W  = 2;   // px — segment join stroke width
const SHUTTLE_W  = 22;
const SHUTTLE_H  = 14;
const ARC_STEPS  = 120; // point resolution for curves

// ─────────────────────────────────────────────
//  GEOMETRY: segment walker
//  Produces a spine[] of {x, y, angle, segmentId, mmAlong}
//  and a segments[] of draw descriptors.
// ─────────────────────────────────────────────
function buildSpine(config) {
  const { scale, trackWidth, curveRadius, straightLength, segments } = config;
  const hw = trackWidth / 2;   // half track width in mm
  const outerR = curveRadius + hw;
  const innerR = curveRadius - hw;

  const spine = [];    // all interpolation points
  const drawSegs = []; // per-segment draw data

  // cursor in mm-space; we scale to px when drawing
  let cx = 0, cy = 0, angle = 0; // angle in radians, 0 = rightward

  for (const seg of segments) {
    if (seg.type === "straight") {
      const len = straightLength;
      const steps = Math.ceil(len / 10);
      const pts = [];

      for (let i = 0; i <= steps; i++) {
        const t   = i / steps;
        const mm  = t * len;
        const x   = cx + Math.cos(angle) * mm;
        const y   = cy + Math.sin(angle) * mm;
        pts.push({ x: x * scale, y: y * scale, angle, segmentId: seg.id, mm });
      }
      spine.push(...pts);

      drawSegs.push({
        type: "straight",
        id: seg.id,
        entryX: cx * scale, entryY: cy * scale,
        exitX:  (cx + Math.cos(angle) * len) * scale,
        exitY:  (cy + Math.sin(angle) * len) * scale,
        angle,
        length: len * scale,
        hw: hw * scale,   // track half-width in px
      });

      // advance cursor
      cx += Math.cos(angle) * len;
      cy += Math.sin(angle) * len;

    } else if (seg.type === "curve") {
      // direction: 'left' = CCW (turn angle decreases), 'right' = CW
      const dir     = seg.direction === "left" ? -1 : 1;
      const sweep   = Math.PI; // 180°
      const arcLen  = sweep * curveRadius;

      // arc center is perpendicular to travel direction
      const perpX = -Math.sin(angle) * dir;
      const perpY =  Math.cos(angle) * dir;
      const acx = cx + perpX * curveRadius;
      const acy = cy + perpY * curveRadius;

      // angle from arc center to entry point
      const startAngle = Math.atan2(cy - acy, cx - acx);
      const endAngle   = startAngle + sweep * -dir;

      const pts = [];
      for (let i = 0; i <= ARC_STEPS; i++) {
        const t   = i / ARC_STEPS;
        const a   = startAngle + (endAngle - startAngle) * t;
        const px  = acx + Math.cos(a) * curveRadius;
        const py  = acy + Math.sin(a) * curveRadius;
        // tangent angle at this point (perpendicular to radius, in travel direction)
        const tangent = a + Math.PI / 2 * -dir;
        pts.push({
          x: px * scale, y: py * scale,
          angle: tangent,
          segmentId: seg.id,
          mm: t * arcLen,
        });
      }
      spine.push(...pts);

      drawSegs.push({
        type: "curve",
        id: seg.id,
        arcCx: acx * scale, arcCy: acy * scale,
        startAngle, endAngle,
        dir,
        outerR: outerR * scale,
        innerR: innerR * scale,
      });

      // advance cursor to exit of arc
      const exitX = acx + Math.cos(endAngle) * curveRadius;
      const exitY = acy + Math.sin(endAngle) * curveRadius;
      cx = exitX;
      cy = exitY;
      angle = angle + Math.PI * dir * -1; // 180° turn
    }
  }

  return { spine, drawSegs };
}

// ─────────────────────────────────────────────
//  ANIMATION: resolve shuttle position from spine
// ─────────────────────────────────────────────
function resolvePosition(spine, segmentId, mm) {
  const pts = spine.filter(p => p.segmentId === segmentId);
  if (!pts.length) return null;

  // clamp
  const clamped = Math.max(0, Math.min(mm, pts[pts.length - 1].mm));

  for (let i = 0; i < pts.length - 1; i++) {
    if (pts[i].mm <= clamped && pts[i + 1].mm >= clamped) {
      const t = (clamped - pts[i].mm) / (pts[i + 1].mm - pts[i].mm);
      return {
        x:     pts[i].x + (pts[i + 1].x - pts[i].x) * t,
        y:     pts[i].y + (pts[i + 1].y - pts[i].y) * t,
        angle: pts[i].angle + (pts[i + 1].angle - pts[i].angle) * t,
      };
    }
  }
  return pts[pts.length - 1];
}

// ─────────────────────────────────────────────
//  DRAWING: PixiJS Graphics
//  Strategy:
//   1. Fill pass  — draw every segment as a solid grey shape (no stroke)
//   2. Outline pass — stroke the full outer perimeter as one continuous path
//   3. Divider pass — stroke a perpendicular line at each segment join
// ─────────────────────────────────────────────
function drawTrack(g, drawSegs) {

  // ── 1. FILL PASS ──────────────────────────
  for (const seg of drawSegs) {
    if (seg.type === "straight") {
      const cos = Math.cos(seg.angle);
      const sin = Math.sin(seg.angle);
      const px  = -sin;
      const py  =  cos;
      const tw  = seg.hw;

      g.moveTo(seg.entryX + px * tw, seg.entryY + py * tw);
      g.lineTo(seg.exitX  + px * tw, seg.exitY  + py * tw);
      g.lineTo(seg.exitX  - px * tw, seg.exitY  - py * tw);
      g.lineTo(seg.entryX - px * tw, seg.entryY - py * tw);
      g.closePath();
      g.fill({ color: COLORS.trackFill });

    } else if (seg.type === "curve") {
      const { arcCx, arcCy, startAngle, endAngle, outerR, innerR, dir } = seg;
      g.arc(arcCx, arcCy, outerR, startAngle, endAngle, dir > 0);
      g.arc(arcCx, arcCy, innerR, endAngle, startAngle, dir < 0);
      g.closePath();
      g.fill({ color: COLORS.trackFill });
    }
  }

  // ── 2. OUTER OUTLINE PASS ─────────────────
  for (const seg of drawSegs) {
    if (seg.type === "straight") {
      const cos = Math.cos(seg.angle);
      const sin = Math.sin(seg.angle);
      const px  = -sin;
      const py  =  cos;
      const tw  = seg.hw;

      g.moveTo(seg.entryX + px * tw, seg.entryY + py * tw);
      g.lineTo(seg.exitX  + px * tw, seg.exitY  + py * tw);
      g.stroke({ width: OUTLINE_W, color: COLORS.trackOutline });

      g.moveTo(seg.entryX - px * tw, seg.entryY - py * tw);
      g.lineTo(seg.exitX  - px * tw, seg.exitY  - py * tw);
      g.stroke({ width: OUTLINE_W, color: COLORS.trackOutline });

    } else if (seg.type === "curve") {
      const { arcCx, arcCy, startAngle, endAngle, outerR, innerR, dir } = seg;

      g.arc(arcCx, arcCy, outerR, startAngle, endAngle, dir > 0);
      g.stroke({ width: OUTLINE_W, color: COLORS.trackOutline });

      g.arc(arcCx, arcCy, innerR, startAngle, endAngle, dir > 0);
      g.stroke({ width: OUTLINE_W, color: COLORS.trackOutline });
    }
  }

  // ── 3. SEGMENT DIVIDER PASS ───────────────
  for (const seg of drawSegs) {
    let x, y, angle, tw;

    if (seg.type === "straight") {
      x     = seg.entryX;
      y     = seg.entryY;
      angle = seg.angle;
      tw    = seg.hw;
    } else {
      const { arcCx, arcCy, startAngle, outerR, innerR, dir } = seg;
      const midR = (outerR + innerR) / 2;
      x     = arcCx + Math.cos(startAngle) * midR;
      y     = arcCy + Math.sin(startAngle) * midR;
      angle = startAngle + Math.PI / 2 * -dir;
      tw    = (outerR - innerR) / 2;
    }

    const px = -Math.sin(angle);
    const py =  Math.cos(angle);
    g.moveTo(x + px * tw, y + py * tw);
    g.lineTo(x - px * tw, y - py * tw);
    g.stroke({ width: DIVIDER_W, color: COLORS.trackOutline });
  }
}

function drawShuttleAt(g, x, y, angle, label) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw  = SHUTTLE_W / 2;
  const hh  = SHUTTLE_H / 2;
  const corners = [
    [-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh],
  ].map(([lx, ly]) => ({
    x: x + lx * cos - ly * sin,
    y: y + lx * sin + ly * cos,
  }));

  g.moveTo(corners[0].x, corners[0].y);
  g.lineTo(corners[1].x, corners[1].y);
  g.lineTo(corners[2].x, corners[2].y);
  g.lineTo(corners[3].x, corners[3].y);
  g.closePath();
  g.fill({ color: COLORS.shuttleBody });
  g.stroke({ width: 1.5, color: 0x000000 });

  // direction nub
  const nubX = x + Math.cos(angle) * (hw + 3);
  const nubY = y + Math.sin(angle) * (hw + 3);
  g.circle(nubX, nubY, 3);
  g.fill({ color: 0x000000 });
}

// ─────────────────────────────────────────────
//  TRACK GRAPHICS COMPONENT
//  Uses useCallback so @pixi/react only redraws when drawSegs changes
// ─────────────────────────────────────────────
function TrackGraphics({ drawSegs }) {
  const draw = useCallback(
    (g) => {
      g.clear();
      drawTrack(g, drawSegs);
    },
    [drawSegs]
  );
  return <Graphics draw={draw} />;
}

// ─────────────────────────────────────────────
//  SHUTTLE GRAPHICS COMPONENT
//  Reads spine + shuttle state, animates via useTick
// ─────────────────────────────────────────────
function ShuttleLayer({ spine, config }) {
  const segIds = useMemo(() => config.segments.map((s) => s.id), [config]);

  const segLengths = useMemo(() => {
    const map = {};
    for (const seg of config.segments) {
      const pts = spine.filter((p) => p.segmentId === seg.id);
      if (pts.length) map[seg.id] = pts[pts.length - 1].mm;
    }
    return map;
  }, [spine, config]);

  const [shuttles, setShuttles] = useState(() =>
    config.shuttles.map((s) => ({ ...s }))
  );

  // useTick: advance shuttle positions each frame
  useTick((ticker) => {
    const speed = 80; // mm per second
    const dt = ticker.deltaMS / 1000;
    setShuttles((prev) =>
      prev.map((s) => {
        let { segmentId, mm } = s;
        mm += speed * dt;
        const maxMm = segLengths[segmentId] ?? 1000;
        if (mm > maxMm) {
          mm -= maxMm;
          const idx = segIds.indexOf(segmentId);
          segmentId = segIds[(idx + 1) % segIds.length];
        }
        return { ...s, segmentId, mm };
      })
    );
  });

  // Resolve positions
  const resolved = shuttles.map((s) => ({
    ...s,
    pos: resolvePosition(spine, s.segmentId, s.mm),
  }));

  const draw = useCallback(
    (g) => {
      g.clear();
      for (const s of resolved) {
        if (s.pos) drawShuttleAt(g, s.pos.x, s.pos.y, s.pos.angle, s.id);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shuttles]
  );

  return (
    <>
      <Graphics draw={draw} />
      {resolved.map((s) =>
        s.pos ? (
          <Text
            key={s.id}
            text={s.id}
            x={s.pos.x}
            y={s.pos.y}
            anchor={0.5}
            style={{
              fontSize:   10,
              fill:       0xffffff,
              fontFamily: "monospace",
              fontWeight: "bold",
            }}
          />
        ) : null
      )}
    </>
  );
}

// ─────────────────────────────────────────────
//  INNER SCENE — must live inside <Application> for useApp() to work
// ─────────────────────────────────────────────
function ConveyorScene({ config, trackW, trackH, offsetX, offsetY, screenW, screenH, spine, drawSegs }) {
  const app = useApp();

  const handleViewportRef = useCallback((vp) => {
    if (!vp) return;
    vp.drag()
      .pinch()
      .wheel()
      .decelerate()
      .clampZoom({
        minScale: Math.min(screenW / trackW, screenH / trackH) * 0.5,
        maxScale: 8,
      });
    vp.fit(true, trackW, trackH);
    vp.moveCenter(trackW / 2, trackH / 2);
  }, [trackW, trackH, screenW, screenH]);

  return (
    <Viewport
      ref={handleViewportRef}
      screenWidth={screenW}
      screenHeight={screenH}
      worldWidth={trackW}
      worldHeight={trackH}
      events={app.renderer.events}
    >
      <Container x={offsetX} y={offsetY}>
        <TrackGraphics drawSegs={drawSegs} />
        <ShuttleLayer spine={spine} config={config} />
      </Container>
    </Viewport>
  );
}

// ─────────────────────────────────────────────
//  ROOT COMPONENT
// ─────────────────────────────────────────────
export default function ConveyorSystem({ config = TRACK_CONFIG }) {
  const { spine, drawSegs } = useMemo(() => buildSpine(config), [config]);

  const { trackW, trackH, offsetX, offsetY } = useMemo(() => {
    const xs   = spine.map((p) => p.x);
    const ys   = spine.map((p) => p.y);
    const pad  = 80;
    const minX = Math.min(...xs) - pad;
    const minY = Math.min(...ys) - pad;
    const maxX = Math.max(...xs) + pad;
    const maxY = Math.max(...ys) + pad;
    return {
      trackW:  maxX - minX,
      trackH:  maxY - minY,
      offsetX: -minX,
      offsetY: -minY,
    };
  }, [spine]);

  const screenW = window.innerWidth;
  const screenH = window.innerHeight;

  return (
    <div style={{
      background: "#e8e8e8",
      width:      "100vw",
      height:     "100vh",
      overflow:   "hidden",
      fontFamily: "monospace",
    }}>
      <div style={{
        position:      "absolute",
        top:           16,
        left:          "50%",
        transform:     "translateX(-50%)",
        color:         "#333",
        fontSize:      "12px",
        letterSpacing: "0.15em",
        textTransform: "uppercase",
        opacity:       0.5,
        pointerEvents: "none",
        zIndex:        10,
      }}>
        Conveyor — {config.segments.length} segments · scroll to zoom · drag to pan
      </div>

      <Application width={screenW} height={screenH} background={COLORS.bg} antialias>
        <ConveyorScene
          config={config}
          trackW={trackW}
          trackH={trackH}
          offsetX={offsetX}
          offsetY={offsetY}
          screenW={screenW}
          screenH={screenH}
          spine={spine}
          drawSegs={drawSegs}
        />
      </Application>
    </div>
  );
}
