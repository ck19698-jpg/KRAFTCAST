# KRAFTCAST — Mandatory Standalone Product Policy

This policy is **mandatory** for every engine, adapter, skill, MCP server, and runtime integrated into KRAFTCAST (starting from `v0.1.0-alpha` and Earshot K06 `v1.0.0`).

## 1. Standalone Architecture Rules
- **Engines & Runtime:** Every bundled engine/runtime must be installable and runnable directly inside the KRAFTCAST repository without relying on external factory workspaces.
- **Dependencies:** All Python and Node dependencies must be declared with versions in `requirements.txt` / `renderer/package.json` and installed by `install.sh` into an isolated local `.venv` / `node_modules`.
- **Models:** Required models or sound banks must be either bundled cleanly (if small & permissively licensed) or fetched via an explicit, license-compliant setup step. Never commit large binary weights (`*.safetensors`, `*.pt`, `*.bin`, `*.gguf`) to Git.
- **Skills & MCP:** Required Skills (`.agents/skills/`, `skills/`) and MCP configs must live inside the product repository using relative paths.
- **Paths:** **NEVER** hardcode developer-specific, Mac-specific, or CoRE-Server-specific absolute paths (e.g., `/Users/lastcore`, `/home/lastcore`, `LastCoRE-Services`, `core-server`, `taila7a707.ts.net`). Always resolve paths relative to `ROOT = Path(__file__).resolve().parent` or `PATH` / environment variables.
- **Storage:** Jobs, projects, imported media, waveform caches, and rendered outputs must be self-contained under local project storage (`jobs/`) and excluded from Git.
- **Configuration:** Never bind default configurations to factory IPs, Tailscale hostnames, factory ports (`13465`, `13466`), factory user emails, or hardcoded API keys/secrets.
- **External Providers:** Cloud/External LLM, Image, Video, and TTS providers are strictly optional user-configured choices. Local bundled capabilities (e.g., Timeline, FFmpeg Export, Earshot K06 CPU Audio, Remotion) must work without requiring any external API key or cloud gateway.
- **Installation:** Running `./install.sh` followed by `./start.sh` on a clean machine with supported OS/hardware (`python3`, `ffmpeg`/`ffprobe`, `node`/`npm`) must boot and pass readiness checks.
- **License:** Preserve upstream `LICENSE` files and attribution for every bundled component (`AGPL-3.0` for OpenMontage `skills/`, `MIT` for Earshot `v1.0.0`, etc.).

## 2. Verification Gate
- **NEVER** declare `PORTABLE_VERIFIED` until the repository has been cloned/copied into an **isolated clean environment** (with no access to factory runtimes or paths), installed via `./install.sh`, started via `./start.sh`, and verified end-to-end with real outputs.
