<div align="center">
  <img src="Traveler-web/public/icon.png" alt="Traveler app icon" width="96" height="96" />
  <h1>Traveler</h1>
  <p><strong>A dual-agent, always-on Role Play system for deep narrative and long-term companionship</strong></p>
  <p>Per-character local workspaces · Director/actor agent split · Strictly constrained state engine · Proactive heartbeat & scheduled dreaming · Zero-trust end-to-end encrypted cross-device sync</p>
  <p><a href="README.md">中文</a> | English</p>
</div>

---

## About

**Traveler** is a full-stack, always-on Role Play agent platform built for a single user with multiple long-lived characters.

Unlike a stateless chat window, Traveler gives every character card its own local filesystem workspace with Git version history, and fully decouples the **backstage director (BackAgent)** from the **front-stage actor (MainAgent)**. Combined with a structured state engine, scheduled memory consolidation ("dreaming"), and a proactive-message heartbeat, a character keeps a stable voice and persona, genuinely remembers what happened, evolves its state with the story, and reaches out to you at the right moment.

Traveler ships with a **same-origin hosted Web desktop client**, a **native-feeling Android app**, and a **zero-trust encrypted relay (Traveler-relay)**, so your conversations, state, and character workspaces sync securely and in real time, whether you are on your home LAN or out on the public internet.

---

## Highlights

- **Director/actor dual-agent architecture**: The front-stage `MainAgent` focuses on roleplay, prose quality, and multimodal expression; the backstage `BackAgent` reads the lorebook and long-term memory, plans plot beats, and settles state by the rules. Force a director pass per turn with "advance the plot", or open "Director view" to watch the backstage tool-call trace and hidden attributes live. Each agent can carry its own permanently pinned system prompt, so front-stage style rules and backstage direction rules never bleed into each other.
- **Per-character Git-versioned workspaces & time rollback**: Every character card lives in an isolated directory split into a front-stage area (`MainAgentWorkSpace`, with `Memories`, `Worldbook`, `Skills`, `SOUL.md`, etc.), a director area (`BackAgentWorkSpace`), and a state area (`State`), backed by SQLite WAL + FTS5 full-text search and automatic Git snapshots. Roll back to any historical turn, or to turn 0 for a fresh start — conversation history, memory files, and numeric state roll back atomically together. A character-card gallery, player-name setting, and multiple opening choices before the first chat make starting (and restarting) a story painless.
- **Strictly constrained structured state engine**: Time/place, numeric values, progress bars, text, lists, inner thoughts, and spoiler-protected hidden state (e.g. a "guardedness" value), with range constraints, per-turn change limits, and a recorded reason for every change. The front-stage state capsule shows the latest changes in real time, and every turn's state-change card is fully traceable.
- **Always-on presence: proactive heartbeat & nightly dreaming**: A built-in async background scheduler supports per-card or global configuration of the "proactive message heartbeat" (with quiet hours and a consecutive-unread circuit breaker) and "scheduled memory dreaming / conversation compression". On Android, a foreground keep-alive service plus local notifications deliver a character's proactive messages the moment they are sent, and tapping one jumps straight into the conversation.
- **Four-stage character-card architect workbench**: An in-app SQLite virtual-draft sandbox with three modes — "import a SillyTavern character card (PNG / JSON / CharX) with old regexes and leftover status bars stripped automatically", "co-create from a spark of inspiration in four stages", and "losslessly rework an existing card". Changes land on disk atomically only after a red/green diff review, so existing character data is never polluted.
- **Full-stack extensibility**: Unified management of globally shared and per-card private `Skills` packages (with safety checks and one-click zip import) and external `MCP Server` connections — including per-server and per-tool enable/disable toggles, with auto-disable after repeated connection failures — plus multi-model slot routing (main chat, director, thinking, vision, image generation, and memory consolidation each get their own model configuration).
- **Zero-trust remote access without a public IP**: The Android app natively supports seamless switching between "fast LAN direct connection" and "relay" modes. Through a single-binary Go relay node, the client and your home backend establish an end-to-end encrypted tunnel based on **Noise_NK (X25519 + ChaCha20-Poly1305 + SHA-256)**, with QR-code pairing and chunked encrypted transfer of large files. The relay node can never decrypt any plaintext, and sensitive credentials are held by Android Keystore hardware encryption.

