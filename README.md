# KRAFTCAST Standalone

Visual-First AI Film Production Studio & Lightweight 4V+4A Timeline Editor — extracted from L4ST-KRAFTERZ Preview (`13466`) for standalone installation without requiring the Assembly Workshop workspace.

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

## Quick Start

```bash
git clone https://github.com/ck19698-jpg/KRAFTCAST.git
cd KRAFTCAST
chmod +x install.sh start.sh
./install.sh
./start.sh
```

Then open: `http://127.0.0.1:18466`

## Notes
- No model weights, API keys, secrets, caches, or project media are included in this repository.
- Configure your preferred LLM / Image / Video / Motion / Audio providers inside **⚙ Engine Settings**.
