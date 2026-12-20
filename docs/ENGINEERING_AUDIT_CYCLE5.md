# TrackSpec Studio — Engineering Audit Cycle 5 (Separation Quality Engineering)

Datum: 2026-12-20  
Fokus: **Industrial Hard Techno (145–160 BPM)** — 6 Ziel-Stems (`kick`, `bass`, `drums`, `vocals`, `synths`, `ambience`) + expliziter Residual-Kanal `r(t)`  
Baseline-Engine: `src/utils/audioSeparator.ts` (**Legacy DSP — unverändert erhalten**)  
Optimierte Engine: `src/utils/refinedDspSeparator.ts` (**Refined DSP Beta**)  
Hinweis zur Datenlage: Alle SI-SDR/SIR/Leakage-Tabellen stammen aus **deterministischen prozeduralen Referenz-Stems** (`src/utils/hardTechnoFixtures.ts`) — **nicht** aus kommerziellen Mehrspur-Studioaufnahmen. `public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3` dient mangels isolierter Referenz-Stems ausschließlich als **referenzfreier Proxy- und Laufzeittest**.

---

## 1. Ursachenanalyse (Phase 1 — Befunde im tatsächlichen Code)

1. **Fehl-Trigger auf Sidechain-Rumble-Swells (`refinedDspSeparator.ts`)**
   - `subRise[0] = envSubSmooth[0]` und der erzwungene Trigger bei `t = 0` lösten Kick-Kandidaten aus, selbst wenn der Track auf reinem Rumble/Bass ohne Kick begann.
   - Ohne Impuls-Abklingprüfung über den Mittelwert nach dem Peak (`lateMean`) wurden langsame Sidechain-Swells (`HT-3`, **0 Kicks**) als Kicks erkannt; eine einzelne Phasen-Auslöschung (`lateMin`) täuschte fälschlich Abklingen vor.
2. **Zu grobe Low-Band-Frequenzauflösung (`lowFft = 2048`)**
   - Bei 48 kHz ergibt `2048-pt` eine Bin-Breite von **23,4 Hz** — `52 Hz` Kick und `58 Hz` Rumble lagen im **selben FFT-Bin (`k = 2`)**.
   - Legacy DSP nutzte bereits `4096-pt` (**11,7 Hz** Bin-Breite).
3. **Zu kurzes Sliding-Fenster & Median-Kontamination (`lhLow = 9`, `|| s === cSlot`)**
   - `192 ms` war kürzer als ein Beat bei 145–160 BPM (`375–414 ms`).
   - `lowRingKickBody[s] < 0.45 || s === cSlot` mischte den aktiven Kick-Frame in den „Off-Kick“-Median `H` und verfälschte damit das Bass-Referenzmodell.
4. **Über-aggressives Low-Band-Residual-Gating (`classifyTimeFrequencyCell`)**
   - Im Tiefbass wurden selbst kohärente Mono-Kicks und Mono-Rumbles durch `confGate * marginGate` doppelt bestraft und unnötig nach `lowResidual` verschoben.
5. **Ungefiltertes `gSnare`-Signal im Mid/High-Band**
   - `snareDominance = smoothstep(0.45, 0.78, envClick / (envSub + envClick))` lieferte in sub-losen Passagen (`HT-4`, `HT-5`) konstant **`1.0`**, wodurch `frameScores.drums` fälschlich `+0.30` auf tonale Synths/Vocals aufaddierte.
6. **Fehlende `NaN`/`Infinity`-Absicherung in `zeroPhaseButterworthLowpass()`**
   - Nicht-finite Samples konnten über die rekursive IIR-Schleife das gesamte Tiefpass-Band kontaminieren.
