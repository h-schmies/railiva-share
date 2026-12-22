// Bis Dezember 2026 lag die Web-Ansicht geteilter Reisen hier an der Wurzel. Alte Links (#<token>, #demo) dorthin schicken;
// der Teil hinter # bleibt im Browser und erreicht den Webserver nicht.
if (/^#(demo\b|[A-Za-z0-9_-]{40,}$)/.test(location.hash)) location.replace("reise/" + location.hash);
