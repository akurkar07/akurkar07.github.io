// Tile-based vs immediate-mode rendering: a small software rasterizer.
//
// Pipeline, per frame:
//   1. vertex stage   - model -> camera -> clip -> screen, back-face cull
//   2. binning        - each triangle is added to the list of every tile its
//                       bounding box touches
//   3. per-tile pass  - each tile is rasterized into small on-chip colour and
//                       depth buffers, then its colour is written out once
//
// While doing this we count the external-memory (DRAM) bytes that an
// immediate-mode GPU and a tile-based GPU would each move for the same frame.
// The traffic model is deliberately simple (no caches, no compression) and is
// described on the page.

(() => {
  "use strict";

  const W = 320;
  const H = 240;
  const BYTES_PER_PIXEL = 4; // RGBA8 colour
  const BYTES_PER_DEPTH = 4; // 32-bit depth
  const BYTES_PER_VERTEX = 16; // post-transform x, y, z + packed colour
  const BYTES_PER_BIN_ENTRY = 4; // one triangle index in a tile list
  const SUBPIXEL = 16; // 4 bits of sub-pixel precision

  // ---------------------------------------------------------------- maths

  const rotY = (p, a) => {
    const c = Math.cos(a), s = Math.sin(a);
    return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
  };
  const rotX = (p, a) => {
    const c = Math.cos(a), s = Math.sin(a);
    return [p[0], c * p[1] - s * p[2], s * p[1] + c * p[2]];
  };
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  // ---------------------------------------------------------------- scene
  // Everything is built in camera space: camera at the origin looking down -z.

  const CUBE_FACES = [
    // normal, four corners (any order around the face)
    [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
    [[0, 0, -1], [[-1, -1, -1], [-1, 1, -1], [1, 1, -1], [1, -1, -1]]],
    [[1, 0, 0], [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
    [[-1, 0, 0], [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]],
    [[0, 1, 0], [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]]],
    [[0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]],
  ];

  const PALETTE = [
    [167, 139, 250], [244, 114, 182], [96, 165, 250], [52, 211, 153],
    [251, 191, 36], [248, 113, 113], [45, 212, 191], [192, 132, 252],
  ];

  // Returns a list of objects; each object is a list of world triangles
  // {v: [p0, p1, p2], n: normal, colour}.
  function buildScene(t, layers) {
    const objects = [];

    // Background layers: big camera-facing quads stacked behind the cubes.
    // They exist to raise depth complexity (how many surfaces cover a pixel).
    for (let i = 0; i < layers; i++) {
      const z = -9 - i * 0.6;
      const ox = Math.sin(i * 1.7) * 0.8;
      const oy = Math.cos(i * 1.3) * 0.5;
      const s = 3.6;
      const q = [
        [ox - s * 1.3, oy - s, z], [ox + s * 1.3, oy - s, z],
        [ox + s * 1.3, oy + s, z], [ox - s * 1.3, oy + s, z],
      ];
      const colour = PALETTE[(i + 3) % PALETTE.length].map((c) => c * 0.45);
      objects.push({
        depth: -z,
        tris: [
          { v: [q[0], q[1], q[2]], n: [0, 0, 1], colour },
          { v: [q[0], q[2], q[3]], n: [0, 0, 1], colour },
        ],
      });
    }

    // Spinning cubes.
    const cubes = [
      [[-1.6, 0.4, -6.2], 0.75], [[1.5, -0.3, -5.6], 0.8],
      [[0.0, 0.9, -7.4], 0.7], [[-0.4, -1.0, -5.0], 0.55],
      [[2.3, 1.2, -7.8], 0.6],
    ];
    cubes.forEach(([centre, size], i) => {
      const ay = t * (0.6 + i * 0.13) + i;
      const ax = t * (0.35 + i * 0.07) + i * 0.5;
      const xf = (p) => add(rotX(rotY(p.map((c) => c * size), ay), ax), centre);
      const tris = [];
      CUBE_FACES.forEach(([n, q], f) => {
        const p = q.map(xf);
        const nn = rotX(rotY(n, ay), ax);
        const colour = PALETTE[(i + f) % PALETTE.length];
        tris.push({ v: [p[0], p[1], p[2]], n: nn, colour });
        tris.push({ v: [p[0], p[2], p[3]], n: nn, colour });
      });
      objects.push({ depth: -centre[2], tris });
    });

    return objects;
  }

  // ---------------------------------------------------------------- vertex stage

  const FOV = 1.0; // radians, vertical
  const NEAR = 1.0;
  const FAR = 20.0;
  const LIGHT = (() => {
    const l = [-0.4, 0.6, 0.7];
    const len = Math.hypot(...l);
    return l.map((c) => c / len);
  })();

  function project(p) {
    const f = 1 / Math.tan(FOV / 2);
    const zv = -p[2]; // distance in front of the camera
    const xn = (f * (H / W) * p[0]) / zv;
    const yn = (f * p[1]) / zv;
    // Depth in [0,1]. It is of the form a + b/zv, so it is affine in screen
    // space and can be interpolated linearly across a triangle.
    const depth = (FAR * (zv - NEAR)) / (zv * (FAR - NEAR));
    return {
      x: Math.round((xn * 0.5 + 0.5) * W * SUBPIXEL),
      y: Math.round((0.5 - yn * 0.5) * H * SUBPIXEL),
      z: depth,
    };
  }

  // Transforms, culls and shades. Returns screen-space triangles in the order
  // they will be submitted, plus how many were culled.
  function vertexStage(objects, order) {
    const sorted = objects.slice();
    if (order === "back") sorted.sort((a, b) => b.depth - a.depth);
    if (order === "front") sorted.sort((a, b) => a.depth - b.depth);

    const out = [];
    let culled = 0;
    for (const obj of sorted) {
      for (const tri of obj.tris) {
        // Back-face cull in camera space: the vector from the camera to the
        // triangle points the same way as the normal => facing away.
        if (dot(tri.n, tri.v[0]) >= 0) { culled++; continue; }
        if (tri.v.some((p) => -p[2] < NEAR)) { culled++; continue; }

        let [a, b, c] = tri.v.map(project);
        // Make every triangle clockwise on screen (positive area with y down)
        // so the edge functions and fill rule only need one orientation.
        if (edge(a, b, c.x, c.y) < 0) [b, c] = [c, b];
        const area = edge(a, b, c.x, c.y);
        if (area === 0) { culled++; continue; }

        const lambert = Math.max(0, dot(tri.n, LIGHT));
        const k = 0.35 + 0.65 * lambert;
        const rgb = tri.colour.map((ch) => Math.min(255, Math.round(ch * k)));
        out.push({ a, b, c, area, rgb });
      }
    }
    return { tris: out, culled };
  }

  // ---------------------------------------------------------------- raster helpers

  // Edge function: signed (doubled) area of triangle (a, b, p). Positive when
  // p is on the inside of a clockwise-on-screen edge a->b.
  function edge(a, b, px, py) {
    return (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
  }

  // Top-left fill rule, for clockwise-on-screen triangles in y-down space.
  // A pixel centre lying exactly on an edge is drawn only if the edge is a
  // "top" edge (horizontal, going right) or a "left" edge (going up). This
  // stops pixels on a shared edge being drawn twice, which would inflate the
  // overdraw counts.
  function bias(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const topLeft = (dy === 0 && dx > 0) || dy < 0;
    return topLeft ? 0 : -1;
  }

  function bbox(t) {
    const minX = Math.min(t.a.x, t.b.x, t.c.x) / SUBPIXEL;
    const maxX = Math.max(t.a.x, t.b.x, t.c.x) / SUBPIXEL;
    const minY = Math.min(t.a.y, t.b.y, t.c.y) / SUBPIXEL;
    const maxY = Math.max(t.a.y, t.b.y, t.c.y) / SUBPIXEL;
    return {
      x0: Math.max(0, Math.floor(minX)), x1: Math.min(W - 1, Math.ceil(maxX)),
      y0: Math.max(0, Math.floor(minY)), y1: Math.min(H - 1, Math.ceil(maxY)),
    };
  }

  // ---------------------------------------------------------------- binning

  function binTriangles(tris, tile) {
    const tilesX = Math.ceil(W / tile);
    const tilesY = Math.ceil(H / tile);
    const bins = Array.from({ length: tilesX * tilesY }, () => []);
    let entries = 0;
    tris.forEach((t, i) => {
      t.box = bbox(t);
      if (t.box.x0 > t.box.x1 || t.box.y0 > t.box.y1) return;
      // Bounding-box binning: conservative, so a long thin diagonal triangle
      // lands in some tiles it never actually covers.
      const tx0 = Math.floor(t.box.x0 / tile), tx1 = Math.floor(t.box.x1 / tile);
      const ty0 = Math.floor(t.box.y0 / tile), ty1 = Math.floor(t.box.y1 / tile);
      for (let ty = ty0; ty <= ty1; ty++) {
        for (let tx = tx0; tx <= tx1; tx++) {
          bins[ty * tilesX + tx].push(i);
          entries++;
        }
      }
    });
    return { bins, tilesX, tilesY, entries };
  }

  // ---------------------------------------------------------------- render

  const BG = [13, 11, 20];

  // Renders a whole frame tile by tile. Because every pixel sees the same
  // triangles in the same order either way, the image and the per-pixel
  // fragment counts are identical to an immediate-mode renderer; only where
  // the colour and depth buffers live (and so the memory traffic) differs.
  function renderFrame(tris, tile) {
    const binning = binTriangles(tris, tile);
    const { bins, tilesX, tilesY } = binning;

    const colour = new Uint8ClampedArray(W * H * 4);
    const shadedPerPixel = new Uint16Array(W * H);
    const tileDone = []; // order in which tiles finished, for the step view

    // On-chip tile memory, reused for every tile.
    const tileColour = new Uint8ClampedArray(tile * tile * 3);
    const tileDepth = new Float32Array(tile * tile);

    let tested = 0; // fragments inside a triangle (depth test performed)
    let shaded = 0; // fragments that passed early depth test and were shaded

    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        const ox = tx * tile, oy = ty * tile;
        const tw = Math.min(tile, W - ox), th = Math.min(tile, H - oy);

        // Clearing tile memory is free: it never touches DRAM.
        tileDepth.fill(1);
        for (let i = 0; i < tw * th; i++) {
          tileColour[i * 3] = BG[0]; tileColour[i * 3 + 1] = BG[1]; tileColour[i * 3 + 2] = BG[2];
        }

        for (const idx of bins[ty * tilesX + tx]) {
          const t = tris[idx];
          const { a, b, c, area } = t;
          const b0 = bias(b, c), b1 = bias(c, a), b2 = bias(a, b);
          const x0 = Math.max(ox, t.box.x0), x1 = Math.min(ox + tw - 1, t.box.x1);
          const y0 = Math.max(oy, t.box.y0), y1 = Math.min(oy + th - 1, t.box.y1);

          for (let y = y0; y <= y1; y++) {
            const py = y * SUBPIXEL + SUBPIXEL / 2;
            for (let x = x0; x <= x1; x++) {
              const px = x * SUBPIXEL + SUBPIXEL / 2;
              const w0 = edge(b, c, px, py);
              const w1 = edge(c, a, px, py);
              const w2 = edge(a, b, px, py);
              if (w0 + b0 < 0 || w1 + b1 < 0 || w2 + b2 < 0) continue;

              tested++;
              // Barycentric interpolation of depth.
              const z = (w0 * a.z + w1 * b.z + w2 * c.z) / area;
              const li = (y - oy) * tile + (x - ox);
              if (z >= tileDepth[li]) continue; // early depth test fails

              tileDepth[li] = z;
              tileColour[li * 3] = t.rgb[0];
              tileColour[li * 3 + 1] = t.rgb[1];
              tileColour[li * 3 + 2] = t.rgb[2];
              shaded++;
              shadedPerPixel[y * W + x]++;
            }
          }
        }

        // Resolve: write the finished tile's colour to the framebuffer once.
        // Depth is simply thrown away.
        for (let y = 0; y < th; y++) {
          for (let x = 0; x < tw; x++) {
            const li = y * tile + x, gi = ((oy + y) * W + ox + x) * 4;
            colour[gi] = tileColour[li * 3];
            colour[gi + 1] = tileColour[li * 3 + 1];
            colour[gi + 2] = tileColour[li * 3 + 2];
            colour[gi + 3] = 255;
          }
        }
        tileDone.push(ty * tilesX + tx);
      }
    }

    // ------------------------------------------------ traffic model (bytes)
    const pixels = W * H;
    // Immediate mode: framebuffer and depth buffer live in DRAM.
    const imr = {
      clear: pixels * (BYTES_PER_PIXEL + BYTES_PER_DEPTH),
      depth: tested * BYTES_PER_DEPTH + shaded * BYTES_PER_DEPTH, // read every test, write every pass
      colour: shaded * BYTES_PER_PIXEL,
      geometry: 0, // vertices stream straight from the vertex stage to the rasterizer
    };
    // Tile-based: geometry takes a round trip through DRAM, pixels do not.
    const tbr = {
      clear: 0,
      depth: 0,
      colour: pixels * BYTES_PER_PIXEL, // one write per pixel at resolve
      geometry:
        tris.length * 3 * BYTES_PER_VERTEX + // write transformed vertices
        binning.entries * BYTES_PER_BIN_ENTRY * 2 + // write lists, read them back
        binning.entries * 3 * BYTES_PER_VERTEX, // each tile re-reads its triangles
    };
    const sum = (o) => o.clear + o.depth + o.colour + o.geometry;

    return {
      colour, shadedPerPixel, tileDone, bins, tilesX, tilesY,
      entries: binning.entries, tested, shaded,
      imr, tbr, imrTotal: sum(imr), tbrTotal: sum(tbr),
    };
  }

  // ---------------------------------------------------------------- display

  const canvas = document.getElementById("tile-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const off = document.createElement("canvas");
  off.width = W; off.height = H;
  const offCtx = off.getContext("2d");
  const SCALE = canvas.width / W;

  const ui = {
    view: document.getElementById("tile-view"),
    order: document.getElementById("tile-order"),
    size: document.getElementById("tile-size"),
    layers: document.getElementById("tile-layers"),
    layersOut: document.getElementById("tile-layers-out"),
    step: document.getElementById("tile-step"),
    pause: document.getElementById("tile-pause"),
    stats: document.getElementById("tile-stats"),
    bars: document.getElementById("tile-bars"),
  };

  const state = { t: 0, paused: false, stepping: false, stepIndex: 0, frame: null };

  // Overdraw heatmap ramp: 0 = background, 1 = ideal, higher = wasted work.
  function heat(n) {
    if (n === 0) return [20, 18, 30];
    const ramp = [[49, 46, 129], [37, 99, 235], [16, 185, 129], [234, 179, 8], [249, 115, 22], [220, 38, 38]];
    return ramp[Math.min(ramp.length - 1, n - 1)];
  }

  function draw(frame) {
    const tile = Number(ui.size.value);
    const img = offCtx.createImageData(W, H);
    const view = ui.view.value;
    const visibleTiles = state.stepping ? new Set(frame.tileDone.slice(0, state.stepIndex)) : null;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x, gi = i * 4;
        const tIdx = Math.floor(y / tile) * frame.tilesX + Math.floor(x / tile);
        if (visibleTiles && !visibleTiles.has(tIdx)) {
          img.data[gi] = 8; img.data[gi + 1] = 7; img.data[gi + 2] = 12; img.data[gi + 3] = 255;
          continue;
        }
        let rgb;
        if (view === "overdraw") rgb = heat(frame.shadedPerPixel[i]);
        else if (view === "bins") {
          const n = frame.bins[tIdx].length;
          const base = [frame.colour[gi], frame.colour[gi + 1], frame.colour[gi + 2]];
          const k = Math.min(1, n / 40);
          rgb = [base[0] * 0.35 + 255 * k * 0.6, base[1] * 0.35 + 80 * k * 0.6, base[2] * 0.35 + 120 * (1 - k) * 0.6];
        } else rgb = [frame.colour[gi], frame.colour[gi + 1], frame.colour[gi + 2]];
        img.data[gi] = rgb[0]; img.data[gi + 1] = rgb[1]; img.data[gi + 2] = rgb[2]; img.data[gi + 3] = 255;
      }
    }
    offCtx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, canvas.width, canvas.height);

    // Tile grid.
    if (view !== "image" || state.stepping) {
      ctx.strokeStyle = "rgba(240, 238, 255, 0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = tile; x < W; x += tile) { ctx.moveTo(x * SCALE + 0.5, 0); ctx.lineTo(x * SCALE + 0.5, canvas.height); }
      for (let y = tile; y < H; y += tile) { ctx.moveTo(0, y * SCALE + 0.5); ctx.lineTo(canvas.width, y * SCALE + 0.5); }
      ctx.stroke();
    }

    // Triangle counts per tile.
    if (view === "bins" && tile >= 16) {
      ctx.fillStyle = "rgba(240, 238, 255, 0.9)";
      ctx.font = `${tile >= 32 ? 14 : 10}px "Red Hat Mono", monospace`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      for (let ty = 0; ty < frame.tilesY; ty++) {
        for (let tx = 0; tx < frame.tilesX; tx++) {
          const n = frame.bins[ty * frame.tilesX + tx].length;
          if (n) ctx.fillText(String(n), (tx + 0.5) * tile * SCALE, (ty + 0.5) * tile * SCALE);
        }
      }
    }

    // Current tile while stepping.
    if (state.stepping && state.stepIndex < frame.tileDone.length) {
      const id = frame.tileDone[state.stepIndex];
      const tx = id % frame.tilesX, ty = Math.floor(id / frame.tilesX);
      ctx.strokeStyle = "#a78bfa"; ctx.lineWidth = 3;
      ctx.strokeRect(tx * tile * SCALE + 1.5, ty * tile * SCALE + 1.5, tile * SCALE - 3, tile * SCALE - 3);
    }
  }

  const kb = (b) => (b / 1024).toFixed(0) + " KB";

  function showStats(frame, culled) {
    const pixels = W * H;
    const covered = frame.shadedPerPixel.reduce((n, v) => n + (v > 0), 0);
    const ratio = frame.imrTotal / frame.tbrTotal;
    ui.stats.innerHTML = `
      <dt>triangles drawn</dt><dd>${frame.trisDrawn} <span class="muted">(${culled} culled)</span></dd>
      <dt>tiles</dt><dd>${frame.tilesX} × ${frame.tilesY} = ${frame.tilesX * frame.tilesY}</dd>
      <dt>tile-list entries</dt><dd>${frame.entries} <span class="muted">(${(frame.entries / Math.max(1, frame.trisDrawn)).toFixed(1)} per triangle)</span></dd>
      <dt>fragments shaded</dt><dd>${frame.shaded} <span class="muted">(${(frame.shaded / Math.max(1, covered)).toFixed(2)}× per covered pixel)</span></dd>
      <dt>immediate-mode DRAM</dt><dd>${kb(frame.imrTotal)}</dd>
      <dt>tile-based DRAM</dt><dd>${kb(frame.tbrTotal)}</dd>
      <dt>difference</dt><dd><strong>${ratio.toFixed(1)}×</strong> less traffic when tiled</dd>`;

    const rows = [
      ["immediate", frame.imr, frame.imrTotal],
      ["tile-based", frame.tbr, frame.tbrTotal],
    ];
    const max = Math.max(frame.imrTotal, frame.tbrTotal);
    const parts = [["clear", "clear"], ["depth", "depth"], ["colour", "colour"], ["geometry", "geometry"]];
    ui.bars.innerHTML = rows.map(([name, o, total]) => `
      <div class="tile-bar-row">
        <span class="tile-bar-label">${name}</span>
        <span class="tile-bar">${parts.map(([k, cls]) =>
          o[k] ? `<span class="seg seg-${cls}" style="width:${(o[k] / max) * 100}%" title="${k}: ${kb(o[k])}"></span>` : "").join("")}</span>
        <span class="tile-bar-total">${kb(total)}</span>
      </div>`).join("") + `
      <div class="tile-legend small">${parts.map(([k, cls]) => `<span><i class="seg-${cls}"></i>${k}</span>`).join("")}</div>`;
    void pixels;
  }

  function computeFrame() {
    const layers = Number(ui.layers.value);
    const objects = buildScene(state.t, layers);
    const { tris, culled } = vertexStage(objects, ui.order.value);
    const frame = renderFrame(tris, Number(ui.size.value));
    frame.trisDrawn = tris.length;
    frame.culled = culled;
    return frame;
  }

  let last = performance.now();
  function tick(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    if (state.stepping) {
      state.stepIndex += 1;
      if (state.stepIndex > state.frame.tileDone.length + 40) state.stepIndex = 0; // hold the finished frame, then loop
    } else {
      if (!state.paused) state.t += dt;
      state.frame = computeFrame();
      showStats(state.frame, state.frame.culled);
    }
    draw(state.frame);
    requestAnimationFrame(tick);
  }

  ui.layers.addEventListener("input", () => {
    ui.layersOut.textContent = ui.layers.value;
    if (state.stepping) { state.frame = computeFrame(); showStats(state.frame, state.frame.culled); state.stepIndex = 0; }
  });
  [ui.order, ui.size].forEach((el) => el.addEventListener("change", () => {
    if (state.stepping) { state.frame = computeFrame(); showStats(state.frame, state.frame.culled); state.stepIndex = 0; }
  }));
  ui.step.addEventListener("click", () => {
    state.stepping = !state.stepping;
    state.stepIndex = 0;
    ui.step.textContent = state.stepping ? "stop stepping" : "step through tiles";
    ui.step.setAttribute("aria-pressed", String(state.stepping));
  });
  ui.pause.addEventListener("click", () => {
    state.paused = !state.paused;
    ui.pause.textContent = state.paused ? "resume" : "pause";
  });

  // Exposed for testing.
  window.__tiles = { buildScene, vertexStage, renderFrame, W, H };

  state.frame = computeFrame();
  showStats(state.frame, state.frame.culled);
  requestAnimationFrame(tick);
})();
