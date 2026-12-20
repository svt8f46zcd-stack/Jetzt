# TrackSpec Studio

Neues Hauptrepository für TrackSpec Studio.

## Migration

Der Quellstand wurde aus [lolbeast86-lgtm/Rznrjz](https://github.com/lolbeast86-lgtm/Rznrjz) übernommen. Der Migrationsstand basiert auf dem Quell-Repository-Commit `ada62c7c89ebd9322c427b434af9bb401d1b4d06`.

Die Audiodatei `public/assets/aistudio/See_Me_Coming_cec6bc1e.mp3` wurde wegen ihrer Größe nicht in diesen Migrationscommit kopiert. GitHub Actions bezieht sie für die Real-Audio-Tests per Sparse Checkout aus dem unveränderlichen Quell-Repository-Commit `ada62c7c89ebd9322c427b434af9bb401d1b4d06`.

Die Datei `Rznrjz_audio_analysis_completion.zip` ist als ursprüngliches Patch-Artefakt enthalten. Sie ist noch nicht automatisch in die Anwendung integriert.


## Lokale Validierung

Voraussetzung: Node.js 24.12 oder neuer.

```bash
npm install
npm run validate
```

Der Validierungslauf umfasst TypeScript-Prüfung, sämtliche Tests unter `src/utils/*.test.ts` und einen Vite-Produktionsbuild. GitHub Actions führt denselben Ablauf bei Änderungen an `main` und `migration/**` aus. CI installiert exakt aus der eingecheckten `package-lock.json`; Änderungen an Abhängigkeiten müssen lokal mit `npm install` samt Lockfile committed werden.

## Noch offen

- Die große Audiodatei liegt aus Gründen der Repository-Größe weiterhin nicht in `main`. CI bezieht sie bei jedem Lauf vom oben dokumentierten, fest gepinnten Quell-Commit; die zwei Real-Audio-Tests laufen daher in CI mit der echten Datei. Lokale Checkouts ohne diese Referenzdatei weisen die beiden Tests ausdrücklich als übersprungen (nicht als bestanden) aus.
- Das ZIP-Patch-Artefakt ist noch nicht integriert. Vor einer Übernahme müssen die enthaltenen Änderungen gegen den aktuellen Stand von `dspCore.ts` geprüft und separat benchmarked werden.
