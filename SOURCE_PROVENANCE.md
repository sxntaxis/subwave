# Production source checkpoint

This tree is a source-only recovery snapshot copied from the running G6 controller image, not a claim that repository history reproduces production. Deployed image: `sha256:4f5e7b19923e338485fa2d131403d1d82ac29a3be542769506ebc65fdc938134`; rollback parent: `sha256:134b606e0501a9cde746dde94446a86e4502662c9505f1e1d121fba0350089c2`.

`controller/src`, `controller/scripts`, `controller/package.json`, and `controller/package-lock.json` include all 901 expected `/app` source files. Their original image bytes were SHA-256 verified against the private qualification manifest. A small set of private host/path literals was sanitized for public publication; details are in `SANITIZATION.md`. The public tree has a separate SHA-256 manifest.

History is a clean source-only checkpoint. The best verified historical reference was `fba8d794d2011f1f83dabe7bffba38102cb809fb` (`mi-v3-plan-incomplete-retry-qualified`), but scanning showed user-specific filesystem paths and private/local hostnames in its tree. It is historical context only and is intentionally not reachable from this checkpoint. Source and image ancestry are not complete; no reproducible clean build is claimed.

The snapshot includes CLAP2, Essentia, director, continuity, Coyote client/IPC adapter, and Discogs400 code present in the image. It is not a backup of models, audio, databases, station state, or images. No databases, runtime settings, credentials, logs, audio, lyrics, or model artifacts are included.
