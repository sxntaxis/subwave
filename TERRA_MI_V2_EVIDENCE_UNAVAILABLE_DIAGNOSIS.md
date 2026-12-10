# SUB/WAVE Musical Intelligence v2: unavailable-evidence diagnosis

## Executive conclusion

**High confidence in a live integration defect; moderate confidence that it explains every one of the six historical calls.** The controller’s v2 evidence client sends `version: 2, op: "profiles"` and requires returned `MusicEvidenceV2` records, while the active host socket adapter accepts only version-1 `profiles`/`searchTraits` requests and its reader returns the legacy mood/instrument shape. A valid v2 profile request therefore receives `null`, which the controller converts to `unavailable` with zero returned identities. The adapter and index are healthy and candidate IDs exposed elsewhere in the same window match indexed and sidecar identities, so an empty/unreachable index or a wholesale identity-namespace mismatch is not supported. However, the comparison tool’s exact inputs and short-circuit reason were not recorded, and a reread of the private audit file finds only four comparison-bearing Agent records for a window whose saved sanitized observation reports six. Thus the protocol mismatch is a demonstrable shared defect for any call reaching lookup, not proof that every individual call reached that branch.

## Cause tree

`compareMusicalCandidates` is registered only when `scope.essentiaDiscovery`, `SUBWAVE_MUSIC_EVIDENCE_V2=1`, and `essentia.lookupV2` are all present (`controller/src/llm/internal/tools/picker/tools/compare-musical-candidates.ts:7-10`). Its execution has these paths:

| Branch | Source and explicit condition | Finding |
|---|---|---|
| Invalid candidate IDs | `compare-musical-candidates.ts:30-33`: duplicate IDs or any ID absent from `ctx.seen` returns `invalid_candidates`; the audit still records `unavailable, 0`. | Possible per call; comparator arguments and this reason were not audited. |
| Comparison byte budget | `:34-38`: reservation is null or `lookupV2` absent. Scope starts at 32 KiB; discovery enrichment can reserve up to 8 KiB per call and comparison requests up to 16 KiB (`controller/src/llm/internal/tools/picker/scope.ts:182-195,396-416`). | Possible per call; remaining budget is not audited. `lookupV2` was present at registration, but budget exhaustion is not excluded. |
| Reader/socket returns null | `compare-musical-candidates.ts:43-47,71-73`; v2 lookup returns null for in-flight saturation, malformed/oversized response, socket error/close, or its 1-second deadline (`controller/src/music/essentia-evidence.ts:69-99`). | **Verified systemic incompatibility:** controller lookup sends version 2 `profiles` (`essentia-evidence.ts:51-65`); the active adapter accepts only version 1 `profiles` or version 1 `searchTraits`, otherwise leaves `result=null` (`/home/sxntax/.local/share/the-lab-essentia-adapter/essentia-socket-server.mjs:55-77`). Further, the adapter reader returns `{moods, instruments}` records (`/home/sxntax/.local/share/the-lab-essentia-adapter/essentia-index-reader.mjs:86-95`), not the required `trackId` plus `windows` shape (`essentia-evidence.ts:58-64`). The controller treats `lookupV2` as available based on method presence and a fresh ready marker, not a protocol handshake (`essentia-evidence.ts:201-218`), so this incompatible adapter can still expose the tool. |
| No candidate identity returned | After a non-null map, `:49-52` counts `ids.filter(id => rows.has(id))`; zero found produces `status: "unavailable"`. | Exact comparator IDs and map contents were not logged. The systemic adapter mismatch normally prevents reaching this count. |
| Result exceeds remaining budget | `:63-68`: serialized result larger than the reservation returns `unavailable, 0`. | Possible per call; sizes/reservation are not audited. |
| Exception during lookup/compaction/serialization | `:71-73`: catch returns `unavailable, 0`. | Possible in isolation; not distinguishable from a null lookup in existing audit. |
| Feature values/windows are missing or invalid | `compareMusicalEvidence` reports feature-level status from verified windows and valid outputs (`controller/src/music/musical-evidence-v2.ts:130-153,220-250`). | This is **not what `4→0`/`3→0` measures**. A profile record can count as returned even if its features are partial or unavailable. Feature validity does not explain zero returned identities. |

