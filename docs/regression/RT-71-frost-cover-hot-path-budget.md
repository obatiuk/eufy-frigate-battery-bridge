# `RT-71`: Frost Privacy Cover `0.5 ms` Hot-Path Budget & Debug Label Memoization

- **Scope:** `src/overlay/privacy-painter.js`, `src/overlay/privacy-debug.js`, `AT-20`, `PT-35`
- **Cause:** Two hot-path bottlenecks surfaced when verifying `PT-35`:
  1. `paintFrostCover()` downsampled `4x` via full nested pixel-averaging loops with per-cell division, ran `3`
     blur passes across `9500` cells (`125x76` for a `500x302` TV box), and performed per-pixel bilinear upsampling
     with `4` array lookups per luma/chroma pixel, spending `~2.7 ms/frame` (over `5x` the `< 0.5 ms` hot-path budget).
  2. `formatMaskBoxLabel()` and `formatDebugStatePill()` rebuilt formatted coordinate and state-pill strings on every
     live frame (`~1.05 KB/iter` heap churn even when active boxes and integer pill seconds were unchanged).
- **Fix:**
  1. Switched `paintFrostCover()` to a strided `4`-point `8x` downsample (`63x38` cells, zero divisions/inner loops),
     `2` separable `radius=2` blur passes with reciprocal multiplication (`~16px` effective blur radius), and
     pre-allocated scanline bilinear upsampling (`frostRowY`/`frostRowU`/`frostRowV`) using unrolled `8px` luma / `4px`
     chroma stepping paired with native `copyWithin`, cutting `500x302` frost time from `~2.7 ms` to `~0.37 ms`.
  2. Memoized `formatMaskBoxLabel()` in a `WeakMap` keyed by frozen `ActivePrivacyMask` instances and cached
     `formatDebugStatePill()` by integer elapsed seconds / settle tenths, cutting combined `PT-35` allocations from
     `~1238 B/iter` to `~414 B/iter` with `0` GCs.
