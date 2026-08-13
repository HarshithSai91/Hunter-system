# Hunter System

> A Solo-Leveling-inspired AI productivity desktop companion for macOS.

A small, transparent companion that lives on your desktop, judges your
productivity, and (eventually) talks to you about it.

## Status

**Version 1 (in progress)** — transparent, draggable companion with
right-click menu and a settings window. v2+ adds monitoring, v3 adds
gamification, v6 adds the local LLM (Ollama).

## Stack

- **Electron** — cross-platform desktop window (HTML/CSS/JS in Chromium)
- **Node.js** — main process (lifecycle, IPC, settings)
- **No bundler** in v1 — raw HTML/JS/CSS to keep the code easy to read
- **Python + SQLite + Ollama** — coming in v2+ (not in v1)

## Project layout

```
src/
  main/         Node process: windows, IPC, settings, lifecycle
    main.js
    window.js
    ipc.js
    settings-store.js
  preload/      The security bridge between main and renderer
    preload.js
  renderer/     The pet's UI (HTML/CSS/JS, sandboxed)
    pet.html
    pet.css
    pet.js
  shared/       Constants used by both main and renderer
    ipc-channels.js
assets/         Sprites, audio (added in v4+)
```

## Run

```bash
cd hunter-system
npm install
npm start
```

## Architecture: three processes

An Electron app is not one process — it's three:

1. **Main** (`src/main/`) — runs Node, owns windows, talks to the OS.
2. **Preload** (`src/preload/`) — a tiny privileged script that bridges main and the renderer.
3. **Renderer** (`src/renderer/`) — the pet's HTML page. Sandboxed. Can only call methods on `window.hunter` (defined in preload).

This is the recommended secure model. The renderer cannot `require('fs')` or
talk to the network directly. Anything privileged goes through the bridge.

## Settings file

User settings live in Electron's per-user data directory:

- macOS:   `~/Library/Application Support/hunter-system/settings.json`
- Linux:   `~/.config/hunter-system/settings.json`
- Windows: `%APPDATA%/hunter-system/settings.json`

Delete that file to reset to defaults.

## Roadmap

See `/Users/cherukuriharshithsai/.claude/plans/stateless-jumping-hearth.md` for the full v1–v8 plan.