The active adapter’s systemd unit is running the inspected adapter script; its private readiness marker was `ready=true` and fresh. Read-only queries found 28,173 ready evidence rows. Of 175 distinct opaque-string candidate IDs present in Agent audit records from the interval, 175 matched ready index identities and 175 also matched sidecar analysis/source identity metadata. These are discovery candidates, **not necessarily the exact comparator arguments**; no source audio was scanned and no current source-file `stat` checks were run. The index is therefore populated and broadly uses the candidate identity namespace, but this does not establish the freshness or evidence availability of the exact comparison inputs.

The same protocol mismatch also affects joint discovery: the controller sends version-2 `searchJoint` (`controller/src/music/essentia-evidence.ts:36-48`), while the active adapter accepts neither version 2 nor `searchJoint` (`essentia-socket-server.mjs:59-74`). This is consistent with the observed unavailable joint call; its per-call backend reason is likewise not separately recorded.

### What `4→0` and `3→0` count

`input_count` is the number of IDs passed to this tool (3 or 4 in the observation); `output_count` is the number of those IDs for which the returned map has a key (`compare-musical-candidates.ts:49-50,69`). Audit coverage is `output_count / input_count` (`controller/src/observability/picker-audit.ts:158-166,697-703`). It is **not** a count of valid identities before the lookup, profiles with usable features, musical dimensions, or output-array length. The audit stores only the last completed comparison’s outcome/counts for an attempt, not a per-call histogram (`picker-audit.ts:63-68,158-166,572-580`).

### Six reported comparison attempts

The rows below reproduce the saved, redacted first-observation output (`/mnt/Tokyo/Lab/.tmp/opencode/agent-picker-natural-observation-b5da7ac0.txt`). The code defect is a verified explanation for any otherwise-valid call that reached the v2 lookup; the individual branch cannot be proven from existing telemetry.

| Attempt | Input → returned identities | Verified explanation / unknown | Evidence |
|---|---:|---|---|
| A1 | 4 → 0 | Protocol/schema mismatch is the common backend defect; exact args, budget, and whether this call reached lookup are unknown. | Saved redacted observation; comparator and adapter source above. |
| A5 | 4 → 0 | Same. | Saved redacted observation; comparator and adapter source above. |
| A6 | 4 → 0 | Same; this was also a provider-generation failure, but co-occurrence does not establish causality. | Saved redacted observation; failure table below. |
| A10 | 4 → 0 | Same. | Saved redacted observation; comparator and adapter source above. |
| A9 | 3 → 0 | Same; this was also a provider-generation failure, but co-occurrence does not establish causality. | Saved redacted observation; failure table below. |
| A11 | 3 → 0 | Same. | Saved redacted observation; comparator and adapter source above. |

**Audit reconciliation caveat:** a read-only reread of the mode-`0700` audit directory and mode-`0600` daily file for the stated interval found 9 Agent terminal records (4 errors) and only 4 comparison-bearing Agent records (three `4→0`, one `3→0`). This does not reconcile to the saved observation’s 11 Agent attempts and six comparisons. The saved sanitized output is retained as the basis for the six-row table, but the two additional comparison records and exact A-label-to-audit-event joins cannot now be independently verified. The reason for this discrepancy is unknown.

## Provider errors and Pool relationship

| Attempt | Agent failure | What is known | What remains unknown | Comparison causality demonstrated? |
|---|---|---|---|---|
| A4 | 37.586 s; `provider_generation / other`; 4 started / 4 completed / 0 failed tools | No comparison was observed; successful Pool fallback followed. | Exact provider error, HTTP status, SDK retry behavior. | No comparison observed. |
| A6 | 36.783 s; `provider_generation / other`; 5 / 5 / 0 tools | A comparison was observed as unavailable; successful Pool fallback followed. | Exact provider error/status and whether comparison content had any indirect influence. | No. Co-occurrence only; comparator returned a normal tool result, and no tool failure was counted. |
| A7 | 27.453 s; `provider_generation / other`; 4 / 4 / 0 tools | No comparison was observed; successful Pool fallback followed. | Exact provider error, HTTP status, SDK retry behavior. | No comparison observed. |
| A9 | 24.164 s; `provider_generation / other`; 4 / 4 / 0 tools | A comparison was observed as unavailable; successful Pool fallback followed. | Exact provider error/status and whether comparison content had any indirect influence. | No. Co-occurrence only; comparator returned a normal tool result, and no tool failure was counted. |

