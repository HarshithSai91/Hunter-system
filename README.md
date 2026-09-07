# Hunter System

> A Solo-Leveling-inspired productivity companion that turns focused work into measurable progress.

Hunter System is a macOS desktop productivity companion built with **Electron and Python**. It tracks focused work sessions, stores progress locally, and turns productivity into a game-like progression system with **XP, ranks, and daily quests**.

The goal is simple: **make consistent work feel like progression.**

---

## ✨ Features

* 🖥️ **Desktop Companion** — Lightweight Electron-based desktop interface.
* 🎯 **Productivity Monitoring** — Tracks focused activity on macOS.
* ⏱️ **Session Tracking** — Records productive work sessions and their duration.
* ⭐ **XP System** — Earn XP based on focused work.
* 🏆 **Rank Progression** — Progress through ranks as XP increases.
* 📜 **Daily Quests** — Complete productivity quests for additional XP.
* ⚡ **Rank-Up Detection** — Detects rank transitions and triggers UI events.
* 🎉 **Quest Completion Detection** — Detects newly completed quests and triggers UI feedback.
* 💾 **Persistent Storage** — Uses SQLite to store productivity data locally.
* 🔒 **Local-First Design** — Core productivity data remains on the user's machine.

---

## 🏗️ Architecture

Hunter System uses Electron for the desktop application layer and Python for productivity tracking and progression logic.

```text
                    ┌──────────────────────────┐
                    │       Electron App       │
                    │                          │
                    │  ┌────────────────────┐  │
                    │  │     Renderer       │  │
                    │  │   HTML / CSS / JS  │  │
                    │  └─────────┬──────────┘  │
                    │            │             │
                    │  ┌─────────▼──────────┐  │
                    │  │      Preload       │  │
                    │  │   Secure Bridge    │  │
                    │  └─────────┬──────────┘  │
                    │            │ IPC         │
                    │  ┌─────────▼──────────┐  │
                    │  │       Main         │  │
                    │  │ Windows / IPC / OS │  │
                    │  └─────────┬──────────┘  │
                    └────────────┼─────────────┘
                                 │
                                 │ Local API
                                 ▼
                    ┌──────────────────────────┐
                    │      Python Backend      │
                    │                          │
                    │  Activity Monitoring     │
                    │  Session Tracking        │
                    │  XP & Rank System        │
                    │  Daily Quests            │
                    │  Flask API               │
                    └────────────┬─────────────┘
                                 │
                                 ▼
                    ┌──────────────────────────┐
                    │         SQLite           │
                    │     Local Persistence    │
                    └──────────────────────────┘
```

### Electron Layer

The Electron application is divided into three main layers:

1. **Main Process** — Manages application lifecycle, windows, IPC, settings, and OS-level functionality.
2. **Preload Process** — Provides a controlled bridge between the renderer and privileged Electron APIs.
3. **Renderer Process** — Displays the desktop companion interface using HTML, CSS, and JavaScript.

The renderer does not directly access Node.js APIs. Privileged operations are exposed through the preload bridge.

### Python Backend

The Python backend handles the productivity-specific logic:

* Activity monitoring
* Session management
* XP calculation
* Rank progression
* Daily quest generation and completion
* SQLite persistence
* Local HTTP API

The backend dynamically selects an available localhost port and communicates that port to Electron.

---

## 📁 Project Structure

```text
hunter-system/
│
├── assets/
│   └── expressions/
│       └── rank-up/
│
├── python/
│   ├── db.py
│   ├── main.py
│   ├── monitor.py
│   ├── quests.py
│   ├── sessions.py
│   ├── xp.py
│   ├── requirements.txt
│   │
│   └── tests/
│       ├── test_monitor.py
│       ├── test_quests.py
│       ├── test_rankup.py
│       ├── test_sessions.py
│       └── test_xp_ranks.py
│
├── scripts/
│
├── src/
│   ├── main/
│   │   ├── main.js
│   │   ├── window.js
│   │   ├── ipc.js
│   │   ├── settings-store.js
│   │   ├── quest-tracker.js
│   │   └── rank-tracker.js
│   │
│   ├── preload/
│   │   └── preload.js
│   │
│   ├── renderer/
│   │   ├── pet.html
│   │   ├── pet.css
│   │   └── pet.js
│   │
│   └── shared/
│       └── ipc-channels.js
│
├── .gitignore
├── package.json
├── package-lock.json
└── README.md
```

---

## 🛠️ Tech Stack

| Technology     | Purpose                                          |
| -------------- | ------------------------------------------------ |
| **Electron**   | Desktop application framework                    |
| **JavaScript** | Electron main, preload, and renderer logic       |
| **HTML / CSS** | Desktop companion interface                      |
| **Node.js**    | Desktop application layer                        |
| **Python**     | Productivity and progression backend             |
| **Flask**      | Local backend API                                |
| **SQLite**     | Persistent local storage                         |
| **PyObjC**     | macOS system integration and activity monitoring |

---

## 💻 Requirements

Hunter System currently targets **macOS** because its activity monitoring uses macOS-specific APIs through PyObjC.

You will need:

* macOS
* Node.js
* npm
* Python 3
* pip

---

## 🚀 Installation

Clone the repository:

```bash
git clone https://github.com/HarshithSai91/Hunter-system.git
cd Hunter-system
```

Install the Electron dependencies:

