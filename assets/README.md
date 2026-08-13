# Hunter System — Assets

This folder holds the visual content of the companion.

## Layout (planned for M4)

```
assets/
  expressions/
    idle/
      manifest.json
      frame_001.png
      frame_002.png
      ...
    happy/
    focused/
    sad/
    angry/
    sleeping/
    walking/    # walking frames (used on the IDLE expression while moving)
```

Each `manifest.json` describes the expression:

```json
{
  "name": "idle",
  "label": "Idle",
  "frameDurationMs": 250,
  "loop": true
}
```

M1 ships with no sprites — the pet renders as a semi-transparent placeholder
so you can confirm the window is transparent and draggable.