In `controller/src/observability/picker-audit.ts:261-278,284-299`, category `other` means the sanitized error chain did not match the recognized timeout/abort/schema/tool categories, had no surfaced HTTP status, and had no recognized transient-network code; the underlying message/name/code is not retained in the audit. The records report controller `withTransientRetry` as `not_attempted`, failover as `not_attempted`, and HTTP status as unknown. The retry wrapper retries only errors recognized as transient (`controller/src/llm/internal/core/retry.ts:63-110`); failover considers only its explicit unreachable/quota/auth/overload/rate-limit/plan classifications and configured backup eligibility (`controller/src/llm/internal/core/failover.ts:77-85,117-143`). Those audit facts do not establish why no retry/failover occurred. In particular, the controller retry observer says nothing conclusive about SDK-internal retries. No existing sanitized evidence supplies a more specific provider cause.

`A4`/`A7` had no observed comparison. `A6`/`A9` had unavailable comparisons, but their normal tool completion and zero tool-failed counts weigh against a direct comparator exception causing the later provider-generation failure. Indirect model behavior cannot be causally assessed from this telemetry. Do not change Pool or retry behavior on these facts.

## Attribution interpretation

To establish `candidate comparison → Agent choice → accepted insertion → exact-token controller start`:

1. **Comparison → choice:** the existing audit records comparison counts only. It does not record comparator input IDs or whether the chosen ID was among those compared. `chosen_had_exposed_profile`/`profile_candidates_exposed` describe discovery-profile exposure, not comparison influence (`picker-audit.ts:120-126,158-166,689-703`).
2. **Choice → accepted insertion:** the observer records `selected` with `v2_joint_offered`, but `recordV2Enqueued` is called only when the selected song came from v2 joint discovery (`controller/src/observability/picker-audit.ts:623-641`; `controller/src/broadcast/dj-agent.ts:506-517`). No such selection occurred. This means no **joint-attributed** insertion was recorded; it does not mean ordinary Agent picks were not queued.
3. **Insertion → exact-token start:** an accepted joint-attributed insertion emits `enqueued` and privately remembers its token; `queue.onTrackStarted` later matches that exact token and emits `controller_observed_track_start` (`picker-audit.ts:636-641,731-747`; `controller/src/broadcast/queue.ts:2049-2056`). No such lifecycle events were observed because no selection was attributed to joint discovery. This is not evidence that music stopped or that ordinary queued tracks failed to play.

Even a complete chain would establish attribution and playback start, not that the comparison improved musical quality or caused the model’s choice.

## Minimum next architectural decision

**Recommended path (a): correct the observed adapter/client contract mismatch; do not change picker policy.**

- **Affected components:** controller v2 request/validation in `controller/src/music/essentia-evidence.ts:36-65`; active host adapter `/home/sxntax/.local/share/the-lab-essentia-adapter/essentia-socket-server.mjs:55-77`; its reader `/home/sxntax/.local/share/the-lab-essentia-adapter/essentia-index-reader.mjs:14-29,41-95`.
- **Minimal correction to propose:** make the configured endpoint and caller agree on version-2 `profiles` and the required `MusicEvidenceV2` payload, preserving the index’s source identity/freshness validation. Merely changing the version number is insufficient: the current reader produces the legacy shape. If v2 joint discovery is intended to be live, its `searchJoint` operation also needs a compatible handler; otherwise keep that capability unavailable rather than pretending the v1 endpoint supports it.
- **Expected semantic impact:** valid comparison requests can receive existing profile records and report identity coverage accurately. This does not alter candidate selection, retries, fallback, budgets, or Pool behavior, and it does not guarantee usable features or musical benefit. Existing fail-open behavior must remain intact.
- **Safe verification plan, only after separate authorization:** add protocol/shape contract tests with a fake index and fixtures; verify malformed/stale/mismatched records still fail closed at the evidence boundary; then make a bounded read-only query for two already-known private IDs and check only returned-record count plus required schema/feature-window counts. Do not run a model or picker for that check. A later natural observation would be a separate decision.

## Change and check record

- **Zero production changes:** no source, runtime config, DB/index, schema, feature gate, provider budget, prompt, retry/fallback policy, Pool, broadcast, or deployment changes were made during this diagnosis. No container was restarted, no provider call or Agent run was triggered, and no audio files were scanned. This Markdown report is the only artifact created.
- Read-only checks performed: pinned worktree revision/tree and clean status; source-path review; protected audit file permissions and sanitized aggregate reread; active Essentia adapter unit/readiness/socket state; query-only SQLite aggregate checks on the existing index and sidecar; controller/broadcast protected steady-check and drift-check. Both protected checks passed. The audit reread discrepancy above remains unresolved.
- No raw IDs, track names, provider errors, tokens, or private audit records are included in this report.
