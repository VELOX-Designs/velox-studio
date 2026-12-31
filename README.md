<p align="center">
  <img src=".github/readme/banner.png" alt="VELOX Studio" width="100%">
</p>

<p align="center">
  <a href="../../releases/latest"><img src="https://img.shields.io/badge/Download-Windows%20Setup-1ec8d4?style=for-the-badge" alt="Download"></a>
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-2f7dff?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10 | 11">
  <img src="https://img.shields.io/badge/GPU-AMD%20%7C%20NVIDIA%20%7C%20Intel-7c5cff?style=for-the-badge" alt="GPU">
  <img src="https://img.shields.io/badge/Lizenz-MIT-555?style=for-the-badge" alt="MIT">
</p>

<h3 align="center">Videoschnitt · Foto-Editor · KI · Vorlagen</h3>
<p align="center">Kostenlos. Schnell. Deine Videos bearbeitest du lokal auf deinem Rechner – <b>VELOX</b>.</p>

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

<p align="center">
  <img src=".github/readme/editor.png" alt="VELOX Studio – Editor" width="100%">
</p>

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

## ⬇️ Download

1. Unter **[Releases](../../releases/latest)** die Datei `VELOX-Studio-Setup-x.y.z.exe` laden und starten.
2. Kommt *„Der Computer wurde durch Windows geschützt“*: **Weitere Informationen → Trotzdem ausführen** (die App ist nicht kostenpflichtig signiert).
3. Fertig – VELOX ist im Startmenü und auf dem Desktop. Updates installieren sich danach automatisch.

FFmpeg ist im Installer enthalten. KI-Modelle werden erst geladen, wenn du eine KI-Funktion zum ersten Mal benutzt.

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

## ✨ Was VELOX kann