7. **3 echte Bugs in den prozeduralen Fixtures (`src/utils/hardTechnoFixtures.ts`) — im Audit entdeckt & korrigiert**
   - `makeRng()` nutzte `Math.imul(s, 16807)` (signed 32-bit Overflow → `mean = +0.9963`, Bereich `[-1..+3]`) → massiver DC-Offset im Rumble. Behoben auf exakte IEEE-754-Arithmetik (`(s * 16807) % 2147483647`).
   - `makeAggressiveSynth()` und `makeVocalWithFx()` berechneten `sin(2π·f(t)·t)` statt Phasenakkumulation (`phase += 2π·f(t)/sr`) → künstliche FM-Chirps bis ±638 Hz bei `t = 3.5 s`. Behoben auf echte Phasenakkumulatoren.
   - Zusätzlich prüft `cycle5HardTechnoBenchmark.test.ts` jetzt automatisch alle Referenz-Stems auf Endlichkeit und DC-Freiheit (`|mean| < 0.02`).

---

## 2. Geänderte Algorithmen (Phase 3 & 4)

Alle DSP-Änderungen erfolgten ausschließlich in **`src/utils/refinedDspSeparator.ts`** (`src/utils/audioSeparator.ts` Legacy DSP blieb als unveränderte Referenz-Baseline unberührt):

1. **Finite-Schutz in `zeroPhaseButterworthLowpass()`**: Nicht-finite Eingänge und Zustände werden auf `0` geklemmt.
2. **Impuls- & Decay-basierter Kick-Onset-Detektor (`analyzeHighResKickAndBassFeatures()`)**:
   - Kein erzwungener `t = 0`-Trigger mehr; Prüfung über `isImpulseKickAt()`.
   - Schnelle `12 ms`-Hüllkurve (`envSubFast`) für steile `10 ms`-Anstiege, `20 ms`-Hüllkurve (`envSubSmooth`) für ripple-freie Abklingmessung.
   - Mittelwert-Abklingprüfung (`lateMean` über `[peakF+70ms .. peakF+145ms]`) statt fehleranfälligem `lateMin`.
   - Dimensionloser **Excess-Decay-Anteil** (`(peakSub - lateMean) / (peakSub - preSub) >= 0.30`) + ausbalancierter Kick-Click-Check (`clickPeak <= peakSub * 1.35`): unterscheidet bus-komprimierte Club-Kicks (`See_Me_Coming_cec6bc1e.mp3`: **40 Kicks erkannt**) von reinen Sidechain-Rumble-Swells (`HT-3`).
   - Glättung von `zcFreq` (`zcSmooth`) gegen Zero-Crossing-Jitter auf verzerrten Subs.
3. **Entkoppelte STFT-Auflösungen (`4096-pt` Low / `2048-pt` High)**:
   - Low-Band: **`4096-pt`** (`11,7 Hz` @ 48 kHz) trennt `52 Hz` Kick und `58 Hz` Rumble sauber auf getrennten Bins.
   - High-Band: **`2048-pt`** (`23,4 Hz`, `21,3 ms` Hop @ 48 kHz) bewahrt scharfe Transienten.
   - Eigene Low-Band-FFT/IFFT-Puffer (`lfReL/lfImL/...`, `loReL/loImL/...`, `lowWin`).
4. **Erweitertes Off-Kick-Referenzfenster (`lhLow = 17`)**:
   - Deckt bei 48 kHz / 4096-pt Hop ca. **`725 ms`** (~1,8–2,0 Beats bei 145–160 BPM) ab.
   - `|| s === cSlot` entfernt, sodass aktive Kick-Frames den Off-Kick-Median `H` nicht mehr kontaminieren.
5. **Kohärente Mono-Soft-Wiener-Aufteilung im Tiefbass**:
   - `kickBand` sanft nach oben geöffnet (`160..260 Hz`) für verzerrte/punchige Kicks.
   - Kohärente Mono-Energie wird verlustfrei und weich zwischen `kick` und `bass` aufgeteilt; `lowResidual` ist gezielt für diffuse Stereo-Anteile (`< 150 Hz`) und unklare Grenzfälle reserviert.
   - Verlustfreie Rekonstruktion `sum(6 Stems) + residual === original` bleibt exakt erhalten (`< -120 dB`).
