// Takt – Web-Ansicht geteilter Reisen (#45).
//
// Liest das Token aus dem Fragment (#<token>, erreicht den Webserver nie) und lädt die Reise von der
// Edge Function share-web. Die Seite braucht kein Konto und speichert nichts im Browser.
// Fortschritt und geschätzte Position rechnet sie zwischen zwei Abrufen selbst weiter: Phasen wie der
// Server (supabase/functions/_shared/share_position.ts), Position entlang der Gleise wie die App
// (ios/Takt/Models/TripRoute.swift). Den GPS-Standort liefert nur der Server, und nur ab Reiseantritt.
// Streckenverlauf und Profilbild fragt die Seite nur bei Bedarf an (`shapes`, `avatar`).
//
// #demo (auch #demo=before, #demo=transfer, #demo=arrived) zeigt eine Beispielreise ohne Netz.

"use strict";

(() => {
  const API = "https://mgwxushgsidhmwtbmzxz.supabase.co/functions/v1/share-web";
  const POLL_MS = 20_000;
  const TZ = "Europe/Berlin";
  const GPS_MAX_AGE_MS = 10 * 60_000;
  const TOKEN = /^[A-Za-z0-9_-]{43}$/;

  const fmtTime = new Intl.DateTimeFormat("de-DE", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  const fmtDay = new Intl.DateTimeFormat("de-DE", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" });
  const fmtKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  const pct = (p) => `${Math.round(p * 100)} %`;

  const S = {
    token: null,
    demo: null,
    data: null,
    offset: 0, // Serverzeit − lokale Zeit
    view: "map",
    map: null,
    routeLayer: null,
    marker: null,
    accuracy: null,
    fitted: false,
    expanded: new Set(),
    timer: null,
    failures: 0,
    dead: false,
    version: 0,
    lastKey: null,
    shapes: null, // Streckenverlauf je Abschnitt ([[lat, lon]] oder null)
    shapesFor: null, // Abschnitte, zu denen `shapes` passt
    avatarVersion: null,
    avatarUrl: null,
    segCache: null,
    live: null, // Linien des aktuellen Abschnitts (gefahren/voraus), jede Sekunde nachgeführt
    revealed: false,
    markerKey: null,
  };
  const now = () => Date.now() + S.offset;

  // -------------------------------------------------------------------------
  // DOM-Helfer (kein innerHTML für Daten: Namen kommen vom Besitzer)
  // -------------------------------------------------------------------------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "style") el.setAttribute("style", v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    append(el, children);
    return el;
  }
  function append(el, children) {
    for (const c of children.flat(3)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }
  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(paths, size = 16, stroke = "currentColor") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", size);
    svg.setAttribute("height", size);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", stroke);
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const d of [].concat(paths)) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.append(p);
    }
    return svg;
  }
  const ICONS = {
    walk: ["M13 4a1.5 1.5 0 1 0 0-.01", "M10 21l2-6 3 3v3", "M8 12l3-4 3 2 3 1", "M11 8l-1 5"],
    swap: ["M7 7h11l-3-3", "M17 17H6l3 3"],
    pin: ["M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z", "M12 10a1.5 1.5 0 1 0 0-.01"],
    train: ["M7 15V6a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2z", "M7 11h10", "M9 21l1.5-4M15 21l-1.5-4"],
    lock: ["M6 11h12v9H6z", "M8 11V8a4 4 0 0 1 8 0v3"],
    phone: ["M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M11 18h2"],
    chevron: ["M6 9l6 6 6-6"],
    arrow: ["M5 12h14", "M13 6l6 6-6 6"],
    warn: ["M12 4l9 16H3z", "M12 10v4", "M12 17v.01"],
    radio: ["M12 12v.01", "M8.5 8.5a5 5 0 0 0 0 7", "M15.5 8.5a5 5 0 0 1 0 7", "M5.6 5.6a9 9 0 0 0 0 12.8", "M18.4 5.6a9 9 0 0 1 0 12.8"],
    clock: ["M12 7v5l3 2", "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z"],
    nav: ["M3 11l18-8-8 18-2-8z"],
  };

  // -------------------------------------------------------------------------
  // Formatierung
  // -------------------------------------------------------------------------

  const ms = (iso) => (iso ? new Date(iso).getTime() : NaN);
  const time = (t) => (Number.isFinite(t) ? fmtTime.format(t) : "–");
  function relDay(t) {
    const key = fmtKey.format(t);
    const today = fmtKey.format(now());
    const day = 86_400_000;
    if (key === today) return "heute";
    if (key === fmtKey.format(now() + day)) return "morgen";
    if (key === fmtKey.format(now() - day)) return "gestern";
    return fmtDay.format(t);
  }
  function countdown(delta) {
    const min = Math.max(0, Math.round(delta / 60_000));
    if (min < 1) return "unter 1 min";
    if (min < 60) return `${min} min`;
    const hrs = Math.floor(min / 60), rest = min % 60;
    return rest ? `${hrs} h ${String(rest).padStart(2, "0")} min` : `${hrs} h`;
  }
  /** Kurz für die Kacheln: „12 min“, „2 h 32“. */
  function countdownShort(delta) {
    const min = Math.max(0, Math.round(delta / 60_000));
    if (min < 60) return min < 1 ? "<1 min" : `${min} min`;
    return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
  }
  function duration(a, b) {
    const min = Math.round((b - a) / 60_000);
    if (!Number.isFinite(min)) return "";
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
  }
  const ago = (t) => {
    const min = Math.round((now() - t) / 60_000);
    return min < 1 ? "gerade eben" : `vor ${min} min`;
  };
  const stationName = (ref) => (ref && ((ref.db_name || "").trim() || ref.name)) || "–";
  const shortName = (name) => String(name || "").replace(/ Hbf\b/, "");
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const ownerLabel = () => (S.data && S.data.owner_name) || null;
  /** Link für die App, aus dem eigenen Token gebaut (nie eine URL aus der Antwort). */
  const appUrl = () => (S.token ? `takt://share/${S.token}` : "#");

  // -------------------------------------------------------------------------
  // Verspätungen wie in der App: gemeldet (live) oder Prognose (≈)
  // -------------------------------------------------------------------------

  const depLive = (leg) => Math.max(0, num(leg.departure_delay_min) ?? 0);
  function depDelay(leg) {
    if (num(leg.departure_delay_min) != null) return { min: depLive(leg), live: true };
    return { min: Math.max(0, num(leg.predicted_delay_min) ?? 0), live: false };
  }
  function arrDelay(leg) {
    if (num(leg.arrival_delay_min) != null) return { min: Math.max(0, leg.arrival_delay_min), live: true };
    const forecast = num(leg.predicted_arrival_delay_min) ?? num(leg.predicted_delay_min) ?? 0;
    return { min: Math.max(0, forecast, depLive(leg)), live: false };
  }
  /** Für Fortschritt und Karte: nur gemeldete Abfahrt, Ankunft mit Prognose (`departureDelay`/`arrivalDelay` des Servers). */
  const expDep = (leg) => ms(leg.departure) + depLive(leg) * 60_000;
  const expArr = (leg) => ms(leg.arrival) + arrDelay(leg).min * 60_000;

  /** `stopDelay` des Servers: eigene Echtzeit, sonst anteilig zwischen gemeldeten Werten davor und danach. */
  function stopDelay(leg, index, departure) {
    const stops = Array.isArray(leg.stops) ? leg.stops : [];
    const stop = stops[index];
    if (!stop) return depLive(leg);
    const own = (s, dep) => {
      if (!s || s.cancelled === true) return null;
      return dep ? num(s.departure_delay_min) ?? num(s.arrival_delay_min) : num(s.arrival_delay_min) ?? num(s.departure_delay_min);
    };
    const mine = own(stop, departure);
    if (mine != null) return Math.max(0, mine);
    const at = departure ? stop.departure || stop.arrival : stop.arrival || stop.departure;
    if (!at) return depLive(leg);
    let before = { time: ms(leg.departure), delay: depLive(leg) };
    for (const s of stops.slice(0, index).reverse()) {
      const d = own(s, true), t = s && (s.departure || s.arrival);
      if (d != null && t) { before = { time: ms(t), delay: Math.max(0, d) }; break; }
    }
    const arrived = num(leg.arrival_delay_min);
    let after = { time: ms(leg.arrival), delay: arrived != null ? Math.max(0, arrived) : depLive(leg) };
    for (const s of stops.slice(index + 1)) {
      const d = own(s, false), t = s && (s.arrival || s.departure);
      if (d != null && t) { after = { time: ms(t), delay: Math.max(0, d) }; break; }
    }
    const span = after.time - before.time;
    if (span <= 0) return before.delay;
    const share = Math.min(1, Math.max(0, (ms(at) - before.time) / span));
    return Math.round(before.delay + (after.delay - before.delay) * share);
  }

  const coords = (s) => {
    const lat = num(s && s.lat), lon = num(s && s.lon);
    return lat == null || lon == null ? null : [lat, lon];
  };

  /** Ein- und Ausstieg und Zwischenhalte (ohne entfallene) mit erwarteten Zeiten, wie `routePoints` im Server. */
  function routePoints(leg) {
    const dep = expDep(leg), arr = expArr(leg);
    if (!Number.isFinite(dep) || !Number.isFinite(arr)) return [];
    const pts = [{ name: stationName(leg.from), pos: coords(leg.from), arr: dep, dep, kind: "from" }];
    (Array.isArray(leg.stops) ? leg.stops : []).forEach((s, i) => {
      if (!s || s.cancelled === true) return;
      const a = ms(s.arrival || s.departure) + stopDelay(leg, i, !s.arrival) * 60_000;
      const d = ms(s.departure || s.arrival) + stopDelay(leg, i, !!s.departure) * 60_000;
      if (!Number.isFinite(a) || !Number.isFinite(d)) return;
      pts.push({ name: stationName(s), pos: coords(s), arr: a, dep: Math.max(a, d), kind: "stop" });
    });
    pts.push({ name: stationName(leg.to), pos: coords(leg.to), arr, dep: arr, kind: "to" });
    for (let i = 1; i < pts.length; i++) {
      pts[i].arr = Math.max(pts[i].arr, pts[i - 1].dep);
      pts[i].dep = Math.max(pts[i].dep, pts[i].arr);
    }
    return pts;
  }

  // ---------- Zuggattung und Farbe wie in der App (TrainKind) ----------

  const KIND_CODES = {
    high: ["ICE", "ECE", "TGV", "THA", "ES", "EST", "RJX", "FR"],
    ic: ["IC", "EC", "ICD", "IR", "D", "RJ", "WB"],
    night: ["NJ", "EN", "ICN"],
    flix: ["FLX"],
    re: ["RE", "IRE", "MEX", "ME", "REX", "NRE"],
    rb: ["RB", "R", "NRB", "ARV", "BRB", "ERB", "NWB", "VIA", "AG", "ALX", "HLB", "MRB", "ODEG", "EB", "BOB", "VBG", "WFB", "NX", "TLX", "RT"],
    s: ["S", "RS", "SBAHN"],
    urban: ["U", "STB", "STR", "TRAM", "T", "BUS", "SB", "NE", "SEV", "AST", "FÄHRE"],
  };
  const KIND_BY_CODE = {};
  for (const [kind, codes] of Object.entries(KIND_CODES)) for (const c of codes) KIND_BY_CODE[c] = kind;
  /** Kennzeichen (bg/fg) und Linienfarbe: ICE weiß, IC grau, RE rot, RB gelb, S grün … */
  const KIND_STYLE = {
    high: { bg: "#eef1f6", fg: "#0a0c10" },
    ic: { bg: "#9aa2b3", fg: "#0a0c10" },
    night: { bg: "#5157c9", fg: "#ffffff" },
    flix: { bg: "#73d700", fg: "#0a1a00" },
    re: { bg: "#ec0016", fg: "#ffffff" },
    rb: { bg: "#ffd800", fg: "#0a0c10" },
    s: { bg: "#408335", fg: "#ffffff" },
    urban: { bg: "#2a3142", fg: "#b4bbca", line: "#8a93a6" },
    other: { bg: "#2a3142", fg: "#b4bbca", line: "#8a93a6" },
  };
  function trainKind(leg) {
    const kind = KIND_BY_CODE[String((leg && leg.category) || "").trim().toUpperCase()] || "other";
    return kind === "other" && leg && leg.long_distance ? "ic" : kind;
  }
  const kindStyle = (leg) => KIND_STYLE[trainKind(leg)];
  const lineColor = (leg) => { const k = kindStyle(leg); return k.line || k.bg; };

  // ---------- Geometrie: Strecke entlang der Gleise (wie TripRoute in der App) ----------

  const lerp = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  const scaleX = (lat) => 111_320 * Math.cos((lat * Math.PI) / 180);
  const meters = (a, b) => Math.hypot((b[1] - a[1]) * scaleX((a[0] + b[0]) / 2), (b[0] - a[0]) * 110_540);
  /** Lot von c auf a–b in einer lokalen Ebene: Anteil (0…1) und Abstand in Metern. */
  function project(c, a, b) {
    const mx = scaleX(a[0]), my = 110_540;
    const bx = (b[1] - a[1]) * mx, by = (b[0] - a[0]) * my;
    const cx = (c[1] - a[1]) * mx, cy = (c[0] - a[0]) * my;
    const len = bx * bx + by * by;
    const f = len > 0 ? Math.min(1, Math.max(0, (cx * bx + cy * by) / len)) : 0;
    return [f, Math.hypot(cx - f * bx, cy - f * by)];
  }

  /** Google-Polyline (Genauigkeit 1e-5), wie `encodePolyline` im Server. Kaputte Eingaben ergeben []. */
  function decodePolyline(str) {
    if (typeof str !== "string" || str.length > 200_000) return [];
    const out = [];
    let i = 0, lat = 0, lon = 0;
    const next = () => {
      let result = 0, shift = 0, b;
      do {
        if (i >= str.length) return null;
        b = str.charCodeAt(i++) - 63;
        if (b < 0 || b > 63) return null;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && shift < 35);
      return result & 1 ? ~(result >> 1) : result >> 1;
    };
    while (i < str.length) {
      const dLat = next(), dLon = next();
      if (dLat == null || dLon == null) return [];
      lat += dLat; lon += dLon;
      out.push([lat / 1e5, lon / 1e5]);
    }
    return out.every((p) => Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180) ? out : [];
  }

  /** Letzter Index mit cum[i] <= d (binäre Suche), höchstens points.length − 2. */
  function segmentIndex(seg, d) {
    let lo = 0, hi = seg.cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (seg.cum[mid] <= d) lo = mid; else hi = mid;
    }
    return Math.max(0, Math.min(lo, seg.points.length - 2));
  }
  function pointAt(seg, d) {
    const pts = seg.points;
    if (!pts.length) return null;
    if (pts.length < 2 || d <= 0) return pts[0];
    if (d >= seg.length) return pts[pts.length - 1];
    const i = segmentIndex(seg, d);
    const span = seg.cum[i + 1] - seg.cum[i];
    return lerp(pts[i], pts[i + 1], span > 0 ? (d - seg.cum[i]) / span : 0);
  }
  /** Gefahrener Teil bis d und der Rest, beide mit dem Punkt dazwischen. */
  function splitAt(seg, d) {
    const pts = seg.points;
    if (pts.length < 2 || d <= 0) return [[], pts];
    if (d >= seg.length) return [pts, []];
    const i = segmentIndex(seg, d), mid = pointAt(seg, d);
    return [pts.slice(0, i + 1).concat([mid]), [mid].concat(pts.slice(i + 1))];
  }
  /** Nächster Punkt auf der Strecke ab Stützpunkt `from`: Meter ab Beginn und Abstand. */
  function snap(seg, c, from = 0) {
    const pts = seg.points;
    if (!pts.length) return null;
    if (pts.length < 2) return { distance: 0, offset: meters(pts[0], c) };
    let best = null;
    for (let i = Math.max(0, Math.min(from, pts.length - 2)); i < pts.length - 1; i++) {
      const [f, offset] = project(c, pts[i], pts[i + 1]);
      if (!best || offset < best.offset) best = { distance: seg.cum[i] + f * (seg.cum[i + 1] - seg.cum[i]), offset };
    }
    return best;
  }

  /** Abschnitt mit Verlauf (Gleise, sonst Luftlinien zwischen den Halten) und Halten in Metern ab Beginn. */
  function buildSegment(leg, shape) {
    const route = routePoints(leg);
    const rails = Array.isArray(shape) && shape.length >= 2;
    const raw = rails ? shape : route.map((r) => r.pos).filter(Boolean);
    const points = raw.filter((p, i) => i === 0 || p[0] !== raw[i - 1][0] || p[1] !== raw[i - 1][1]);
    const cum = [];
    let sum = 0;
    points.forEach((p, i) => { if (i) sum += meters(points[i - 1], p); cum.push(sum); });
    const seg = { leg, kind: trainKind(leg), color: lineColor(leg), cancelled: leg.cancelled === true, rails, points, cum, length: sum, stops: [] };
    // Halte der Reihe nach auf die Strecke legen (nie rückwärts), Ein- und Ausstieg an die Enden.
    const known = [];
    let vertex = 0, last = 0;
    route.forEach((r, i) => {
      if (i === 0) known.push(0);
      else if (i === route.length - 1) known.push(seg.length);
      else if (r.pos && points.length) {
        const d = Math.max(last, snap(seg, r.pos, vertex).distance);
        while (vertex < cum.length - 1 && cum[vertex + 1] <= d) vertex++;
        known.push(d);
        last = d;
      } else known.push(null);
    });
    // Halte ohne Koordinaten: nach Zeit zwischen die Nachbarn mit bekannter Lage.
    seg.stops = route.map((r, i) => {
      let distance = known[i];
      if (distance == null) {
        let b = i - 1; while (b > 0 && known[b] == null) b--;
        let a = i + 1; while (a < known.length - 1 && known[a] == null) a++;
        const d0 = known[b] ?? 0, d1 = known[a] ?? seg.length;
        const t0 = route[b].dep, t1 = route[a].arr;
        distance = t1 > t0 ? d0 + (d1 - d0) * Math.min(1, Math.max(0, (r.arr - t0) / (t1 - t0))) : d0;
      }
      return { ...r, distance };
    });
    return seg;
  }

  /** Abschnitte der Reise, neu nur bei neuen Daten oder neuem Streckenverlauf. */
  function segmentsFor(trip) {
    const c = S.segCache;
    if (c && c.trip === trip && c.shapes === S.shapes) return c.segments;
    const segments = (trip.legs || []).map((leg, i) => buildSegment(leg, S.shapes && S.shapes[i]));
    S.segCache = { trip, shapes: S.shapes, segments };
    return segments;
  }

  /** Meter auf dem Abschnitt zur Zeit t: zwischen zwei Halten nach Zeitanteil, am Halt während des Aufenthalts. */
  function distanceAt(seg, t) {
    const stops = seg.stops;
    if (!stops.length || t <= stops[0].dep) return 0;
    for (let i = 1; i < stops.length; i++) {
      const prev = stops[i - 1], next = stops[i];
      if (t < next.arr) {
        const span = next.arr - prev.dep;
        const f = span > 0 ? Math.min(1, Math.max(0, (t - prev.dep) / span)) : 1;
        return prev.distance + f * (next.distance - prev.distance);
      }
      if (t <= next.dep) return next.distance;
    }
    return seg.length;
  }

  /** `tripProgress` des Servers, die Position aber entlang der Gleise. Vor der Abfahrt und nach der Ankunft keine. */
  function progress(trip, t) {
    const legs = (trip.legs || []).filter(Boolean);
    const start = legs.length ? expDep(legs[0]) : NaN;
    const end = legs.length ? expArr(legs[legs.length - 1]) : NaN;
    const base = { start, end, leg: null, next: null, fraction: null, estimate: null, distance: null };
    if (!Number.isFinite(start) || !Number.isFinite(end) || trip.status === "completed" || t >= end) {
      return { ...base, phase: trip.status === "cancelled" ? "cancelled" : "arrived" };
    }
    if (trip.status === "cancelled") return { ...base, phase: "cancelled" };
    const cancelled = legs.findIndex((l) => l.cancelled === true);
    if (cancelled >= 0) return { ...base, phase: "cancelled", leg: cancelled };
    if (t < start) return { ...base, phase: "before" };
    const fraction = Math.min(1, Math.max(0, (t - start) / Math.max(1, end - start)));
    const segments = segmentsFor(trip);
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i], dep = expDep(leg), arr = expArr(leg), seg = segments[i];
      if (!(t < arr)) continue;
      if (t >= dep) {
        const distance = distanceAt(seg, t);
        const next = seg.stops.slice(1).find((p) => p.arr > t) || null;
        return {
          ...base, phase: "riding", leg: i, fraction, distance,
          next: next && { name: next.name, at: next.arr }, estimate: pointAt(seg, distance) || coords(leg.from),
        };
      }
      return {
        ...base, phase: "transfer", leg: i, fraction,
        next: { name: stationName(leg.from), at: dep },
        estimate: coords(leg.from) || seg.points[0] || coords(legs[i - 1] && legs[i - 1].to),
      };
    }
    return { ...base, phase: "arrived" };
  }

  /** Höchstens so weit neben den Gleisen wird ein GPS-Standort auf die Strecke gelegt (wie in der App). */
  const SNAP_LIMIT_M = 600;

  /** Position jetzt: GPS vom Server (frisch, nur unterwegs, nahe der Strecke auf die Gleise gelegt), sonst die Schätzung. */
  function currentPosition(p) {
    if (p.phase === "before" || p.phase === "arrived") return null;
    const pos = S.data.position;
    if (pos && pos.source === "gps" && num(pos.lat) != null && num(pos.lon) != null && now() - ms(pos.recorded_at) <= GPS_MAX_AGE_MS) {
      const raw = [pos.lat, pos.lon];
      const gps = { source: "gps", latlng: raw, raw, accuracy: num(pos.accuracy_m), at: ms(pos.recorded_at), leg: p.leg, distance: p.distance };
      const seg = p.phase === "riding" && segmentsFor(S.data.trip)[p.leg];
      const snapped = seg && seg.points.length > 1 ? snap(seg, raw) : null;
      if (snapped && snapped.offset <= SNAP_LIMIT_M) {
        gps.latlng = pointAt(seg, snapped.distance);
        gps.distance = snapped.distance;
      }
      return gps;
    }
    if (p.estimate && p.phase !== "cancelled") return { source: "estimate", latlng: p.estimate, leg: p.leg, distance: p.distance };
    return null;
  }

  // -------------------------------------------------------------------------
  // Laden
  // -------------------------------------------------------------------------

  /** Kennung der Abschnitte: Ändert sie sich (neue Verbindung), lädt die Seite den Verlauf neu. */
  const legsKey = (trip) => (trip.legs || []).map((l) => `${l.from && l.from.id}|${l.to && l.to.id}|${l.train}`).join(";");

  function inLiveWindow(trip) {
    const dep = ms(trip.departure_at), arr = ms(trip.arrival_at) + Math.max(0, trip.predicted_delay_min || 0) * 60_000;
    return trip.status === "planned" && dep - now() < 6 * 3600_000 && arr - now() > -3600_000;
  }

  async function load() {
    if (S.demo) {
      apply(demoPayload(S.demo));
      return;
    }
    const refresh = !S.data || inLiveWindow(S.data.trip);
    // Verlauf einmal (und wieder, wenn sich die Züge ändern), Profilbild nur bei neuer Version.
    const shapes = !S.data || S.shapesFor !== legsKey(S.data.trip);
    const avatar = !S.data || (S.data.owner_avatar != null && S.data.owner_avatar !== S.avatarVersion);
    let res;
    try {
      res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: S.token, refresh, ...(shapes ? { shapes: true } : {}), ...(avatar ? { avatar: true } : {}) }),
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    } catch {
      return failed("Keine Verbindung – neuer Versuch gleich");
    }
    let body = null;
    try { body = await res.json(); } catch { /* leer */ }
    if (res.status === 404 || res.status === 410) {
      stop();
      return fatal(res.status === 410 ? "Freigabe beendet" : "Link ungültig",
        (body && body.error) || "Diese Reise ist nicht (mehr) geteilt.");
    }
    if (!res.ok || !body || !body.trip) return failed("Laden fehlgeschlagen – neuer Versuch gleich");
    apply(body);
  }

  function apply(body) {
    S.failures = 0;
    S.offset = ms(body.server_time) - Date.now() || 0;
    S.data = body;
    if (Array.isArray(body.shapes)) {
      S.shapes = body.trip.legs.map((_, i) => decodePolyline(body.shapes[i]));
      S.shapesFor = legsKey(body.trip);
    }
    if (body.owner_avatar == null) {
      S.avatarVersion = null;
      S.avatarUrl = null;
    } else if (body.avatar !== undefined) {
      const img = body.avatar && body.avatar.image;
      const ok = typeof img === "string" && img.length < 300_000 && /^[A-Za-z0-9+/]+=*$/.test(img);
      S.avatarUrl = ok ? `data:image/jpeg;base64,${img}` : null;
      S.avatarVersion = body.owner_avatar;
    }
    S.version++;
    document.getElementById("banner").hidden = true;
    document.getElementById("state").hidden = true;
    render();
  }

  function failed(message) {
    S.failures++;
    if (!S.data) {
      if (S.failures >= 3) fatal("Reise lässt sich nicht laden", "Bitte prüfe deine Verbindung und lade die Seite neu.");
      return;
    }
    const banner = document.getElementById("banner");
    banner.textContent = message;
    banner.hidden = false;
  }

  function fatal(title, text) {
    S.dead = true;
    stop();
    document.querySelector(".tabs").hidden = true;
    const state = document.getElementById("state");
    state.hidden = false;
    state.replaceChildren(h("div", { class: "state-box" },
      h("div", { class: "brand-mark", style: "width:48px;height:48px;border-radius:15px;margin:0 auto" },
        icon(["M5 8h14", "M12 8v11"], 26, "#062a1b")),
      h("h1", { text: title }),
      h("p", { text }),
      h("p", { class: "note", text: "Geteilte Reisen sind nur sichtbar, solange die Freigabe läuft." })));
  }

  function schedule() {
    stop();
    S.timer = setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
  }
  function stop() {
    if (S.timer) clearInterval(S.timer);
    S.timer = null;
  }

  // -------------------------------------------------------------------------
  // Darstellung
  // -------------------------------------------------------------------------

  /**
   * Jede Sekunde: Position auf der Karte. Alles andere nur bei neuen Daten, neuer Phase oder alle 15 s,
   * damit Fokus, Tooltips und Scrollposition stehen bleiben.
   */
  function render(force) {
    if (!S.data) return;
    const trip = S.data.trip;
    const t = now();
    const p = progress(trip, t);
    const key = `${S.version}|${p.phase}|${p.leg}|${p.next ? p.next.name : ""}|${Math.floor(t / 15_000)}`;
    if (force || key !== S.lastKey) {
      S.lastKey = key;
      const owner = ownerLabel();
      const by = document.getElementById("shared-by");
      const label = owner ? `Geteilt von ${owner}` : "Geteilte Reise";
      if (by.dataset.key !== `${label}|${S.avatarVersion}`) {
        by.dataset.key = `${label}|${S.avatarVersion}`;
        by.replaceChildren(owner || S.avatarUrl ? avatarNode("top", 22) : null,
          owner ? h("span", null, h("span", { class: "by-prefix", text: "Geteilt von " }), owner) : h("span", { text: label }));
      }
      document.title = `${shortName(trip.from_station_name)} → ${shortName(trip.to_station_name)} · Takt`;
      renderDetails(trip, p);
      renderMapCard(trip, p);
      renderRoute(trip, p);
    }
    renderPosition(p);
  }

  const PHASE_LABEL = { before: "Geplant", riding: "Unterwegs", transfer: "Umstieg", arrived: "Angekommen", cancelled: "Ausfall" };

  function statusRow(trip, p) {
    const active = p.phase === "before" || p.phase === "riding" || p.phase === "transfer";
    const last = trip.legs[trip.legs.length - 1];
    const d = last ? arrDelay(last) : { min: 0, live: false };
    return h("div", { class: "row" },
      active ? h("span", { class: "live-dot", "aria-hidden": "true" }) : null,
      h("span", { class: `eyebrow ${active ? "accent" : ""}`, text: PHASE_LABEL[p.phase] }),
      h("span", { class: "spacer" }),
      p.phase === "cancelled" ? h("span", { class: "badge bad", text: "Ausfall" }) : delayBadge(d, "an"));
  }

  function delayBadge(d, suffix) {
    if (d.min <= 0) return h("span", { class: "badge ok", text: d.live ? "pünktlich" : "≈ pünktlich" });
    const cls = d.min >= 6 ? "bad" : "warn";
    return h("span", { class: `badge ${cls}`, title: d.live ? "gemeldet" : "Prognose" },
      `${d.live ? "" : "≈ "}+${d.min} min${suffix ? " " + suffix : ""}`);
  }

  function delta(d) {
    if (d.min <= 0) return d.live ? h("span", { class: "delta", style: "color:var(--accent)", text: "+0" }) : null;
    return h("span", { class: "delta", style: `color:var(--${d.min >= 6 ? "danger" : "warning"})`, title: d.live ? "gemeldet" : "Prognose",
      text: `${d.live ? "" : "≈"}+${d.min}` });
  }

  function heroTime(planned, d) {
    const expected = planned + d.min * 60_000;
    return h("div", { class: "hero-time num" },
      d.min > 0 ? h("span", { class: "was", text: time(planned) }) : null,
      h("span", { style: d.min >= 6 ? "color:var(--danger)" : d.min > 0 ? "color:var(--warning)" : null, text: time(expected) }));
  }

  function renderDetails(trip, p) {
    const root = document.getElementById("details");
    const first = trip.legs[0], last = trip.legs[trip.legs.length - 1];
    const parts = [];
    const active = p.phase === "before" || p.phase === "riding" || p.phase === "transfer";

    // Kopf
    const depD = first ? depDelay(first) : { min: 0, live: false };
    const arrD = last ? arrDelay(last) : { min: 0, live: false };
    const t = now();
    let tileA;
    if (p.phase === "before") tileA = tile("Abfahrt in", countdownShort(p.start - t), "var(--accent)", depD.live ? null : depD.min > 0 ? `Prognose +${depD.min}` : null);
    else if (p.phase === "riding" || p.phase === "transfer") tileA = tile("Ankunft in", countdownShort(p.end - t), "var(--accent)");
    else tileA = tile("Dauer", duration(ms(trip.departure_at), ms(trip.arrival_at)));
    const lastPlatform = last && (last.arrival_platform || "–");
    const platformChanged = last && last.arrival_platform && last.planned_arrival_platform && last.arrival_platform !== last.planned_arrival_platform;
    parts.push(h("section", { class: `card ${active ? "live" : ""}` },
      statusRow(trip, p),
      h("div", { class: "note", style: "margin-top:8px", text: `${capital(relDay(ms(trip.departure_at)))} · ${trip.transfers === 0 ? "direkt" : trip.transfers === 1 ? "1 Umstieg" : `${trip.transfers} Umstiege`}${trip.distance_km ? ` · ${Math.round(trip.distance_km)} km` : ""}` }),
      h("div", { class: "hero-route" },
        h("div", { class: "hero-end" }, heroTime(ms(first && first.departure), depD), h("div", { class: "hero-station", text: trip.from_station_name })),
        h("div", { class: "hero-mid" }, icon(ICONS.arrow, 18), duration(ms(trip.departure_at), ms(trip.arrival_at))),
        h("div", { class: "hero-end right" }, heroTime(ms(last && last.arrival), arrD), h("div", { class: "hero-station", text: trip.to_station_name }))),
      p.fraction != null ? h("div", { class: "progress", role: "progressbar", "aria-valuenow": Math.round(p.fraction * 100), "aria-valuemin": 0, "aria-valuemax": 100, "aria-label": "Fortschritt der Reise" },
        h("div", { style: `width:${(p.fraction * 100).toFixed(1)}%` })) : null,
      h("div", { class: "tiles", style: "margin-top:14px" },
        tileA,
        tile("Ankunft", time(p.end), arrD.min >= 6 ? "var(--danger)" : null, arrD.live ? null : arrD.min > 0 ? "Prognose" : null),
        tile(platformChanged ? "Gleis neu" : "Ank.-Gleis", lastPlatform, platformChanged ? "var(--danger)" : null)),
      liveLine(trip)));

    // Prognose
    parts.push(forecastCard(trip));

    // Abschnitte mit Umstiegen
    trip.legs.forEach((leg, i) => {
      if (i > 0) parts.push(transferCard(trip.legs[i - 1], leg));
      parts.push(legCard(leg, i, p));
    });

    // Standort, App, Hinweise
    parts.push(locationNotice(p));
    parts.push(appCard());
    const expires = ms(S.data.expires_at);
    parts.push(h("p", { class: "footer-note" },
      `Nur ansehen · sichtbar bis ${relDay(expires)} ${time(expires)} oder bis die Freigabe endet. Sitzplatz, Ticketpreis und Tagebuch bleiben privat. `,
      "Daten: VRR, DB OpenBoards. Karte: © ",
      h("a", { href: "https://www.openstreetmap.org/copyright", rel: "noopener noreferrer", target: "_blank", text: "OpenStreetMap" }),
      "-Mitwirkende."));

    const scroll = root.parentElement.scrollTop;
    root.replaceChildren(...parts);
    root.parentElement.scrollTop = scroll;
  }

  const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function tile(label, value, color, note) {
    return h("div", { class: "tile" },
      h("div", { class: "tile-label", text: label }),
      h("div", { class: "tile-value", style: color ? `color:${color}` : null, text: value }),
      note ? h("div", { class: "tile-note", text: note }) : null);
  }

  function liveLine(trip) {
    const hasRealtime = trip.legs.some((l) => l.realtime === true || num(l.departure_delay_min) != null);
    const updated = ms(trip.live_updated_at);
    let text;
    if (!trip.legs.some((l) => l.journey_number != null)) text = "Ohne Live-Daten";
    else if (Number.isFinite(updated)) text = `${hasRealtime ? "Live" : "Noch keine Echtzeitmeldung"} · aktualisiert ${time(updated)}`;
    else text = "Live-Daten ab 6 Stunden vor Abfahrt";
    return h("div", { class: "liveline" }, icon(hasRealtime ? ICONS.radio : ICONS.clock, 13), text);
  }

  const SOURCE = {
    realtime: () => "Echtzeit",
    history: (days) => (days ? `Verspätungshistorie des Zuges (${days} Tage)` : "Verspätungshistorie des Zuges"),
    category: () => "Verspätungen der Zuggattung",
    default: () => "Standardwerte",
  };

  function forecastCard(trip) {
    const facts = [];
    const last = trip.legs[trip.legs.length - 1];
    const arrD = last ? arrDelay(last) : { min: 0, live: false };
    facts.push(fact(arrD.min > 0 ? `${arrD.live ? "" : "≈ "}+${arrD.min} min` : arrD.live ? "pünktlich" : "≈ pünktlich",
      arrD.live ? "Verspätung am Ziel (gemeldet)" : "erwartete Verspätung am Ziel"));
    if (num(trip.on_time_probability) != null) facts.push(fact(pct(trip.on_time_probability), "kommt höchstens 5 min später an"));
    const transfers = num(trip.transfer_success_probability) ?? (trip.transfers > 0 ? num(trip.connection_probability) : null);
    if (trip.transfers > 0 && transfers != null) facts.push(fact(pct(transfers), trip.transfers === 1 ? "Anschluss klappt" : "alle Anschlüsse klappen", probColor(transfers)));
    if (num(trip.cancellation_probability) != null) facts.push(fact(pct(trip.cancellation_probability), "Ausfallrisiko"));
    const source = SOURCE[trip.forecast_source];
    return h("section", { class: "card" },
      h("div", { class: "eyebrow", text: "Prognose" }),
      h("div", { class: "facts", style: "margin-top:10px" }, facts),
      h("p", { class: "note", style: "margin:10px 0 0" },
        source ? `Grundlage: ${source(trip.forecast_history_days)}. ` : "",
        trip.few_data ? "Wenige Daten, die Prognose ist unsicher. " : "",
        "Werte mit ≈ sind Prognosen, ohne ≈ gemeldete Echtzeit."));
  }

  function fact(value, label, color) {
    return h("div", { class: "fact" },
      h("div", { class: "fact-value", style: color ? `color:${color}` : null, text: value }),
      h("div", { class: "fact-label", text: label }));
  }

  const probColor = (p) => (p >= 0.8 ? "var(--accent)" : p >= 0.6 ? "var(--warning)" : "var(--danger)");

  function platformCell(current, planned, label) {
    if (!current && !planned) return h("div", { class: "tl-platform" });
    const changed = current && planned && current !== planned;
    return h("div", { class: `tl-platform ${changed ? "changed" : ""}` },
      h("b", { text: current || planned }),
      changed ? h("span", { class: "was", text: `Gl. ${planned}` }) : label);
  }

  function legCard(leg, index, p) {
    const t = now();
    const riding = p.phase === "riding" && p.leg === index;
    const done = expArr(leg) <= t && !leg.cancelled;
    const depD = depDelay(leg), arrD = arrDelay(leg);
    const stops = (Array.isArray(leg.stops) ? leg.stops : []).filter(Boolean);
    const expanded = S.expanded.has(index) || (riding && !S.expanded.has(-index - 1));
    const rows = [];
    const passedDep = expDep(leg) <= t;
    rows.push(tlRow({
      time: ms(leg.departure), d: depD, name: stationName(leg.from), big: true,
      platform: platformCell(leg.platform, leg.planned_platform, "Gleis"), passed: passedDep, end: true,
    }));
    let nextMarked = false;
    if (expanded) {
      stops.forEach((s, i) => {
        const arr = ms(s.arrival || s.departure);
        const sd = { min: stopDelay(leg, i, !s.arrival), live: num(s.arrival_delay_min) != null || num(s.departure_delay_min) != null };
        const passed = arr + sd.min * 60_000 <= t;
        const here = riding && !passed && !nextMarked && !s.cancelled;
        if (here) nextMarked = true;
        rows.push(tlRow({
          time: arr, d: sd, name: stationName(s), cancelled: s.cancelled === true, small: true,
          platform: platformCell(s.platform, s.planned_platform), passed, here, railPassed: passed,
        }));
      });
    }
    rows.push(tlRow({
      time: ms(leg.arrival), d: arrD, name: stationName(leg.to), big: true, end: true,
      platform: platformCell(leg.arrival_platform, leg.planned_arrival_platform, "Gleis"), passed: done,
      here: riding && !nextMarked, railPassed: done,
    }));
    // Schiene zwischen Abfahrt und erstem Halt: grün, sobald abgefahren
    if (rows.length) rows[0].querySelector(".tl-rail").classList.toggle("passed", passedDep);

    const toggle = stops.length ? h("button", {
      class: "stops-toggle", type: "button", "aria-expanded": String(expanded),
      onclick: () => {
        if (expanded) { S.expanded.delete(index); if (riding) S.expanded.add(-index - 1); }
        else { S.expanded.add(index); S.expanded.delete(-index - 1); }
        render(true);
      },
    }, icon(ICONS.chevron, 14), expanded ? "Zwischenhalte ausblenden" : `${stops.length} Zwischenhalt${stops.length === 1 ? "" : "e"}`) : null;

    if (toggle) {
      rows.splice(1, 0, h("div", { class: "tl-row" }, h("div"), h("div", { class: `tl-rail ${passedDep ? "passed" : ""}` }),
        h("div", { class: "tl-station", style: "padding-bottom:4px" }, toggle), h("div")));
    }
    const timeline = h("div", { class: "timeline" }, rows);

    return h("section", { class: "card leg" },
      h("div", { class: "leg-head" },
        trainChip(leg),
        h("span", { class: "leg-dir", text: `nach ${shortName(stationName(leg.to))} · ${duration(ms(leg.departure), ms(leg.arrival))}` }),
        h("span", { class: "spacer" }),
        leg.cancelled ? h("span", { class: "badge bad", text: "fällt aus" }) : null,
        leg.overcrowding_reported ? h("span", { class: "badge warn", text: "Überbesetzung gemeldet" }) : null,
        riding ? h("span", { class: "badge ok", text: "hier unterwegs" }) : null),
      timeline);
  }

  /** Zugkennzeichen in der Farbe der Gattung, wie in der App. */
  function trainChip(leg) {
    const kind = trainKind(leg);
    const style = kind === "urban" || kind === "other" ? null : `background:${KIND_STYLE[kind].bg};color:${KIND_STYLE[kind].fg}`;
    return h("span", { class: "train-chip", style, text: leg.train || leg.category || "Zug" });
  }

  /**
   * Profilbild der teilenden Person (sonst Initiale). Je Stelle ein eigenes, wiederverwendetes Element,
   * damit das Bild beim Neuzeichnen nicht flackert.
   */
  function avatarNode(slot, size) {
    const owner = ownerLabel();
    const key = `${size}|${S.avatarUrl ? S.avatarVersion : ""}|${owner || ""}`;
    S.avatarNodes ||= {};
    const cached = S.avatarNodes[slot];
    if (cached && cached.key === key) return cached.el;
    const el = h("span", { class: "avatar", style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`, "aria-hidden": "true" },
      S.avatarUrl ? h("img", { src: S.avatarUrl, alt: "" }) : owner ? owner.trim().charAt(0).toUpperCase() : icon(ICONS.train, Math.round(size * 0.5), "#062a1b"));
    S.avatarNodes[slot] = { key, el };
    return el;
  }

  function tlRow(o) {
    const dotCls = ["tl-dot", o.end ? "end" : "", o.small ? "small" : "", o.passed ? "passed" : "", o.here ? "here" : ""].join(" ");
    return h("div", { class: "tl-row" },
      h("div", { class: "tl-time" },
        h("span", { class: `plan ${o.small ? "small" : ""}`, text: time(o.time) }),
        o.cancelled ? null : delta(o.d)),
      h("div", { class: `tl-rail ${o.railPassed ? "passed" : ""}` }, h("span", { class: dotCls })),
      h("div", { class: "tl-station" },
        h("div", { class: `name ${o.small ? "small" : ""} ${o.cancelled ? "cancelled" : ""}`, text: o.name }),
        o.cancelled ? h("div", { class: "sub", text: "Halt entfällt" }) : null),
      o.platform);
  }

  function transferCard(prev, next) {
    const station = stationName(next.from);
    const buffer = num(next.transfer_buffer_min);
    const walk = num(next.walk_min);
    const prob = num(next.transfer_probability);
    const subs = [];
    const arrPl = prev.arrival_platform || prev.planned_arrival_platform;
    const depPl = next.platform || next.planned_platform;
    if (arrPl || depPl) subs.push(`Gleis ${arrPl || "?"} → ${depPl || "?"}`);
    if (walk) subs.push(`${walk} min Fußweg`);
    const source = next.transfer_source && SOURCE[next.transfer_source];
    const risky = prob != null && prob < 0.6;
    return h("section", { class: "transfer" },
      h("div", { class: "transfer-icon", style: `background:${risky ? "var(--danger-bg)" : "var(--info-bg)"};color:${risky ? "var(--danger)" : "var(--info)"}` },
        icon(walk ? ICONS.walk : ICONS.swap, 18)),
      h("div", { style: "flex:1;min-width:0" },
        h("div", { class: "transfer-title" },
          `Umstieg in ${shortName(station)}`,
          buffer != null ? h("span", { class: "muted", style: "font-weight:500", text: ` · ${Math.max(0, Math.round(buffer))} min Puffer` }) : null),
        subs.length ? h("div", { class: "transfer-sub", text: subs.join(" · ") }) : null,
        next.cancelled ? h("div", { class: "transfer-sub", style: "color:var(--danger)", text: "Der Anschlusszug fällt aus." }) : null,
        prob != null && !next.cancelled ? [
          h("div", { class: "meter" }, h("div", { style: `width:${Math.round(prob * 100)}%;background:${probColor(prob)}` })),
          h("div", { class: "note", style: "margin-top:4px" },
            h("b", { style: `color:${probColor(prob)}`, text: `${pct(prob)} ` }),
            "Wahrscheinlichkeit, dass der Anschluss klappt",
            source ? ` · ${source(next.transfer_history_days)}` : ""),
        ] : null));
  }

  function locationNotice(p) {
    const owner = ownerLabel() || "Die Person";
    const shared = S.data.location_shared;
    let title, text;
    if (shared) {
      title = "Standort ab Reiseantritt";
      text = p.phase === "before"
        ? `${owner} teilt den Standort erst, wenn der erste Zug abgefahren ist (${time(p.start)}), und nur bis zur Ankunft. Bis dahin zeigt die Karte nur die Strecke.`
        : `${owner} teilt den Standort nur während der Fahrt, auf etwa 100 m gerundet. Fehlt er, zeigt die Karte die Position des Zuges laut Fahrplan und Echtzeit.`;
    } else {
      title = "Position des Zuges";
      text = "Ab der Abfahrt zeigt die Karte, wo der Zug laut Fahrplan und Echtzeit ungefähr ist. Einen Standort teilt diese Freigabe nicht.";
    }
    return h("section", { class: "card notice" },
      h("div", { class: "notice-icon" }, icon(shared ? ICONS.pin : ICONS.train, 18)),
      h("div", null, h("div", { class: "notice-title", text: title }), h("div", { class: "notice-text", text })));
  }

  function appCard() {
    return h("section", { class: "card" },
      h("div", { class: "notice" },
        h("div", { class: "notice-icon", style: "background:rgba(91,240,176,.12);color:var(--accent)" }, icon(ICONS.phone, 18)),
        h("div", null,
          h("div", { class: "notice-title", text: "Takt auf dem iPhone?" }),
          h("div", { class: "notice-text", text: "Öffne die Reise in der App: Sie erscheint unter „Geteilte Reisen“, und du kannst sie als eigene Fahrt übernehmen. Dafür brauchst du ein Takt-Konto." }))),
      h("a", { class: "btn primary block", style: "margin-top:12px", href: appUrl() }, "In der Takt-App öffnen"));
  }

  // ---------- Karte: Statuskarte ----------

  function renderMapCard(trip, p) {
    const card = document.getElementById("map-card");
    const t = now();
    const owner = ownerLabel();
    let big, line2;
    const leg = p.leg != null ? trip.legs[p.leg] : null;
    const first = trip.legs[0], last = trip.legs[trip.legs.length - 1];
    switch (p.phase) {
      case "before": {
        big = `Abfahrt in ${countdown(p.start - t)}`;
        const pl = first && (first.platform || first.planned_platform);
        line2 = `${first ? first.train : ""} ab ${shortName(trip.from_station_name)} · ${time(p.start)}${pl ? ` · Gleis ${pl}` : ""}`;
        break;
      }
      case "riding":
        big = `${leg.train} → ${shortName(stationName(leg.to))}`;
        line2 = [p.next ? `Nächster Halt ${shortName(p.next.name)} · ${time(p.next.at)}` : null,
          `Ziel ${time(p.end)} · in ${countdown(p.end - t)}`].filter(Boolean).join("\n");
        break;
      case "transfer": {
        big = `Umstieg in ${shortName(stationName(leg.from))}`;
        const pl = leg.platform || leg.planned_platform;
        line2 = `${leg.train} fährt ${time(expDep(leg))} ab${pl ? `, Gleis ${pl}` : ""} · in ${countdown(expDep(leg) - t)}`;
        break;
      }
      case "arrived":
        big = `Angekommen in ${shortName(trip.to_station_name)}`;
        line2 = last ? `${time(expArr(last))}${arrDelay(last).min > 0 ? ` · ${arrDelay(last).min} min später als geplant` : ""}` : "";
        break;
      default:
        big = leg ? `${leg.train} fällt aus` : "Fahrt storniert";
        line2 = "Die Verbindung ist unterbrochen. Takt zeigt der reisenden Person Alternativen.";
    }
    const pos = currentPosition(p);
    let posNote;
    if (pos && pos.source === "gps") posNote = [h("span", { class: "live-dot" }), `Standort von ${owner || "der Person"} · ${ago(pos.at)}`];
    else if (pos) posNote = [icon(ICONS.train, 13), "Position des Zuges laut Fahrplan und Echtzeit"];
    else if (p.phase === "before") posNote = [icon(ICONS.lock, 13), S.data.location_shared ? `Standort wird erst ab Reiseantritt geteilt (${time(p.start)})` : `Position ab Abfahrt (${time(p.start)})`];
    else posNote = null;
    card.replaceChildren(...[
      statusRow(trip, p),
      h("div", { class: "card-head" },
        avatarNode("card", 44),
        h("div", { class: "card-head-text" },
          h("div", { class: "big", text: big }),
          ...line2.split("\n").map((l) => h("div", { class: "line2", text: l })))),
      p.fraction != null ? h("div", { class: "progress" }, h("div", { style: `width:${(p.fraction * 100).toFixed(1)}%` })) : null,
      posNote ? h("div", { class: "pos-note" }, posNote) : null,
      h("div", { class: "actions" },
        h("button", { class: "btn secondary to-details", type: "button", onclick: () => setView("details") }, "Verbindungsdetails"),
        h("a", { class: "btn primary", href: appUrl() }, "In Takt öffnen")),
    ].filter(Boolean));
  }

  // ---------- Karte: Leaflet ----------

  function initMap() {
    if (S.map || typeof L === "undefined") return;
    S.map = L.map("map", { zoomControl: true, attributionControl: true, zoomSnap: 0.25 });
    S.map.zoomControl.setPosition("topleft");
    S.map.attributionControl.setPrefix(false);
    // OSM-Kacheln (Nutzungsregeln: Namensnennung, Referer). Der Referer enthält nur die Herkunft der Seite,
    // nie Pfad oder Fragment mit dem Token. Dunkel eingefärbt per CSS (.map-tiles).
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      className: "map-tiles",
      attribution: '© <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer" target="_blank">OpenStreetMap</a>-Mitwirkende',
      referrerPolicy: "strict-origin",
    }).addTo(S.map);
    S.routeLayer = L.layerGroup().addTo(S.map);
    S.map.setView([51.1, 10.4], 6);
  }

  const ACCENT = "#5bf0b0", DANGER = "#ff7a85", CASING = "#05070a", MUTED = "#7d879c";
  const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /**
   * Strecke wie in der App: jede Fahrt in der Farbe ihrer Zuggattung, der gefahrene Teil kräftig, der Rest
   * blasser, darunter ein dunkler Rand. Beim ersten Zeichnen fährt die Linie Abschnitt für Abschnitt ab.
   */
  function renderRoute(trip, p) {
    initMap();
    if (!S.map) return;
    const t = now();
    S.routeLayer.clearLayers();
    S.live = null;
    const bounds = [];
    const segments = segmentsFor(trip);
    const reveal = !S.revealed && !reducedMotion();
    const total = segments.reduce((sum, seg) => sum + seg.length, 0) || 1;
    let drawn = 0;
    const line = (points, options, revealAt) => {
      const pl = L.polyline(points, { interactive: false, lineCap: "round", lineJoin: "round", ...options }).addTo(S.routeLayer);
      if (revealAt) revealPath(pl, revealAt);
      return pl;
    };

    segments.forEach((seg, i) => {
      seg.points.forEach((x) => bounds.push(x));
      if (seg.points.length < 2) return;
      // Anteil an der ganzen Strecke bestimmt, wann und wie lange dieser Abschnitt einblendet (1,4 s gesamt).
      const timing = reveal ? { delay: (drawn / total) * 1.4, duration: Math.max(0.25, (seg.length / total) * 1.4) } : null;
      drawn += seg.length;
      line(seg.points, { color: CASING, weight: 9, opacity: 0.6 }, timing);
      if (seg.cancelled) {
        line(seg.points, { color: DANGER, weight: 4, opacity: 0.85, dashArray: "6 9" });
        return;
      }
      const ahead = line(seg.points, { color: seg.color, weight: 4.5, opacity: 0.45 }, timing);
      const done = line([], { color: seg.color, weight: 5.5, opacity: 1 }, timing);
      if (p.phase === "riding" && p.leg === i) {
        S.live = { seg, done, ahead };
        const pos = currentPosition(p);
        updateLive(pos && pos.distance != null ? pos.distance : p.distance || 0);
      } else if (expArr(seg.leg) <= t || (p.leg != null && i < p.leg)) {
        done.setLatLngs(seg.points);
        ahead.setLatLngs([]);
      }
    });

    // Zwischenhalte auf der Linie, Start, Umstiege und Ziel mit Namen
    segments.forEach((seg) => {
      seg.stops.slice(1, -1).forEach((x) => {
        const at = seg.rails ? pointAt(seg, x.distance) : x.pos;
        if (!at) return;
        const passed = x.arr <= t;
        L.circleMarker(at, {
          radius: 3.5, weight: 2, color: passed ? seg.color : MUTED, fillColor: "#0a0c10", fillOpacity: 1, className: reveal ? "stop-reveal" : "",
        }).bindTooltip(`${x.name} · ${time(x.arr)}`, { direction: "top", className: "station-label" }).addTo(S.routeLayer);
      });
    });
    const majors = [];
    trip.legs.forEach((leg, i) => {
      if (i === 0) majors.push({ ref: leg.from, label: shortName(stationName(leg.from)) });
      majors.push({ ref: leg.to, label: shortName(stationName(leg.to)) });
    });
    majors.forEach((m, i) => {
      const c = coords(m.ref);
      if (!c) return;
      bounds.push(c);
      L.circleMarker(c, { radius: 6, weight: 3, color: "#eef1f6", fillColor: i === majors.length - 1 ? "#eef1f6" : "#0a0c10", fillOpacity: 1 })
        .bindTooltip(m.label, { permanent: true, direction: i === 0 ? "left" : "right", offset: [i === 0 ? -8 : 8, 0], className: "station-label" })
        .addTo(S.routeLayer);
    });

    S.bounds = bounds;
    if (!S.fitted && bounds.length) {
      fit();
      S.fitted = true;
    }
    if (bounds.length) S.revealed = true;
    const noMap = bounds.length === 0;
    document.getElementById("recenter").hidden = noMap;
    if (noMap && !S.noMapShown && window.matchMedia("(max-width: 899px)").matches) {
      S.noMapShown = true;
      setView("details");
    }
  }

  /** Linie von vorn nach hinten einblenden (SVG-Pfad mit normierter Länge, siehe .route-reveal). */
  function revealPath(polyline, { delay, duration }) {
    const path = polyline.getElement && polyline.getElement();
    if (!path) return;
    path.setAttribute("pathLength", "1");
    path.classList.add("route-reveal");
    path.style.animationDelay = `${delay.toFixed(2)}s`;
    path.style.animationDuration = `${duration.toFixed(2)}s`;
    path.addEventListener("animationend", () => {
      path.classList.remove("route-reveal");
      path.removeAttribute("pathLength");
    }, { once: true });
  }

  /** Gefahrenen Teil des aktuellen Abschnitts bis `distance` Meter ziehen. */
  function updateLive(distance) {
    if (!S.live) return;
    const [done, ahead] = splitAt(S.live.seg, distance);
    S.live.done.setLatLngs(done);
    S.live.ahead.setLatLngs(ahead);
    S.live.distance = distance;
  }

  /** Markierung der Person: Profilbild (sonst Initiale) mit Ring; das Abzeichen zeigt GPS oder Zug in Gattungsfarbe. */
  function markerElement(pos, seg) {
    const owner = ownerLabel();
    const gps = pos.source === "gps";
    const kind = seg ? KIND_STYLE[seg.kind] : KIND_STYLE.other;
    const ring = gps ? ACCENT : seg ? seg.color : "#9dbeff";
    const face = S.avatarUrl
      ? h("img", { src: S.avatarUrl, alt: "", draggable: "false" })
      : owner ? h("span", { class: "pos-initial", text: owner.trim().charAt(0).toUpperCase() }) : icon(ICONS.train, 18, "#062a1b");
    return h("div", { class: `pos-marker pos-${pos.source}`, style: `--ring:${ring}` },
      h("span", { class: "pos-pulse" }),
      h("span", { class: "pos-avatar" }, face),
      h("span", { class: "pos-badge", style: gps ? null : `background:${kind.bg};color:${kind.fg}` },
        icon(gps ? ICONS.nav : ICONS.train, 11)));
  }

  /** Position auf der Karte; vor der Abfahrt und nach der Ankunft keine. */
  function renderPosition(p) {
    if (!S.map) return;
    const pos = currentPosition(p);
    if (!pos) {
      if (S.marker) { S.marker.remove(); S.marker = null; S.markerKey = null; }
      if (S.accuracy) { S.accuracy.remove(); S.accuracy = null; }
      return;
    }
    const seg = pos.leg != null ? segmentsFor(S.data.trip)[pos.leg] : null;
    const key = `${pos.source}|${S.avatarUrl ? S.avatarVersion : ownerLabel()}|${seg ? seg.kind : ""}`;
    if (!S.marker) {
      const el = markerElement(pos, seg);
      el.classList.add("pin-in");
      el.addEventListener("animationend", (e) => { if (e.target === el) el.classList.remove("pin-in"); });
      S.marker = L.marker(pos.latlng, { icon: L.divIcon({ className: "", html: el, iconSize: [0, 0] }), keyboard: false, zIndexOffset: 1000 }).addTo(S.map);
      S.markerKey = key;
    } else {
      if (S.markerKey !== key) {
        S.marker.setIcon(L.divIcon({ className: "", html: markerElement(pos, seg), iconSize: [0, 0] }));
        S.markerKey = key;
      }
      animateTo(S.marker, pos.latlng, S.live && pos.leg != null && S.live.seg === seg ? pos.distance : null);
    }
    const el = S.marker.getElement();
    if (el) {
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", pos.source === "gps" ? `Standort von ${ownerLabel() || "der Person"}` : "geschätzte Position des Zuges");
    }
    if (pos.source === "gps" && pos.accuracy) {
      if (!S.accuracy) S.accuracy = L.circle(pos.raw, { radius: pos.accuracy, color: ACCENT, weight: 1, opacity: 0.4, fillOpacity: 0.08, interactive: false }).addTo(S.map);
      else S.accuracy.setLatLng(pos.raw).setRadius(pos.accuracy);
    } else if (S.accuracy) { S.accuracy.remove(); S.accuracy = null; }
  }

  function fit() {
    if (!S.map || !S.bounds || !S.bounds.length) return;
    const p = S.data && progress(S.data.trip, now());
    const pos = p && currentPosition(p);
    const points = pos ? S.bounds.concat([pos.latlng]) : S.bounds;
    // Platz für Beschriftungen links/rechts, oben für Zoom und Knopf, unten für die Statuskarte.
    const card = document.getElementById("map-card");
    const bottom = (card ? card.offsetHeight : 200) + 24;
    S.map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: [64, 56], paddingBottomRight: [96, bottom], maxZoom: 13,
    });
  }

  /** Markierung (und den gefahrenen Teil der Linie) weich zur neuen Position ziehen. */
  function animateTo(marker, target, distance) {
    const from = marker.getLatLng();
    const fromDistance = S.live && S.live.distance != null ? S.live.distance : distance;
    if (marker._anim) cancelAnimationFrame(marker._anim);
    const moved = Math.abs(from.lat - target[0]) + Math.abs(from.lng - target[1]) >= 1e-7;
    if (!moved && (distance == null || distance === fromDistance)) return;
    if (reducedMotion()) {
      marker.setLatLng(target);
      if (distance != null) updateLive(distance);
      return;
    }
    const start = performance.now(), dur = 900;
    const step = (ts) => {
      const f = Math.min(1, (ts - start) / dur), e = f * (2 - f);
      marker.setLatLng([from.lat + (target[0] - from.lat) * e, from.lng + (target[1] - from.lng) * e]);
      if (distance != null && fromDistance != null) updateLive(fromDistance + (distance - fromDistance) * e);
      if (f < 1) marker._anim = requestAnimationFrame(step);
    };
    marker._anim = requestAnimationFrame(step);
  }

  // -------------------------------------------------------------------------
  // Ansicht wechseln (schmal: Karte oder Verbindung; breit: beides)
  // -------------------------------------------------------------------------

  function setView(view) {
    S.view = view;
    document.getElementById("main").dataset.view = view;
    document.getElementById("tab-map").setAttribute("aria-selected", String(view === "map"));
    document.getElementById("tab-details").setAttribute("aria-selected", String(view === "details"));
    if (view === "map" && S.map) setTimeout(() => S.map.invalidateSize(), 0);
  }

  // -------------------------------------------------------------------------
  // Beispielreise (#demo): Köln → Frankfurt → Nürnberg, ohne Netz
  // -------------------------------------------------------------------------

  /** Streckenverlauf der Beispielreise (VRR, vereinfacht): ICE Köln → Frankfurt, ICE Frankfurt → Nürnberg. */
  const DEMO_SHAPES = [
    "yz|uH_bni@`J{PfAw_AjNynBneAwdDhqBuxDb[k^xZ{Tx_HggD~nDqwE~Tcq@jeCadL`LwX`hAghBhh@ad@|aBcc@p_CylAzc@mGrdBcAfb@_Ln^_Uh_@sb@dt@eoAj|Aw|AvUo[xYao@ph@}mB`S_f@v\\ag@pgAqfA|d@u_Az[yaAbnAqsExl@}vClSir@z`@ws@~l@oq@lYac@hkAozBjW{q@bNeo@lh@czDru@m|B`Qot@zGoj@`MysBbXynAfTeg@pR_ZltAkyA~Tec@`Rgl@lMks@xGsbAVw~FdK}eApTw~@hpAowC|bAigBfq@qyAxo@iq@znAug@r`@eZ|e@{t@rXaw@tLaq@vG_y@lB}~EdC{y@jJefApMet@nTap@p}AovCvRiy@rKys@rFo{@~GehFrCqm@bGgk@lc@}wB~Gyu@pCsuGzFy|@rIap@tMwb@~Zum@|iByyBva@}t@rv@}iCra@gcCxM}h@rSsh@neAisB`x@}gCnUmj@l^gh@x[eYdnA_z@hr@kWjtBoNn_BoXbnAtEhc@yAl}B}e@`bBuAvw@cYztBwfBlf@mq@lpAayBl{@{bAl|@wxA`m@cr@tjCqkB`p@oRrvA}Sxg@uVd\\}WtaCoyCrpA{fCfWu~@lp@u|Dp]kvC~Akv@}Euj@aXgnA}`B}sFo]qeCsH{s@uBmk@nFovCiBch@}Ncb@cx@sm@e[krAuMeOcO\\mnAn{@}XvIgLsCuLaX_De^kv@{pC",
    "woypH_`{s@bD`@fXpcA~E|GdHdAxc@mg@vCyUXg`@}Msj@{J_r@qMya@ciCshn@doZs}h@Dce@yCgg@_Wyu@eaBspH{@a\\bI{xAcCyUqT_|@VevAyLqk@mXyn@sJy_AvHcdDzFajAa@mVyHsc@me@}tAuXkhAqP_bA`Aku@fVk~@vI_ThWySnJeUrGq~@u@qSyRsv@mBq`AcX{jB_KoTqUwR}Wqa@}N{FaXzCkMwEcGyM{Ecb@dAm`A~Eai@aB}q@tDam@mEykBrDc^nLqUnd@}Zti@eeAdUiUbM{[vXq_@fNiE~XfFxLiIvIqWtCid@mAqZyPwx@oFwq@_Js^_wAgjCkSwu@eb@wjDIydAfHes@tMwi@pU{g@`Z{]|q@y^fgAo]hq@}HxgAqBllEq_A`l@sVjm@_f@|q@m~@f~D_oGjbDwlEruB_cCru@siAr]}q@tbBgfE~jAqdC`Lon@fY_qE|S{i@xIqkBaBup@jAaZfGyWl]sv@`b@}qCuCq\\iLmRoLwDgl@SiSwQaE}T_E_z@i_@{wAy@_Z|BeX~\\ux@fe@{_@lxBysCzU{|A~Mqk@pEm}@vJ}XvgAu_Atx@k_@dSa@bZzRtL`Bbb@qKlJ}GnImP`Hc`@j@it@hFoW|f@}`@nWsfAxcB{xB|I}RvCyVg@uUka@qnAiBcVlAqVlv@y`CrY_lAnOgYfh@sn@`Skm@vEgg@bFanD|Gqa@`[qaAh\\qxB`KgfD~Ce]zMgg@vmAohC`Mej@zBim@pAmoCdFgi@vL{_@n|@uaBzi@coBx{@ejArxBsoE~bAqmAxUex@pC}YT{bA~Qy{@qDay@f@cThVyx@pL}w@hBu_AcDox@zGooBxYocBdf@u_AzFgTzDueBzQwbAdBo|AtMidAlQo`@vk@i]`NsPpJ}^dC_aAnHk`@jk@sx@d^iUtH}P`B_\\_P{qADcc@zZ}tA|PmfAvf@g~A~JivBjcBg}Fjq@ubAlW{s@~^osCbF{rAje@_hDvJeXp^gk@f}AsqFi@yw@eGcZmEyj@",
  ];

  /** Profilbild der Beispielreise: Emoji auf Verlauf, als JPEG wie aus der App. */
  function demoAvatar() {
    if (S.demoAvatar !== undefined) return S.demoAvatar;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) return (S.demoAvatar = null);
    const g = ctx.createLinearGradient(0, 0, 128, 128);
    g.addColorStop(0, "#ffb27a");
    g.addColorStop(1, "#ff7a85");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    ctx.font = "84px system-ui, 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("\u{1F469}\u{1F3FD}\u200D\u{1F9B0}", 64, 72);
    const url = canvas.toDataURL("image/jpeg", 0.85);
    return (S.demoAvatar = url.startsWith("data:image/jpeg;base64,") ? url.slice(23) : null);
  }

  function demoPayload(mode) {
    const shift = { before: -25, riding: 50, transfer: 72, arrived: 230 }[mode] ?? 50;
    const base = (S.demoBase ||= Date.now() - shift * 60_000);
    const at = (min) => new Date(base + min * 60_000).toISOString();
    const stop = (id, name, lat, lon, arr, dep, platform, delay) => ({
      id, name, lat, lon, arrival: at(arr), departure: at(dep), platform, planned_platform: platform,
      arrival_delay_min: delay, departure_delay_min: delay, cancelled: false,
    });
    const legs = [{
      train: "ICE 619", category: "ICE", line: null, journey_number: 619, long_distance: true,
      from: { id: "de:05315:11201", name: "Köln Hbf", lat: 50.9430, lon: 6.9589 },
      to: { id: "de:06412:10", name: "Frankfurt(Main) Hbf", lat: 50.1070, lon: 8.6632 },
      departure: at(0), arrival: at(64), platform: "5", planned_platform: "4", arrival_platform: "7", planned_arrival_platform: "7",
      departure_delay_min: 3, arrival_delay_min: 5, predicted_delay_min: 3, predicted_arrival_delay_min: 5, realtime: true, cancelled: false,
      distance_km: 180, walk_min: null, transfer_buffer_min: null, transfer_probability: null,
      stops: [
        stop("de:05382:57", "Siegburg/Bonn", 50.7940, 7.2031, 13, 15, "2", 3),
        stop("de:07143:3001", "Montabaur", 50.4446, 7.8256, 33, 34, "1", 4),
        stop("de:06412:7005", "Frankfurt(M) Flughafen Fernbf", 50.0530, 8.5703, 52, 54, "Fern 6", null),
      ],
    }, {
      train: "ICE 1091", category: "ICE", line: null, journey_number: 1091, long_distance: true,
      from: { id: "de:06412:10", name: "Frankfurt(Main) Hbf", lat: 50.1070, lon: 8.6632 },
      to: { id: "de:09564:510", name: "Nürnberg Hbf", lat: 49.4456, lon: 11.0825 },
      departure: at(78), arrival: at(198), platform: "9", planned_platform: "9", arrival_platform: "8", planned_arrival_platform: "8",
      departure_delay_min: null, arrival_delay_min: null, predicted_delay_min: 2, predicted_arrival_delay_min: 4, realtime: false, cancelled: false,
      distance_km: 224, walk_min: 4, transfer_buffer_min: 5, transfer_probability: 0.82, transfer_source: "history", transfer_history_days: 30,
      stops: [
        stop("de:06435:11008", "Hanau Hbf", 50.1214, 8.9295, 95, 97, "102", null),
        stop("de:09661:111", "Aschaffenburg Hbf", 49.9806, 9.1438, 109, 111, "6", null),
        stop("de:09663:1", "Würzburg Hbf", 49.8019, 9.9358, 143, 146, "4", null),
      ],
    }];
    const trip = {
      from_station_id: "de:05315:11201", to_station_id: "de:09564:510",
      from_station_name: "Köln Hbf", to_station_name: "Nürnberg Hbf",
      departure_at: at(0), arrival_at: at(198), transfers: 1, distance_km: 404,
      connection_probability: 0.82, predicted_delay_min: 4, actual_delay_min: null, actual_delay_source: null,
      legs, status: "planned", live_updated_at: new Date(Date.now() - 40_000).toISOString(), created_at: at(-600),
      transfer_success_probability: 0.82, on_time_probability: 0.64, cancellation_probability: 0.02,
      forecast_source: "history", forecast_history_days: 30, few_data: false,
    };
    S.offset = 0;
    S.shapes = DEMO_SHAPES.map(decodePolyline);
    S.shapesFor = legsKey(trip);
    const p = progress(trip, Date.now());
    const underway = p.phase === "riding" || p.phase === "transfer";
    return {
      owner_name: "Anna", owner_avatar: "demo", avatar: demoAvatar() && { image: demoAvatar(), version: "demo" },
      shapes: DEMO_SHAPES, expires_at: at(198 + 24 * 60), location_shared: true, trip,
      progress: null,
      position: underway && p.estimate
        ? { source: "gps", lat: p.estimate[0] + 0.004, lon: p.estimate[1] - 0.006, accuracy_m: 100, recorded_at: new Date(Date.now() - 35_000).toISOString() }
        : null,
      server_time: new Date().toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  function start() {
    const fragment = decodeURIComponent(location.hash.replace(/^#/, ""));
    document.getElementById("tab-map").addEventListener("click", () => setView("map"));
    document.getElementById("tab-details").addEventListener("click", () => setView("details"));
    document.getElementById("recenter").addEventListener("click", fit);
    window.addEventListener("hashchange", () => location.reload());
    document.addEventListener("visibilitychange", () => { if (!document.hidden && S.timer) load(); });

    if (fragment.startsWith("demo")) {
      // #demo=transfer/details: Phase und (schmal) Ansicht
      const [mode, view] = (fragment.split("=")[1] || "riding").split("/");
      S.demo = mode;
      if (view === "details") setView("details");
    } else if (TOKEN.test(fragment)) {
      S.token = fragment;
    } else {
      fatal("Kein gültiger Link", "Öffne den vollständigen Link, den du bekommen hast. Er endet mit einer langen Zeichenfolge nach dem #.");
      return;
    }
    load().then(() => { if (!S.dead) schedule(); });
    // Countdown, Fortschritt und geschätzte Position laufen zwischen den Abrufen weiter.
    setInterval(() => { if (!document.hidden && S.data) render(); }, 1000);
  }

  start();
})();
