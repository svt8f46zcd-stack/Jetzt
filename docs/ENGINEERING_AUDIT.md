# TrackSpec Studio – Engineering Audit (Cycle 4: Core Separation Correction)

Stand: 2026-12-20  
Arbeitsverzeichnis-Hinweis: Der lokale Container-Workspace enthält kein `.git`-Verzeichnis (`git status` liefert `not a git repository`). Daher konnte kein Commit auf `main` geprüft oder erstellt werden; die Ausgangsbasis wurde direkt im aktuellen Dateisystem verifiziert.

---

## 1. Ausgangszustand (direkt im Code verifiziert)

Bei der erneuten Analyse der bestehenden Codebasis vor Beginn von Cycle 4 wurden folgende tatsächliche Zustände und Mängel festgestellt:

1. **`preview30` als Default in `src/components/StemSeparatorView.tsx` (Zeile 157):**
   - `const [scope, setScope] = useState<'full' | 'preview30'>('preview30');`
   - Beim Öffnen der Stem-Separation war `30s Peak Preview` vorausgewählt, wodurch Tracks > 32 s standardmäßig auf einen 30-Sekunden-Ausschnitt gekürzt wurden.
   - Die Ergebnisansicht zeigte ausschließlich `result.metrics.durationSec`, jedoch weder die Originaldauer noch ob ein Track vollständig oder als 30s-Preview verarbeitet wurde.
2. **Async-Race bei Abbruch & Neustart in `src/components/StemSeparatorView.tsx`:**
   - Wurde während `fetch()` oder `decodeAudioData()` auf **Cancel** geklickt, war `workerRef.current` noch `null`. Nach Abschluss des asynchronen Decodings lief `runSeparation()` weiter und startete trotzdem einen Worker.
   - `separateAudioBuffer()` und `separateAudioRefinedDsp()` besaßen keinen optionalen Abbruch-Callback (`shouldCancel`), um einen laufenden Durchlauf sauber vorzeitig zu beenden.
3. **`NaN`/`Infinity`-Leck im Legacy-Adapter-Residual (`src/utils/separationAdapter.ts`):**
   - Obwohl `separateAudioBuffer()` intern nicht-endliche Eingangssamples bereinigte, berechnete `runSeparationAdapter()` anschließend `resL[i] = chL[i] - sl` und `origBuf` noch auf den rohen, unbereinigten Eingangsarrays `chL`/`chR`. Dadurch wurden `residual` und Rekonstruktionsmetriken im Legacy-Adapter-Pfad bei `NaN`/`Infinity` kontaminiert (durch den neuen Cycle-4-Regressionstest direkt aufgedeckt).
4. **Baseline-Tests vor Änderungen:**
   - `npm run typecheck`: 0 Fehler
   - `npm run test`: **79 / 79** Tests bestanden (`38.0 s`)

---

## 2. Umgesetzte Änderungen

### Neue Dateien
- **`src/utils/separationScope.ts`**
  - Definiert `DEFAULT_SEPARATION_SCOPE = 'full'` und `PREVIEW_WINDOW_SEC = 30`.
  - Implementiert `selectSeparationRange(channel0, totalFrames, sampleRate, scope)`:
    - Im Standardmodus `'full'` wird **niemals** gekürzt (`sliceStartFrame = 0`, `sliceLengthFrames = totalFrames`, `wasSliced = false` — unabhängig von 30 s, 60 s, 3 min, 6 min oder 10 min).
    - Im expliziten Modus `'preview30'` wird ausschließlich bei `totalFrames > sampleRate * 30` ein 30-Sekunden-Peak-Fenster mit `NaN`/`Infinity`-sicherem RMS-Scan gewählt.
  - Implementiert `createSeparationRunTracker()` (Generationen-Token für deterministischen Abbruch und race-freien Neustart über `fetch`/`decodeAudioData`/Worker hinweg).
- **`src/utils/cycle4CoreSeparation.test.ts`**
  - Neue Test- und Benchmark-Suite für Ziele 1–4 (4 Testblöcke: 30s/60s/3m/6m/10m Range-Logik, End-to-End-Separation + WAV-Export-Längenprüfung, Sample-Rate-Erhalt 44.1/48/96 kHz + `NaN`/`Infinity`-Schutz + Cancel/Restart, sowie objektiver Head-to-Head-Engine-Vergleich).
- **`docs/ENGINEERING_AUDIT.md`**
  - Dieser Audit- und Abnahmebericht.

