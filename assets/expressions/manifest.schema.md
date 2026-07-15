# Expression manifest format

Each expression folder (`idle/`, `happy/`, ...) contains a `manifest.json`:

```json
{
  "name": "idle",
  "label": "Idle",
  "frameDurationMs": 200,
  "loop": true,
  "frames": ["frame_001.png", "frame_002.png"]
}
```

| Key              | Type       | Notes                                                   |
| ---------------- | ---------- | ------------------------------------------------------- |
| `name`           | string     | Expression id (matches the folder name).                |
| `label`          | string     | Human-readable name. (v1 just logs it to console.)      |
| `frameDurationMs`| number     | Milliseconds to hold each frame. Default 200.           |
| `loop`           | bool       | If true, the animation loops. If false, holds last frame. |
| `frames`         | string[]   | Frame filenames. If empty, defaults to `frame_001.png`, `frame_002.png`, ... up to `frame_010.png`. |

If the folder has no `manifest.json`, the loader uses defaults:
`{ frameDurationMs: 200, loop: true, frames: ['frame_001.png'] }`.
