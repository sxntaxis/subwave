FROM subwave-controller:continuity-parent-cefb8acc
COPY --chown=0:0 files/src/broadcast/dj-agent.ts /app/src/broadcast/dj-agent.ts
COPY --chown=0:0 files/src/broadcast/dj-agent/agents.ts /app/src/broadcast/dj-agent/agents.ts
COPY --chown=0:0 files/src/broadcast/dj-agent/director-v3-core.ts /app/src/broadcast/dj-agent/director-v3-core.ts
COPY --chown=0:0 files/src/broadcast/dj-agent/director-v3.ts /app/src/broadcast/dj-agent/director-v3.ts
COPY --chown=0:0 files/src/broadcast/dj-agent/schemas.ts /app/src/broadcast/dj-agent/schemas.ts
COPY --chown=0:0 files/src/llm/instructions/pick-criteria.md /app/src/llm/instructions/pick-criteria.md
COPY --chown=0:0 files/src/llm/instructions/picker.md /app/src/llm/instructions/picker.md
COPY --chown=0:0 files/src/llm/instructions/pool-picker.md /app/src/llm/instructions/pool-picker.md
COPY --chown=0:0 files/src/llm/internal/prompts/picker.ts /app/src/llm/internal/prompts/picker.ts
COPY --chown=0:0 files/src/llm/internal/tools/picker/index.ts /app/src/llm/internal/tools/picker/index.ts
COPY --chown=0:0 files/src/llm/internal/tools/picker/scope.ts /app/src/llm/internal/tools/picker/scope.ts
COPY --chown=0:0 files/src/llm/internal/tools/picker/tools/compare-musical-candidates.ts /app/src/llm/internal/tools/picker/tools/compare-musical-candidates.ts
COPY --chown=0:0 files/src/llm/internal/tools/picker/tools/inspect-recent-musical-arc.ts /app/src/llm/internal/tools/picker/tools/inspect-recent-musical-arc.ts
COPY --chown=0:0 files/src/llm/internal/tools/picker/tools/show-playlist-tracks.ts /app/src/llm/internal/tools/picker/tools/show-playlist-tracks.ts
COPY --chown=0:0 files/src/music/clap2-finalist-runtime.ts /app/src/music/clap2-finalist-runtime.ts
COPY --chown=0:0 files/src/music/continuity-rank.ts /app/src/music/continuity-rank.ts
COPY --chown=0:0 files/src/music/continuity-runtime.ts /app/src/music/continuity-runtime.ts
COPY --chown=0:0 files/src/music/library-db/clap2-finalists-worker.mjs /app/src/music/library-db/clap2-finalists-worker.mjs
COPY --chown=0:0 files/src/music/picker.ts /app/src/music/picker.ts
LABEL org.opencontainers.image.revision="9d94de10bdcdccf7cbd8efe6d02de18344adaf94" org.opencontainers.image.source-tree="afde48fd146e0b1f5b46d91b2b07eb4f4a420195" io.subwave.overlay.kind="continuity-v1-source-only" io.subwave.parent-live-image="cefb8accf10a872b7b420348f41c4a9e5054d31540c593b4735c6be71b79590d"