---

## Feature Matrix

| Module | Key capabilities |
| :--- | :--- |
| **Immersive main chat** | Streaming output, collapsible reasoning, Markdown with dual-theme code highlighting, LaTeX math rendering, multi-image sending with lightbox view/save, quick model switching, regeneration (keep / rerun the director), rollback to any turn |
| **Structured state & workspaces** | Pinned state capsule, per-turn state-change details with reasons, standalone workspace state dashboard and VFS file browser, online editing with read-only anti-mistake protection, one-click Director view to unlock hidden state and the backstage area |
| **Character-card architect** | Compatible with SillyTavern V1/V2/V3 PNG, JSON, Lorebook, and `.charx` deterministic unpacking; four-stage AI co-creation and lossless lorebook transcription into directories; virtual draft box with red/green diff review and atomic write-to-disk |
| **Scheduling & proactive heartbeat** | Character-card scheduling overview panel, proactive heartbeat schedule with manual trigger, scheduled nightly dreaming and memory compression, background task queue with visual tracking and one-click rerun of individual items |
| **Capability center (Skills & MCP)** | Browse, validate, import, and export shared and per-character skills; external MCP Server connection management, connectivity tests, and tool discovery |
| **Media library & multimodal** | Per-character galleries of chat images and AI-generated images, image preview and saving originals to the system album, authenticated LRU local disk cache on mobile |
| **Multi-device & security** | Single-port same-origin Web hosting, Android light/dark theme adaptation, access-token authentication (`RP_AUTH_TOKEN`), server-side QR-code pairing, Relay end-to-end encrypted tunnel with Android 14/15 foreground-service keep-alive |

---

## Screenshots

### Web desktop

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/web-chat.png" alt="Web main chat (light theme)" />
      <br />
      <strong>Immersive main chat with MCP scene illustrations (light theme)</strong>
      <br />
      <sub>Single-row swipeable state bar, character avatar and floor cards, collapsible reasoning, and async-generated scene illustrations with a parameter panel</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/web-workspace-dark.png" alt="Web Director view and state panel (dark theme)" />
      <br />
      <strong>Director view, state-change details, and hidden metrics (dark theme)</strong>
      <br />
      <sub>Collapsible state-change cards with reasons, the Director details entry, and a grouped state panel with hidden endgame markers and update rules</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/web-architect.png" alt="Web character-card architect workbench" />
      <br />
      <strong>Character-card architect workbench</strong>
      <br />
      <sub>Four-stage virtual-draft sandbox: import SillyTavern cards (PNG / JSON / CharX), co-create from scratch, or rework losslessly with diffs</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/web-scheduler.png" alt="Web task and heartbeat scheduling center" />
      <br />
      <strong>Task & heartbeat background scheduling center</strong>
      <br />
      <sub>Centralized management of every character's proactive heartbeat, nightly dreaming schedule, quiet-hours policy, and the background async task queue</sub>
    </td>
  </tr>
</table>

### Android

<table>
  <tr>
    <td width="25%" align="center">
      <img src="assets/android-chat.png" alt="Android main chat" width="215" />
      <br />
      <strong>Main chat & state capsule</strong>
      <br />
      <sub>Smooth native interaction, state bar, reasoning, and quick model switching</sub>
    </td>
    <td width="25%" align="center">
      <img src="assets/android-drawer.png" alt="Android multi-character navigation drawer" width="215" />
      <br />
      <strong>Multi-character navigation drawer</strong>
      <br />
      <sub>Character-card search, plus shortcuts to the media library, heartbeat, and capability center</sub>
    </td>
    <td width="25%" align="center">
      <img src="assets/android-workspace-dark.png" alt="Android dark character workspace" width="215" />
      <br />
      <strong>Dark workspace & Director view</strong>
      <br />
      <sub>Full structured state panel, update rules, and file-tree switching</sub>
    </td>
    <td width="25%" align="center">
      <img src="assets/android-connect.png" alt="Android connection and encrypted relay pairing" width="215" />
      <br />
      <strong>QR pairing & encrypted relay</strong>
      <br />
      <sub>LAN direct connection / Noise_NK end-to-end encrypted tunnel dual modes</sub>
    </td>
  </tr>
