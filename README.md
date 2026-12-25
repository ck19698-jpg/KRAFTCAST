# KRAFTCAST Standalone (`PORTABLE_VERIFIED` · Earshot K06 `v1.0.0`)

Visual-First AI Film Production Studio & Lightweight 4V+4A Timeline Editor — 100% Standalone with Bundled **Earshot K06 `v1.0.0`** CPU Audio Coding (`BGM Loop`, `SFX`, `Foley`, `Ambience`) and **OpenMontage Production Skills**.

> **Policy:** See [`AGENTS.md`](AGENTS.md) for the **Mandatory Standalone Product Policy**.

## Features
- **6-Stage Production Pipeline:** `01 Script` → `02 Creative Draft` → `03 Director` → `04 Production` → `05 Post-Production` → `06 Master`
- **Bundled Audio Engine — Earshot K06 `v1.0.0` (MIT License):**
  - CPU-only audio synthesis (`BGM Loop`, `SFX`, `Foley`, `Ambience`) with zero GPU or external API key required
  - Integrated into **⚙ Engine Settings**, **Media Bin (`🎵 Earshot K06`)**, **AI Assistant**, **Audio Tracks (`A1`–`A4` + Waveforms)**, and **FFmpeg Mix Export**
  - Includes bundled `earshot` package, sound bank (`bank.json`, `whoosh-list.json`), MCP config (`engines/earshot-k06/mcp.json`, 20 tools), and skills (`.agents/skills/earshot`, `.agents/skills/real-sound`)
- **Lightweight 4V+4A Timeline (`05 Post-Production`):**
  - Selection (`V`), Razor/Cut (`C`), Track Select Forward (`A`), Rate Stretch Slow/Fast (`X`), Magnet Snap (`S`), Pin Playhead (`H`), Undo/Redo, Marquee select, Group/Ungroup, Copy Layer (`Cmd/Ctrl+D`)
  - Preview Monitor interactive **Transform & Crop** (double-click preview to toggle)
  - Transitions: `Fade In/Out`, `Cross Fade`, `Dissolve`, `Fade Black`, `Fade White` (draggable duration & alignment)
  - **Media Bin `+ Import Media`:** Import images, videos, and Voice-over audio (`WAV`, `MP3`, `M4A`) directly onto tracks
- **AI Assistant + OpenMontage Production Skills (`skills/`, `.agents/skills/`):**
  - Uses `skills/INDEX.md` to dynamically load production & motion coding skills
  - Works with user-configured Local/Cloud LLMs AND supports local Earshot K06 audio commands even without an external LLM
- **Capability-Separated Engine & Runtime Settings:**
  - `Text`, `Image`, `Video`, `Motion Coding` (separated Coding Provider / Coding Agent / Runtime), `Audio`, plus separated `Render & Assembly Runtime` (`FFmpeg` + `Remotion`)

---

## Verification Status (`PORTABLE_VERIFIED`)

### Tested & Verified in Isolated Clean Environment (`✅`)
- **Clean Install & Boot (`./install.sh` + `./start.sh` in isolated `/tmp/kraftcast-isolated-test`, no access to factory paths):**
  - Python `.venv` (51 packages incl. `numpy`, `scipy`, `soundfile`, `soxr`, `numba`, `librosa`, `mcp`) + Remotion `renderer/node_modules` (238 packages) installed cleanly
  - `/health`: `{"status": "ok", "preview": true, "port": 19467}`
  - `/api/skills/index`: `indexExists: True`, `129` Layer 2 skills, `93` Layer 3 skills (including `earshot` & `real-sound`)
  - `render`: `READY` (`FFmpeg` + `Remotion`)
  - `audio` (`earshot-k06` `v1.0.0`): `READY` (`Earshot K06 v1.0.0 CPU`)
- **AI Assistant → Earshot K06 → Timeline End-to-End Test:**
  - Prompt: `"สร้างเสียง Whoosh แล้วใส่ลงใน Timeline ให้หน่อย"`
  - Assistant generated real WAV (`pcm_s24le`, `48000 Hz`, `2 ch`, `0.556s`, `160,184 bytes`) and returned `place_imported_media` on Track `A2`
  - Media playback endpoint `/media/<id>/<file>`: `HTTP 200 audio/wav`
  - Waveform peaks `/api/jobs/<id>/peaks/<file>`: `80 bins`
  - Verified all 4 categories via `/api/jobs/<id>/generate-audio`: `SFX` (`0.556s`), `BGM Loop` (`5.714s`), `Foley` (`2.0s`), `Ambience` (`8.0s`)

### Not Yet Tested (`⏳`)
- **Live Cloud TTS / Cloud Video / MOSS `:18470`** external/optional provider flows on a clean machine
- **Live FFmpeg Master Export (`POST /api/jobs/<id>/assemble`)** combining video + Earshot BGM/SFX + Voice-over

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

## Third-Party Licenses & Attribution (Public Repo)
- **Earshot `v1.0.0` (`engines/earshot-k06/`, `.agents/skills/earshot`, `.agents/skills/real-sound`):** Author: Leon Lin (`https://github.com/Leonxlnx/earshot`), **MIT License** — preserved at [`engines/earshot-k06/LICENSE`](engines/earshot-k06/LICENSE).
- **OpenMontage Production Skills (`skills/`, `.agents/skills/`):** **GNU Affero General Public License v3.0 (AGPL-3.0)** — preserved at [`skills/LICENSE`](skills/LICENSE). Individual skill subdirectories retain their upstream license files (`manimce-best-practices/LICENSE.txt`, `manimgl-best-practices/LICENSE.txt`).
- **Remotion (`renderer/package.json`):** Installed dynamically at setup via `npm install` (not vendored in Git; subject to the Remotion License).
- **FFmpeg / ffprobe:** Invoked from system `PATH` at runtime (not vendored in Git).
- **Clean Repo Policy:** No model weights, API keys, secrets (`engine-settings.json`), caches (`.venv/`, `node_modules/`), or real project media (`jobs/*`) are included in this repository.