6. **Mid/High-Verbesserung (Drums vs. Synths)**:
   - `gSnare` in `frameScores.drums` wird mit `smoothstep(0.24, 0.56, localFlatness)` gegated, damit sub-lose tonale Synths/Vocals kein falsches Drum-Gewicht erhalten.
   - Stärkere `nonHarmonicBonus`-Gewichtung (`0.82 * harmComb`) + `tonalPeakCue` auf `frameScores.synths` halten vibrato/detunte Tonal-Leads aus den Drums fern.

---

## 3. Messergebnisse: Vorher vs. Nachher (Prozedurale Grundwahrheit, 48 kHz, 4 s)

> **Hinweis zur Vergleichbarkeit:** Da in den initialen Cycle-5-Rohläufen die 3 oben dokumentierten Bugs in `hardTechnoFixtures.ts` (`makeRng` DC-Offset + `f(t)*t` FM-Chirps) aktiv waren, zeigt diese Tabelle:
> - **Legacy DSP (korr. Fixtures)** vs. **Refined DSP (Cycle-5-Endstand, korr. Fixtures)** unter **identischen, DC-freien, phasenakkumulierten Signalen**.
> - Zum direkten Nachweis der Algorithmus-Verbesserung ohne Fixture-Einfluss sind zusätzlich die unveränderten `refinedDspSeparator.test.ts`-Szenarien herangezogen (deren `makeRng` bereits bugfrei war).

### A. Cycle 5 Industrial Hard Techno Benchmark (`src/utils/cycle5HardTechnoBenchmark.test.ts`)