| | |
|---|---|
| 🎬 **Schnitt** | Magnetische Timeline, Schneiden am Playhead, Snapping mit Einrast-Linie, Sequenzen, Multicam, Quell-Monitor, **Render-Cache** (grüner Balken = läuft flüssig, rendert in Pausen automatisch vor) |
| 🧩 **Vorlagen** | VELOX füllt die Plätze selbst: jeder bekommt eine eigene Kameraszene, auch mehrere aus derselben Aufnahme, und kein Moment kommt doppelt vor. Einzelne Plätze kannst du von Hand festlegen. Eigene Vorlagen lassen sich aus einem Edit oder einem fertigen Video erstellen. |
| 🌀 **Übergänge** | **1100+** GPU-Übergänge, die die Clips verschmelzen – Länge frei einstellbar |
| ⤓ **Wipp-Ruck V2** | Harter Schnitt mit Ruck: die letzten Frames vor dem Schnitt tauchen 5,3 % ab, die ersten danach wippen 2,26 % nach (senkrecht verwischt, Rand gespiegelt) – als echter Übergang, wandert beim Trimmen mit; mit einem Klick auf alle Schnitte (Logo/Outro auslassbar). V1 (nur erste Frames, 2,3 %) bleibt wählbar, ganze Projekte per Befehl umstellbar |
| 🪟 **Fenster-Portal** | Scheibe anklicken → VELOX verfolgt sie, der nächste Clip leuchtet perspektivisch IN der Scheibe auf, die Kamera fliegt hinein (Bewegungsunschärfe) und landet exakt auf dem nächsten Clip |
| 🚀 **Fly-in** | Fahrzeug wird automatisch aus dem ersten Bild des nächsten Clips freigestellt, fliegt mit Tempo-Rampe (3×→1×) und Bewegungsunschärfe über den alten Clip und landet pixelgenau – dann harter Schnitt. Richtung, Dauer, Unschärfe einstellbar |
| ✈ **Sturzflug in den Drop** | Objekt wird freigestellt, der echte Hintergrund weich aufgefüllt; es kippt mit der Nase nach unten, stürzt immer schneller ab, die Kamera kippt hinterher – weißer Blitz auf den Drop |
| 💡 **Lichter gehen an** | Warme helle Lichter sind bis zum Moment aus und gehen dann mit kurzem Bloom an; Moment per Marker verschiebbar, Schwelle/Glow/Abklingzeit einstellbar |
| 🏷 **Namens-Karte** | Standbild in Schwarz-Weiß, Person bleibt farbig mit weißem Rand, riesiger Name in Impact HINTER der Person |
| ✅ **Edit-Check** (Strg+Umschalt+O) | Ein Klick vor dem Export, dann eine Liste mit Zeitstempeln: Schnitt neben dem Kick, Wipp vergessen, Stelle doppelt benutzt, ruckelnder Clip-Rand, zwei Shots mit gleicher Kamerarichtung hintereinander, Zeitlupe, Shot zu dunkel, Lücke, Edit oder Outro zu lang, Ton zu leise oder zu laut. Klick springt hin, „Beheben“ schiebt, tauscht, hellt auf oder pegelt |
| 🎮 **Clip-Wächter** | Merkt, wenn der Rockstar Editor (oder ein anderer Ordner deiner Wahl) einen Clip fertig exportiert hat, prüft ihn sofort auf schwarze, dunkle, ruckelnde und stehende Shots und sagt das Ergebnis an, solange du noch neu aufnehmen kannst. Ein Klick macht aus den neuen Clips einen Edit |
| 📦 **Edit fertig** | Räumt die Clips eines fertigen Edits ins Archiv, jede Kopie wird mit dem Original verglichen. Sind Clips umgezogen, findet VELOX sie beim Öffnen selbst wieder, auch auf anderen Laufwerken |
| 🎙 **Feedback-Taste** (F) | Beim Anschauen halten und reinreden: Whisper schreibt den Satz als Marker an genau diese Stelle (kurz antippen = selbst schreiben). Die Marker wandern mit ihrem Shot, Liste zum Abhaken, über die API lesbar |
| 🔁 **Song tauschen** (Strg+Alt+N) | „Bild festhalten“ sucht einen zusammenhängenden Ausschnitt zur Timeline. „Schnitte anpassen“ richtet Schnittpunkte an der neuen Musik aus, sofern alle Shots erhalten bleiben. |
| **Auto-Edit** (Strg+Alt+A) | Für Car-Edits, Gaming, Vlogs und andere Projekte. VELOX trennt Kamerawinkel innerhalb einer Datei und nutzt die Mitte jeder Szene höchstens einmal. Unter **Ab dem Drop** kannst du das Tempo auf einen oder einen halben Beat pro Schnitt stellen. Wipp-Ruck V2 auf jedem Schnitt, dein Outro und die Lautstärke (−10,5 LUFS) sind schon dabei. Dunkle Szenen und Schwenks nach oben oder unten bleiben draußen, solange genug anderes da ist. Bei knappem Material endet der Edit früher. |
| **Takes und Slip** | Per Alt und Ziehen eine Variante ablegen, mit U wechseln und mit Y den Ausschnitt innerhalb der Aufnahme verschieben. |
| **Versionen vergleichen** | Benannte Schnittstände im Projekt speichern und synchron anhand von Einzelbildern vergleichen. |
| **Shots suchen** | Lokale Suche nach dem Bildinhalt, auf Deutsch oder Englisch („maskierte Männer“, „Geldautomat“), und Vorschläge für freie Szenen. Das optionale Modell dafür wird einmalig geladen (156 MB). |
| 🧹 **Clip-Putzer** (Reiter „Shots“) | Zerlegt Aufnahmen in ihre Kamera-Shots, schneidet die ruckelnden Ränder weg, sortiert Stillstand, verrissene Schwenks und zu dunkle Shots aus und markiert, was schon benutzt ist. Drüberfahren spielt, Ziehen fügt ein |
| ✂ **Sprungschnitt-Block** (Strg+J) | Clip wird zu 2–4 harten Sprüngen auf den nächsten Beat-Markern (je ≥ 0,3 s vorwärts, Clip-Ränder ausgelassen); optional nur auf Blaulicht-an schneiden |
| ⭐ **Favoriten & Selbst gemacht** | Stern an jedem Effekt/Übergang, Favoriten oben in Bibliothek, Inspector und Rechtsklick-Menü (per Ziehen sortierbar); eigene Presets aus Effekten oder Übergängen speichern |
| 🎵 **Song mitschieben** | Schneidest du vorne etwas weg, rutscht der Song mit – die Schnitte bleiben auf ihren Beats; der Song endet mit dem Bild (Fade-out) |
| 🎨 **Effekte & Farbe** | 188 Effekte, Filter/Looks, Farbräder, Kurven, LUTs, 3D-Ebenen mit Kamera, Keyframes & Graph-Editor |
| 🎚 **Song-Stems** | KI zerlegt Songs in Gesang, Drums, Bass, Rest (+ Instrumental) – lokal (HT-Demucs) |
| ✂ **KI-Ausschneiden** | Auto oder Person anklicken → folgt durch den ganzen Clip, als eigene Ebene (Text dahinter, Hintergrund unscharf) |
| 📝 **Text-Schnitt** | Wortgenaue Spracherkennung (whisper.cpp): Wörter löschen = schneiden, Füllwörter & Pausen raus |
| 🔍 **Auto-Zoom** | Punch-ins, Puls, Drop-Hits und Shakes genau auf den Beat |
| 🌐 **Online-Musik & Sounds** | Lizenzfreie Songs und Effekte suchen, anhören, einfügen (Openverse) – Credits automatisch |
| 🐢 **Optical-Flow-Zeitlupe** | Zwischenbilder als Clip-Einstellung: KI (RIFE) oder Frame-Blending, Timing bleibt |
| 🗣 **KI-Stimmen & Übersetzen** | Natürliche Stimmen (Piper: Thorsten, Kerstin, Englisch) und Untertitel Deutsch ↔ Englisch – alles lokal |
| 🎼 **Song auf Videolänge** | Kürzt oder verlängert Songs unhörbar an Taktgrenzen (Harmonie-Vergleich), endet auf dem echten Schluss |
| 🎥 **Shot-Analyse** | Kamerabewegung jedes Clips als Pfeil, doppelte Shots markiert, Shots abwechselnd sortieren (Schnittpunkte bleiben) |
| 🥁 **Beat-Cutter** | Song analysieren → Schnitt auf jedem Beat, Takt, Kick oder dynamisch (schnell im Drop); Clips automatisch an die besten Stellen setzen oder eigenes Video an den Beats schneiden, Beat-Raster zum Einrasten |
| ⚡ **Tempo & Audio** | Velocity/Speed-Ramps, KI-Zeitlupe, Stimm-Effekte, Mixer, Beat-Erkennung, Soundeffekte-Bibliothek |
| 🧠 **KI (lokal)** | Hochskalieren ×2/×4, Gesichter, Hintergrund entfernen, Auto-Edit |
| 💬 **Animierte Untertitel** | Whisper hört zu, jedes Wort wird im Takt animiert – 10 TikTok-Stile (Pop, Box, Karaoke, Wort für Wort, Neon …), Stil jederzeit für alle änderbar |
| 🙈 **Zensur & Tracking-Maske** | KI findet und verfolgt **jedes Gesicht** automatisch → verpixeln, weichzeichnen oder Balken; Objekte (Kennzeichen, Logos) per Rahmen verfolgen; Maske „nur Bereich zeigen / ausschneiden“ |
| 📷 **Foto-Modus** | Originalauflösung, Wasserzeichen, Ebenen, Korrekturpinsel, RGB-Kurven, HSL, eigene Looks und 3D-LUTs. Vorher-Nachher-Vergleich und Mehrfach-Export als PNG, JPEG oder WebP. |
| 📤 **Export** | 720p bis 8K, Hoch- oder Querformat, H.264, H.265 und AV1 auf der Grafikkarte, dazu ProRes. 4K-Aufnahmen liest die Grafikkarte, Farben genau wie in der Aufnahme |
| 🎧 **Vorschau = Export** | Song, Bild und Klang-Effekte laufen in der Vorschau genau so wie in der fertigen Datei: Schnitte sitzen beim Anhören da, wo sie wirklich sind |