### Geänderte Dateien
- **`src/components/StemSeparatorView.tsx`**
  - Standard-Scope auf `DEFAULT_SEPARATION_SCOPE` (`'full'`) umgestellt; `<option value="full">Full Track (Standard)</option>` steht an erster Stelle, `<option value="preview30">30s Peak Preview</option>` bleibt manuell wählbar.
  - Range-Auswahl an `selectSeparationRange()` delegiert.
  - Originaldauer (`processedRange.originalDurationSec`) und tatsächlich verarbeitete Dauer (`result.metrics.durationSec`) werden nach Abschluss konsistent im Status-Badge sowie in der Karte **Verarbeitet / Original** angezeigt (inkl. Startzeitpunkt bei `30s Preview`).
  - `runTrackerRef` schützt alle `await`-Grenzen (`arrayBuffer`, `fetch`, `decodeAudioData`) sowie `worker.onmessage`/`worker.onerror` gegen verspätete Events nach Abbruch oder Neustart.
  - Bestehende Preview-Funktionen (`preview30` und nativer HTML5-WAV-Preview je Stem) sowie der WAV-Export vollständiger verarbeiteter Puffer bleiben vollständig erhalten.
- **`src/utils/audioSeparator.ts` & `src/utils/refinedDspSeparator.ts`**
  - Exportieren `SeparationCancelledError` und unterstützen optionales `options.shouldCancel?: () => boolean` in den STFT-Verarbeitungsschleifen (ohne Overhead bei Auslassung).
- **`src/utils/separationAdapter.ts`**
  - Leitet `shouldCancel` an beide Engines weiter.
  - Bereinigt nicht-endliche Eingangssamples lazy (Zero-Copy bei sauberen Eingaben) vor der Berechnung von Legacy-`residual` und `origBuf`.
  - Ergänzt `estimatedPeakWorkingBytes` symmetrisch auch für Legacy DSP in `diagnostics` und `isolationReport`.
- **`src/workers/separator.worker.ts`**
  - Leitet `shouldCancel` an `executeSeparatorRequest()` weiter und wandelt `SeparationCancelledError` im Worker sauber in `{ type: 'cancelled' }` um.

---

## 3. Tatsächliche Testresultate (Abnahme nach letzter Code-Änderung)

| Befehl | Ergebnis | Details |
| :--- | :--- | :--- |
| `npm run typecheck` | **PASS** (Exit 0) | `tsc --noEmit` — 0 Fehler |
| `npm run test` (via `validate` & direkt) | **PASS** (Exit 0) | **83 / 83** Tests bestanden, **0** fehlgeschlagen (`45.13 s`) |
| `npm run build` | **PASS** (Exit 0) | `vite build` — 1705 Module, `dist/assets/separator.worker-C2QwrrMr.js` (`49.39 kB`), `dist/assets/index-Bmxadi3u.js` (`1,141.08 kB`), `807 ms` |
| `npm run validate` | **PASS** (Exit 0) | `typecheck` + `test` (**83/83 pass**) + `build:check` (`794 ms`) |
| Browser-Verifikation (`playwright-cli`, Chromium `1440×900`) | **PASS** | Tab „Stem Separation“ geöffnet: `#sep-scope` vorausgewählt auf `full` (`Full Track (Standard)`), Umschalten auf `preview30` und zurück auf `full` erfolgreich, `#sep-engine` auf `legacy-dsp` (`Legacy DSP (Standard)`), **0 Console-Fehler / 0 Warnungen**. |

### Abgedeckte Cycle-4-Regressionen (`src/utils/cycle4CoreSeparation.test.ts`)
- **Full Track als Default & 5 Dauern (30 s, 60 s, 3 min, 6 min, 10 min):**
  - `selectSeparationRange()` bei `44.1 kHz` und `48 kHz`: keine Kürzung im Default-/Full-Modus; exakte 30s-Peak-Auswahl ausschließlich bei explizitem `preview30` und Dauer > 30 s.
  - End-to-End-Ausführung (`executeSeparatorRequest` + `encodeStereoWav`) für alle 5 Dauern (`30 s`, `60 s`, `180 s`, `360 s`, `600 s` @ `2000 Hz` für deterministische CI-Laufzeit): alle 6 Stems besitzen exakt `dur * sr` Samples und exportierte 24-Bit-WAVs exakt `dur * sr * 2 * 3` Datenbytes; explizites `preview30` auf 3 min liefert exakt 30 s.
