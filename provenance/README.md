# Prior overlay provenance

`observed-overlay-inputs/` records the previously observed continuity-v1 and plan-incomplete-retry source overlays. They are provenance only, not a complete build recipe or source ancestry. `reference-qualified-build-context/` contains explicitly labeled reference Dockerfile/tsconfig material; it is not proven to have built the deployed image. The deployed candidate is recovered from its actual runtime image source snapshot in `../controller/`. Do not use reference material to claim reproducibility.