</table>

---

## Quick Start

> Traveler is single-user and self-hosted, and you bring your own model API. Setup is currently developer-oriented; a friendlier install path is on the roadmap.

### 1. Start the backend daemon

```powershell
Set-Location Traveler-backend
uv sync --python 3.12
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

> To enable access authentication, set the `RP_AUTH_TOKEN` environment variable. Once the Web frontend is built for production, open `http://127.0.0.1:8000` to use the Web UI from the same single port.

### 2. Web frontend: develop & build

```powershell
Set-Location Traveler-web
npm install

# Development mode (hot reload)
npm run dev

# Production build (output goes to Traveler-web/dist/, served same-origin by the backend)
npm run build
```

### 3. Deploy the zero-trust Relay node (optional)

If you want the Android app to reach your home backend securely without a public IP, deploy the lightweight Go relay node:

```bash
cd Traveler-relay
docker compose up -d --build
```

Then, in the Web UI under "Global settings -> Remote relay", enter the relay address and enable the service to generate a QR code for one-tap Android pairing.

### 4. Android: develop & package

```powershell
Set-Location Traveler-android
npm install

# Start the Metro dev server
npm run start

# Package a local Debug APK (auto-maps a short drive letter to avoid Windows path-length limits)
npm run build:apk:debug

# Package a signed arm64-v8a Release APK (see Traveler-android/signing/README.md for signing setup)
pwsh -NoProfile -ExecutionPolicy Bypass -File ./scripts/build-android-debug.ps1 -Prebuild -Release -Architectures arm64-v8a
```

For release signing keystore and configuration details, see [Traveler-android/signing/README.md](Traveler-android/signing/README.md) (all real `.keystore` files, `signing.properties`, and build artifacts are strictly isolated via `.gitignore` and never committed).

---

## Testing & Quality

```powershell
# Backend lint and full offline test suite
Set-Location Traveler-backend
uv run ruff check app tests
uv run pytest

# Web frontend type check and production build
Set-Location ..\Traveler-web
npx tsc --noEmit
npm run build

# Relay static checks and race tests
Set-Location ..\Traveler-relay
go vet ./...
go test -race -count=1 ./...

# Android type check and unit tests
Set-Location ..\Traveler-android
npm run typecheck
npm run test
```

---

## Acknowledgements

Traveler's architecture and protocol implementation drew inspiration from these excellent open-source projects (this repository contains none of their source code):

- [pi (`pi-ai`)](https://github.com/earendil-works/pi) — multi-provider, multi-protocol LLM adaptation, streaming events, and cross-provider handoff design
- [hermes-agent](https://github.com/NousResearch/hermes-agent) — always-on daemon concurrency control, file-based memory organization, and safe script sandboxing practices
- [magic-context](https://github.com/cortexkit/magic-context) — context assembly, memory extraction, threshold compression, and offline consolidation ideas
- [Agent Skills](https://github.com/agentskills/agentskills) — the `SKILL.md` layered skill discovery and validation specification
- [MCP Python SDK](https://github.com/modelcontextprotocol/python-sdk) — the Model Context Protocol external-tool ecosystem
- [Paseo](https://github.com/getpaseo/paseo) & [paseo-relay](https://github.com/getpaseo/paseo-relay) — zero-trust Noise_NK end-to-end encrypted relay tunnel and cross-device sync architecture

---

## License

This project is open-sourced under the [MIT License](LICENSE).

---

## Community

- [Linux Do](https://linux.do/)