- **Sample-Rate-Erhalt:** Verifiziert für `44100 Hz`, `48000 Hz` und `96000 Hz` in beiden Engines (`legacy-dsp` und `dsp-refined`).
- **`NaN` / `Infinity`-Sicherheit:** Verifiziert in `selectSeparationRange()`, `legacy-dsp` und `dsp-refined` inkl. aller 6 Stems, `residual` und Metriken.
- **Abbruch & Neustart:** Verifiziert über `createSeparationRunTracker()` (invalidierte Vorgänger-Generation) sowie direkten Mid-Run-Abbruch (`SeparationCancelledError`) und anschließenden vollständigen Neustart für **beide** Engines.

---

## 4. Objektiver Benchmark-Vergleich (Legacy DSP vs. Refined DSP)

Alle Messungen wurden in `src/utils/cycle4CoreSeparation.test.ts` auf **identischen Eingabedaten**, identischer Sample-Rate (`48 kHz`) und identischem Preset (`preset: 'hard-techno'`) durchgeführt.

### 4.1 Synthetische Referenz-Szenarien mit bekanntem Ground Truth (4 s @ 48 kHz)

| Szenario | Stem | Legacy SI-SDR / SIR / Leak (dB) | Refined SI-SDR / SIR / Leak (dB) | Legacy Stereo-Corr (Δ) | Refined Stereo-Corr (Δ) | Legacy Transient (ΔAtk / Match / Drift) | Refined Transient (ΔAtk / Match / Drift) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. Kick vs Rumble** | `kick` | **6.1 / 10.2 / -11.2** | -4.0 / 2.2 / -7.6 | 1.000 (0.000) | 1.000 (0.000) | **-3.2 dB / 1.00 / 12.5 ms** | -8.1 dB / 0.55 / 5.0 ms |
| | `bass` | **9.9 / 13.7 / -14.1** | -2.8 / 0.2 / -4.9 | 1.000 (0.000) | 1.000 (0.000) | -0.9 dB / 0.68 / 0.0 ms | -7.2 dB / 0.44 / 2.5 ms |
| **2. Kick vs Synth** | `kick` | **8.5 / 16.8 / -17.4** | 1.9 / 13.2 / -15.3 | 0.955 (0.045) | 0.935 (0.065) | -2.5 dB / 1.00 / 12.5 ms | **-2.0 dB / 1.00 / 7.5 ms** |
| | `synths` | 1.9 / 25.2 / -27.3 | **3.4 / 26.4 / -28.0** | -0.348 (0.360) | **0.164 (0.152)** | -11.3 dB / 0.27 / 2.5 ms | -13.0 dB / 0.04 / 0.0 ms |
| **3. Bass vs Percussion** | `bass` | **15.6 / 23.9 / -24.0** | 2.3 / 11.3 / -13.3 | 1.000 (0.000) | 0.999 (0.001) | -2.0 dB / 0.66 / 0.0 ms | -8.1 dB / 0.37 / 0.0 ms |
| | `drums` | -7.1 / 8.3 / -16.2 | **-6.0 / 14.2 / -21.2** | 0.993 (0.007) | 0.993 (0.007) | -19.2 dB / 0.00 / 2.5 ms | **-13.5 dB / 0.00 / 2.5 ms** |
| **4. Vocal vs Synth** | `vocals` | **-13.6 / -9.5 / -4.3** | -16.1 / -11.9 / -4.3 | **0.818 (0.182)** | 0.745 (0.255) | **-8.8 dB / 0.35 / 12.5 ms** | -17.0 dB / 0.12 / 5.0 ms |
| | `synths` | 4.1 / **18.6 / -20.0** | **4.8** / 15.2 / -16.5 | -0.461 (0.473) | **0.144 (0.132)** | -7.1 dB / 0.56 / 7.5 ms | -6.8 dB / 0.52 / 10.0 ms |
| **5. FX vs Drums** | `ambience` | -5.2 / **21.2 / -27.5** | **-5.0** / 15.5 / -21.7 | 0.004 (0.731) | 0.020 (0.715) | -12.0 dB / 0.07 / 5.0 ms | -12.0 dB / 0.10 / 10.0 ms |
| | `drums` | 3.2 / 12.2 / -13.9 | **3.4 / 13.3 / -14.9** | 0.726 (0.274) | **0.778 (0.222)** | -0.3 dB / 1.00 / 0.0 ms | -0.3 dB / 1.00 / 0.0 ms |
| **6. Atmosphere vs All** | `kick` | **0.8** / 3.4 / -6.0 | -3.3 / 3.4 / **-8.4** | 0.981 (0.019) | **0.989 (0.011)** | **-3.3 dB / 1.00 / 12.5 ms** | -7.9 dB / 0.64 / 7.5 ms |
| | `bass` | **4.2 / 6.1 / -7.6** | -0.7 / 2.6 / -6.0 | **0.991 (0.009)** | 0.980 (0.020) | +1.4 dB / 0.63 / 2.5 ms | -4.2 dB / 0.73 / 0.0 ms |
| | `drums` | **-0.4 / 3.4 / -6.6** | -2.2 / 1.7 / -6.0 | 0.867 (0.133) | **0.932 (0.068)** | -0.4 dB / 1.00 / 0.0 ms | -0.5 dB / 1.00 / 0.0 ms |
| | `vocals` | -15.9 / -11.9 / -4.1 | **-9.1 / -4.1 / -5.5** | **0.795 (0.205)** | 0.472 (0.528) | **-9.5 dB / 0.24 / 12.5 ms** | -21.9 dB / 0.00 / 22.5 ms |
| | `synths` | 3.2 / **14.7 / -16.4** | **4.8** / 13.3 / -14.5 | -0.449 (0.461) | **0.089 (0.077)** | -6.0 dB / 0.38 / 12.5 ms | -8.6 dB / 0.46 / 10.0 ms |
| | `ambience` | **-8.3 / -1.8 / -7.1** | -9.6 / -6.3 / -3.8 | **0.094 (0.521)** | 0.025 (0.590) | -8.8 dB / 0.26 / 12.5 ms | -7.5 dB / 0.56 / 10.0 ms |

