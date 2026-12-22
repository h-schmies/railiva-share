// Bahnsteig am Seitenanfang, gezeichnet wie in der App (ios/Railiva/Design: SceneBackdrop, TrackScene, PlatformScene).
// Der Himmel folgt dem Sonnenstand über Deutschland, die Uhr geht richtig (deutsche Zeit). Zu jeder vollen Minute fährt ein
// Zug aus: Das Signal zeigt vorher Grün und fällt hinter der Zugspitze auf Rot.
// Zum Ansehen anderer Tageszeiten: ?zeit=2026-12-22T08:05
(() => {
  "use strict";
  const canvas = document.getElementById("szene");
  const g = canvas && canvas.getContext("2d");
  if (!g) return;

  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const wanted = Date.parse(new URLSearchParams(location.search).get("zeit") || "");
  const shift = Number.isNaN(wanted) ? 0 : wanted - Date.now();
  const now = () => Date.now() + shift;

  // ---------- Farben ----------
  const hex = (h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
  const mix = (a, b, f) => a.map((v, i) => v + (b[i] - v) * f);
  const css = (c, o = 1) => `rgba(${c.map(Math.round).join(",")},${Math.max(0, o)})`;
  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const SHADE = hex(0x080c15), LAMP = hex(0xffdda3);

  const STEPS = [
    [-18, 0x060a15, 0x0c1428, 0x1a2644], [-10, 0x0a1130, 0x182450, 0x4a3f6e], [-4, 0x141f4a, 0x3b3a6e, 0xd97b56],
    [1, 0x213a74, 0x57538a, 0xf2ac72], [10, 0x1d4a85, 0x2f6aa3, 0xb9d3e2], [40, 0x1b5596, 0x2a70b0, 0xa9cfe8],
  ].map(([a, ...c]) => ({ a, c: c.map(hex) }));

  function palette(alt) {
    const last = STEPS[STEPS.length - 1];
    if (alt <= STEPS[0].a) return STEPS[0].c;
    if (alt >= last.a) return last.c;
    const i = STEPS.findIndex((s) => alt <= s.a), a = STEPS[i - 1], b = STEPS[i];
    return a.c.map((c, k) => mix(c, b.c[k], (alt - a.a) / (b.a - a.a)));
  }

  // Näherung nach NOAA, Mitte Deutschlands
  function sunAt(ms, lat = 51, lon = 10) {
    const r = Math.PI / 180, d = ms / 864e5 - 10957.5;
    const m = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
    const l = (q + 1.915 * Math.sin(m) + 0.02 * Math.sin(2 * m)) * r, e = (23.439 - 0.00000036 * d) * r;
    const dec = Math.asin(Math.sin(e) * Math.sin(l)), ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l));
    const h = (280.46062 + 360.98564737 * d + lon) * r - ra, p = lat * r;
    const alt = Math.asin(Math.sin(p) * Math.sin(dec) + Math.cos(p) * Math.cos(dec) * Math.cos(h)) / r;
    const south = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(p) - Math.tan(dec) * Math.cos(p)) / r;
    return { alt, az: (((south + 180) % 360) + 360) % 360 };
  }

  function random(seed) {
    let s = seed;
    return () => (s = (s * 48271) % 2147483647) / 2147483647;
  }

  // ---------- Bildraum: Meter, x nach rechts, y über Schienenoberkante, z nach vorn ----------
  const DECK = 0.76, EYE = DECK + 1.6, EDGE = 1.75, OWN = 3.4, OTHER = 7.8, SIDE = 1.92, NEAR = 0.7;
  const SIGNAL = { x: 5.6, z: 13 };
  let W = 0, H = 0, horizon = 0, vx = 0, focal = 400, dpr = 1;
  let sun, sky, day, night, backdrop, backdropKey = "";

  const px = (x, z) => vx + (x * focal) / z;
  const py = (y, z) => horizon + ((EYE - y) * focal) / z;

  function path(c, pts) {
    c.beginPath();
    pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])));
    c.closePath();
  }
  function fill(c, pts, style) { path(c, pts); c.fillStyle = style; c.fill(); }
  /** Vieleck aus [x, y, z], vor der Kamera abgeschnitten. */
  function poly(pts) {
    const out = [];
    pts.forEach((a, i) => {
      const b = pts[(i + 1) % pts.length];
      if (a[2] >= NEAR) out.push([px(a[0], a[2]), py(a[1], a[2])]);
      if (a[2] >= NEAR !== b[2] >= NEAR) {
        const f = (NEAR - a[2]) / (b[2] - a[2]);
        out.push([px(a[0] + (b[0] - a[0]) * f, NEAR), py(a[1] + (b[1] - a[1]) * f, NEAR)]);
      }
    });
    return out;
  }
  const floor = (x0, x1, z0, z1, y) => poly([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]]);
  const wall = (x, y0, y1, z0, z1) => poly([[x, y0, z0], [x, y0, z1], [x, y1, z1], [x, y1, z0]]);
  function glow(c, x, y, r, color, o) {
    if (o <= 0) return;
    const f = c.createRadialGradient(x, y, 0, x, y, r);
    f.addColorStop(0, css(color, o)); f.addColorStop(1, css(color, 0));
    c.save(); c.globalCompositeOperation = "lighter"; c.fillStyle = f; c.fillRect(x - r, y - r, 2 * r, 2 * r); c.restore();
  }
  function line(c, x0, y0, x1, y1, w, style) {
    c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.lineWidth = w; c.strokeStyle = style; c.stroke();
  }
  function round(c, x, y, w, h, r, style) { c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = style; c.fill(); }
  /** Flächen: Nachtton mit etwas Himmel, am Tag der helle Ton. */
  const tone = (light, dark) => mix(mix(hex(dark), sky[1], 0.14), hex(light), day);
  const paint = (h) => mix(mix(hex(h), hex(0x10182a), 0.62), hex(h), 0.12 + 0.88 * day);

  // ---------- Unbewegtes ----------
  function drawBackdrop(c) {
    const [top, middle, low] = sky;
    let f = c.createLinearGradient(0, 0, 0, horizon);
    f.addColorStop(0, css(top)); f.addColorStop(0.84, css(middle)); f.addColorStop(1, css(low));
    c.fillStyle = f; c.fillRect(0, 0, W, horizon + 2);

    const stars = clamp((-6 - sun.alt) / 8);
    if (stars > 0) {
      const r = random(11);
      for (let i = 0; i < Math.round(W / 5.5); i++) {
        const x = r() * W, y = r() * horizon * 0.86, s = 0.4 + r() * 0.8;
        c.fillStyle = `rgba(255,255,255,${(0.25 + r() * 0.6) * stars * (1 - y / horizon)})`;
        c.beginPath(); c.arc(x, y, s, 0, 7); c.fill();
      }
    }
    // Blick nach Süden: Osten links, Westen rechts. Über dem Text bleibt nur der Schein.
    if (sun.alt > -14 && sun.alt < 24) {
      const x = W * clamp((sun.az - 90) / 180, -0.05, 1.05), y = horizon - (Math.max(0, sun.alt) / 24) * horizon * 0.8;
      const beside = clamp((x / W - 0.6) / 0.08), disc = Math.max(beside, clamp(3.5 - sun.alt));
      const g1 = (1 - Math.abs(sun.alt + 1) / 25) * (0.45 + 0.55 * beside);
      c.save(); c.beginPath(); c.rect(0, 0, W, horizon + 2); c.clip();
      glow(c, x, y, Math.max(W * 0.45, 320), hex(0xffc78a), 0.4 * g1);
      if (sun.alt > -1.5 && disc > 0) {
        c.shadowColor = css(hex(0xffd9a0), 0.9); c.shadowBlur = 30 * dpr;
        c.fillStyle = css(hex(0xfff3dc), disc); c.beginPath(); c.arc(x, y, 15, 0, 7); c.fill();
      }
      c.restore();
    }
    // Hügel
    for (const [h, ph, depth] of [[44, 0.4, 0.45], [26, 2.1, 0.68]]) {
      c.beginPath(); c.moveTo(0, horizon + 2);
      for (let x = 0; x <= W + 6; x += 6) {
        const t = (x / 900) * Math.PI * 2 + 1;
        c.lineTo(x, horizon - h * (0.55 + 0.28 * Math.sin(t * 0.8 + ph) + 0.14 * Math.sin(t * 2.3 + ph * 3) + 0.05 * Math.sin(t * 6.1)));
      }
      c.lineTo(W, horizon + 2); c.closePath();
      c.fillStyle = css(mix(mix(middle, SHADE, depth), hex(depth < 0.5 ? 0x5f86a0 : 0x41685f), 0.75 * day)); c.fill();
    }
    // Boden
    f = c.createLinearGradient(0, horizon, 0, horizon + 240);
    f.addColorStop(0, css(mix(mix(middle, SHADE, 0.72), hex(0x4a6e55), 0.85 * day)));
    f.addColorStop(1, css(mix(mix(top, SHADE, 0.8), hex(0x20392d), 0.85 * day)));
    c.fillStyle = f; c.fillRect(0, horizon, W, H - horizon);

    // Gleise
    for (const x of [OTHER, OWN]) {
      fill(c, floor(x - 1.9, x + 1.9, NEAR, 600, 0), css(mix(mix(middle, hex(0x0b0f19), 0.74), hex(0x4b5058), 0.8 * day)));
      for (let z = 46; z > 1; z -= 0.65) fill(c, floor(x - 1.3, x + 1.3, z, z + 0.26, 0.01), css(mix(low, SHADE, 0.62), 0.5 * (1 - z / 47)));
      for (const r of [x - 0.72, x + 0.72]) fill(c, floor(r - 0.045, r + 0.045, NEAR, 600, 0.06), css(mix(low, SHADE, 0.12), 0.92));
    }
    // Oberleitung
    const steel = css(mix(middle, SHADE, 0.86));
    for (let z = 360; z > 25; z -= 48) {
      const s = focal / z, w = (m) => Math.max(0.7, m * s);
      line(c, px(10.4, z), py(-0.1, z), px(10.4, z), py(8, z), w(0.24), steel);
      line(c, px(10.4, z), py(7.1, z), px(OWN - 0.6, z), py(6.8, z), w(0.1), steel);
      for (const x of [OWN, OTHER]) line(c, px(x, z), py(6.9, z), px(x, z), py(5.6, z), w(0.07), steel);
    }
    for (const x of [OWN, OTHER]) for (const y of [5.6, 6.9]) {
      const l = c.createLinearGradient(0, horizon, 0, horizon - 170);
      l.addColorStop(0, css(mix(middle, SHADE, 0.86), 0.85)); l.addColorStop(1, css(mix(middle, SHADE, 0.86), 0));
      line(c, px(x, 500), py(y, 500), px(x, 6), py(y, 6), 1, l);
    }

    // Eigener Bahnsteig
    const near = tone(0x7f8386, 0x1c2436), back = tone(0x9fa3a3, 0x2e3750);
    f = c.createLinearGradient(0, horizon, 0, horizon + 170);
    f.addColorStop(0, css(back)); f.addColorStop(1, css(near));
    fill(c, wall(EDGE, -0.1, DECK, NEAR, 120), css(mix(near, SHADE, 0.55)));
    fill(c, floor(-60, EDGE, NEAR, 120, DECK), f);
    for (let z = 40; z > 1; z -= 1.6) fill(c, floor(-60, EDGE, z, z + 0.03, DECK), css(mix(near, SHADE, 0.35), 0.45));
    fill(c, floor(0.1, 0.45, NEAR, 120, DECK), css(tone(0xc9cbc6, 0x414b63)));
    fill(c, floor(0.72, 0.84, NEAR, 120, DECK), css(tone(0xf2f0ea, 0x9aa3b5)));
    fill(c, floor(EDGE - 0.14, EDGE, NEAR, 120, DECK), css(tone(0xb9bab6, 0x4a546c)));
    // Leuchten
    for (const z of [58, 38, 22]) {
      const x = -5.2, s = focal / z, post = css(tone(0x46525c, 0x101624));
      line(c, px(x, z), py(DECK, z), px(x, z), py(5.2, z), Math.max(1, 0.12 * s), post);
      line(c, px(x, z), py(5.2, z), px(x + 1.3, z), py(5.35, z), Math.max(1, 0.09 * s), post);
      const lx = px(x + 1.25, z), ly = py(5.25, z);
      round(c, lx - 0.38 * s, ly - 0.05 * s, 0.76 * s, 0.12 * s, 2, css(LAMP, 0.3 + 0.7 * night));
      glow(c, lx, ly, 1.8 * s, LAMP, 0.4 * night * night);
      if (night > 0) {
        c.save(); path(c, floor(-60, EDGE, NEAR, 120, DECK)); c.clip();
        const r = 4.4 * s; c.translate(lx, py(DECK, z)); c.scale(1, 0.09);
        glow(c, 0, 0, r, LAMP, 0.42 * night); c.restore();
      }
    }
  }

  // ---------- Signal, Uhr, Reisende ----------
  function signal(c, green) {
    const s = focal / SIGNAL.z, x = px(SIGNAL.x, SIGNAL.z), y = (m) => py(m, SIGNAL.z);
    const box = (dx, cy, w, h, r, style) => round(c, x + (dx - w / 2) * s, y(cy + h / 2), w * s, h * s, r * s, style);
    box(0, 1.95, 0.16, 4.1, 0, css(mix(sky[1], hex(0x11151f), 0.78)));
    box(0, 0.05, 0.62, 0.42, 0.06, css(mix(sky[2], SHADE, 0.62)));
    [0xd8d4ca, 0xb3303a, 0xd8d4ca].forEach((h, i) => box(0, 2.75 - i * 0.36, 0.2, 0.36, 0, css(hex(h), 0.45 + 0.4 * day)));
    glow(c, x + (green ? -0.27 : 0) * s, y(green ? 4.74 : 5.24), 1.1 * s + 12, hex(green ? 0x3df59a : 0xff4b4b), 0.7);
    box(0, 4.75, 1.12, 1.7, 0.24, "#07090e");
    c.strokeStyle = css(sky[2], 0.35); c.lineWidth = 1; c.stroke();
    for (const [on, dx, cy, r, h] of [[!green, 0, 5.24, 0.15, 0xff4b4b], [green, -0.27, 4.74, 0.15, 0x3df59a], [false, 0.27, 4.74, 0.15, 0], [false, 0, 4.26, 0.09, 0]]) {
      const lx = x + dx * s, ly = y(cy);
      if (on) glow(c, lx, ly, 0.45 * s, hex(h), 0.6);
      c.fillStyle = on ? css(hex(h)) : "rgba(255,255,255,.07)";
      c.beginPath(); c.arc(lx, ly, r * s, 0, 7); c.fill();
      if (on) { c.fillStyle = "rgba(255,255,255,.75)"; c.beginPath(); c.arc(lx, ly, r * s * 0.45, 0, 7); c.fill(); }
    }
  }

  const berlin = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "numeric", minute: "numeric", hourCycle: "h23" });
  function clock(c, ms) {
    const z = 5.5, s = focal / z, x = px(-1.55, z), cy = py(DECK + 2.57, z), r = 0.33 * s, steel = css(tone(0x46525c, 0x101624));
    round(c, x - 0.045 * s, cy, 0.09 * s, py(DECK, z) - cy, 0, steel);
    glow(c, x, cy, r * 2.2, hex(0xfff6e0), 0.22 * night);
    const disc = (q, style) => { c.beginPath(); c.arc(x, cy, q, 0, 7); c.fillStyle = style; c.fill(); };
    disc(r * 1.1, steel); disc(r, css(tone(0xf3f2ec, 0xefe9da)));
    const hand = (turn, a, b, w, style) => {
      const t = turn * 2 * Math.PI, dx = Math.sin(t) * r, dy = -Math.cos(t) * r;
      line(c, x + dx * a, cy + dy * a, x + dx * b, cy + dy * b, w * r, style);
    };
    for (let i = 0; i < 12; i++) hand(i / 12, 0.76, 0.94, i % 3 ? 0.06 : 0.11, "#12161f");
    const parts = Object.fromEntries(berlin.formatToParts(ms).map((p) => [p.type, +p.value]));
    hand(((parts.hour % 12) + parts.minute / 60) / 12, -0.16, 0.56, 0.13, "#12161f");
    hand(parts.minute / 60, -0.16, 0.86, 0.09, "#12161f");
    if (still.matches) return;
    // Der Sekundenzeiger ist nach 58,5 s herum und wartet oben auf die volle Minute.
    const sec = Math.min(1, (ms % 6e4) / 58500), t = sec * 2 * Math.PI;
    hand(sec, -0.2, 0.6, 0.035, "#d3232e");
    c.beginPath(); c.arc(x + Math.sin(t) * r * 0.62, cy - Math.cos(t) * r * 0.62, 0.09 * r, 0, 7); c.fillStyle = "#d3232e"; c.fill();
  }

  function traveller(c) {
    const z = 9, s = focal / z, x = px(-0.75, z), y0 = py(DECK, z);
    const coat = tone(0x232b3a, 0x2a3246), skin = mix(coat, hex(0xc9a58a), 0.35 + 0.3 * day), X = (d) => x + d * s, Y = (h) => y0 - h * s;
    c.save(); c.lineCap = "round";
    c.fillStyle = css(SHADE, 0.35); c.beginPath(); c.ellipse(X(0.05), Y(0), 0.48 * s, 0.065 * s, 0, 0, 7); c.fill();
    line(c, X(0.38), Y(0.64), X(0.24), Y(0.98), 0.03 * s, css(coat));
    round(c, X(0.27), Y(0.64), 0.34 * s, 0.58 * s, 0.06 * s, css(tone(0x9c6a3c, 0x5a463c)));
    line(c, X(-0.07), Y(0.8), X(-0.08), Y(0.05), 0.13 * s, css(mix(coat, SHADE, 0.4)));
    line(c, X(0.07), Y(0.8), X(0.08), Y(0.05), 0.13 * s, css(mix(coat, SHADE, 0.4)));
    c.beginPath(); c.moveTo(X(-0.17), Y(1.44)); c.quadraticCurveTo(X(0), Y(1.54), X(0.17), Y(1.44));
    c.lineTo(X(0.24), Y(0.62)); c.lineTo(X(-0.24), Y(0.62)); c.closePath(); c.fillStyle = css(coat); c.fill();
    line(c, X(0.16), Y(1.38), X(0.24), Y(0.98), 0.1 * s, css(coat));
    c.fillStyle = css(skin); c.beginPath(); c.ellipse(X(0), Y(1.625), 0.11 * s, 0.135 * s, 0, 0, 7); c.fill();
    c.fillStyle = css(mix(coat, SHADE, 0.3)); c.beginPath(); c.ellipse(X(-0.005), Y(1.685), 0.125 * s, 0.105 * s, 0, 0, 7); c.fill();
    c.restore();
  }

  // ---------- Zug: ICE, 8 Wagen, von hinten gesehen ----------
  const CAR = 25, LENGTH = 200, TOP = 3.95, LOW = 0.3;
  function train(c, tail) {
    const front = tail + LENGTH, white = paint(0xe9eaea), roof = paint(0xb9bdc0);
    const glass = tone(0x1c2733, 0x0b101c), cabin = mix(glass, hex(0xe0ae6c), 0.16 + 0.62 * night);
    if (front < NEAR + 0.5) return;
    // Seitenwand; die Enden laufen schräg zu.
    const hull = [[SIDE, LOW, tail + 4.6], [SIDE, 3.4, tail + 4.6],
      [SIDE, 3.4, front - 4.6], [SIDE, 2.4, front - 1.8], [SIDE, 1.5, front], [SIDE, LOW, front - 0.4]];
    c.save();
    path(c, poly(hull)); c.fillStyle = css(white); c.fill(); c.clip();
    fill(c, wall(SIDE, LOW, 0.72, tail, front), css(mix(white, SHADE, 0.55)));
    fill(c, wall(SIDE, 1.24, 1.42, tail, front), css(paint(0xe2001a)));
    fill(c, wall(SIDE, 1.95, 2.95, tail + 3.4, front - 3.4), css(glass));
    for (let i = 0; i < 8; i++) {
      const a = tail + i * CAR;
      if (a + CAR < NEAR || a > 150) continue;
      for (let w = 3.4; w < CAR - 3; w += 2.1) if ((i || w > 4.5) && a + w < 110) fill(c, wall(SIDE - 0.01, 2.05, 2.85, a + w, a + w + 1.6), css(cabin));
      for (const d of [1.3, CAR - 2.2]) if ((i || d > 5) && (i < 7 || d < 5)) fill(c, wall(SIDE - 0.02, 0.72, 3.15, a + d, a + d + 0.9), css(mix(white, SHADE, 0.22)));
      if (i) fill(c, wall(SIDE - 0.02, LOW, 3.4, a - 0.16, a + 0.16), css(mix(SHADE, white, 0.12)));
    }
    c.restore();
    // Dachrundung
    const dome = (x0, y0, x1, y1, e) => poly([[x0, y0, tail + 4.6], [x0, y0, front - 4.6], [x1, y1, front - 4.6 - e], [x1, y1, tail + 4.6 + e]]);
    fill(c, dome(SIDE, 3.4, SIDE + 0.25, 3.72, 0.4), css(mix(roof, sky[1], 0.3)));
    fill(c, dome(SIDE + 0.25, 3.72, SIDE + 0.8, TOP, 0.9), css(mix(roof, SHADE, 0.35)));
    if (tail < NEAR) return;

    const face = (z, w, y0, y1, r, style) => {
      const s = focal / z;
      c.beginPath(); c.roundRect(px(OWN - w / 2, z), py(y1, z), w * s, (y1 - y0) * s, r.map((v) => v * s)); c.fillStyle = style; c.fill();
    };
    // Die Nase besteht aus Querschnitten, die nach hinten schmaler und niedriger werden.
    const N = 26, red = css(paint(0xe2001a)), dark = css(mix(white, SHADE, 0.6)), pane = css(mix(glass, sky[2], 0.16));
    for (let i = 0; i <= N; i++) {
      const t = i / N, z = tail + 4.6 * (1 - t), w = 2.96 - 0.42 * t ** 2.4, top = TOP - 2.25 * t ** 1.5, q = 1.05 - 0.4 * t;
      face(z, w, LOW, top, [q, q, 0.3 * t, 0.3 * t], css(mix(white, SHADE, 0.3 - 0.27 * t)));
      if (t > 0.3 && t < 0.74) face(z, w * 0.58, top - 0.9, top, [0, 0, 0, 0], pane);
      face(z, w, 1.24, 1.42, [0, 0, 0, 0], red);
      face(z, w, LOW, 0.68, [0, 0, 0.3 * t, 0.3 * t], dark);
    }
    const z = tail + 0.2, s = focal / z, r = Math.max(1.3, 0.1 * s);
    for (const d of [-1.02, 1.02]) {
      const x = px(OWN + d, z), y = py(0.95, z);
      glow(c, x, y, r * 4 + 8, hex(0xff3b30), 0.75);
      c.fillStyle = "#ff4238"; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
    }
  }

  // ---------- Fahrplan ----------
  const SPEED = 42;                         // m/s, gut 150 km/h
  const opening = now() + 1600;             // der erste Zug kommt gleich nach dem Laden
  /** Sekunden, seit die Zugspitze an der Kamera vorbeikam. */
  function sincePass(ms) {
    const sinceOpening = (ms - opening) / 1000;
    if (sinceOpening < 22) return sinceOpening;
    const minute = Math.floor((ms + 2e4) / 6e4) * 6e4;   // 20 s vor der vollen Minute zählt schon die nächste
    return minute < opening + 36e3 ? sinceOpening : (ms - minute) / 1000;
  }

  function measure() {
    const box = canvas.getBoundingClientRect();
    W = box.width; H = box.height; dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const wide = clamp((W - 480) / 700);
    horizon = H * 0.7;
    vx = W * (0.46 + 0.18 * wide);
    focal = 400 + 260 * wide;
    backdropKey = "";
  }

  function draw() {
    const ms = now(), minute = Math.floor(ms / 6e4), key = `${minute}/${W}/${H}/${dpr}`;
    if (key !== backdropKey) {
      backdropKey = key;
      sun = sunAt(ms); sky = palette(sun.alt); day = clamp((sun.alt + 8) / 16); night = 1 - day;
      backdrop ||= document.createElement("canvas");
      backdrop.width = canvas.width; backdrop.height = canvas.height;
      const c = backdrop.getContext("2d");
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBackdrop(c);
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(backdrop, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    const t = sincePass(ms), front = t * SPEED, tail = front - LENGTH;
    // Ohne Bewegung steht der Zug am Bahnsteig.
    const running = !still.matches && front > 0 && tail < 900;
    const signalFirst = still.matches || tail < SIGNAL.z;
    const green = still.matches || (t < 0 ? t > -14 : front < SIGNAL.z);
    if (signalFirst) signal(g, green);
    if (still.matches) train(g, 15); else if (running) train(g, tail);
    if (!signalFirst) signal(g, green);
    clock(g, ms);
    traveller(g);
    return running;
  }

  let visible = true, frame = 0, last = 0;
  function loop(at) {
    frame = 0;
    const running = at - last < 15 ? true : ((last = at), draw());
    if (!visible || document.hidden) return;
    if (still.matches) setTimeout(() => schedule(), 6e4 - (now() % 6e4) + 20);
    else if (running || Math.abs(sincePass(now())) < 1.5) schedule();
    else setTimeout(schedule, 60);
  }
  function schedule() { frame ||= requestAnimationFrame(loop); }

  new ResizeObserver(() => { measure(); draw(); }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) schedule(); }).observe(canvas);
  document.addEventListener("visibilitychange", schedule);
  still.addEventListener("change", schedule);
})();