<p align="center">
  <img src=".github/readme/photo.png" alt="Foto-Modus" width="49%">
  <img src=".github/readme/start.png" alt="Startbildschirm" width="49%">
</p>

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

## VELOX mit Codex oder Claude steuern

Unter **Hilfe → KI-Steuerung / API** steht der passende PowerShell-Befehl. Er richtet die Verbindung einmalig über MCP ein. Dafür brauchst du Node.js und die Befehlszeile von Codex oder Claude Code. Falls der Eintrag `velox` schon eingerichtet ist, kannst du diesen Schritt überspringen.

Lass VELOX geöffnet und starte einen neuen Chat. Frag zuerst „Welche VELOX-Version läuft?“ Mit `velox_ping` prüft der Assistent die Verbindung ohne Projektdaten. Danach kann er zum Beispiel Clips importieren, schneiden, Einzelbilder prüfen und exportieren. Über `velox_commands` und `velox_catalog` kann er gezielt nach Befehlen und Effekten suchen.

Die Schnittstelle läuft lokal. Der Assistent kann das offene Projekt ändern. Bei Aufrufen können Daten wie Dateipfade oder Einzelbilder an den KI-Anbieter gehen. Die Datei `api.json` bleibt auf deinem PC.

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

## 📁 Wo liegt was?

- Projekte, Exporte, Fotos, Vorlagen: `Dokumente\VELOX Studio`
- Einstellungen, KI-Modelle, Logs: `%APPDATA%\velox-studio`
- Probleme? **Hilfe → Fehlerbericht erstellen** und die Datei vom Desktop schicken.

<sub>Bildmaterial in Screenshots und Vorlagen-Vorschaubildern: <a href="https://mango.blender.org">Tears of Steel</a> © Blender Foundation, Lizenz <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>.</sub>

<p align="center"><img src=".github/readme/divider.png" width="100%" alt=""></p>

## 📄 Lizenz

VELOX Studio: **MIT** (siehe [LICENSE](LICENSE)).
Mitgeliefert: [FFmpeg](https://ffmpeg.org) als eigenständiges Programm (GPL v3). KI-Modelle haben eigene Lizenzen und werden erst bei Bedarf geladen (z. B. SD-Turbo: Stability AI Community License, nur nicht-kommerziell).

<p align="center"><img src=".github/readme/icon.png" width="72" alt="VELOX"><br><sub><b>VELOX STUDIO</b> · made by VELOX</sub></p>
