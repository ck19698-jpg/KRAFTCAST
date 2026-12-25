# KRAFTCAST Standalone (`v0.1.0-alpha`)

Visual-First AI Film Production Studio & Lightweight 4V+4A Timeline Editor — extracted from L4ST-KRAFTERZ Preview (`13466`) for standalone installation without requiring the Assembly Workshop workspace.

> **Checkpoint:** `v0.1.0-alpha` (`checkpoint: pre-autonomous-production-testing`)

## Features
- **6-Stage Production Pipeline:** `01 Script` → `02 Creative Draft` → `03 Director` → `04 Production` → `05 Post-Production` → `06 Master`
- **Lightweight 4V+4A Timeline (`05 Post-Production`):**
  - 4 Video tracks (`V1`–`V4`) + 4 Audio tracks (`A1`–`A4`) with real waveforms
  - Selection (`V`), Razor/Cut (`C`), Track Select Forward (`A`), Rate Stretch Slow/Fast (`X`), Magnet Snap (`S`), Pin Playhead (`H`), Undo/Redo, Marquee select, Group/Ungroup, Copy Layer (`Cmd/Ctrl+D`)
  - Preview Monitor interactive **Transform & Crop** (double-click preview to toggle)
  - Transitions: `Fade In/Out`, `Cross Fade`, `Dissolve`, `Fade Black`, `Fade White` (draggable duration & alignment)
  - **Media Bin `+ Import Media`:** Import images, videos, and Voice-over audio (`WAV`, `MP3`, `M4A`) directly onto tracks
- **AI Assistant + OpenMontage Production Skills (`skills/`, `.agents/skills/`):**
  - Uses `skills/INDEX.md` to dynamically load production & motion coding skills
  - Respects user's own Script, Footage, and Voice-over over any skill defaults
- **Capability-Separated Engine & Runtime Settings:**
  - `Text`, `Image`, `Video`, `Motion Coding` (separated Coding Provider / Coding Agent / Runtime), `Audio`, plus separated `Render & Assembly Runtime` (`FFmpeg` + `Remotion`)
  - Supports Local endpoints, Cloud Providers (OpenRouter, NVIDIA, OpenCode, Typhoon, Groq, ElevenLabs, etc.), and Custom endpoints

---

## Verification Status (as of `v0.1.0-alpha`)

### Tested & Verified (`✅`)
- **Standalone Boot & Endpoints (isolated test on port `19466` without Assembly Workshop):**
  - `/health` (`{"status": "ok", "preview": true}`)
  - `/` Web UI (`HTTP 200`)
  - `/api/skills/index` (`indexExists: True`, `129` Layer 2 skills, `91` Layer 3 skills)
  - `/api/engines` (all 6 capability-separated groups: `text`, `image`, `video`, `motion`, `audio`, `render`)
- **Preview `13466` Runtime & Readiness Probes:**
  - `render` (`FFmpeg 7.0.2` + `Remotion 4.0.545` CLI `versions`): `READY`
  - `video` (`FreeVideo CLI` + `minimax-h3`): `READY`
  - `audio` (`User Voice-over WAV/MP3/M4A` + `FFmpeg`): `READY`
  - `motion` runtime (`Remotion` + `HyperFrames`): runtime probe verified (`READY` when Coding LLM/Agent is online)
- **Lightweight Timeline UI & Export Code Checks:**
  - `node --check public/app.js` and `python3 -m py_compile server.py` pass

### Not Yet Tested (`⏳`)
- **End-to-End Autonomous Production via AI Assistant (`POST /api/jobs/<id>/chat` & `✨ Auto-Produce`):**
  - Pending live LLM test on `THE FUTURE WE BUILD V2.0` (blocked during pre-checkpoint check because local Text Generation Engine `:8080` was offline; ready to test once a Text/Coding Provider is started or configured in `⚙ Engine Settings`).
- **Live Cloud TTS / Cloud Video / MOSS `:18470` Start-Stop cycle** from the refactored Engine Settings UI.
- **Live FFmpeg Master Export (`POST /api/jobs/<id>/assemble`)** after the latest Transition (`xfade`/`acrossfade`), Transform/Crop (`V2`–`V4` overlay), and `A1`–`A4` Voice-over `amix` additions.

---

## Quick Start

```bash
git clone https://github.com/ck19698-jpg/KRAFTCAST.git
cd KRAFTCAST
chmod +x install.sh start.sh
./install.sh
./start.sh
```

Then open: `http://127.0.0.1:18466`

---

## Third-Party Licenses & Redistribution Notes (Public Repo)
- **OpenMontage Production Skills (`skills/`, `.agents/skills/`):** Included under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — full license text preserved at [`skills/LICENSE`](skills/LICENSE). Individual skill subdirectories retain their upstream license files (e.g., `manimce-best-practices/LICENSE.txt`, `manimgl-best-practices/LICENSE.txt`).
- **Remotion (`renderer/package.json`):** Installed dynamically at setup via `npm install` (not vendored in Git; subject to the Remotion License).
- **FFmpeg / ffprobe:** Invoked from system `PATH` at runtime (not vendored in Git).
- **Clean Repo Policy:** No model weights, API keys, secrets (`engine-settings.json`), caches (`node_modules/`), or real project media (`jobs/*`) are included in this repository.
