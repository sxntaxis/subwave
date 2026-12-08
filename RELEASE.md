# G6 release summary (sanitized)

Candidate image: `sha256:4f5e7b19923e338485fa2d131403d1d82ac29a3be542769506ebc65fdc938134`. Rollback parent: `sha256:134b606e0501a9cde746dde94446a86e4502662c9505f1e1d121fba0350089c2`. The controller-only override enabled `SUBWAVE_DISCOGS400_CONTEXT=1`; a separate read-only IPC extension served Discogs400 context. Live readiness and bounded controller-to-Coyote comparison passed. Typecheck/lint were not run because exact pinned development tools were unavailable; broad suites were not rerun for activation. No natural on-air picker invocation is asserted.

Rollback procedures, exact host changes and private activation evidence are retained locally and are intentionally not published. This summary is not a substitute for the operator-local recovery record.