```bash
npm install
```

Install the Python dependencies:

```bash
pip3 install -r python/requirements.txt
```

Start the application:

```bash
npm start
```

---

## 🔧 Backend Development

The Python backend can also be started independently during development:

```bash
python3 python/main.py
```

The backend automatically selects an available localhost port.

The Electron application normally manages the backend lifecycle automatically.

---

## 🔌 Backend API

The local Flask backend exposes endpoints used by the Electron application.

| Endpoint        | Purpose                      |
| --------------- | ---------------------------- |
| `GET /health`   | Backend health check         |
| `GET /state`    | Current productivity state   |
| `GET /sessions` | Recorded session information |
| `GET /progress` | XP and rank progression      |
| `GET /quests`   | Current daily quests         |
| `POST /timer/complete` | Grant +25 XP for a completed focus block; returns the fresh `/progress` snapshot |

These endpoints are intended for local application communication.

---

## ⭐ Progression System

Hunter System converts focused work into XP.

### Focused Work XP

The current progression model awards:

```text
10 XP per focused minute
```

For example:

```text
30 focused minutes
        ↓
300 XP
```

The progression system tracks:

* Lifetime XP
* Current rank
* Rank index
* XP within the current rank
* XP required for the next rank
* Total focused minutes
* Rank progression data

### Quest XP

Completed daily quests provide additional XP rewards.

```text
Focused Work ──────► XP ──────► Rank
       │
       └────────────► Daily Quests ──────► Bonus XP
```

---

## 📜 Daily Quests

Daily quests provide short-term productivity goals.

Each quest contains information such as:

* Quest ID
* Description
* Target focused minutes
* XP reward
* Completion status
* Completion timestamp

The system evaluates recorded productivity sessions and marks quests as completed when their requirements are satisfied.

---

## ⚡ Rank-Up Detection

Rank progression is separated from the underlying XP calculation.

The Electron main process tracks rank transitions and detects when the user moves to a higher rank.

The rank tracker:

* Seeds its initial state without triggering a celebration.
* Ignores unavailable backend states.
* Detects genuine rank increases.
* Handles multiple-rank jumps as a single rank-up event.

This keeps progression logic in the backend while allowing Electron to control presentation and feedback.

---

## 🎉 Quest Completion Detection

Quest completion is handled as a presentation-layer concern.

The quest tracker:

* Detects newly completed quest IDs.
* Ignores unavailable states.
* Seeds the initial state silently.
* Prevents duplicate completion events.
* Handles temporary celebration states.

This separation keeps the backend responsible for **what happened** and Electron responsible for **how it is presented**.

---

## 💾 Data Storage

Hunter System uses SQLite for persistent productivity data.

The database is stored inside Electron's per-user application data directory rather than inside the project repository.

Generated runtime data therefore does not need to be committed to Git.

The project ignores common generated files such as:

```text
node_modules/
__pycache__/
*.pyc
.DS_Store
dist/
```

---

## 🧪 Testing

The repository includes automated tests under `python/tests/` covering:

* XP and rank progression
* Quest logic
* Session tracking
* Activity monitoring
* Rank-up detection

The tests are kept alongside the Python backend so productivity and progression logic can be validated independently from the Electron UI.

---

## 🧠 Design Principles

### Local First

Productivity data is designed to remain on the user's machine.

### Separation of Responsibilities

Electron handles the desktop experience while Python handles productivity tracking and progression logic.

### Small, Testable Components

Sessions, XP, quests, and rank transitions are separated into focused modules rather than being implemented as one large component.

### Secure Electron Architecture

The renderer communicates with privileged functionality through the preload bridge instead of directly accessing Node.js APIs.

### Event-Driven Presentation

Rank-ups and quest completions are detected as state transitions, allowing the UI to react to meaningful events rather than continuously coupling presentation logic to backend calculations.

---

## 🔄 Current Workflow

The core productivity loop is:

```text
        Work
          ↓
   Activity Detection
          ↓
    Focused Session
          ↓
          XP
          ↓
   Rank Progression
          ↓
     Daily Quests
          ↓
   Progress Feedback
```

---

## 🚧 Current Scope

The current implementation focuses on the core productivity loop:

* Desktop companion
* macOS activity monitoring
* Productivity sessions
* Local persistence
* XP calculation
* Rank progression
* Daily quests
* Rank-up event detection
* Quest completion event detection
* Focus timer (user-declared focus blocks with +25 XP reward on completion)
* Popover windows for daily quests and XP rank progression (separate frameless windows, like Settings)

---

## 🔮 Future Development

Potential future improvements include:

* More detailed productivity analytics
* Additional quest types
* Expanded progression and reward mechanics
* Improved animations and expressions
* Additional platform support
* Optional AI-powered interactions
* Application packaging and distribution

These are planned extensions and are not required for the current core productivity system.

---

## 🔒 Privacy

Hunter System follows a local-first approach.

Productivity sessions, XP, ranks, and quest progress are stored locally using SQLite. The backend communicates with the Electron application through localhost rather than requiring a remote server for its core functionality.

---

## 📌 Status

**Active Development**

The core desktop companion, productivity tracking, session persistence, XP/rank progression, daily quests, and progression-event handling are implemented.

The project is being developed incrementally, with additional productivity and companion features planned for future versions.

---

## 📄 License

No open-source license has been specified for this repository yet.