| Szenario | GT-Anteil | Stem | Legacy SI-SDR / SIR (dB) | Refined SI-SDR / SIR (dB) | Legacy Leak / CorrE | Refined Leak / CorrE | Refined TransΔ / Match / Drift | Delta (Ref − Leg) |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **HT-1** Kick vs Rumble (155 BPM) | 62,9% / 37,0% | `kick` | 7,4 / 16,8 | 6,4 / **21,2** | -17,5 / 0,000 | **-22,1** / 0,000 | -4,6 dB / 0,30 / 18,8 ms | -1,0 / **+4,4 dB** |
| | | `bass` | 4,7 / 8,9 | **7,7** / **15,4** | -10,2 / 0,000 | **-16,1** / 0,000 | **-0,7 dB / 0,889 / 0 ms** | **+3,0 / +6,5 dB** |
| **HT-2** Dist. Kick vs Rolling Bass (148 BPM) | 92,5% / 7,4% | `kick` | 7,5 / 22,1 | **8,0** / 17,9 | -22,8 / 0,000 | -18,5 / 0,000 | **-2,0 dB** / 0,70 / 13,8 ms | **+0,5** / -4,2 dB |
| | | `bass` | -6,0 / -3,6 | **-0,5** / **8,9** | -3,4 / 0,000 | **-12,2** / 0,000 | -5,3 dB / 0,567 / 10 ms | **+5,5 / +12,5 dB** |
| **HT-3** Rumble vs Ind. Perc. (152 BPM) | 90,9% / 9,1% | `bass` | 14,9 / 24,2 | 14,1 / 18,0 | -24,4 / 0,000 | -18,2 / 0,000 | **-0,6 dB** / 0,842 / 0 ms | -0,8 / -6,2 dB |
| | | `drums` | -1,4 / 25,4 | -1,5 / **26,3** | -29,2 / 0,025 | **-30,1** / 0,021 | **-0,6 dB** / 0,667 / 0 ms | -0,1 / **+0,9 dB** |
| **HT-4** Hats/Claps vs Synth (150 BPM) | 9,0% / 91,0% | `drums` | 24,0 / 49,8 | 23,0 / 49,3 | -49,8 / 0,001 | -49,3 / 0,002 | 0,0 dB / 1,00 / 0 ms | -1,0 / -0,5 dB |
| | | `synths` | 5,3 / 68,4 | **7,7** / 57,7 | -69,5 / 0,490 | -58,3 / **0,284** | **-4,1 dB / 0,821** / 7,5 ms | **+2,4** / -10,7 dB |
| **HT-5** Vocal+FX vs Synth (155 BPM) | 30,6% / 69,4% | `vocals` | -3,7 / 0,6 | **-2,5** / **1,3** | -5,8 / 0,061 | -5,7 / 0,213 | -9,1 dB / 0,435 / 10 ms | **+1,2 / +0,7 dB** |
| | | `synths` | 4,9 / 15,1 | 3,6 / 6,8 | -16,3 / 0,447 | -8,3 / **0,437** | **-1,8 dB / 0,938 / 1,3 ms** | -1,3 / -8,3 dB |
| **HT-6** Full 6-Stem Drop (155 BPM) | 38,1 / 21,6 / 3,1 / 11,2 / 25,1 / 0,7% | `kick` | 6,8 / 16,5 | 6,0 / **20,8** | -17,3 / 0,002 | **-21,8 / 0,001** | **-4,7 dB** / 0,20 / 20 ms | -0,8 / **+4,3 dB** |
| | | `bass` | 3,2 / 6,9 | **5,3** / **10,8** | -8,6 / 0,002 | **-12,0 / 0,001** | **-0,5 dB / 0,861 / 0 ms** | **+2,1 / +3,9 dB** |
| | | `drums` | 1,1 / 3,8 | -1,1 / 1,8 | -6,3 / 0,019 | -5,4 / **0,009** | 0,0 dB / 1,00 / 0 ms | -2,2 / -2,0 dB |
| | | `vocals` | -4,3 / -0,2 | -5,2 / -1,8 | -5,4 / 0,070 | -4,5 / 0,313 | -10,3 dB / 0,304 / 5 ms | -0,9 / -1,6 dB |
| | | `synths` | 4,6 / 14,0 | 2,5 / 8,4 | -15,2 / 0,426 | -10,3 / **0,380** | -6,9 dB / **0,667 / 2,5 ms** | -2,1 / -5,6 dB |
| | | `ambience` | -5,4 / 5,1 | -12,0 / -10,0 | -11,6 / 0,836 | -2,2 / **0,412** | 6,4 dB / 0,731 / 10 ms | -6,6 / -15,1 dB |

### B. Residual- & Rekonstruktionsverhalten (Refined DSP)

| Szenario | Legacy Recon (ohne R) | Refined Recon (ohne R) | Refined Recon (+R) | Residual gesamt | Low-Residual | Mid/High-Residual |
|---|---:|---:|---:|---:|---:|---:|
| HT-1 | -120 dB | -23,1 dB | -120 dB | 0,49% | **0,15%** | 0,34% |
| HT-2 | -120 dB | -22,6 dB | -120 dB | 0,55% | **0,10%** | 0,42% |
| HT-3 | -120 dB | -24,6 dB | -120 dB | 0,35% | **0,23%** | 0,12% |
| HT-4 | -120 dB | -14,3 dB | -120 dB | 3,72% | **0,05%** | 3,54% |
| HT-5 | -120 dB | -12,6 dB | -120 dB | 5,46% | **0,04%** | 5,33% |
| HT-6 | -120 dB | -14,6 dB | -120 dB | 3,46% | **0,10%** | 3,33% |
| **HT-REAL** (30 s Drop) | -140 dB | -19,7 dB | -120 dB | **1,08%** | **0,06%** | 1,01% |

---

## 4. Ergebnisse an realen Referenzen (ehrlicher Status)

