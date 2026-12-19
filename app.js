// Takt – Web-Ansicht geteilter Reisen (#45).
//
// Liest das Token aus dem Fragment (#<token>, erreicht den Webserver nie) und lädt die Reise von der
// Edge Function share-web. Die Seite braucht kein Konto und speichert nichts im Browser.
// Fortschritt und geschätzte Position rechnet sie zwischen zwei Abrufen selbst weiter, mit derselben
// Logik wie der Server (supabase/functions/_shared/share_position.ts). Den GPS-Standort liefert nur der
// Server, und nur ab Reiseantritt.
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

  const lerp = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];

  function estimateOnLeg(leg, t) {
    const pts = routePoints(leg).filter((p) => p.pos);
    if (!pts.length) return null;
    if (t <= pts[0].dep) return pts[0].pos;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1], next = pts[i];
      if (t < next.arr) {
        const span = next.arr - prev.dep;
        return lerp(prev.pos, next.pos, span > 0 ? Math.min(1, Math.max(0, (t - prev.dep) / span)) : 1);
      }
      if (t <= next.dep) return next.pos;
    }
    return pts[pts.length - 1].pos;
  }

  /** `tripProgress` des Servers. Vor der Abfahrt und nach der Ankunft gibt es keine Position. */
  function progress(trip, t) {
    const legs = (trip.legs || []).filter(Boolean);
    const start = legs.length ? expDep(legs[0]) : NaN;
    const end = legs.length ? expArr(legs[legs.length - 1]) : NaN;
    const base = { start, end, leg: null, next: null, fraction: null, estimate: null };
    if (!Number.isFinite(start) || !Number.isFinite(end) || trip.status === "completed" || t >= end) {
      return { ...base, phase: trip.status === "cancelled" ? "cancelled" : "arrived" };
    }
    if (trip.status === "cancelled") return { ...base, phase: "cancelled" };
    const cancelled = legs.findIndex((l) => l.cancelled === true);
    if (cancelled >= 0) return { ...base, phase: "cancelled", leg: cancelled };
    if (t < start) return { ...base, phase: "before" };
    const fraction = Math.min(1, Math.max(0, (t - start) / Math.max(1, end - start)));
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i], dep = expDep(leg), arr = expArr(leg);
      if (!(t < arr)) continue;
      if (t >= dep) {
        const next = routePoints(leg).slice(1).find((p) => p.arr > t) || null;
        return { ...base, phase: "riding", leg: i, fraction, next: next && { name: next.name, at: next.arr }, estimate: estimateOnLeg(leg, t) };
      }
      return {
        ...base, phase: "transfer", leg: i, fraction,
        next: { name: stationName(leg.from), at: dep }, estimate: coords(leg.from) || coords(legs[i - 1] && legs[i - 1].to),
      };
    }
    return { ...base, phase: "arrived" };
  }

  /** Position jetzt: GPS vom Server (frisch, nur unterwegs), sonst die eigene Schätzung. */
  function currentPosition(p) {
    if (p.phase === "before" || p.phase === "arrived") return null;
    const pos = S.data.position;
    if (pos && pos.source === "gps" && now() - ms(pos.recorded_at) <= GPS_MAX_AGE_MS) {
      return { source: "gps", latlng: [pos.lat, pos.lon], accuracy: pos.accuracy_m, at: ms(pos.recorded_at) };
    }
    if (p.estimate && p.phase !== "cancelled") return { source: "estimate", latlng: p.estimate };
    return null;
  }

  // -------------------------------------------------------------------------
  // Laden
  // -------------------------------------------------------------------------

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
    let res;
    try {
      res = await fetch(API, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: S.token, refresh }),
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
      document.getElementById("shared-by").textContent = owner ? `Geteilt von ${owner}` : "Geteilte Reise";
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
        h("span", { class: `train-chip ${leg.long_distance ? "long" : ""}`, text: leg.train || leg.category || "Zug" }),
        h("span", { class: "leg-dir", text: `nach ${shortName(stationName(leg.to))} · ${duration(ms(leg.departure), ms(leg.arrival))}` }),
        h("span", { class: "spacer" }),
        leg.cancelled ? h("span", { class: "badge bad", text: "fällt aus" }) : null,
        leg.overcrowding_reported ? h("span", { class: "badge warn", text: "Überbesetzung gemeldet" }) : null,
        riding ? h("span", { class: "badge ok", text: "hier unterwegs" }) : null),
      timeline);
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
      h("div", { class: "big", text: big }),
      ...line2.split("\n").map((l) => h("div", { class: "line2", text: l })),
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

  const ACCENT = "#5bf0b0", REMAINING = "#55607a", DANGER = "#ff7a85";

  function renderRoute(trip, p) {
    initMap();
    if (!S.map) return;
    const t = now();
    S.routeLayer.clearLayers();
    const bounds = [];

    trip.legs.forEach((leg, i) => {
      const pts = routePoints(leg).filter((x) => x.pos);
      if (pts.length < 2) { pts.forEach((x) => bounds.push(x.pos)); return; }
      pts.forEach((x) => bounds.push(x.pos));
      if (leg.cancelled) {
        L.polyline(pts.map((x) => x.pos), { color: DANGER, weight: 4, opacity: 0.8, dashArray: "6 8" }).addTo(S.routeLayer);
      } else if (p.phase === "riding" && p.leg === i && p.estimate) {
        // Gefahrener Teil bis zur geschätzten Position, Rest grau
        const idx = pts.findIndex((x) => x.arr > t);
        const split = idx < 0 ? pts.length : idx;
        const done = pts.slice(0, split).map((x) => x.pos).concat([p.estimate]);
        const rest = [p.estimate].concat(pts.slice(split).map((x) => x.pos));
        L.polyline(rest, { color: REMAINING, weight: 4, opacity: 0.9 }).addTo(S.routeLayer);
        L.polyline(done, { color: ACCENT, weight: 5, opacity: 0.95 }).addTo(S.routeLayer);
      } else {
        const passed = expArr(leg) <= t;
        L.polyline(pts.map((x) => x.pos), { color: passed ? ACCENT : REMAINING, weight: passed ? 5 : 4, opacity: 0.9 }).addTo(S.routeLayer);
      }
      // Zwischenhalte
      pts.slice(1, -1).forEach((x) => {
        L.circleMarker(x.pos, {
          radius: 3.5, weight: 2, color: x.arr <= t ? ACCENT : "#7d879c", fillColor: "#0a0c10", fillOpacity: 1,
        }).bindTooltip(`${x.name} · ${time(x.arr)}`, { direction: "top", className: "station-label" }).addTo(S.routeLayer);
      });
    });

    // Start, Umstiege, Ziel mit Namen
    const majors = [];
    trip.legs.forEach((leg, i) => {
      if (i === 0) majors.push({ ref: leg.from, label: shortName(stationName(leg.from)) });
      majors.push({ ref: leg.to, label: shortName(stationName(leg.to)) });
    });
    majors.forEach((m, i) => {
      const c = coords(m.ref);
      if (!c) return;
      L.circleMarker(c, { radius: 6, weight: 3, color: "#eef1f6", fillColor: i === majors.length - 1 ? "#eef1f6" : "#0a0c10", fillOpacity: 1 })
        .bindTooltip(m.label, { permanent: true, direction: i === 0 ? "left" : "right", offset: [i === 0 ? -8 : 8, 0], className: "station-label" })
        .addTo(S.routeLayer);
    });

    S.bounds = bounds;
    if (!S.fitted && bounds.length) {
      fit();
      S.fitted = true;
    }
    const noMap = bounds.length === 0;
    document.getElementById("recenter").hidden = noMap;
    if (noMap && !S.noMapShown && window.matchMedia("(max-width: 899px)").matches) {
      S.noMapShown = true;
      setView("details");
    }
  }

  /** Markierung für GPS-Standort bzw. geschätzte Position; vor der Abfahrt und nach der Ankunft keine. */
  function renderPosition(p) {
    if (!S.map) return;
    const pos = currentPosition(p);
    if (pos) {
      const label = pos.source === "gps" ? (ownerLabel() || "Standort") : "Zug";
      const html = `<div class="pos-marker pos-${pos.source}"><span class="pos-pulse"></span><span class="pos-core"></span><span class="pos-label"></span></div>`;
      const iconEl = L.divIcon({ className: "", html, iconSize: [0, 0] });
      if (!S.marker) {
        S.marker = L.marker(pos.latlng, { icon: iconEl, keyboard: false, zIndexOffset: 1000 }).addTo(S.map);
      } else {
        if (S.marker._source !== pos.source) S.marker.setIcon(iconEl);
        animateTo(S.marker, pos.latlng);
      }
      S.marker._source = pos.source;
      const el = S.marker.getElement();
      if (el) {
        el.querySelector(".pos-label").textContent = label;
        el.setAttribute("aria-label", pos.source === "gps" ? `Standort von ${label}` : "geschätzte Position des Zuges");
      }
      if (pos.source === "gps" && pos.accuracy) {
        if (!S.accuracy) S.accuracy = L.circle(pos.latlng, { radius: pos.accuracy, color: ACCENT, weight: 1, opacity: 0.4, fillOpacity: 0.08 }).addTo(S.map);
        else S.accuracy.setLatLng(pos.latlng).setRadius(pos.accuracy);
      } else if (S.accuracy) { S.accuracy.remove(); S.accuracy = null; }
    } else {
      if (S.marker) { S.marker.remove(); S.marker = null; }
      if (S.accuracy) { S.accuracy.remove(); S.accuracy = null; }
    }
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

  function animateTo(marker, target) {
    const from = marker.getLatLng();
    const start = performance.now(), dur = 900;
    if (marker._anim) cancelAnimationFrame(marker._anim);
    if (Math.abs(from.lat - target[0]) + Math.abs(from.lng - target[1]) < 1e-7) return;
    const step = (ts) => {
      const f = Math.min(1, (ts - start) / dur), e = f * (2 - f);
      marker.setLatLng([from.lat + (target[0] - from.lat) * e, from.lng + (target[1] - from.lng) * e]);
      if (S.accuracy) S.accuracy.setLatLng(marker.getLatLng());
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
    const p = progress(trip, Date.now());
    const underway = p.phase === "riding" || p.phase === "transfer";
    return {
      owner_name: "Anna", expires_at: at(198 + 24 * 60), location_shared: true, trip,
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
