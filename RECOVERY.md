# Recovery notes

1. Fetch this branch/tag and verify `controller/` against `SOURCE_MANIFEST.sha256` before recovery.
2. The exact G6 and rollback image IDs are recorded in `SOURCE_PROVENANCE.md`; operator-local durable image tags are `local/subwave-g6-candidate:20261208-acf7afff` and `local/subwave-g6-parent:20261208-134b606e`. Image export/registry replication is not provided by this Git checkpoint.
3. Deployment recipe and activation/rollback procedure are in the operator-local G6 release record; a sanitized summary is in `RELEASE.md`. Do not infer a clean image build from this source snapshot.
4. Database, model, audio, schedule and runtime-state recovery requires independent backups; this repository does not contain them.
