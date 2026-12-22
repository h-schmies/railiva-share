# Railiva – Website

Startseite, Datenschutzerklärung und Impressum von [railiva.de](https://railiva.de). Statische Seiten ohne Build, Cookies
und Anfragen an andere Server. Unter `reise/` liegt die Web-Ansicht geteilter Reisen.

- `js/szene.js` zeichnet den Bahnsteig: Himmel nach Sonnenstand, Uhr mit deutscher Zeit, jede volle Minute ein Zug.
  Andere Zeiten ansehen: `?zeit=2026-12-22T08:05`.
- `js/weiterleitung.js` schickt ältere Freigabe-Links (`#<token>`) nach `reise/`.
- Schriften: D-DIN und Inter (SIL OFL 1.1, Lizenzen in `fonts/`). Bahnhofsplan und Streckenverlauf in den Bildern:
  © OpenStreetMap-Mitwirkende, ODbL. Karten in den Bildern: Apple.

Dieses Repository wird aus dem (privaten) Railiva-Repository gespiegelt (`web/site`, `web/share`); Änderungen hier werden
beim nächsten Spiegeln überschrieben.