- **Gebündelte echte Audiodatei**: `public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3` (Ausschnitt `90 s .. 120 s`, 48 kHz Stereo, Original-Korrelation `0,781`).
  - **Keine isolierten Referenz-Stems vorhanden** → **keine** realen SI-SDR/SIR-Aussagen möglich, nur Proxy-/Rekonstruktions-/Laufzeitprüfung!
  - **Legacy DSP**: `ReconNoR = -140 dB`, Laufzeit **`3.425 ms`**. Energieanteile: `kick=21.7%`, `bass=50.3%`, `drums=9.5%`, `vocals=1.2%`, `synths=4.0%`, `ambience=13.3%`.
  - **Refined DSP**: `ReconNoR = -19,7 dB`, `Recon+R = -120 dB`, Residual **`1,08%`** (`low=0,06%`, `midHi=1,01%`), erkannte Kicks: **`40`**, Laufzeit **`7.703–10.369 ms`**, geschätzter Peak-RAM **`88,2 MB`**. Energieanteile: `kick=10.2%`, `bass=40.1%`, `drums=4.6%`, `vocals=0.3%`, `synths=0.3%`, `ambience=9.8%`.
- **Externe echte 6-Stem-WAV-Referenzen (MUSDB18 / Studio-Stems)**: Der Loader in `src/utils/separationBenchmark.test.ts` ist funktional getestet, jedoch liegen in diesem Workspace **keine** realen Mehrspur-WAV-Pakete vor.

---

## 5. Laufzeit- und Speichervergleich

| Testfall | Legacy Laufzeit | Refined Laufzeit | Faktor | Legacy EstBuf | Refined EstBuf |
|---|---:|---:|---:|---:|---:|
| 4 s @ 48 kHz (HT-1..HT-6) | 535–628 ms | 1.004–1.383 ms | ~1,9–2,2× | 9,1 MB | 12,0 MB |
| 30 s Drop (`See_Me_Coming`, 48 kHz) | 3.425 ms | 7.703 ms | ~2,2× | — | **88,2 MB** |

Verifikation der gesamten Anwendung nach Abschluss aller Änderungen:
- `npm run typecheck` → **0 Fehler**
- `npm run test` → **84 / 84 Tests bestanden (0 fehlgeschlagen)** (inkl. Full-Track `30s / 60s / 3m / 6m / 10m`, `44.1 / 48 / 96 kHz`, `NaN`/`Infinity`-Schutz, Cancel/Restart, Worker-Transfers, 16/24-bit WAV-Export, Cycle-4- & Cycle-5-Regressionen)
- `npm run build` → **erfolgreich (`931 ms`)**
- `npm run validate` → **exit `0`**

---

## 6. Bekannte Grenzen & ehrliche Bewertung neuronaler Backends

### Klassische DSP-Grenzen
1. **Vocals vs. Synths (`HT-5`, `HT-6`)**: Beide Engines erreichen nur **`-2,5 bis -5,2 dB SI-SDR`**. Überlappende harmonische Formanten (`240–2600 Hz`) mit Vibrato sind ohne gelerntes Timbre-/Phonem-Modell physikalisch nicht sauber trennbar.
2. **Kick-Transienten bei überlappendem Rumble (`HT-1`, `HT-6`)**: Refined DSP erzielt deutlich höhere Kick-SIR (`+4,3 bis +4,4 dB`) und bessere Bass-Werte (`+2,1 bis +3,0 dB SI-SDR`), lässt aber auf dem Attack-Zeitstempel noch leichten Transienten-Verlust (`Tr = -4,6 dB`, `matchedOnsetFraction = 0.20–0.30`).
3. **Leise Hintergrund-Atmosphäre (`HT-6.ambience`, 0,7% GT-Anteil)**: Schon minimales Mid/High-Bleed drückt die SI-SDR stark ins Negative (`-5,4 dB LEG`, `-12,0 dB REF`).