### 4.2 Rekonstruktion, Max-6×6-Off-Diagonal-Leakage, Laufzeit & Peak Memory

| Szenario | Legacy ReconNoR | Refined ReconNoR / +R (Res%) | Legacy Max Off-Diag 6×6 | Refined Max Off-Diag 6×6 | Legacy Zeit / EstBuf / RSS | Refined Zeit / EstBuf / RSS |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 1. Kick vs Rumble | `-120.0 dB` | `-6.3 dB` / `-120.0 dB` (`23.41%`) | `-4.6 dB` | `-4.8 dB` | `488 ms` / `9.1 MB` / `220.6 MB` | `1140 ms` / `12.0 MB` / `244.6 MB` |
| 2. Kick vs Synth | `-120.0 dB` | `-17.3 dB` / `-120.0 dB` (`1.88%`) | `-1.2 dB` | `-2.8 dB` | `420 ms` / `9.1 MB` / `289.8 MB` | `1015 ms` / `12.0 MB` / `271.7 MB` |
| 3. Bass vs Percussion | `-120.0 dB` | `-4.6 dB` / `-120.0 dB` (`34.60%`) | `-2.4 dB` | `-2.9 dB` | `489 ms` / `9.1 MB` / `295.4 MB` | `1172 ms` / `12.0 MB` / `295.4 MB` |
| 4. Vocal vs Synth | `-120.0 dB` | `-13.5 dB` / `-120.0 dB` (`4.44%`) | `-2.3 dB` | `-1.8 dB` | `431 ms` / `9.1 MB` / `301.2 MB` | `882 ms` / `12.0 MB` / `301.2 MB` |
| 5. FX vs Drums | `-120.0 dB` | `-3.3 dB` / `-120.0 dB` (`46.44%`) | `-1.3 dB` | `-2.5 dB` | `467 ms` / `9.1 MB` / `312.9 MB` | `1053 ms` / `12.0 MB` / `312.9 MB` |
| 6. Atmosphere vs All | `-120.0 dB` | `-4.4 dB` / `-120.0 dB` (`36.48%`) | `-2.2 dB` | `-5.1 dB` | `456 ms` / `9.1 MB` / `312.9 MB` | `1012 ms` / `12.0 MB` / `294.9 MB` |

### 4.3 Realer MP3-Track — 30 s Drop (`See_Me_Coming_cec6bc1e.mp3`, `48 kHz`) **[PROXY — KEIN GROUND TRUTH]**

> **Wichtige Kennzeichnung:** Für den realen MP3-Track liegen keine isolierten Original-Stems vor. Daher sind **keine** echten SI-SDR-, SIR- oder Leakage-Aussagen möglich; `ProxyMaxOffDiag` ist ausschließlich eine referenzfreie RMS-Hüllkurven-Ähnlichkeit (`mode: 'proxy-envelope'`).

