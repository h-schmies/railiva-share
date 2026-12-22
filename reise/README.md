# Railiva – Web-Ansicht geteilter Reisen

Statische Seite, die eine mit der Railiva-App geteilte Bahnreise im Browser zeigt: Karte mit Strecke und
Position, Verbindungsdetails mit Zügen, Anschlüssen und Verspätungsprognose. Kein Konto nötig.

- Liegt unter `reise/`. Link: `https://h-schmies.github.io/railiva-share/#<token>`, die Startseite leitet hierher
  weiter. Das Token steht im Fragment und erreicht diesen
  Webserver nie; die Seite schickt es nur an die Edge Function `share-web` (POST-Body).
- Standort: Nur wenn die reisende Person ihn für den Link freigibt, und erst ab Abfahrt des ersten Zuges
  bis zur Ankunft, auf ~100 m gerundet. Sonst zeigt die Karte ab der Abfahrt die Position des Zuges laut
  Fahrplan und Echtzeit.
- Karte: Strecke entlang der Gleise (vom Server, `shapes:true`) in der Farbe der Zuggattung, gefahrener Teil
  kräftig; Markierung mit dem Profilbild der teilenden Person (`avatar:true`, sonst Initiale).
- Beispiel ohne Netz: `#demo`, `#demo=before`, `#demo=transfer`, `#demo=arrived` (schmal mit `/details`).
- Eingebunden: Leaflet 1.9.4 (BSD-2-Clause, `vendor/leaflet/LICENSE`), Inter und Space Grotesk (SIL OFL 1.1,
  `fonts/OFL.txt`). Kartenkacheln: © OpenStreetMap-Mitwirkende.

Dieses Repository wird aus dem (privaten) Railiva-Repository gespiegelt (`web/share`); Änderungen hier werden
beim nächsten Spiegeln überschrieben.