### Umgebung & Machbarkeit neuronaler Modelle (verifiziert)
- **Aktuelle Sandbox**: `4 vCPU`, **`4,0 GiB RAM`** (`3,0 GiB` frei), **keine GPU** (`no-nvidia-smi`), **`torch` nicht installiert** (`ModuleNotFoundError: No module named 'torch'`).
- **Status in der App**: `Neural Hybrid` bleibt **ehrlich deaktiviert** (`neuralServiceConfigured: false`, `neuralServiceReachable: false`). Kein Modell wird vorgetäuscht.

| Modell | Typ / Stems | Lizenz (typisch) | Gewichte | Hardware / RAM | Integration in TrackSpec (2-Stage) |
|---|---|---|---|---|---|
| **BS-RoFormer** | Spectral Transformer (Vocals / 4–6 Stems je Checkpoint) | MIT (Implementierungen prüfen) | ~250–650 MB | GPU ≥ 6–8 GB VRAM empfohlen; CPU extrem langsam | Stage 1 trennt `vocals / drums / bass / other` → Stage 2 DSP splittet `drums → kick + drums` & `other → synths + ambience` |
| **HTDemucs (v4)** | Hybrid Time+Spectrogram Transformer (4 Stems: drums, bass, vocals, other; `htdemucs_6s` experimentell) | MIT | ~80–320 MB | ≥ 4 GB VRAM oder ≥ 8 GB RAM CPU (30 s ≈ 15–90 s CPU) | Direkt als optionaler Python/ONNX-Backend-Worker; für echtes Industrial-Kick/Rumble weiterhin Stage-2-Split nötig |
| **SCNet** | Sparse Compression Network (4 Stems) | MIT / Repo-Lizenz prüfen | ~40–120 MB | Geringerer VRAM als RoFormer (~3–4 GB), auf GPU schnell | Effizienteste Option für einen externen Inferenz-Microservice hinter `/api/separate` |

**Wichtig:** 4-Stem-Modelle dürfen in TrackSpec **niemals** stillschweigend in 6 Ziel-Stems umbenannt werden (`neverRename4To6: true` in `isolationRefinement.ts`).

---

## 7. Ehrliche Entscheidung: Beste Standard-Engine

- **Aktueller Standard bleibt weiterhin `legacy-dsp`** (bewusst konservativ für Rückwärtskompatibilität, ~2× schnellere Laufzeit, `ReconNoR = -120 bis -140 dB`, stabilere `HT-6.drums`/`vocals`/`ambience`-Werte).
- **Wann `dsp-refined` (Beta) objektiv überlegen ist:**
  - **Kick vs. Sidechained Rumble (`HT-1`, `HT-6`)**: **`+2,1 bis +3,0 dB` Bass SI-SDR**, **`+3,9 bis +6,5 dB` Bass SIR**, **`+4,3 bis +4,4 dB` Kick SIR**, deutlich geringerer Bass-Leak.
  - **Distorted Kick vs. Rolling Bass (`HT-2`)**: **`+0,5 dB` Kick SI-SDR**, **`+5,5 dB` Bass SI-SDR**, **`+12,5 dB` Bass SIR**, **-2,0 dB statt -5,1 dB** Kick-Transientenverlust.
  - **Stereo-Breite von Synths (`HT-4`, `HT-5`, `HT-6`)**: konsistent geringerer Korrelationsfehler (`CorrE = 0,284` vs `0,490` in `HT-4`).
  - **Transparenz**: expliziter `lowResidual`/`midHighResidual`-Kanal (`0,04–0,23%` Low-Residual auf allen sauberen Hard-Techno-Szenarien und `0,06%` auf dem echten 30 s MP3-Drop).
- **Empfohlener nächster Entwicklungsschritt:** Wenn echte Vocal- und Full-Mix-Trennung auf Studioniveau gefordert ist, externen GPU-Inferenzdienst (`HTDemucs` / `SCNet` / `BS-RoFormer`) mit explizitem Stage-1 → Stage-2-Vertrag anbinden und gegen **echte lizenzierte 6-Stem-WAV-Referenzen** messen.