- **Original Stereo-Korrelation:** `0.781`
- **Legacy DSP:** `ReconNoR = -140.0 dB` | `ProxyMaxOffDiag [PROXY] = -0.5 dB` | Laufzeit = **`3441 ms`** | `EstBuf = 66.3 MB` | `Peak RSS = 387.6 MB`
- **Refined DSP:** `ReconNoR = -18.9 dB` | `ReconWithR = -120.0 dB` | `Residual = 1.29%` | `ProxyMaxOffDiag [PROXY] = -0.2 dB` | Laufzeit = **`7462 ms`** (~2.17× langsamer) | `EstBuf = 88.2 MB` (+33% Arbeits-Puffer) | `Peak RSS = 404.1 MB`

### 4.4 Entscheidung zu Ziel 3 (Standard-Engine)

**Entscheidung: `legacy-dsp` BLEIBT die Standard-Engine; `dsp-refined` bleibt explizit auswählbare Beta-Option.**

Begründung anhand der gemessenen Daten:
- **Refined DSP gewinnt punktuell** bei Synth-Stereo-Korrelation (Szenarien 2, 4, 6), Drums-SIR (Szenarien 3, 5), maximalem Off-Diagonal-Bleed in Szenario 6 (`-5.1 dB` vs `-2.2 dB`) sowie der ehrlichen Auslagerung mehrdeutiger Energie in `residual`.
- **Refined DSP verliert jedoch deutlich** in den für elektronische Musik zentralen Kernbereichen:
  - **Kick-Isolation:** `-4.0 dB` vs `+6.1 dB` SI-SDR (Szenario 1), `+1.9 dB` vs `+8.5 dB` (Szenario 2), `-3.3 dB` vs `+0.8 dB` (Szenario 6) sowie schwächerer Kick-Transientenerhalt (`-8.1 dB` vs `-3.2 dB` in Szenario 1).
  - **Bass-Isolation:** `-2.8 dB` vs `+9.9 dB` SI-SDR (Szenario 1), `+2.3 dB` vs `+15.6 dB` (Szenario 3), `-0.7 dB` vs `+4.2 dB` (Szenario 6), da 23–46 % der Low-End-Energie in `residual` abfließen.
  - **Vocal-Isolation:** Beide DSP-Engines liegen deutlich negativ (`-13.6 dB` Legacy vs `-16.1 dB` Refined in Szenario 4); DSP-Heuristiken ersetzen kein neuronales Vocal-Modell.
  - **Laufzeit & Speicher:** Refined DSP benötigt ~2.1–2.4× mehr Rechenzeit und ~33 % mehr Puffer-RAM (besonders relevant für Full-Track-Verarbeitung von 6–10 Minuten im Browser).

Eine Umstellung des Standards auf `dsp-refined` wäre durch die Daten nicht gedeckt und wurde daher bewusst **nicht** vorgenommen.

---

## 5. Offene Probleme & Technische Einschränkungen

1. **Kein reales 6-Stem-Referenz-WAV-Dataset im Repository:** Objektive SI-SDR-/SIR-/Leakage-Messungen basieren derzeit auf deterministischen synthetischen Referenzen; reale Tracks können nur über Proxy-Metriken diagnostiziert werden.
2. **RAM-Bedarf bei sehr langen Full-Track-Dateien (6–10 min @ 48/96 kHz) im Browser:** Da alle 6 Stereo-Float32-Stems im Arbeitsspeicher für synchrones Web-Audio-Playback und WAV-Export gehalten werden (~1.38 GB für 10 min @ 48 kHz bei Legacy DSP, ~1.84 GB bei Refined DSP), können Geräte mit knappem Browser-RAM bei 10-Minuten-96-kHz-WAVs an Tab-Speichergrenzen stoßen; ein Chunked-/Streaming-Export-Pfad ist noch nicht implementiert.
3. **Refined DSP Low-End-Residual-Abfluss (23–46 %):** Das Ambiguity-Gate in `refinedDspSeparator.ts` routet bei Kick/Rumble-Überlappungen zu viel Nutzenergie in `lowResidual`, wodurch Kick- und Bass-SI-SDR deutlich hinter Legacy DSP zurückfallen.
4. **DSP-Vocal-Limitierung:** Sowohl Legacy DSP als auch Refined DSP erreichen in Vocal-vs-Synth-Szenarien negative SI-SDR-Werte (`-13.6 dB` / `-16.1 dB`). Echte Vocal-Separation erfordert ein angebundenes neuronales Backend (`Neural Hybrid` bleibt ehrlich als nicht verfügbar markiert).
5. **Kein Git-Repository im Container-Workspace:** Commit-Verifikation gegen `main` (`6df5ff3`) und Git-Commit-Erstellung sind in dieser Umgebung nicht verfügbar.
