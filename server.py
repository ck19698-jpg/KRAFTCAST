from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, unquote
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError
import base64, copy, io, json, os, re, sys, shutil, time, uuid, threading, subprocess, html, mimetypes, hashlib, zipfile
from timeline_tx import (
    ALL_TRACKS,
    StaleRevisionError,
    TimelineTxError,
    apply_timeline_ops_server,
    derive_goal_predicates,
    get_timeline_revision,
    sync_timeline_revision,
    verify_timeline_transaction,
)

mimetypes.add_type('application/wasm', '.wasm')
mimetypes.add_type('application/javascript', '.js')
mimetypes.add_type('application/manifest+json', '.webmanifest')
mimetypes.add_type('audio/mp4', '.m4a')
mimetypes.add_type('audio/wav', '.wav')
mimetypes.add_type('audio/mpeg', '.mp3')
mimetypes.add_type('image/webp', '.webp')

ROOT = Path(__file__).resolve().parent
JOBS = ROOT / 'jobs'
BASE = ROOT.parent
FFMPEG_BIN = os.environ.get('KRAFTCAST_FFMPEG') or shutil.which('ffmpeg') or 'ffmpeg'
FFPROBE_BIN = os.environ.get('KRAFTCAST_FFPROBE') or shutil.which('ffprobe') or 'ffprobe'
ZEL4RT_CUT_DIR = Path(os.environ['ZEL4RT_CUT_DIR']) if os.environ.get('ZEL4RT_CUT_DIR') else None
SETTINGS_FILE = ROOT / 'engine-settings.json'
SKILLS_DIR = ROOT / 'skills'
AGENT_SKILLS_DIR = ROOT / '.agents/skills'
EARSHOT_DIR = ROOT / 'engines/earshot-k06'
STANDALONE = os.environ.get('KRAFTCAST_STANDALONE', '1') == '1'

def _parse_skills_index():
    idx_file = SKILLS_DIR / 'INDEX.md'
    if not idx_file.is_file():
        return []
    entries = []
    for line in idx_file.read_text(errors='ignore').splitlines():
        if not line.strip().startswith('|'):
            continue
        cols = [c.strip().strip('`') for c in line.strip('|').split('|')]
        if len(cols) >= 3 and cols[1].endswith('.md'):
            entries.append({
                'name': cols[0].replace('↳', '').strip(),
                'file': cols[1],
                'trigger': cols[2],
                'agent_skills': [s.strip('` ') for s in re.findall(r'`([^`]+)`', cols[3])] if len(cols) >= 4 else [],
            })
    return entries

def load_openmontage_skill_context(user_msg, stage='POST_PRODUCTION'):
    entries = _parse_skills_index()
    ql = user_msg.lower()
    st_u = str(stage or 'DIRECTOR').upper()
    picked_files = []

    if st_u in ('SCRIPT', 'CREATIVE_DRAFT', 'DIRECTOR'):
        kw_groups = [
            (['prompt', 'moss', 'image', 'ภาพ', 'ฉาก', 'ห้อง', 'แสง', 'มุมกล้อง', 'ตัวละคร', 'แก้'], ['creative/image-gen-usage.md', 'creative/storytelling.md']),
            (['camera', 'motion', 'i2v', 'เคลื่อนไหว'], ['creative/video-gen-prompting.md']),
            (['script', 'story', 'hook', 'narrative', 'บท', 'สารคดี', 'สคริปต์'], ['creative/storytelling.md']),
            (['transcri', 'subtitle', 'caption', 'whisper', 'คำบรรยาย', 'ซับ'], ['core/whisperx.md', 'core/subtitle-sync.md']),
        ]
        default_files = ['creative/storytelling.md', 'creative/image-gen-usage.md']
    elif st_u == 'PRODUCTION':
        if any(k in ql for k in ('motion graphics', 'full scene', 'opening intro', 'lower third', 'hud', 'overlay', 'remotion', 'hyperframe', 'infographic', 'typography', 'โมชั่นกราฟิก', 'กราฟิก')):
            kw_groups = [
                (['remotion', 'hyperframe', 'motion', 'intro', 'overlay', 'typography', 'hud', 'กราฟิก', 'โมชั่น'], ['core/remotion.md', 'core/hyperframes.md', 'creative/typography.md']),
            ]
            default_files = ['core/remotion.md', 'core/hyperframes.md']
        else:
            kw_groups = [
                (['motion', 'i2v', 'camera', 'prompt', 'เคลื่อน', 'กล้อง', 'แสง', 'วิดีโอ', 'คลิป'], ['creative/video-gen-prompting.md']),
                (['story', 'scene', 'บท', 'ซีน'], ['creative/storytelling.md']),
            ]
            default_files = ['creative/video-gen-prompting.md']
    else:
        kw_groups = [
            (['motion', 'title', 'lower', 'remotion', 'hyperframe', 'vfx', 'กราฟิก', 'หัวข้อ', 'โมชั่น', 'ตกแต่ง', 'auto'], ['core/hyperframes.md', 'core/remotion.md', 'creative/typography.md']),
            (['transition', 'fade', 'dissolve', 'cut', 'split', 'gap', 'trim', 'ตัด', 'ต่อ', 'ช่องว่าง', 'จังหวะ', 'เรียง', 'auto'], ['creative/video-editing.md', 'creative/video-stitching.md']),
            (['whoosh', 'sfx', 'foley', 'bgm', 'ambience', 'earshot', 'audio', 'sound', 'voice', 'wav', 'mp3', 'm4a', 'volume', 'duck', 'เสียง', 'พากย์', 'บรรยาย', 'เพลง'], ['creative/sound-design.md']),
            (['color', 'grade', 'lut', 'crop', 'scale', 'export', 'render', 'ffmpeg', 'สี', 'ครอป'], ['core/ffmpeg.md', 'core/color-grading.md']),
            (['seedance'], ['creative/prompting/seedance-prompting.md']),
        ]
        default_files = ['creative/video-editing.md', 'creative/sound-design.md', 'core/hyperframes.md']

    for kws, files in kw_groups:
        if any(k in ql for k in kws):
            for f in files:
                if f not in picked_files:
                    picked_files.append(f)
    if not picked_files:
        picked_files = list(default_files)

    # Word-boundary match against INDEX.md only for explicit technical keywords in user_msg (not generic 'shot'/'script')
    msg_words = [w for w in re.findall(r'\b[a-z]{4,}\b', ql) if w not in ('shot', 'shots', 'script', 'scene', 'edit', 'make', 'with', 'from', 'that', 'this')]
    if st_u != 'PRODUCTION':
        for ent in entries:
            if len(picked_files) >= 4:
                break
            blob = f"{ent['name']} {ent['trigger']}".lower()
            if any(re.search(rf'\b{re.escape(w)}\b', blob) for w in msg_words) and ent['file'] not in picked_files:
                picked_files.append(ent['file'])

    picked_files = picked_files[:3]
    loaded_names = []
    snippets = []
    for rel in picked_files:
        p = (SKILLS_DIR / rel).resolve()
        if str(p).startswith(str(SKILLS_DIR.resolve())) and p.is_file():
            loaded_names.append(rel)
            txt = p.read_text(errors='ignore')[:1100].strip()
            snippets.append(f"### Skill: {rel}\n{txt}")

    # Load 1 matching Layer 3 (.agents/skills/<name>/SKILL.md) if relevant
    l3_candidates = []
    if st_u == 'POST_PRODUCTION' and any(k in ql for k in ['motion', 'title', 'hyperframe', 'remotion', 'โมชั่น', 'กราฟิก', 'ผลิต', 'auto']):
        l3_candidates.extend(['hyperframes', 'remotion-best-practices'])
    if any(k in ql for k in ['whoosh', 'sfx', 'foley', 'bgm', 'ambience', 'earshot', 'audio', 'sound', 'สร้างเสียง', 'เสียง']):
        l3_candidates.extend(['earshot', 'real-sound'])
    if any(k in ql for k in ['transition', 'fade', 'crop', 'ffmpeg', 'ตัด']):
        l3_candidates.append('ffmpeg')
    for l3 in l3_candidates[:2]:
        sp = AGENT_SKILLS_DIR / l3 / 'SKILL.md'
        if sp.is_file():
            loaded_names.append(f".agents/skills/{l3}")
            snippets.append(f"### Tech Skill: .agents/skills/{l3}/SKILL.md\n{sp.read_text(errors='ignore')[:800].strip()}")

    eng = check_all_engines()
    local_map = (
        "KRAFTCAST Local Tool Registry & Engine Mapping (Override any Cloud Provider mentions in Skills):\n"
        f"- Text/Director LLM: {eng['engines']['text']['provider']} ({eng['engines']['text']['model']})\n"
        f"- Image Gen: {eng['engines']['image']['provider']} ({eng['engines']['image']['model']}) [Local]\n"
        f"- Video Gen: {eng['engines']['video']['provider']} ({eng['engines']['video']['model']}) [Local]\n"
        f"- Motion Coding: Remotion + HyperFrames ({eng['engines']['motion']['endpoint']}) -> KRAFTCAST Motion Layers (V2-V4)\n"
        "- Audio / Voice-over: User-imported WAV/MP3/M4A in Media Bin + Tracks A1-A4 + FFmpeg amix/afade/acrossfade\n"
        "- Video Post & Render: KRAFTCAST Lightweight 4V+4A Timeline + Local FFmpeg (trim/crop/scale/overlay/xfade/atempo)\n"
        "PRIORITY RULE: The user's Script (brief/storyboard), Footage, and imported Voice-over ALWAYS override any Skill defaults or Cloud TTS."
    )
    return local_map + ("\n\n" + "\n\n".join(snippets) if snippets else ""), loaded_names

PREVIEW_PORT = int(os.environ.get('PREVIEW_PORT', '18466'))
HOST = os.environ.get('PREVIEW_HOST', f'http://127.0.0.1:{PREVIEW_PORT}')
OWNER = os.environ.get('PREVIEW_OWNER', 'owner@localhost')
LOCK = threading.RLock()
JOBS.mkdir(exist_ok=True)

STAGES = ['SCRIPT', 'CREATIVE_DRAFT', 'DIRECTOR', 'PRODUCTION', 'POST_PRODUCTION', 'MASTER']

DEFAULT_ENGINES = {
    'text': {
        'label': 'Text Generation',
        'capability': 'text',
        'provider': 'api-local',
        'runtime': 'openai-compatible',
        'agent': '',
        'endpoint': 'http://127.0.0.1:8080/v1/chat/completions',
        'model': 'The CoRE Ai \U0001f4a0',
        'apiKey': '',
    },
    'image': {
        'label': 'Image Generation',
        'capability': 'image',
        'provider': 'moss-local',
        'runtime': 'moss-sft',
        'agent': '',
        'endpoint': os.environ.get('MOSS_API_URL', 'http://127.0.0.1:18470/generate'),
        'model': 'OpenMOSS-Team/MOSS-Image-SFT',
        'apiKey': '',
    },
    'video': {
        'label': 'Video Generation',
        'capability': 'video',
        'provider': 'custom',
        'runtime': 'http-video',
        'agent': '',
        'endpoint': '',
        'model': '',
        'apiKey': '',
    },
    'motion': {
        'label': 'Motion Coding',
        'capability': 'motion',
        'provider': 'same-as-text',
        'runtime': 'remotion-hyperframes',
        'agent': 'direct-llm',
        'endpoint': 'local://renderer',
        'model': '',
        'apiKey': '',
    },
    'audio': {
        'label': 'Audio & Voice-over (Earshot K06)',
        'capability': 'audio',
        'provider': 'earshot-k06',
        'runtime': 'earshot-cli',
        'agent': '',
        'endpoint': 'engines/earshot-k06/bin/earshot',
        'model': 'earshot-1.0.0-cpu',
        'apiKey': '',
    },
    'render': {
        'label': 'Render & Assembly Runtime',
        'capability': 'render',
        'provider': 'local-render',
        'runtime': 'ffmpeg-remotion',
        'agent': '',
        'endpoint': 'local://renderer',
        'model': 'FFmpeg + Remotion 4.0',
        'apiKey': '',
    },
}

ENGINE_CATALOG = {
    'text': {
        'providers': [
            {'id': 'api-local', 'label': 'API-Local (LastCoRE Model Gateway :8080)', 'scope': 'local', 'runtime': 'openai-compatible', 'url': 'http://127.0.0.1:8080/v1/chat/completions', 'needsKey': False, 'service': 'gateway', 'models': ['The CoRE Ai \U0001f4a0']},
            {'id': 'openrouter', 'label': 'OpenRouter (Cloud LLM)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://openrouter.ai/api/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'nvidia', 'label': 'NVIDIA NIM (Cloud LLM)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://integrate.api.nvidia.com/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'opencode', 'label': 'OpenCode Zen (Cloud LLM)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://opencode.ai/zen/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'typhoon', 'label': 'Typhoon SCB 10X (Cloud LLM)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://api.opentyphoon.ai/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'groq', 'label': 'Groq (Cloud LLM)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://api.groq.com/openai/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'custom', 'label': 'Custom Text Endpoint', 'scope': 'custom', 'runtime': 'openai-compatible', 'url': '', 'needsKey': False, 'models': []},
        ],
        'runtimes': [{'id': 'openai-compatible', 'label': 'OpenAI-Compatible Chat API'}],
    },
    'image': {
        'providers': [
            {'id': 'moss-local', 'label': 'MOSS-Local (:18470)', 'scope': 'local', 'runtime': 'moss-sft', 'url': 'http://127.0.0.1:18470/generate', 'needsKey': False, 'service': 'moss', 'models': ['OpenMOSS-Team/MOSS-Image-SFT']},
            {'id': 'bfl-flux', 'label': 'Black Forest Labs (FLUX API)', 'scope': 'cloud', 'runtime': 'bfl-rest', 'url': 'https://api.bfl.ai/v1/flux-pro-1.1', 'needsKey': True, 'models': ['flux-pro-1.1', 'flux-pro-1.1-ultra', 'flux-dev']},
            {'id': 'openai-image', 'label': 'OpenAI Images (GPT-Image / DALL-E)', 'scope': 'cloud', 'runtime': 'openai-images', 'url': 'https://api.openai.com/v1/images/generations', 'needsKey': True, 'models': ['gpt-image-1', 'dall-e-3']},
            {'id': 'xai-grok-image', 'label': 'xAI Grok Image', 'scope': 'cloud', 'runtime': 'openai-images', 'url': 'https://api.x.ai/v1/images/generations', 'needsKey': True, 'models': ['grok-2-image']},
            {'id': 'openrouter-image', 'label': 'OpenRouter (Image-Capable)', 'scope': 'cloud', 'runtime': 'openai-compatible', 'url': 'https://openrouter.ai/api/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'custom', 'label': 'Custom Image Endpoint', 'scope': 'custom', 'runtime': 'http-image', 'url': '', 'needsKey': False, 'models': []},
        ],
        'runtimes': [
            {'id': 'moss-sft', 'label': 'MOSS-Image 5B Local Runtime'},
            {'id': 'openai-images', 'label': 'Images REST API'},
            {'id': 'bfl-rest', 'label': 'BFL FLUX API'},
        ],
    },
    'video': {
        'providers': [
            {'id': 'freevideo-local', 'label': 'FreeVideo-Local (Optional CLI)', 'scope': 'local', 'runtime': 'freevideo', 'url': os.environ.get('KRAFTCAST_FREEVIDEO_CLI', ''), 'needsKey': False, 'models': ['minimax-h3', 'stage-dmd-step-250']},
            {'id': 'tela-local', 'label': 'Tela-Local (Optional Runtime)', 'scope': 'local', 'runtime': 'tela', 'url': os.environ.get('KRAFTCAST_TELA_DIR', ''), 'needsKey': False, 'models': ['motif-video-2b', 'wan-i2v']},
            {'id': 'kling-api', 'label': 'Kling AI (Cloud I2V)', 'scope': 'cloud', 'runtime': 'kling-rest', 'url': 'https://api.klingai.com/v1/videos/image2video', 'needsKey': True, 'models': ['kling-v2-master', 'kling-v1-6']},
            {'id': 'runway-api', 'label': 'Runway Gen-3/4 (Cloud I2V)', 'scope': 'cloud', 'runtime': 'runway-rest', 'url': 'https://api.dev.runwayml.com/v1/image_to_video', 'needsKey': True, 'models': ['gen4_turbo', 'gen3a_turbo']},
            {'id': 'atlas-cloud', 'label': 'Atlas Cloud (Video API)', 'scope': 'cloud', 'runtime': 'atlas-rest', 'url': 'https://api.atlascloud.ai/v1/videos', 'needsKey': True, 'models': ['seedance-2.0', 'veo-3.1']},
            {'id': 'custom', 'label': 'Custom Video Endpoint', 'scope': 'custom', 'runtime': 'http-video', 'url': '', 'needsKey': False, 'models': []},
        ],
        'runtimes': [
            {'id': 'http-video', 'label': 'HTTP Video Endpoint'},
            {'id': 'freevideo', 'label': 'FreeVideo CLI', 'models': ['minimax-h3', 'stage-dmd-step-250']},
            {'id': 'tela', 'label': 'Tela Runtime', 'models': ['motif-video-2b', 'wan-i2v']},
            {'id': 'kling-rest', 'label': 'Kling Cloud REST'},
            {'id': 'runway-rest', 'label': 'Runway Cloud REST'},
        ],
    },
    'motion': {
        'providers': [
            {'id': 'same-as-text', 'label': 'ใช้ Text Engine ที่เลือกไว้ (Shared Coding LLM)', 'scope': 'local', 'url': 'local://renderer', 'needsKey': False, 'models': []},
            {'id': 'api-local', 'label': 'API-Local (http://127.0.0.1:8080)', 'scope': 'local', 'url': 'http://127.0.0.1:8080/v1/chat/completions', 'needsKey': False, 'models': []},
            {'id': 'openrouter', 'label': 'OpenRouter (Coding Model)', 'scope': 'cloud', 'url': 'https://openrouter.ai/api/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'opencode', 'label': 'OpenCode Zen (Coding Model)', 'scope': 'cloud', 'url': 'https://opencode.ai/zen/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'nvidia', 'label': 'NVIDIA NIM (Coding Model)', 'scope': 'cloud', 'url': 'https://integrate.api.nvidia.com/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'groq', 'label': 'Groq (Coding Model)', 'scope': 'cloud', 'url': 'https://api.groq.com/openai/v1/chat/completions', 'needsKey': True, 'models': []},
            {'id': 'custom', 'label': 'Custom Coding Endpoint', 'scope': 'custom', 'url': '', 'needsKey': False, 'models': []},
        ],
        'agents': [
            {'id': 'direct-llm', 'label': 'Direct Coding LLM (TSX / HyperFrames)'},
            {'id': 'codex', 'label': 'Codex CLI Agent (PATH)'},
            {'id': 'template-preset', 'label': 'Built-in Motion Presets (No LLM)'},
        ],
        'runtimes': [
            {'id': 'remotion-hyperframes', 'label': 'Remotion + HyperFrames'},
            {'id': 'remotion', 'label': 'Remotion CLI Only'},
            {'id': 'hyperframes', 'label': 'HyperFrames Only'},
        ],
    },
    'audio': {
        'providers': [
            {'id': 'earshot-k06', 'label': 'Earshot K06 v1.0.0 (Bundled CPU Audio Coding)', 'scope': 'local', 'runtime': 'earshot-cli', 'url': 'engines/earshot-k06/bin/earshot', 'needsKey': False, 'models': ['earshot-1.0.0-cpu']},
            {'id': 'user-imported', 'label': 'User Voice-over (WAV/MP3/M4A + FFmpeg)', 'scope': 'local', 'runtime': 'ffmpeg-mix', 'url': '', 'needsKey': False, 'models': ['User Voice-over (WAV/MP3/M4A)']},
            {'id': 'elevenlabs', 'label': 'ElevenLabs (Cloud TTS)', 'scope': 'cloud', 'runtime': 'elevenlabs-rest', 'url': 'https://api.elevenlabs.io/v1/text-to-speech', 'needsKey': True, 'models': ['eleven_multilingual_v2', 'eleven_turbo_v2_5']},
            {'id': 'openai-tts', 'label': 'OpenAI TTS (Cloud)', 'scope': 'cloud', 'runtime': 'openai-audio', 'url': 'https://api.openai.com/v1/audio/speech', 'needsKey': True, 'models': ['gpt-4o-mini-tts', 'tts-1-hd', 'tts-1']},
            {'id': 'azure-tts', 'label': 'Azure Neural TTS (Cloud)', 'scope': 'cloud', 'runtime': 'azure-speech', 'url': 'https://southeastasia.tts.speech.microsoft.com/cognitiveservices/v1', 'needsKey': True, 'models': ['th-TH-PremwadeeNeural', 'en-US-AndrewNeural']},
            {'id': 'custom', 'label': 'Custom Audio Endpoint', 'scope': 'custom', 'runtime': 'http-audio', 'url': '', 'needsKey': False, 'models': []},
            {'id': 'unconfigured', 'label': 'Unconfigured', 'scope': 'local', 'runtime': 'none', 'url': '', 'needsKey': False, 'models': []},
        ],
        'runtimes': [
            {'id': 'earshot-cli', 'label': 'Earshot K06 CPU Runtime (BGM Loop / SFX / Foley / Ambience)'},
            {'id': 'ffmpeg-mix', 'label': 'FFmpeg Local Audio Mix (A1-A4)'},
            {'id': 'elevenlabs-rest', 'label': 'ElevenLabs TTS API'},
            {'id': 'openai-audio', 'label': 'OpenAI Speech API'},
        ],
    },
    'render': {
        'providers': [
            {'id': 'local-render', 'label': 'Local Render & Export', 'scope': 'local', 'url': 'local://renderer', 'needsKey': False, 'models': ['FFmpeg + Remotion 4.0', 'FFmpeg Direct Timeline']},
        ],
        'runtimes': [
            {'id': 'ffmpeg-remotion', 'label': 'FFmpeg + Remotion CLI (Full Pipeline)'},
            {'id': 'ffmpeg', 'label': 'FFmpeg Timeline Assembly Only'},
            {'id': 'remotion', 'label': 'Remotion CLI Composition Only'},
        ],
    },
}

VISUAL_STYLES = {
    'cinematic': 'cinematic film still, 35mm lens, photorealistic, dramatic lighting, shallow depth of field, high detail, color graded, 8k',
    'cyberpunk': 'cyberpunk cinematic still, neon reflections, rainy night atmosphere, anamorphic lens flare, hyper-detailed, moody teal and magenta lighting',
    'commercial': 'high-end commercial cinematography, warm natural golden hour lighting, crisp focus, soft bokeh, Arri Alexa look, clean composition',
    'anime': 'high-budget anime film still, Makoto Shinkai inspired lighting, lush detailed background, expressive characters, vibrant colors, crisp linework',
    '3d': '3D stylized animated feature film still, Octane render, soft subsurface scattering, volumetric lighting, charming character design, ultra detailed',
    'noir': 'neo-noir cinematography, high contrast chiaroscuro lighting, deep shadows, rain-slicked surfaces, atmospheric haze, moody film grain',
}

I2V_TARGETS = {
    'general': 'General I2V (Kling / Veo / Wan / Runway)',
    'kling': 'Kling AI (realistic motion & lighting)',
    'veo': 'Google Veo (cinematic language & camera movement)',
    'wan': 'Wan 2.1 / Local I2V (concise & clear motion prompt)',
    'runway': 'Runway Gen-3/4 (camera motion focus)',
}

def load_engines():
    data = {k: dict(v) for k, v in DEFAULT_ENGINES.items()}
    if SETTINGS_FILE.is_file():
        try:
            saved = json.loads(SETTINGS_FILE.read_text())
            for k in data:
                if isinstance(saved.get(k), dict):
                    for f in ('provider', 'runtime', 'agent', 'endpoint', 'model', 'apiKey'):
                        if f in saved[k] and isinstance(saved[k][f], str):
                            data[k][f] = saved[k][f].strip()
        except Exception:
            pass
    # Normalize legacy provider aliases cleanly
    if data['text'].get('provider') == 'lastcore-gateway':
        data['text']['provider'] = 'api-local'
    if data['motion'].get('provider') == 'remotion-hyperframes':
        data['motion']['provider'] = 'same-as-text'
        data['motion']['runtime'] = 'remotion-hyperframes'
    return data

def save_engines(data):
    q = SETTINGS_FILE.with_suffix('.tmp')
    q.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    os.chmod(q, 0o600)
    os.replace(q, SETTINGS_FILE)

def mask_engines(data):
    out = {}
    for k, v in data.items():
        out[k] = {
            'label': v.get('label', k),
            'capability': v.get('capability', k),
            'provider': v.get('provider', ''),
            'runtime': v.get('runtime', ''),
            'agent': v.get('agent', ''),
            'endpoint': v.get('endpoint', ''),
            'model': v.get('model', ''),
            'hasApiKey': bool(v.get('apiKey')),
        }
    return out

def infer_stage(j):
    if j.get('stage') in STAGES:
        return j['stage']
    st = j.get('state', 'STORYBOARD')
    if st in ('RENDERING', 'FAILED'):
        return 'PRODUCTION'
    if st == 'VERIFIED':
        return 'POST_PRODUCTION'
    if st == 'APPROVED':
        return 'MASTER'
    return 'DIRECTOR'

def _resolve_director_targets(msg, shots_list):
    """Separate target shot indices (to edit) from reference shot indices (read-only context)."""
    text = str(msg or '')
    ref_pattern = re.compile(
        r'(?:อยู่(?:ใน)?ห้องเดียวกับ|อ้างอิง(?:จาก)?|เหมือน(?:กับ)?|ตาม(?:แบบ)?|คล้าย(?:กับ)?|โดยใช้ภาพ(?:จาก)?|same\s+(?:room|location|style)\s+as|based\s+on|referenc(?:e|ing)|like)\s*(?:shot|ช็อต|#)?\s*([0-9]+[A-Z]?(?:\s*[-–]\s*[0-9]+[A-Z]?)?)',
        re.IGNORECASE
    )
    ref_spans = []
    ref_tokens = []
    for m in ref_pattern.finditer(text):
        ref_spans.append(m.span())
        ref_tokens.append(m.group(1))
    # Remove ref spans to isolate target mentions
    chars = list(text)
    for a, b in ref_spans:
        for i in range(a, b):
            chars[i] = ' '
    tgt_text = ''.join(chars)

    def _tokens_to_indices(raw_txt):
        out = []
        # Match explicit Script IDs with letter suffix (e.g. SHOT 06A, SHOT 10A)
        for sm in re.finditer(r'\b(?:shot|ช็อต)\s+([0-9]+[A-Z])\b', raw_txt, re.IGNORECASE):
            code = f"SHOT {sm.group(1).upper()}"
            for idx, s in enumerate(shots_list):
                if str(s.get('shotId') or '').upper().strip() == code and idx not in out:
                    out.append(idx)
        # Match multi-shot groups like "Shot 13 และ 15", "ช็อต 11, 12 และ 13", "Shot 11-12"
        grp_pat = re.compile(r'(?:shot|ช็อต|#)\s*([0-9]+[A-Z]?(?:\s*(?:,|และ|กับ|&|[-–]|to|ถึง)\s*(?:shot|ช็อต|#)?\s*[0-9]+[A-Z]?)*)', re.IGNORECASE)
        for gm in grp_pat.finditer(raw_txt):
            grp = gm.group(1)
            for rm in re.finditer(r'(\d+)\s*[-–]\s*(\d+)', grp):
                a, b = int(rm.group(1)), int(rm.group(2))
                for n in range(min(a, b), max(a, b) + 1):
                    if 1 <= n <= len(shots_list) and (n - 1) not in out:
                        out.append(n - 1)
            for nm in re.finditer(r'\b(\d+)\b', grp):
                n = int(nm.group(1))
                if 1 <= n <= len(shots_list) and (n - 1) not in out:
                    out.append(n - 1)
        if not out:
            for nm in re.finditer(r'\b(\d+)\b', raw_txt):
                n = int(nm.group(1))
                if 1 <= n <= len(shots_list) and (n - 1) not in out:
                    out.append(n - 1)
        return out

    ref_indices = _tokens_to_indices(' '.join(f'shot {t}' for t in ref_tokens))
    target_indices = [i for i in _tokens_to_indices(tgt_text) if i not in ref_indices]
    return target_indices, ref_indices


def _hydrate_storyboard_context(j):
    sb = j.get('ai_storyboard')
    if not isinstance(sb, dict):
        return False
    changed = False
    brief = j.get('brief') or ''
    if not (sb.get('visualDna') or '').strip() and brief:
        m = re.search(r'(?im)^>\s*Visual DNA:\s*(.+)$', brief)
        if m:
            sb['visualDna'] = m.group(1).strip().rstrip('.')
            changed = True
    chars = sb.get('characters') or []
    visual_chars = [c for c in chars if c.get('roleType') != 'voice_only' and c.get('id') and c.get('name')]
    script_blocks = {}
    if brief:
        for bm in re.finditer(r'(?im)^>\s*(SHOT\s+[0-9A-Z]+)\b[^\n]*\n([\s\S]*?)(?=\n>\s*SHOT\s|\n#|\Z)', brief):
            script_blocks[bm.group(1).upper().strip()] = bm.group(2)
    for s in (sb.get('shots') or []):
        if s.get('characterIds') is None:
            sid = str(s.get('shotId') or '').upper().strip()
            hay = ' '.join([
                script_blocks.get(sid, ''),
                str(s.get('dialogueOrAction') or ''),
                str(s.get('imagePrompt') or ''),
            ]).lower()
            matched_ids = []
            for c in visual_chars:
                cname = str(c.get('name') or '').strip().lower()
                alias = cname[4:].strip() if cname.startswith('the ') else cname
                if (cname and cname in hay) or (alias and len(alias) >= 4 and re.search(r'\b' + re.escape(alias) + r'\b', hay)):
                    matched_ids.append(c['id'])
            s['characterIds'] = matched_ids
            changed = True
    return changed


def _ensure_shot_versions(j):
    sb = j.get('ai_storyboard')
    if not isinstance(sb, dict):
        return j
    model_def = sb.get('gatewayModel') or 'OpenMOSS-Team/MOSS-Image-SFT'
    gen_at = sb.get('generatedAt') or j.get('created') or time.time()
    for c in (sb.get('characters') or []):
        if 'roleType' not in c:
            nm = str(c.get('name') or '').lower()
            c['roleType'] = 'voice_only' if any(k in nm for k in ('narrator', 'voice', 'v.o', 'ผู้บรรยาย')) else 'visual'
        c_vers = c.get('imageVersions')
        if not isinstance(c_vers, list):
            c_vers = []
            if c.get('imageUrl') and c.get('roleType') != 'voice_only':
                c_vers.append({
                    'version': 1,
                    'imageUrl': c['imageUrl'],
                    'mode': 'generate',
                    'prompt': c.get('visualDescription', ''),
                    'model': model_def,
                    'seed': c.get('seed'),
                    'createdAt': c.get('generatedAt') or gen_at,
                })
                c['activeVersion'] = 1
            c['imageVersions'] = c_vers
        elif c.get('imageUrl') and not c.get('activeVersion'):
            c['activeVersion'] = len(c_vers)
    _hydrate_storyboard_context(j)
    for idx, s in enumerate(sb.get('shots') or []):
        if not s.get('shotId'):
            s['shotId'] = f'SHOT {idx + 1:02d}'
        vers = s.get('imageVersions')
        if not isinstance(vers, list):
            vers = []
            if s.get('imageUrl'):
                vers.append({
                    'version': 1,
                    'imageUrl': s['imageUrl'],
                    'prompt': s.get('imagePrompt', ''),
                    'model': 'OpenMOSS-Team/MOSS-Image-SFT',
                    'seed': s.get('seed'),
                    'createdAt': s.get('generatedAt') or gen_at,
                })
                s['activeVersion'] = 1
            s['imageVersions'] = vers
        elif s.get('imageUrl') and not s.get('activeVersion'):
            s['activeVersion'] = len(vers)
        v_vers = s.get('videoVersions')
        if not isinstance(v_vers, list):
            v_vers = []
            if s.get('videoUrl'):
                v_vers.append({
                    'version': 1,
                    'videoUrl': s['videoUrl'],
                    'prompt': s.get('i2vMotionPrompt', ''),
                    'sourceImage': s.get('imageUrl'),
                    'model': s.get('videoModel') or 'minimax-h3',
                    'meta': s.get('videoMeta'),
                    'createdAt': s.get('videoStartedAt') or gen_at,
                })
                s['activeVideoVersion'] = 1
            s['videoVersions'] = v_vers
        elif s.get('videoUrl') and not s.get('activeVideoVersion'):
            s['activeVideoVersion'] = len(v_vers)
    return j

def load(i):
    if not re.fullmatch(r'[0-9a-f]{16}', i):
        raise ValueError('Invalid job')
    j = json.loads((JOBS / i / 'job.json').read_text())
    j['stage'] = infer_stage(j)
    if isinstance(j.get('timeline'), dict):
        sync_timeline_revision(j, get_timeline_revision(j))
    return _ensure_shot_versions(j)

def save(j):
    p = JOBS / j['id'] / 'job.json'
    q = p.with_suffix('.tmp')
    q.write_text(json.dumps(j, ensure_ascii=False, indent=2))
    os.replace(q, p)

def alljobs():
    out = []
    for p in JOBS.glob('*/job.json'):
        j = json.loads(p.read_text())
        j['stage'] = infer_stage(j)
        out.append(_ensure_shot_versions(j))
    return sorted(out, key=lambda x: x['created'], reverse=True)

def clean(x, n):
    if not isinstance(x, str):
        raise ValueError('Invalid text')
    return x.strip()[:n]

def frame_svg(j, i):
    w, h = (540, 960) if j['portrait'] else (960, 540)
    col = ['#f2a93b', '#e7d2a4', '#88b1c0', '#f2a93b'][i % 4]
    words = j['scenes'][i] if i < len(j['scenes']) else f'Shot {i+1}'
    limit = 19 if j['portrait'] else 32
    lines = []
    for line in words.splitlines():
        while len(line) > limit:
            k = line.rfind(' ', 0, limit + 1)
            if k < limit // 2:
                k = limit
            lines.append(line[:k].strip())
            line = line[k:].strip()
        if line:
            lines.append(line)
    lines = lines[:6]
    size = 36 if j['portrait'] else 38
    y = h * .40
    text = ''.join(
        f'<text x="{w*.08}" y="{y+k*(size+11)}" fill="#f0eee8" font-family="Noto Sans Thai, sans-serif" font-size="{size}" font-weight="600">{html.escape(l)}</text>'
        for k, l in enumerate(lines)
    )
    tag = html.escape(j['title'][:38])
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" style="display:block;width:100%;height:100%">'
        f'<rect width="{w}" height="{h}" fill="#101116"/>'
        f'<circle cx="{w*.85}" cy="{h*.31}" r="{w*.22}" fill="none" stroke="{col}" stroke-width="1.5" opacity=".5"/>'
        f'<circle cx="{w*.85}" cy="{h*.31}" r="{w*.17}" fill="none" stroke="{col}" stroke-width="2" opacity=".3"/>'
        f'<path d="M{w*.08} {h*.29} H{w*.68}" stroke="{col}" stroke-width="4"/>'
        f'<text x="{w*.08}" y="{h*.12}" fill="{col}" font-size="18" font-family="Noto Sans Thai,sans-serif" font-weight="700">L4ST-KRAFTERZ / SHOT 0{i+1}</text>'
        f'<text x="{w*.08}" y="{h*.19}" fill="#a5a8af" font-size="18" font-family="Noto Sans Thai,sans-serif">{tag}</text>'
        f'{text}'
        f'<rect x="{w*.08}" y="{h*.88}" width="{w*.17}" height="5" fill="{col}"/>'
        f'<text x="{w*.08}" y="{h*.93}" fill="#a5a8af" font-size="13" font-family="sans-serif">PILOT / TYPOGRAPHY STUDY</text>'
        f'</svg>'
    )

def writeframes(j):
    d = JOBS / j['id']
    n_frames = max(1, len(j.get('scenes') or []))
    frames = [frame_svg(j, i) for i in range(n_frames)]
    for i, s in enumerate(frames):
        (d / f'shot-{i+1}.svg').write_text(s)
    (d / 'props.json').write_text(json.dumps({'frames': frames, 'portrait': j['portrait']}, ensure_ascii=False))

def _parse_tc_sec(tc):
    parts = [int(x) for x in tc.split(':')]
    return parts[0] * 60 + parts[1] if len(parts) == 2 else (parts[0] * 3600 + parts[1] * 60 + parts[2])

def _extract_script_shots(script_text):
    lines = script_text.splitlines()
    shot_re = re.compile(r'^\s*(?:>|#+|\*\*)?\s*(SHOT\s+\d+[A-Z]?)\s*(?:[—\-–:]\s*([^(\n]+?))?(?:\(([^)]+)\))?\s*(?:\*\*)?\s*$', re.I)
    markers = []
    for i, ln in enumerate(lines):
        m = shot_re.match(ln)
        if m:
            shot_id = re.sub(r'\s+', ' ', m.group(1).upper()).strip()
            stitle = (m.group(2) or '').strip(' *—-–:')
            meta = m.group(3) or ''
            dur = 4
            tc = re.search(r'(\d{1,2}:\d{2})\s*[–\-]\s*(\d{1,2}:\d{2})', meta)
            if tc:
                dur = max(1, _parse_tc_sec(tc.group(2)) - _parse_tc_sec(tc.group(1)))
            else:
                dm = re.search(r'(\d+)\s*(?:s|sec|วินาที)', meta, re.I)
                if dm:
                    dur = max(1, int(dm.group(1)))
            markers.append({'line': i, 'shotId': shot_id, 'sceneTitle': stitle or shot_id, 'durationSec': dur})
    out = []
    for idx, mk in enumerate(markers):
        start_ln = max(0, mk['line'] - 2)
        end_ln = markers[idx + 1]['line'] if idx + 1 < len(markers) else len(lines)
        block = '\n'.join(lines[start_ln:end_ln]).strip()
        out.append({**mk, 'blockText': block})
    return out

def newjob(b):
    brief = clean(b.get('brief'), 200000)
    if not brief:
        raise ValueError('Brief required')
    parent = b.get('parent')
    prev = load(parent) if parent else None
    if prev and prev['state'] not in ('VERIFIED', 'APPROVED'):
        raise ValueError('Previous version is not rendered')
    title = clean(b.get('title', brief.splitlines()[0]), 120)
    scene = b.get('scenes')
    if scene is None:
        extracted = _extract_script_shots(brief)
        if extracted:
            scene = [f"{s['shotId']} — {s['sceneTitle']}"[:130] for s in extracted]
        else:
            chunks = [v.strip() for v in re.split(r'[\n;]+', brief) if v.strip() and not v.strip().startswith('<!--')]
            scene = [c[:130] for c in chunks[:16]] or [title[:130]]
    if not isinstance(scene, list) or len(scene) < 1:
        raise ValueError('At least one scene required')
    scene = [clean(v, 130) for v in scene]
    if not all(scene):
        raise ValueError('All scenes required')
    i = uuid.uuid4().hex[:16]
    j = {
        'id': i,
        'title': title or 'Untitled',
        'brief': brief,
        'scenes': scene,
        'portrait': bool(b.get('portrait', False)),
        'state': 'STORYBOARD',
        'stage': 'SCRIPT',
        'approvals': {},
        'created': time.time(),
        'parent': parent,
        'version': (prev['version'] + 1 if prev else 1),
        'route': 'Remotion / local render runtime + AI Storyboard',
        'note': 'Pipeline: Script -> Creative Draft -> Director -> Production -> Post-Production -> Master',
        'chat': [],
    }
    (JOBS / i).mkdir(mode=0o700)
    writeframes(j)
    save(j)
    return j

def http_json(url, payload=None, headers=None, timeout=180):
    hdrs = {'Content-Type': 'application/json'}
    if headers:
        hdrs.update(headers)
    data = json.dumps(payload, ensure_ascii=False).encode('utf-8') if payload is not None else None
    req = Request(url, data=data, headers=hdrs, method='POST' if payload is not None else 'GET')
    with urlopen(req, timeout=timeout) as resp:
        return resp.status, json.loads(resp.read().decode('utf-8'))

def filter_models_by_group(group, models):
    if not models:
        return []
    if group == 'image':
        hit = [m for m in models if re.search(r'flux|dall-e|gpt-image|imagen|sdxl|stable-diffusion|grok-2-image|moss|recraft|image', m, re.I)]
        return hit or models
    if group == 'video':
        hit = [m for m in models if re.search(r'video|veo|kling|runway|sora|minimax|wan|ltx|motif|seedance|hunyuan|i2v|t2v', m, re.I)]
        return hit or models
    if group == 'audio':
        hit = [m for m in models if re.search(r'tts|whisper|audio|voice|speech|eleven|bark|kokoro', m, re.I)]
        return hit or models
    if group in ('text', 'motion'):
        filtered = [m for m in models if not re.search(r'^(dall-e|tts-|whisper-|text-embedding|omni-moderation)', m, re.I)]
        if group == 'motion':
            coding = [m for m in filtered if re.search(r'coder|code|claude|gpt-4|o1|o3|o4|deepseek|qwen|gemini|llama|mistral|core', m, re.I)]
            return coding or filtered
        return filtered or models
    return models

def fetch_provider_models(endpoint, api_key='', group=''):
    ep = (endpoint or '').strip()
    if not ep.startswith('http'):
        raise ValueError('HTTP/HTTPS endpoint required')
    if '/v1/' in ep:
        models_url = ep.split('/v1/')[0].rstrip('/') + '/v1/models'
    elif ep.endswith('/v1'):
        models_url = ep + '/models'
    else:
        models_url = ep.rstrip('/') + '/models'
    hdrs = {}
    if api_key:
        hdrs['Authorization'] = f"Bearer {api_key}" if not api_key.lower().startswith('bearer ') else api_key
    st, body = http_json(models_url, headers=hdrs, timeout=10)
    if st >= 400:
        raise RuntimeError(f'HTTP {st}')
    raw = body.get('data') if isinstance(body, dict) else body
    if not isinstance(raw, list) and isinstance(body, dict):
        raw = body.get('models') or []
    models = sorted({
        (m.get('id') or m.get('name')) if isinstance(m, dict) else str(m)
        for m in (raw or [])
        if (isinstance(m, dict) and (m.get('id') or m.get('name'))) or isinstance(m, str)
    })
    return filter_models_by_group(group, models)

def _probe_cmd(cmd, timeout=5, cwd=None):
    try:
        env = dict(os.environ)
        nvm_bins = [str(p) for p in sorted((Path.home() / '.nvm/versions/node').glob('*/bin'), reverse=True)] if (Path.home() / '.nvm/versions/node').is_dir() else []
        extra_bins = [
            str(ROOT / '.venv/bin'),
            str(Path.home() / '.local/bin'),
            *nvm_bins,
        ]
        env['PATH'] = ':'.join([p for p in extra_bins if Path(p).is_dir()] + [env.get('PATH', '')])
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env, cwd=cwd)
        lines = [ln.strip() for ln in (r.stdout or r.stderr or '').splitlines() if ln.strip()]
        first_line = lines[0][:120] if lines else ''
        return r.returncode == 0, first_line
    except Exception as e:
        return False, str(e)[:120]

def control_local_service(service, action):
    gw_dispatch = BASE.parent / 'LastCoRE-Model-Gateway/scripts/backend-dispatch.sh'
    moss_dir = BASE / 'moss-runtime'
    if service == 'gateway':
        if not gw_dispatch.is_file():
            return {'ok': False, 'service': service, 'action': action, 'detail': 'Standalone mode: LastCoRE Model Gateway not installed locally (use any OpenAI-compatible/Cloud Provider or custom endpoint)'}
        if action in ('start', 'stop', 'restart'):
            r = subprocess.run([str(gw_dispatch), action], cwd=str(gw_dispatch.parent.parent), capture_output=True, text=True, timeout=25)
            return {'ok': r.returncode == 0, 'service': service, 'action': action, 'detail': ((r.stdout or '') + (r.stderr or '')).strip()[:280]}
        st = test_engine('text', load_engines()['text'])
        return {'ok': st['ready'], 'service': service, 'action': 'status', **st}
    if service == 'moss':
        if not (moss_dir / 'server.py').is_file():
            return {'ok': False, 'service': service, 'action': action, 'detail': 'Standalone mode: MOSS local runtime not installed (use Cloud Image Provider or custom endpoint)'}
        if action == 'stop':
            subprocess.run(['fuser', '-k', '18470/tcp'], capture_output=True, timeout=5)
            time.sleep(0.5)
            return {'ok': True, 'service': service, 'action': 'stop', 'detail': 'MOSS Runtime (:18470) stopped'}
        if action in ('start', 'restart'):
            if action == 'restart':
                subprocess.run(['fuser', '-k', '18470/tcp'], capture_output=True, timeout=5)
                time.sleep(0.5)
            py = moss_dir / '.venv/bin/python'
            srv = moss_dir / 'server.py'
            if not py.is_file() or not srv.is_file():
                return {'ok': False, 'service': service, 'action': action, 'detail': f'ไม่พบ MOSS runtime ที่ {moss_dir}'}
            log_f = (moss_dir / 'moss.log').open('a')
            subprocess.Popen([str(py), str(srv)], cwd=str(moss_dir), stdout=log_f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
            time.sleep(2.0)
            st = test_engine('image', load_engines()['image'])
            return {'ok': True, 'service': service, 'action': action, 'detail': st.get('detail', 'MOSS starting on :18470'), **st}
        st = test_engine('image', load_engines()['image'])
        return {'ok': st['ready'], 'service': service, 'action': 'status', **st}
    raise ValueError('Unknown local service')

def test_engine(group, cfg):
    t0 = time.time()
    provider = cfg.get('provider', 'unconfigured')
    runtime = cfg.get('runtime', '')
    agent = cfg.get('agent', '')
    endpoint = cfg.get('endpoint', '').strip()

    if group == 'render':
        rt = runtime or 'ffmpeg-remotion'
        ff_ok, ff_ver = _probe_cmd([FFMPEG_BIN, '-version'])
        rem_cli = ROOT / 'renderer/node_modules/.bin/remotion'
        rem_ok, rem_ver = (_probe_cmd([str(rem_cli), 'versions'], cwd=str(ROOT / 'renderer')) if rem_cli.is_file() else (False, 'remotion missing (run npm install in renderer/)'))
        ok = (ff_ok if 'ffmpeg' in rt else True) and (rem_ok if 'remotion' in rt else True)
        return {
            'ready': ok,
            'status': 'READY' if ok else 'RUNTIME_ERROR',
            'detail': f"FFmpeg: {'OK' if ff_ok else ff_ver} · Remotion: {rem_ver if rem_ok else 'NOT_INSTALLED'}",
            'ms': int((time.time() - t0) * 1000),
        }

    if group == 'audio' and provider == 'earshot-k06':
        ep_path = Path(endpoint) if Path(endpoint).is_absolute() else (ROOT / (endpoint or 'engines/earshot-k06/bin/earshot'))
        if not ep_path.is_file():
            return {'ready': False, 'status': 'MISSING_RUNTIME', 'detail': f'Missing Earshot wrapper at {ep_path}', 'ms': int((time.time() - t0) * 1000)}
        ok, out = _probe_cmd([str(ep_path), 'doctor', '--json'], timeout=30)
        return {
            'ready': ok,
            'status': 'READY' if ok else 'RUNTIME_ERROR',
            'detail': 'Earshot K06 v1.0.0 CPU (BGM Loop / SFX / Foley / Ambience)' if ok else f'Earshot probe failed: {out}',
            'ms': int((time.time() - t0) * 1000),
        }

    if group == 'audio' and provider == 'user-imported':
        ff_ok, ff_ver = _probe_cmd([FFMPEG_BIN, '-version'])
        return {
            'ready': ff_ok,
            'status': 'READY' if ff_ok else 'MISSING_FFMPEG',
            'detail': f"User Voice-over WAV/MP3/M4A + {ff_ver[:48]}" if ff_ok else ff_ver,
            'ms': int((time.time() - t0) * 1000),
        }

    if group == 'motion':
        rt = runtime or 'remotion-hyperframes'
        cli = ROOT / 'renderer/node_modules/.bin/remotion'
        hf = BASE.parent / 'Remotion-Team/.hyperframes'
        hf_skill = AGENT_SKILLS_DIR / 'hyperframes' / 'SKILL.md'
        rem_ok, rem_ver = (_probe_cmd([str(cli), 'versions'], cwd=str(ROOT / 'renderer')) if cli.is_file() else (False, 'remotion CLI missing'))
        hf_ok = hf.is_dir() or bool(shutil.which('hyperframes')) or hf_skill.is_file()
        rt_ok = (rem_ok if 'remotion' in rt else True) and (hf_ok if 'hyperframes' in rt else True)
        if not rt_ok:
            return {'ready': False, 'status': 'MISSING_RUNTIME', 'detail': f"Runtime {rt} check failed (remotion={rem_ok}, hyperframes={hf_ok})", 'ms': int((time.time() - t0) * 1000)}
        if agent == 'codex':
            cdx_ok, cdx_ver = _probe_cmd(['codex', '--version'])
            return {'ready': cdx_ok, 'status': 'READY' if cdx_ok else 'AGENT_MISSING', 'detail': f"Runtime {rt} OK · Agent codex: {cdx_ver}", 'ms': int((time.time() - t0) * 1000)}
        if agent == 'template-preset':
            return {'ready': True, 'status': 'READY', 'detail': f"Runtime {rt} OK · Built-in Motion Presets", 'ms': int((time.time() - t0) * 1000)}
        if provider == 'same-as-text':
            t_cfg = load_engines()['text']
            t_res = test_engine('text', t_cfg)
            return {
                'ready': t_res['ready'],
                'status': t_res['status'],
                'detail': f"Runtime {rt} OK · Coding LLM ({t_cfg.get('provider')}): {t_res.get('detail', '')[:120]}",
                'models': t_res.get('models', []),
                'ms': int((time.time() - t0) * 1000),
            }

    if provider == 'unconfigured' or not endpoint:
        return {'ready': False, 'status': 'NOT_CONFIGURED', 'detail': 'No provider/endpoint configured', 'ms': 0}

    if group == 'video' and provider == 'freevideo-local':
        cli_path = Path(endpoint.removeprefix('cli://'))
        mdl = cfg.get('model') or 'minimax-h3'
        mdl_dir = cli_path.parent / 'models/vdn' / ('stage-dmd-step-250' if 'stage' in mdl else 'h3-base')
        cli_ok, cli_out = (_probe_cmd([str(cli_path), '--help']) if cli_path.is_file() and os.access(cli_path, os.X_OK) else (False, 'CLI missing/not executable'))
        ok = cli_ok and mdl_dir.is_dir()
        return {
            'ready': ok,
            'status': 'READY' if ok else 'MISSING_RUNTIME',
            'detail': f'FreeVideo CLI OK + {mdl} ({mdl_dir.name})' if ok else f'FreeVideo check failed: {cli_out}',
            'ms': int((time.time() - t0) * 1000),
        }

    if group == 'video' and provider == 'tela-local':
        tela_dir = Path(endpoint.removeprefix('cli://'))
        ok = (tela_dir / 'comfyui').is_dir() or (tela_dir / 'AGENTS.md').is_file()
        return {
            'ready': ok,
            'status': 'READY' if ok else 'MISSING_RUNTIME',
            'detail': f'Tela Runtime ({tela_dir.name}) · Model {cfg.get("model") or "motif-video-2b"}' if ok else f'Missing Tela at {tela_dir}',
            'ms': int((time.time() - t0) * 1000),
        }

    hdrs = {}
    if cfg.get('apiKey'):
        hdrs['Authorization'] = f"Bearer {cfg['apiKey']}" if not cfg['apiKey'].lower().startswith('bearer ') else cfg['apiKey']
    try:
        if '/v1/' in endpoint or provider in ('openrouter', 'nvidia', 'opencode', 'typhoon', 'groq', 'api-local', 'custom'):
            try:
                models = fetch_provider_models(endpoint, cfg.get('apiKey', ''), group=group)
                return {'ready': True, 'status': 'READY', 'detail': f'{len(models)} compatible models', 'models': models, 'ms': int((time.time() - t0) * 1000)}
            except Exception:
                pass
        base = endpoint.split('/v1/')[0].split('/generate')[0].rstrip('/')
        health_url = base + '/health' if base.startswith('http') else endpoint
        st, body = http_json(health_url, headers=hdrs, timeout=4)
        return {'ready': st < 400, 'status': 'READY', 'detail': json.dumps(body)[:220], 'ms': int((time.time() - t0) * 1000)}
    except Exception as e:
        return {'ready': False, 'status': 'OFFLINE', 'detail': str(e)[:220], 'ms': int((time.time() - t0) * 1000)}

def get_system_status():
    gpus = []
    try:
        out = subprocess.check_output(
            ['nvidia-smi', '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'],
            text=True, timeout=3,
        )
        for line in out.strip().splitlines():
            parts = [p.strip() for p in line.split(',')]
            if len(parts) >= 6:
                gpus.append({
                    'index': int(parts[0]),
                    'name': parts[1].replace('NVIDIA GeForce ', '').replace('-PCIE-16GB', ''),
                    'memUsedMiB': int(parts[2]),
                    'memTotalMiB': int(parts[3]),
                    'util': int(parts[4]),
                    'temp': int(parts[5]),
                })
    except Exception:
        pass

    ram = {}
    try:
        info = {}
        for line in Path('/proc/meminfo').read_text().splitlines():
            k, v = line.split(':', 1)
            info[k.strip()] = int(v.strip().split()[0])
        tot = info.get('MemTotal', 0) / 1048576
        avail = info.get('MemAvailable', 0) / 1048576
        ram = {'usedGiB': round(tot - avail, 1), 'totalGiB': round(tot, 1)}
    except Exception:
        pass

    engines = load_engines()
    moss_ok = test_engine('image', engines['image']).get('ready', False)
    gw_ok = test_engine('text', engines['text']).get('ready', False)
    vid_ok = test_engine('video', engines['video']).get('ready', False)
    return {'gpus': gpus, 'ram': ram, 'mossReady': moss_ok, 'gatewayReady': gw_ok, 'videoReady': vid_ok}

def check_all_engines():
    engines = load_engines()
    statuses = {}
    for k, v in engines.items():
        statuses[k] = test_engine(k, v)
    return {'engines': mask_engines(engines), 'statuses': statuses, 'catalog': ENGINE_CATALOG}

def extract_json_object(text):
    text = text.strip()
    if text.startswith('```'):
        text = re.sub(r'^```(?:json)?\s*', '', text)
        text = re.sub(r'\s*```$', '', text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        idx = text.find('{')
        if idx < 0:
            raise ValueError('Model did not return valid JSON')
        obj, _ = json.JSONDecoder().raw_decode(text, idx)
        return obj

def call_text_engine(messages, temperature=0.3, max_tokens=8000):
    engines = load_engines()
    txt = engines['text']
    ep = txt.get('endpoint', '').strip()
    if not ep or txt.get('provider') == 'unconfigured':
        raise RuntimeError('Text Generation engine is not configured in Engine Settings')
    hdrs = {}
    if txt.get('apiKey'):
        hdrs['Authorization'] = f"Bearer {txt['apiKey']}" if not txt['apiKey'].lower().startswith('bearer ') else txt['apiKey']
    payload = {
        'model': txt.get('model') or 'The CoRE Ai \U0001f4a0',
        'messages': messages,
        'temperature': temperature,
        'max_tokens': max_tokens,
    }
    status, res = http_json(ep, payload=payload, headers=hdrs, timeout=180)
    if status >= 400:
        raise RuntimeError(f'Text Gateway HTTP {status}')
    return res['choices'][0]['message']['content'], res.get('model', payload['model'])

def ai_breakdown_job(j, b):
    script_text = clean(b.get('script') or j['brief'], 200000)
    style_id = b.get('styleId', j.get('ai_storyboard', {}).get('styleId', 'cinematic'))
    style_desc = clean(b.get('customStyleSuffix') or VISUAL_STYLES.get(style_id, VISUAL_STYLES['cinematic']), 400)
    i2v_target = b.get('i2vTarget', j.get('ai_storyboard', {}).get('i2vTarget', 'general'))
    target_desc = I2V_TARGETS.get(i2v_target, I2V_TARGETS['general'])
    moss_mode = b.get('mossPromptMode', j.get('ai_storyboard', {}).get('mossPromptMode', 'caption'))
    portrait = bool(j.get('portrait', False))
    w, h = (720, 1280) if portrait else (1280, 720)
    half_w, half_h = w // 2, h // 2
    aspect_label = '9:16' if portrait else '16:9'
    vdna_m = re.search(r'(?:Visual DNA|VISUAL DNA)\s*[:\-]?\s*(.+)', script_text)
    visual_dna = clean(vdna_m.group(1), 500) if vdna_m else ''

    layout_inst = (
        f'\n4. MOSS-IMAGE NATIVE LAYOUT JSON ("mossLayoutJson"): Generate a valid compact JSON string formatted for MOSS-Image 5B Native Layout Control. '
        f'Canvas size is {w}x{h}. bbox_format is "yxyx" ([y_min, x_min, y_max, x_max]) and bbox_coord_space is "abs_centralized" '
        f'where (0,0) is center, x in [-{half_w}, +{half_w}], y in [-{half_h}, +{half_h}]. '
        f'Structure: {{"summary":"...","caption":"...","bbox_format":"yxyx","bbox_coord_space":"abs_centralized","items":[{{"description":"...","bbox":[y1,x1,y2,x2]}}]}}.'
        if moss_mode == 'layout_json'
        else '\n4. Set "mossLayoutJson" to "" (empty string).'
    )

    extracted = _extract_script_shots(script_text)
    used_model = ''
    project_title = j['title']
    parsed_chars = []
    raw_shots = []

    if extracted:
        header_ctx = '\n'.join(script_text.splitlines()[: max(10, extracted[0]['line'])])[:3500]
        batch_size = 6
        for b_start in range(0, len(extracted), batch_size):
            batch = extracted[b_start : b_start + batch_size]
            batch_spec = '\n\n'.join(
                f"[{idx + b_start + 1}] {s['shotId']} | Title: {s['sceneTitle']} | Duration: {s['durationSec']}s\n{s['blockText']}"
                for idx, s in enumerate(batch)
            )
            char_rule = (
                '1. Extract main characters into "characters": [{"name":"...","visualDescription":"specific English visual description"}].\n'
                if b_start == 0 else '1. Set "characters": [] (already extracted).\n'
            )
            sys_p = (
                'You are a world-class film director, cinematographer, and AI prompt engineer specializing in MOSS-Image 5B paired with Image-to-Video (I2V) workflows.\n'
                f'Break down the provided batch of {len(batch)} sequential shots into Storyboard JSON.\n'
                'CRITICAL RULES:\n'
                + char_rule +
                f'2. Return "shots": array of EXACTLY {len(batch)} objects in the SAME order as the batch, preserving "shotId", "sceneTitle", and "durationSec" from the script. '
                'Each object must have keys: "shotId", "shotNumber" (int), "sceneTitle" (preserve script title), "cameraAngle", "cameraMovement", '
                '"dialogueOrAction" (preserve original script V.O./dialogue & action), "imagePrompt" (rich English static first-frame prompt incorporating style: '
                f'{style_desc}), "mossLayoutJson" (string), "negativePrompt" (English), "i2vMotionPrompt" (English motion prompt for {target_desc}), "durationSec" (int).\n'
                f'3. Return ONLY valid JSON object with keys: "projectTitle", "characters", "shots".{layout_inst}'
            )
            usr_p = (
                f'Project Header / Visual DNA:\n{header_ctx}\n\n'
                f'Aspect Ratio: {aspect_label}, Resolution: {w}x{h}\n\n'
                f'Shots Batch ({b_start + 1}..{b_start + len(batch)} of {len(extracted)}):\n{batch_spec}'
            )
            raw_content, used_model = call_text_engine(
                [{'role': 'system', 'content': sys_p}, {'role': 'user', 'content': usr_p}],
                temperature=0.25,
                max_tokens=6000,
            )
            parsed = extract_json_object(raw_content)
            if b_start == 0:
                project_title = str(parsed.get('projectTitle') or j['title']).strip()
                parsed_chars = parsed.get('characters') or []
            batch_out = parsed.get('shots') or []
            if len(batch_out) < len(batch):
                raise ValueError(f'AI breakdown incomplete on batch {b_start + 1}..{b_start + len(batch)}: expected {len(batch)} shots, got {len(batch_out)}')
            for i_b, src_shot in enumerate(batch):
                out_s = dict(batch_out[i_b])
                out_s['shotId'] = src_shot['shotId']
                out_s['durationSec'] = src_shot['durationSec']
                if not str(out_s.get('sceneTitle') or '').strip():
                    out_s['sceneTitle'] = src_shot['sceneTitle']
                raw_shots.append(out_s)
        if len(raw_shots) != len(extracted):
            raise ValueError(f'AI breakdown incomplete: expected {len(extracted)} shots, got {len(raw_shots)}')
    else:
        system_prompt = (
            'You are a world-class film director, cinematographer, and AI prompt engineer specializing in MOSS-Image 5B '
            '(OpenMOSS DiT + Qwen 4K-token text encoder) paired with Image-to-Video (I2V) workflows.\n'
            'Break down the ENTIRE script into a production-ready Storyboard JSON covering ALL scenes and beats in sequence (do NOT cap at 4 shots).\n'
            'CRITICAL RULES:\n'
            '1. Extract main characters into "characters": [{"name":"...","visualDescription":"specific English visual description"}].\n'
            '2. Return "shots": array of sequential shot objects matching the full script, each with keys: '
            '"shotId" (e.g. "SHOT 01"), "shotNumber" (int 1..N), "sceneTitle" (same language as script), "cameraAngle", "cameraMovement", '
            '"dialogueOrAction" (same language as script), "imagePrompt" (rich English natural-language paragraph for static first frame, '
            f'incorporating style: {style_desc}), "mossLayoutJson" (string), '
            '"negativePrompt" (English, e.g. "motion blur, blurry, deformed hands, distorted anatomy, watermark, low quality"), '
            f'"i2vMotionPrompt" (English motion prompt for {target_desc}), "durationSec" (int).\n'
            f'3. Return ONLY valid JSON object with keys: "projectTitle", "characters", "shots".{layout_inst}'
        )
        user_prompt = (
            f'Script to break down into MOSS-Image 5B + I2V storyboard '
            f'(Aspect Ratio: {aspect_label}, Resolution: {w}x{h}):\n\n{script_text}'
        )
        raw_content, used_model = call_text_engine(
            [{'role': 'system', 'content': system_prompt}, {'role': 'user', 'content': user_prompt}],
            temperature=0.3,
            max_tokens=8000,
        )
        parsed = extract_json_object(raw_content)
        project_title = str(parsed.get('projectTitle') or j['title']).strip()
        parsed_chars = parsed.get('characters') or []
        raw_shots = parsed.get('shots') or []
        if not raw_shots:
            raise ValueError('AI breakdown returned 0 shots')

    chars = []
    for idx, c in enumerate(parsed_chars):
        nm = str(c.get('name', f'Character {idx+1}')).strip()
        is_vo = any(k in nm.lower() for k in ('narrator', 'voice', 'v.o', 'ผู้บรรยาย'))
        chars.append({
            'id': f'char-{int(time.time())}-{idx}',
            'name': nm,
            'roleType': 'voice_only' if is_vo else 'visual',
            'visualDescription': str(c.get('visualDescription', '')).strip(),
            'imageUrl': None,
            'status': 'idle',
        })

    shots = []
    for idx, s in enumerate(raw_shots):
        mlj = s.get('mossLayoutJson', '')
        if isinstance(mlj, dict):
            mlj = json.dumps(mlj, ensure_ascii=False)
        shots.append({
            'id': f'shot-{int(time.time())}-{idx}',
            'shotId': str(s.get('shotId') or f'SHOT {idx + 1:02d}').strip(),
            'shotNumber': idx + 1,
            'sceneTitle': str(s.get('sceneTitle', f'Shot {idx+1}')).strip(),
            'cameraAngle': str(s.get('cameraAngle', 'Medium Shot')).strip(),
            'cameraMovement': str(s.get('cameraMovement', 'Static')).strip(),
            'dialogueOrAction': str(s.get('dialogueOrAction', '')).strip(),
            'imagePrompt': str(s.get('imagePrompt', '')).strip(),
            'mossLayoutJson': str(mlj or '').strip(),
            'negativePrompt': str(s.get('negativePrompt', 'motion blur, blurry, low quality')).strip(),
            'i2vMotionPrompt': str(s.get('i2vMotionPrompt', '')).strip(),
            'durationSec': max(1, int(s.get('durationSec', 4) or 4)),
            'referenceNote': '',
            'imageUrl': None,
            'status': 'idle',
            'errorMsg': None,
        })

    total_dur = sum(s['durationSec'] for s in shots)
    j['ai_storyboard'] = {
        'projectTitle': project_title,
        'visualDna': visual_dna,
        'styleId': style_id,
        'i2vTarget': i2v_target,
        'mossPromptMode': moss_mode,
        'gatewayModel': used_model,
        'generatedAt': time.time(),
        'expectedShotCount': len(extracted) if extracted else len(shots),
        'targetDurationSec': total_dur,
        'characters': chars,
        'shots': shots,
    }
    j['scenes'] = [
        clean(f"{s['shotId']} · {s['sceneTitle']} — {s['dialogueOrAction']}" if s['dialogueOrAction'] else f"{s['shotId']} · {s['sceneTitle']}", 130)
        for s in shots
    ]
    writeframes(j)
    save(j)
    return j

def get_nested(obj, path_str):
    cur = obj
    for k in path_str.split('.'):
        if isinstance(cur, list) and k.isdigit():
            idx = int(k)
            cur = cur[idx] if idx < len(cur) else None
        elif isinstance(cur, dict):
            cur = cur.get(k)
        else:
            return None
    return cur

def _load_pil_font(size, bold=False):
    from PIL import ImageFont
    candidates = (
        [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
            '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
            '/usr/share/fonts/truetype/noto/NotoLoopedThai-Bold.ttf',
        ]
        if bold else
        [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/usr/share/fonts/truetype/noto/NotoLoopedThai-Regular.ttf',
        ]
    )
    for fp in candidates:
        if Path(fp).is_file():
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()


_MOTION_REFS_CACHE = None

def load_motion_references():
    global _MOTION_REFS_CACHE
    if _MOTION_REFS_CACHE is not None:
        return _MOTION_REFS_CACHE
    ref_p = ROOT / 'data' / 'motion-references.json'
    if ref_p.is_file():
        try:
            _MOTION_REFS_CACHE = json.loads(ref_p.read_text(encoding='utf-8')).get('items') or []
            return _MOTION_REFS_CACHE
        except Exception:
            pass
    _MOTION_REFS_CACHE = []
    return _MOTION_REFS_CACHE


def _find_node_bin():
    nb = shutil.which('node')
    if nb:
        return Path(nb).parent
    nvm_bins = sorted(Path.home().glob('.nvm/versions/node/*/bin'), reverse=True)
    for b in nvm_bins:
        if (b / 'node').is_file():
            return b
    for p in ('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'):
        if (Path(p) / 'node').is_file():
            return Path(p)
    return None


def _generate_motion_tsx(params):
    mode = params.get('mode', 'full_scene')
    preset = params.get('preset', 'opening_intro')
    title = json.dumps(params.get('title', 'LASTCORE ECOSYSTEM'))
    subtitle = json.dumps(params.get('subtitle', ''))
    accent = json.dumps(params.get('accentColor', '#F5C451'))
    secondary = json.dumps(params.get('secondaryColor', '#22D3EE'))
    ref_id = json.dumps(params.get('refId', ''))
    return (
        "// KRAFTCAST Motion Asset Source (Editable Remotion Component)\n"
        "import React from 'react';\n"
        "import { MotionScene } from '../../../renderer/MotionScene';\n\n"
        f"export const MOTION_PARAMS = {json.dumps(params, ensure_ascii=False, indent=2)};\n\n"
        "export const GeneratedMotion: React.FC = () => (\n"
        f"  <MotionScene mode={json.dumps(mode)} preset={json.dumps(preset)} title={title} subtitle={subtitle} accentColor={accent} secondaryColor={secondary} refId={ref_id} />\n"
        ");\n"
    )


def render_motion_asset(job_id, b):
    with LOCK:
        j = load(job_id)
    d = JOBS / job_id
    mode = str(b.get('mode') or 'full_scene').strip().lower()
    if mode not in ('full_scene', 'overlay'):
        mode = 'full_scene'
    preset = clean(b.get('preset') or ('opening_intro' if mode == 'full_scene' else 'animated_typography'), 60)
    title = clean(b.get('title') or j.get('title') or 'LASTCORE ECOSYSTEM', 180)
    subtitle = clean(b.get('subtitle') or '', 240)
    dur_sec = max(1.0, min(30.0, float(b.get('durationSec') or (4.0 if mode == 'full_scene' else 4.0))))
    fps = 24
    frames = max(24, int(round(dur_sec * fps)))
    accent = clean(b.get('accentColor') or '#F5C451', 24)
    secondary = clean(b.get('secondaryColor') or '#22D3EE', 24)
    ref_id = clean(b.get('refId') or '', 40)
    ref_slug = clean(b.get('refSlug') or '', 120)
    ref_prompt = clean(b.get('refPrompt') or '', 1000)
    worker_brief = clean(b.get('workerBrief') or '', 1500)
    shot_idx = b.get('shotIndex')
    track = clean(b.get('track') or ('V1' if mode == 'full_scene' else 'V2'), 8)

    mid = clean(b.get('motionId') or '', 40)
    if not mid or not re.fullmatch(r'mot-[a-zA-Z0-9_-]+', mid):
        mid = f"mot-{uuid.uuid4().hex[:8]}"
    mdir = d / 'motions' / mid
    mdir.mkdir(parents=True, exist_ok=True)

    params = {
        'motionId': mid,
        'mode': mode,
        'preset': preset,
        'title': title,
        'subtitle': subtitle,
        'durationSec': dur_sec,
        'durationInFrames': frames,
        'fps': fps,
        'accentColor': accent,
        'secondaryColor': secondary,
        'refId': ref_id,
        'refSlug': ref_slug,
        'refPrompt': ref_prompt,
        'workerBrief': worker_brief,
        'track': track,
        'portrait': bool(j.get('portrait')),
    }
    (mdir / 'params.json').write_text(json.dumps(params, ensure_ascii=False, indent=2), encoding='utf-8')
    custom_tsx = str(b.get('sourceCode') or '').strip()
    if custom_tsx and ('export ' not in custom_tsx and 'AbsoluteFill' not in custom_tsx):
        custom_tsx = ''
    (mdir / 'source.tsx').write_text(custom_tsx or _generate_motion_tsx(params), encoding='utf-8')

    rdir = ROOT / 'renderer'
    cli = rdir / 'node_modules' / '.bin' / 'remotion'
    if not cli.is_file():
        raise RuntimeError('Remotion CLI is not installed in renderer/')

    env = dict(os.environ, CI='1', REMOTION_DISABLE_TELEMETRY='1')
    nb = _find_node_bin()
    if nb:
        env['PATH'] = f"{nb}:{env.get('PATH', '')}"

    comp_id = 'MotionFull' if mode == 'full_scene' else 'MotionOverlay'
    out_name = 'output.mp4' if mode == 'full_scene' else 'output.webm'
    out_file = mdir / out_name
    props_json = json.dumps({
        'mode': mode,
        'preset': preset,
        'title': title,
        'subtitle': subtitle,
        'accentColor': accent,
        'secondaryColor': secondary,
        'refId': ref_id,
        'durationInFrames': frames,
        'portrait': bool(j.get('portrait')),
    }, ensure_ascii=False)

    cmd = [str(cli), 'render', 'index.tsx', comp_id, str(out_file), f'--props={props_json}']
    if mode == 'overlay':
        cmd.extend(['--codec=vp9', '--pixel-format=yuva420p', '--image-format=png'])
    else:
        cmd.extend(['--codec=h264'])

    res = subprocess.run(cmd, cwd=str(rdir), env=env, capture_output=True, text=True, timeout=240)
    if res.returncode != 0 or not out_file.is_file():
        raise RuntimeError(f"Remotion render failed: {(res.stderr or res.stdout)[-400:]}")

    prev_jpg = mdir / 'preview.jpg'
    try:
        subprocess.run([FFMPEG_BIN, '-y', '-ss', f'{min(1.0, dur_sec * 0.4):.2f}', '-i', str(out_file), '-vframes', '1', '-vf', 'scale=480:-2', str(prev_jpg)], check=True, capture_output=True, timeout=15)
    except Exception:
        pass

    rel_file = f"motions/{mid}/{out_name}"
    media_url = f"/media/{job_id}/{rel_file}"
    thumb_url = f"/media/{job_id}/motions/{mid}/preview.jpg" if prev_jpg.is_file() else ''

    with LOCK:
        j = load(job_id)
        motions = j.setdefault('motions', [])
        rec = {
            **params,
            'file': rel_file,
            'mediaUrl': media_url,
            'thumbUrl': thumb_url,
            'sourceFile': f"motions/{mid}/source.tsx",
            'paramsFile': f"motions/{mid}/params.json",
            'updatedAt': time.time(),
        }
        ex_m = next((i for i, m in enumerate(motions) if m.get('motionId') == mid), None)
        if ex_m is not None:
            motions[ex_m] = rec
        else:
            motions.append(rec)

        imp = j.setdefault('imported_media', [])
        imp_item = {
            'id': mid,
            'title': f"[{mode.upper()} · {preset}] {title[:32]}",
            'kind': 'video',
            'file': rel_file,
            'mediaUrl': media_url,
            'thumbUrl': thumb_url,
            'durationSec': dur_sec,
            'isMotion': True,
            'motionId': mid,
            'motionMode': mode,
            'motionPreset': preset,
            'track': track,
            'createdAt': time.time(),
        }
        ex_i = next((i for i, im in enumerate(imp) if im.get('id') == mid or im.get('motionId') == mid), None)
        if ex_i is not None:
            imp[ex_i] = imp_item
        else:
            imp.append(imp_item)

        # Update any existing timeline clips referencing this motionId
        tl = j.get('timeline')
        if isinstance(tl, dict) and isinstance(tl.get('tracks'), dict):
            for trk in tl['tracks'].values():
                for c in (trk or []):
                    if c.get('motionId') == mid:
                        c['title'] = title
                        c['file'] = rel_file
                        c['mediaUrl'] = media_url
                        if thumb_url:
                            c['thumbUrl'] = thumb_url

        if shot_idx is not None and str(shot_idx).strip() != '':
            sidx = int(shot_idx)
            shots = (j.get('ai_storyboard') or {}).get('shots') or []
            if 0 <= sidx < len(shots):
                sh = shots[sidx]
                sh['motionId'] = mid
                if mode == 'full_scene':
                    sh['productionType'] = 'motion_graphics'
                    sh['videoUrl'] = media_url
                    sh['videoStatus'] = 'done'
                    sh['videoModel'] = f'remotion-{preset}'
                elif sh.get('productionType') != 'motion_graphics':
                    sh['productionType'] = 'hybrid'
        save(j)
    return {'motion': rec, 'job': j}


def build_storyboard_master_sheet(j):
    from PIL import Image, ImageDraw, ImageOps
    import math
    sb = j.get('ai_storyboard') or {}
    shots = sb.get('shots') or []
    if not shots:
        raise ValueError('No storyboard shots to build Master Sheet')

    d = JOBS / j['id']
    mvers = j.setdefault('storyboardMasterVersions', [])
    next_ver = max([int(v.get('version', 0)) for v in mvers] + [0]) + 1
    while (d / f'storyboard-master-v{next_ver}.png').is_file():
        next_ver += 1
    fname = f'storyboard-master-v{next_ver}.png'
    out_p = d / fname

    n = len(shots)
    cols = 1 if n <= 1 else 2 if n <= 4 else 3 if n <= 9 else 4 if n <= 16 else 5
    rows = math.ceil(n / cols)

    # Detect aspect ratio from first available ActiveImage
    aspect = (16 / 9) if not j.get('portrait') else (9 / 16)
    for s in shots:
        u = str(s.get('imageUrl') or '').split('?')[0]
        fp = (d / Path(u).name) if u else None
        if fp and fp.is_file():
            try:
                with Image.open(fp) as im0:
                    if im0.width > 0 and im0.height > 0:
                        aspect = im0.width / im0.height
                        break
            except Exception:
                pass

    cell_w = 960 if cols <= 4 else 768
    img_h = max(320, int(round(cell_w / max(0.3, aspect))))
    cap_h = 84
    cell_h = img_h + cap_h
    pad = 28
    header_h = 136
    canvas_w = cols * cell_w + (cols + 1) * pad
    canvas_h = header_h + rows * cell_h + (rows + 1) * pad

    canvas = Image.new('RGB', (canvas_w, canvas_h), (11, 13, 18))
    draw = ImageDraw.Draw(canvas)

    f_title = _load_pil_font(38, bold=True)
    f_sub = _load_pil_font(24, bold=False)
    f_shot = _load_pil_font(24, bold=True)
    f_scene = _load_pil_font(21, bold=False)

    ts_now = time.time()
    date_str = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(ts_now))
    total_dur = sum(int(s.get('durationSec') or 0) for s in shots)

    # Header bar
    draw.rectangle([0, 0, canvas_w, header_h], fill=(18, 21, 30))
    draw.line([0, header_h - 2, canvas_w, header_h - 2], fill=(212, 168, 72), width=3)
    draw.text((pad, 24), f"L4ST-KRAFTERZ · STORYBOARD MASTER SHEET (v{next_ver})", fill=(245, 196, 81), font=f_title)
    draw.text((pad, 78), f"Project: {j.get('title', 'Untitled')}   |   {n} Shots · {total_dur}s   |   Approved: {date_str}", fill=(226, 232, 240), font=f_sub)

    for idx, s in enumerate(shots):
        r = idx // cols
        c = idx % cols
        x0 = pad + c * (cell_w + pad)
        y0 = header_h + pad + r * (cell_h + pad)
        draw.rectangle([x0, y0, x0 + cell_w, y0 + cell_h], fill=(18, 22, 31), outline=(55, 65, 81), width=2)

        u = str(s.get('imageUrl') or '').split('?')[0]
        fp = (d / Path(u).name) if u else (d / f'shot-{idx + 1}.png')
        if fp.is_file():
            try:
                with Image.open(fp) as im:
                    im = im.convert('RGB')
                    fitted = ImageOps.contain(im, (cell_w, img_h), Image.Resampling.LANCZOS)
                    ox = x0 + (cell_w - fitted.width) // 2
                    oy = y0 + (img_h - fitted.height) // 2
                    canvas.paste(fitted, (ox, oy))
            except Exception:
                pass
        else:
            draw.text((x0 + 24, y0 + img_h // 2 - 12), 'NO ACTIVE IMAGE', fill=(248, 113, 113), font=f_shot)

        sid = s.get('shotId') or f'SHOT {idx + 1:02d}'
        dur = int(s.get('durationSec') or 0)
        stitle = str(s.get('sceneTitle') or '')[:58]
        draw.rectangle([x0 + 1, y0 + img_h, x0 + cell_w - 1, y0 + cell_h - 1], fill=(15, 18, 26))
        draw.text((x0 + 14, y0 + img_h + 10), f"#{idx + 1:02d} · {sid} · {dur}s", fill=(245, 196, 81), font=f_shot)
        draw.text((x0 + 14, y0 + img_h + 44), stitle, fill=(229, 231, 235), font=f_scene)

    canvas.save(out_p, 'PNG', optimize=True)
    _ensure_thumb(out_p)
    rec = {
        'version': next_ver,
        'imageUrl': f"/media/{j['id']}/{fname}",
        'fileName': fname,
        'approvedAt': ts_now,
        'approvedDate': date_str,
        'shotCount': n,
        'totalDurationSec': total_dur,
        'cols': cols,
        'rows': rows,
        'width': canvas_w,
        'height': canvas_h,
    }
    j['storyboardMaster'] = rec
    mvers.append(rec)
    return rec


def _ensure_thumb(src_path):
    if not src_path.is_file() or src_path.suffix.lower() not in ('.png', '.jpg', '.jpeg', '.webp'):
        return src_path
    th = src_path.with_name(f"{src_path.stem}-thumb.jpg")
    if th.is_file() and th.stat().st_mtime >= src_path.stat().st_mtime:
        return th
    try:
        from PIL import Image
        with Image.open(src_path) as im:
            im = im.convert('RGB')
            im.thumbnail((480, 480))
            im.save(th, 'JPEG', quality=82, optimize=True)
        return th
    except Exception:
        try:
            subprocess.run([FFMPEG_BIN, '-y', '-i', str(src_path), '-vf', 'scale=480:-2', '-q:v', '4', str(th)], check=True, capture_output=True, timeout=15)
            if th.is_file():
                return th
        except Exception:
            pass
    return src_path

def generate_image_for_job(j, b):
    engines = load_engines()
    img_cfg = engines['image']
    endpoint = clean(b.get('endpoint') or img_cfg.get('endpoint', ''), 500)
    if not endpoint or img_cfg.get('provider') == 'unconfigured':
        raise RuntimeError('Image Generation engine is not configured or MOSS runtime is offline')

    target_type = b.get('targetType', 'shot')  # 'shot' | 'character'
    idx = int(b.get('shotIndex' if target_type == 'shot' else 'charIndex', 0))
    sb = j.get('ai_storyboard')
    if not sb:
        raise ValueError('Run AI Script Breakdown first')

    w, h = (720, 1280) if j.get('portrait') else (1280, 720)
    seed_val = int(b.get('seed') or (int(time.time() * 1000) % 2147483647))
    if target_type == 'character':
        chars = sb.get('characters') or []
        if not (0 <= idx < len(chars)):
            raise ValueError('Invalid charIndex')
        item = chars[idx]
        if item.get('roleType') == 'voice_only':
            raise ValueError('ตัวละคร Voice Over ไม่มีภาพตัวตนในซีน ไม่ต้องสร้างภาพ Reference')
        final_prompt = f"Character reference sheet, studio portrait, clean neutral background, {item.get('visualDescription', '')}"
        neg_prompt = 'blurry, deformed hands, distorted anatomy, text, watermark'
        w, h = 768, 768
        c_vers = item.get('imageVersions') or []
        next_ver = max([int(v.get('version', 0)) for v in c_vers] + [0]) + 1
        fname = f'char-{idx + 1}.png' if next_ver == 1 and not (JOBS / j['id'] / f'char-{idx + 1}.png').is_file() else f'char-{idx + 1}-v{next_ver}.png'
    else:
        shots = sb.get('shots') or []
        if not (0 <= idx < len(shots)):
            raise ValueError('Invalid shotIndex')
        item = shots[idx]
        _hydrate_storyboard_context(j)
        moss_mode = sb.get('mossPromptMode', 'caption')
        base_prompt = (item.get('mossLayoutJson') or '').strip() if moss_mode == 'layout_json' and item.get('mossLayoutJson') else item.get('imagePrompt', '')
        # Compose Visual DNA + selected Character Descriptions (text-only conditioning)
        char_map = {c.get('id'): c for c in (sb.get('characters') or [])}
        sel_char_ids = [
            cid for cid in (item.get('characterIds') or [])
            if cid in char_map and char_map[cid].get('roleType') != 'voice_only'
        ]
        char_bits = [
            f"{char_map[cid].get('name')}: {char_map[cid].get('visualDescription')}"
            for cid in sel_char_ids
            if char_map[cid].get('visualDescription')
        ]
        vdna = (sb.get('visualDna') or '').strip()
        if moss_mode != 'layout_json':
            parts = [base_prompt]
            if char_bits:
                parts.append('Characters: ' + '; '.join(char_bits))
            if vdna and vdna.lower() not in base_prompt.lower():
                parts.append(f'Visual DNA: {vdna}')
            final_prompt = '. '.join([p for p in parts if p])
            # Final Payload verification before dispatch
            if char_bits and 'Characters:' not in final_prompt:
                raise RuntimeError('Final Payload missing character descriptions')
            if vdna and vdna.lower() not in final_prompt.lower():
                raise RuntimeError('Final Payload missing Visual DNA')
        else:
            final_prompt = base_prompt
        neg_prompt = item.get('negativePrompt', 'motion blur, blurry, low quality')
        vers = item.get('imageVersions') or []
        next_ver = max([int(v.get('version', 0)) for v in vers] + [0]) + 1
        fname = f'shot-{idx + 1}.png' if next_ver == 1 and not (JOBS / j['id'] / f'shot-{idx + 1}.png').is_file() else f'shot-{idx + 1}-v{next_ver}.png'

    if not final_prompt.strip():
        raise ValueError('Prompt is empty')

    body = {
        'model': img_cfg.get('model') or 'OpenMOSS-Team/MOSS-Image-SFT',
        'prompt': final_prompt,
        'negative_prompt': neg_prompt,
        'width': w,
        'height': h,
        'size': f'{w}x{h}',
        'seed': seed_val,
        'num_inference_steps': int(b.get('steps', 20)),
        'guidance_scale': float(b.get('guidance_scale', 3.0)),
    }
    gen_mode = str(b.get('mode') or ('edit' if b.get('referenceImageUrl') else 'generate')).strip().lower()
    ref_url = ''
    target_endpoint = endpoint
    if gen_mode == 'edit':
        ref_url = clean(b.get('referenceImageUrl') or item.get('imageUrl') or '', 500)
        if not ref_url:
            raise ValueError('Edit mode requires a referenceImageUrl')
        ref_path = JOBS / j['id'] / Path(ref_url).name
        if not ref_path.is_file():
            raise FileNotFoundError(f'Reference image not found: {ref_path.name}')
        body['reference_image_base64'] = base64.b64encode(ref_path.read_bytes()).decode('ascii')
        body['reference_max_edge'] = int(b.get('reference_max_edge', 512))
        if endpoint.rstrip('/').endswith('/generate'):
            target_endpoint = endpoint.rstrip('/')[:-len('/generate')] + '/edit'

    hdrs = {}
    if img_cfg.get('apiKey'):
        hdrs['Authorization'] = f"Bearer {img_cfg['apiKey']}" if not img_cfg['apiKey'].lower().startswith('bearer ') else img_cfg['apiKey']

    status, data = http_json(target_endpoint, payload=body, headers=hdrs, timeout=600)
    if status >= 400:
        raise RuntimeError(f'Image Engine HTTP {status}')

    val = get_nested(data, 'image_base64') or get_nested(data, 'data.0.b64_json') or get_nested(data, 'images.0')
    if not val or not isinstance(val, str):
        raise RuntimeError('Image Engine response missing image payload')

    if val.startswith('http://') or val.startswith('https://'):
        with urlopen(Request(val), timeout=60) as r:
            img_bytes = r.read()
    else:
        b64_str = val.split(',', 1)[1] if val.startswith('data:image/') and ',' in val else val
        img_bytes = base64.b64decode(b64_str)

    out_img_p = JOBS / j['id'] / fname
    out_img_p.write_bytes(img_bytes)
    _ensure_thumb(out_img_p)
    new_url = f"/media/{j['id']}/{fname}"
    item['imageUrl'] = new_url
    item['status'] = 'done'
    item['errorMsg'] = None
    vers = item.setdefault('imageVersions', [])
    if target_type == 'shot':
        vers.append({
            'version': next_ver,
            'imageUrl': new_url,
            'mode': gen_mode,
            'adapter': data.get('adapter') or ('chinoll/Moss-Image-Edit' if gen_mode == 'edit' else None),
            'referenceImageUrl': ref_url or None,
            'prompt': final_prompt,
            'basePrompt': base_prompt,
            'characterIds': sel_char_ids,
            'visualDna': vdna,
            'model': body['model'],
            'seed': seed_val,
            'params': {
                'width': w,
                'height': h,
                'steps': body['num_inference_steps'],
                'guidance_scale': body['guidance_scale'],
                'negative_prompt': neg_prompt,
                'reference_max_edge': body.get('reference_max_edge') if gen_mode == 'edit' else None,
            },
            'createdAt': time.time(),
        })
    else:
        vers.append({
            'version': next_ver,
            'imageUrl': new_url,
            'mode': gen_mode,
            'adapter': data.get('adapter') or ('chinoll/Moss-Image-Edit' if gen_mode == 'edit' else None),
            'referenceImageUrl': ref_url or None,
            'prompt': final_prompt,
            'basePrompt': item.get('visualDescription', ''),
            'model': body['model'],
            'seed': seed_val,
            'params': {
                'width': w,
                'height': h,
                'steps': body['num_inference_steps'],
                'guidance_scale': body['guidance_scale'],
                'negative_prompt': neg_prompt,
            },
            'createdAt': time.time(),
        })
    item['activeVersion'] = next_ver
    save(j)
    return j

def generate_audio_for_job(j, b):
    engines = load_engines()
    aud_cfg = engines.get('audio') or {}
    prov = aud_cfg.get('provider', 'earshot-k06')
    if prov not in ('earshot-k06', 'user-imported'):
        raise RuntimeError(f'Audio engine provider {prov} is not local Earshot K06')
    ep = aud_cfg.get('endpoint') or 'engines/earshot-k06/bin/earshot'
    earshot_bin = Path(ep) if Path(ep).is_absolute() else (ROOT / ep)
    if not earshot_bin.is_file():
        earshot_bin = EARSHOT_DIR / 'bin/earshot'
    if not earshot_bin.is_file():
        raise RuntimeError(f'Earshot K06 wrapper missing at {earshot_bin}')

    cat = str(b.get('category') or 'sfx').strip().lower()
    raw_prompt = clean(b.get('prompt') or 'a crisp whoosh for a motion transition', 400)
    dur_req = float(b.get('durationSec') or 0)

    # Ensure English prompt hints for Earshot K06 categories (BGM Loop, SFX, Foley, Ambience)
    prompt = raw_prompt
    if cat == 'bgm_loop' and 'loop' not in prompt.lower() and 'music' not in prompt.lower():
        prompt = f"a warm background music loop: {prompt}"
    elif cat == 'foley' and 'foley' not in prompt.lower():
        prompt = f"realistic foley sound: {prompt}"
    elif cat == 'ambience' and 'ambience' not in prompt.lower() and 'loop' not in prompt.lower():
        prompt = f"seamless ambient soundscape loop: {prompt}"

    job_id = j['id']
    d = JOBS / job_id
    d.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r'[^a-zA-Z0-9_-]', '_', raw_prompt.lower())[:24].strip('_') or cat
    fname = f"earshot-{int(time.time() * 1000)}-{slug}.wav"
    out_wav = d / fname
    out_json = d / f"{fname}.json"

    cmd = [str(earshot_bin), 'make', prompt, '-o', str(out_wav), '--json', '--out', str(out_json)]
    if dur_req > 0.2:
        cmd.extend(['--dur', str(round(min(60.0, dur_req), 2))])

    env = dict(os.environ)
    extra_bins = [str(ROOT / '.venv/bin'), str(Path.home() / '.local/bin')]
    env['PATH'] = ':'.join([p for p in extra_bins if Path(p).is_dir()] + [env.get('PATH', '')])
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env=env)
    if r.returncode != 0 or not out_wav.is_file():
        raise RuntimeError(f"Earshot K06 synthesis failed: {(r.stderr or r.stdout or '')[:240]}")

    dur = max(0.2, dur_req or 1.0)
    if out_json.is_file():
        try:
            meta = json.loads(out_json.read_text())
            dur = max(0.2, round(float(meta.get('duration_sec') or meta.get('duration') or dur), 3))
        except Exception:
            pass
    try:
        pr = json.loads(subprocess.check_output(
            [FFPROBE_BIN, '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(out_wav)],
            text=True, timeout=10,
        ))
        dur = max(0.2, round(float(pr.get('format', {}).get('duration', dur) or dur), 3))
    except Exception:
        pass

    media_url = f"/media/{job_id}/{fname}"
    item = {
        'id': f"aud-{uuid.uuid4().hex[:10]}",
        'title': f"[{cat.upper()}] {raw_prompt[:34]}",
        'file': fname,
        'mediaUrl': media_url,
        'thumbUrl': '',
        'kind': 'audio',
        'category': cat,
        'engine': 'earshot-k06 v1.0.0',
        'durationSec': dur,
        'importedAt': time.time(),
    }
    with LOCK:
        j_fresh = load(job_id)
        j_fresh.setdefault('imported_media', []).append(item)
        save(j_fresh)
        return item, j_fresh

def run_video_job(job_id, shot_idx, prompt_text, duration_sec):
    with LOCK:
        j = load(job_id)
    d = JOBS / job_id
    shot = j['ai_storyboard']['shots'][shot_idx]
    engines = load_engines()
    vid_cfg = engines['video']
    provider = vid_cfg.get('provider', 'unconfigured')
    endpoint = vid_cfg.get('endpoint', '').strip()
    active_img_url = str(shot.get('imageUrl') or '').split('?')[0]
    img_path = (d / Path(active_img_url).name) if active_img_url else (d / f'shot-{shot_idx + 1}.png')
    if not img_path.is_file():
        img_path = d / f'shot-{shot_idx + 1}.png'
    base_mp4 = d / f'shot-{shot_idx + 1}.mp4'
    if not base_mp4.is_file():
        out_mp4 = base_mp4
    else:
        v_num = 2
        while (d / f'shot-{shot_idx + 1}-v{v_num}.mp4').is_file():
            v_num += 1
        out_mp4 = d / f'shot-{shot_idx + 1}-v{v_num}.mp4'
    prompt_file = d / f'shot-{shot_idx + 1}-i2v.txt'
    log_file = d / f'shot-{shot_idx + 1}-video.log'

    try:
        if not img_path.is_file():
            raise RuntimeError(f'Missing keyframe image {img_path.name}; generate image first')
        prompt_file.write_text(prompt_text, encoding='utf-8')
        if provider == 'freevideo-local':
            cli_path = Path(endpoint.removeprefix('cli://'))
            prep_file = cli_path.parent / 'prepared-cache.json'
            if prep_file.is_file():
                cache_dir = Path(json.loads(prep_file.read_text())['cache'])
            else:
                cache_dir = cli_path.parent / 'models/vdn'
            media_json = d / f'shot-{shot_idx + 1}-media.json'
            media_json.write_text(json.dumps({'version': 1, 'first': str(img_path)}, ensure_ascii=False), encoding='utf-8')
            w, h = (480, 832) if j.get('portrait') else (832, 480)
            sec = max(2, min(30, int(round(float(duration_sec or shot.get('durationSec') or 5)))))
            cmd = [
                str(cli_path), 'generate',
                '--task', 'i2va',
                '--media', str(media_json),
                '--prompt-file', str(prompt_file),
                '--cache', str(cache_dir),
                '--seconds', str(sec),
                '--width', str(w),
                '--height', str(h),
                '--no-two-pass',
                '--out', str(out_mp4),
            ]
            with log_file.open('w') as log:
                subprocess.run(cmd, cwd=str(cli_path.parent), stdout=log, stderr=subprocess.STDOUT, check=True, timeout=900)
        elif endpoint.startswith('http://') or endpoint.startswith('https://'):
            img_b64 = base64.b64encode(img_path.read_bytes()).decode('ascii')
            hdrs = {}
            if vid_cfg.get('apiKey'):
                hdrs['Authorization'] = f"Bearer {vid_cfg['apiKey']}" if not vid_cfg['apiKey'].lower().startswith('bearer ') else vid_cfg['apiKey']
            st, res = http_json(endpoint, payload={
                'model': vid_cfg.get('model') or 'minimax-h3',
                'prompt': prompt_text,
                'image_base64': img_b64,
                'seconds': max(2, min(30, int(round(float(duration_sec or shot.get('durationSec') or 5))))),
            }, headers=hdrs, timeout=900)
            if st >= 400:
                raise RuntimeError(f'Video HTTP {st}')
            val = res.get('video_base64') or res.get('video_url')
            if not val:
                raise RuntimeError('Video endpoint returned no video payload')
            if val.startswith('http'):
                with urlopen(Request(val), timeout=120) as r:
                    out_mp4.write_bytes(r.read())
            else:
                out_mp4.write_bytes(base64.b64decode(val.split(',', 1)[-1]))
        else:
            raise RuntimeError('Video Generation engine is not configured in Engine Settings')

        if not out_mp4.is_file() or out_mp4.stat().st_size == 0:
            raise RuntimeError('Video file was not created')
        vmeta = {'requestedSeconds': int(round(float(duration_sec or shot.get('durationSec') or 5))), 'sourceImage': img_path.name}
        try:
            pr = subprocess.run(
                [FFPROBE_BIN, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,nb_frames,duration', '-of', 'json', str(out_mp4)],
                capture_output=True, text=True, timeout=15
            )
            if pr.returncode == 0:
                st0 = (json.loads(pr.stdout).get('streams') or [{}])[0]
                vmeta.update({
                    'width': int(st0.get('width') or 0),
                    'height': int(st0.get('height') or 0),
                    'fps': st0.get('r_frame_rate'),
                    'frames': int(st0.get('nb_frames') or 0),
                    'duration': round(float(st0.get('duration') or 0), 3),
                })
        except Exception:
            pass
        with LOCK:
            j = load(job_id)
            sh = j['ai_storyboard']['shots'][shot_idx]
            sh['videoUrl'] = f"/media/{job_id}/{out_mp4.name}"
            sh['videoStatus'] = 'done'
            sh['videoError'] = None
            sh['videoModel'] = vid_cfg.get('model') or 'minimax-h3'
            sh['videoMeta'] = vmeta
            vvers = sh.setdefault('videoVersions', [])
            next_vv = max([int(v.get('version', 0)) for v in vvers] + [0]) + 1
            vvers.append({
                'version': next_vv,
                'videoUrl': sh['videoUrl'],
                'prompt': prompt_text,
                'sourceImage': img_path.name,
                'model': sh['videoModel'],
                'meta': vmeta,
                'createdAt': time.time(),
            })
            sh['activeVideoVersion'] = next_vv
            save(j)
    except Exception as e:
        err_msg = f"{type(e).__name__}: {str(e)[:240]}"
        if log_file.is_file():
            tail = log_file.read_text(errors='ignore').strip().splitlines()[-3:]
            if tail:
                err_msg += ' | ' + ' '.join(tail)[-200:]
        with LOCK:
            j = load(job_id)
            sh = j['ai_storyboard']['shots'][shot_idx]
            sh['videoStatus'] = 'error'
            sh['videoError'] = err_msg[:400]
            save(j)

def generate_vfx_for_shot(j, b):
    sb = j.get('ai_storyboard') or {}
    shots = sb.get('shots') or []
    shot_idx = int(b.get('shotIndex', 0))
    if not (0 <= shot_idx < len(shots)):
        raise ValueError('Invalid shotIndex')
    shot = shots[shot_idx]

    if 'instruction' not in b and 'enabled' in b:
        vfx = shot.get('vfx') or {}
        vfx['enabled'] = bool(b['enabled'])
        shot['vfx'] = vfx
        save(j)
        return j

    instruction = clean(b.get('instruction', ''), 1000)
    if not instruction:
        raise ValueError('VFX instruction required')

    sys_prompt = (
        'You are a Motion Coding & Remotion VFX Engineer for L4ST-KRAFTERZ.\n'
        'Given a user VFX instruction for a video shot, output ONLY a valid JSON object with:\n'
        '{\n'
        '  "summary": "short description in Thai/English",\n'
        '  "preset": "neon_flicker",\n'
        '  "primaryColor": "#00f0ff",\n'
        '  "secondaryColor": "#ff2a85",\n'
        '  "intensity": 0.65,\n'
        '  "flickerHz": 6.5,\n'
        '  "scanlines": false,\n'
        '  "remotionCode": "export const NeonFlickerVFX: React.FC = () => { ... }"\n'
        '}\n'
        'Keep intensity in [0.2, 0.95] and flickerHz in [1.0, 14.0].'
    )
    user_prompt = (
        f"Shot {shot_idx + 1}: {shot.get('sceneTitle', '')}\n"
        f"Instruction: {instruction}"
    )
    raw, used_model = call_text_engine(
        [{'role': 'system', 'content': sys_prompt}, {'role': 'user', 'content': user_prompt}],
        temperature=0.3,
        max_tokens=1200,
    )
    parsed = extract_json_object(raw)
    shot['vfx'] = {
        'enabled': True,
        'instruction': instruction,
        'summary': str(parsed.get('summary') or instruction).strip(),
        'preset': str(parsed.get('preset') or 'neon_flicker').strip(),
        'primaryColor': str(parsed.get('primaryColor') or '#00f0ff').strip(),
        'secondaryColor': str(parsed.get('secondaryColor') or '#ff2a85').strip(),
        'intensity': max(0.15, min(0.95, float(parsed.get('intensity', 0.65) or 0.65))),
        'flickerHz': max(1.0, min(15.0, float(parsed.get('flickerHz', 6.5) or 6.5))),
        'scanlines': bool(parsed.get('scanlines', False)),
        'remotionCode': str(parsed.get('remotionCode') or '').strip(),
        'model': used_model,
        'updatedAt': time.time(),
    }
    save(j)
    return j

TICKS_PER_SEC = 254_016_000_000

def _resolve_timeline_clip_file(d, name):
    clean_name = re.sub(r'\s*\(\d+\)(?=\.[^.]+$)', '', Path(name or '').name)
    m = re.match(r'^shot-0*(\d+)\.mp4$', clean_name, re.I)
    if m:
        p = d / f"shot-{int(m.group(1))}.mp4"
        if p.is_file():
            return p
    p = d / clean_name
    return p if p.is_file() else None

def assemble_from_lightweight_timeline(job_id, tl):
    d = JOBS / job_id
    tracks = tl.get('tracks') or {}
    v1_raw = sorted(
        [c for c in (tracks.get('V1') or []) if c.get('enabled', True) and c.get('kind', 'video') == 'video'],
        key=lambda x: float(x.get('startSec', 0)),
    )
    if not v1_raw:
        raise ValueError('ไม่พบคลิปบน Video Track V1 ใน Timeline')
    a1_by_id = {c.get('id'): c for c in (tracks.get('A1') or [])}
    a1_by_link = {c.get('linkId'): c for c in (tracks.get('A1') or []) if c.get('linkId')}
    v1_muted_track = bool((tl.get('trackMeta') or {}).get('A1', {}).get('muted', False))

    first_file = _resolve_timeline_clip_file(d, v1_raw[0].get('file') or v1_raw[0].get('mediaUrl', ''))
    if not first_file:
        raise ValueError(f"ไม่พบไฟล์ต้นฉบับสำหรับ {v1_raw[0].get('title') or v1_raw[0].get('file')}")
    probe0 = json.loads(subprocess.check_output(
        [FFPROBE_BIN, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', str(first_file)],
        text=True, timeout=15,
    ))
    st0 = probe0['streams'][0]
    w, h = int(st0['width']), int(st0['height'])
    num, den = (st0.get('r_frame_rate', '24/1').split('/') + ['1'])[:2]
    fps_val = max(1.0, float(num) / max(1.0, float(den)))

    inputs, fparts, seg_refs = [], [], []
    seg_meta = []  # track clip id, duration, and filter labels for xfade/acrossfade
    cursor = 0.0
    in_idx = 0
    seg_idx = 0

    for c in v1_raw:
        src_path = _resolve_timeline_clip_file(d, c.get('file') or c.get('mediaUrl', ''))
        if not src_path:
            raise ValueError(f"ไม่พบไฟล์ต้นฉบับสำหรับ {c.get('title') or c.get('file')}")
        start_s = max(0.0, float(c.get('startSec', 0)))
        end_s = max(start_s + 0.04, float(c.get('endSec', start_s + 1)))
        if start_s - cursor >= 0.02:
            gap_sec = start_s - cursor
            fparts.append(f"color=c=black:s={w}x{h}:r={fps_val:.3f}:d={gap_sec:.4f},format=yuv420p[gv{seg_idx}]")
            fparts.append(f"anullsrc=r=48000:cl=stereo:d={gap_sec:.4f}[ga{seg_idx}]")
            seg_refs.append(f"[gv{seg_idx}][ga{seg_idx}]")
            seg_meta.append({'v': f"[gv{seg_idx}]", 'a': f"[ga{seg_idx}]", 'dur': gap_sec, 'clipId': None})
            seg_idx += 1

        src_in = max(0.0, float(c.get('sourceIn', 0)))
        clip_dur = max(0.04, end_s - start_s)
        speed = max(0.25, min(4.0, float(c.get('speed', 1.0) or 1.0)))
        src_dur = clip_dur * speed
        inputs.extend(['-i', str(src_path)])

        # Clip Transform (scaleX, scaleY, x%, y%) & Crop (top, right, bottom, left %)
        tf = c.get('transform') or {}
        sx = max(0.1, min(4.0, float(tf.get('scaleX', 1.0) or 1.0)))
        sy = max(0.1, min(4.0, float(tf.get('scaleY', 1.0) or 1.0)))
        px = float(tf.get('x', 0.0) or 0.0)
        py = float(tf.get('y', 0.0) or 0.0)
        cr = c.get('crop') or {}
        ct = max(0.0, min(90.0, float(cr.get('top', 0.0) or 0.0)))
        cr_r = max(0.0, min(90.0, float(cr.get('right', 0.0) or 0.0)))
        cb = max(0.0, min(90.0, float(cr.get('bottom', 0.0) or 0.0)))
        cl = max(0.0, min(90.0, float(cr.get('left', 0.0) or 0.0)))
        has_crop = (ct + cr_r + cb + cl) > 0.2

        # Clip Head/Tail Fades (Fade In / Fade Out / Fade Black / Fade White)
        fade_v = ""
        fade_a = ""
        in_tr = c.get('inTransition') or {}
        out_tr = c.get('outTransition') or {}
        if in_tr.get('type'):
            fd = max(0.05, min(clip_dur * 0.45, float(in_tr.get('duration', 0.5) or 0.5)))
            fcol = 'white' if 'white' in str(in_tr.get('type')) else 'black'
            fade_v += f",fade=t=in:st=0:d={fd:.3f}:color={fcol}"
            fade_a += f",afade=t=in:st=0:d={fd:.3f}"
        if out_tr.get('type'):
            fd = max(0.05, min(clip_dur * 0.45, float(out_tr.get('duration', 0.5) or 0.5)))
            fcol = 'white' if 'white' in str(out_tr.get('type')) else 'black'
            st_out = max(0.0, clip_dur - fd)
            fade_v += f",fade=t=out:st={st_out:.3f}:d={fd:.3f}:color={fcol}"
            fade_a += f",afade=t=out:st={st_out:.3f}:d={fd:.3f}"

        base_v = (
            f"[{in_idx}:v]trim=start={src_in:.4f}:duration={src_dur:.4f},setpts=(PTS-STARTPTS)/{speed:.4f},"
            f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps_val:.3f},format=yuv420p"
        )
        if abs(sx - 1.0) > 0.005 or abs(sy - 1.0) > 0.005 or abs(px) > 0.1 or abs(py) > 0.1 or has_crop:
            tw = max(2, int(round(w * sx / 2.0) * 2))
            th = max(2, int(round(h * sy / 2.0) * 2))
            ox = int(round((w - tw) / 2.0 + (px / 100.0) * w))
            oy = int(round((h - th) / 2.0 + (py / 100.0) * h))
            crop_f = ""
            if has_crop:
                cx = max(0, int(round(tw * cl / 100.0 / 2.0) * 2))
                cy = max(0, int(round(th * ct / 100.0 / 2.0) * 2))
                cw = max(2, int(round(tw * max(0.05, 1.0 - (cl + cr_r) / 100.0) / 2.0) * 2))
                ch = max(2, int(round(th * max(0.05, 1.0 - (ct + cb) / 100.0) / 2.0) * 2))
                cw = min(cw, max(2, tw - cx))
                ch = min(ch, max(2, th - cy))
                crop_f = f",crop={cw}:{ch}:{cx}:{cy}"
                ox += cx
                oy += cy
            fparts.append(f"{base_v},scale={tw}:{th}{crop_f}[tv{seg_idx}]")
            fparts.append(f"color=c=black:s={w}x{h}:r={fps_val:.3f}:d={clip_dur:.4f},format=yuv420p[bg{seg_idx}]")
            fparts.append(f"[bg{seg_idx}][tv{seg_idx}]overlay={ox}:{oy}:shortest=1{fade_v}[sv{seg_idx}]")
        else:
            fparts.append(f"{base_v}{fade_v}[sv{seg_idx}]")

        a_item = a1_by_link.get(c.get('id')) or a1_by_id.get(c.get('linkedAudioId'))
        vol = float((a_item or {}).get('volume', c.get('volume', 1.0)))
        muted = v1_muted_track or bool((a_item or {}).get('muted', c.get('muted', False)))
        vol_val = 0.0 if muted else max(0.0, min(2.0, vol))
        vol_filter = f",volume={vol_val:.3f}" if abs(vol_val - 1.0) > 0.01 else ""
        atempo = ""
        sp_rem = speed
        while sp_rem < 0.5:
            atempo += ",atempo=0.5"
            sp_rem /= 0.5
        while sp_rem > 2.0:
            atempo += ",atempo=2.0"
            sp_rem /= 2.0
        if abs(sp_rem - 1.0) > 0.01:
            atempo += f",atempo={sp_rem:.4f}"
        fparts.append(
            f"[{in_idx}:a]atrim=start={src_in:.4f}:duration={src_dur:.4f},asetpts=PTS-STARTPTS{atempo},"
            f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo{vol_filter}{fade_a}[sa{seg_idx}]"
        )
        seg_refs.append(f"[sv{seg_idx}][sa{seg_idx}]")
        seg_meta.append({'v': f"[sv{seg_idx}]", 'a': f"[sa{seg_idx}]", 'dur': clip_dur, 'clipId': c.get('id')})
        in_idx += 1
        seg_idx += 1
        cursor = max(cursor, end_s)

    # Junction Transitions (Cross Fade, Dissolve, Dip to Black, Dip to White)
    junc_map = {}
    for tr in (tl.get('transitions') or []):
        lid = tr.get('leftClipId')
        rid = tr.get('rightClipId')
        if lid and rid:
            junc_map[(lid, rid)] = tr

    xfade_kind_map = {
        'cross_fade': 'fade',
        'dissolve': 'dissolve',
        'dip_black': 'fadeblack',
        'dip_white': 'fadewhite',
    }

    if len(seg_meta) == 1:
        cur_v = seg_meta[0]['v']
        cur_a = seg_meta[0]['a']
    else:
        cur_v = seg_meta[0]['v']
        cur_a = seg_meta[0]['a']
        cur_dur = seg_meta[0]['dur']
        for i in range(1, len(seg_meta)):
            prev_seg = seg_meta[i - 1]
            next_seg = seg_meta[i]
            tr = junc_map.get((prev_seg.get('clipId'), next_seg.get('clipId')))
            if tr and tr.get('type') in xfade_kind_map:
                d_tr = max(0.08, min(float(tr.get('duration', 0.5) or 0.5), prev_seg['dur'] * 0.45, next_seg['dur'] * 0.45))
                xf_name = xfade_kind_map[tr['type']]
                offset = max(0.0, cur_dur - d_tr)
                out_v = f"[xv{i}]"
                out_a = f"[xa{i}]"
                fparts.append(f"{cur_v}{next_seg['v']}xfade=transition={xf_name}:duration={d_tr:.4f}:offset={offset:.4f}{out_v}")
                fparts.append(f"{cur_a}{next_seg['a']}acrossfade=d={d_tr:.4f}:c1=tri:c2=tri{out_a}")
                cur_v, cur_a = out_v, out_a
                cur_dur = cur_dur + next_seg['dur'] - d_tr
            else:
                out_v = f"[cv{i}]"
                out_a = f"[ca{i}]"
                fparts.append(f"{cur_v}{next_seg['v']}concat=n=2:v=1:a=0{out_v}")
                fparts.append(f"{cur_a}{next_seg['a']}concat=n=2:v=0:a=1{out_a}")
                cur_v, cur_a = out_v, out_a
                cur_dur = cur_dur + next_seg['dur']

    # Composite Upper Video Layers (V2, V3, V4) with Transform + Crop
    ov_idx = 0
    for tr_name in ['V2', 'V3', 'V4']:
        if (tl.get('trackMeta') or {}).get(tr_name, {}).get('hidden', False):
            continue
        ov_clips = sorted(
            [c for c in (tracks.get(tr_name) or []) if c.get('enabled', True) and c.get('kind', 'video') in ('video', 'image')],
            key=lambda x: float(x.get('startSec', 0)),
        )
        for oc in ov_clips:
            o_path = _resolve_timeline_clip_file(d, oc.get('file') or oc.get('mediaUrl', ''))
            if not o_path:
                continue
            o_start = max(0.0, float(oc.get('startSec', 0)))
            o_end = max(o_start + 0.04, float(oc.get('endSec', o_start + 1)))
            o_dur = o_end - o_start
            o_in = max(0.0, float(oc.get('sourceIn', 0)))
            o_spd = max(0.25, min(4.0, float(oc.get('speed', 1.0) or 1.0)))
            is_img = oc.get('kind') == 'image' or o_path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp')
            if is_img:
                inputs.extend(['-loop', '1', '-t', f"{o_dur:.4f}", '-i', str(o_path)])
            elif o_path.suffix.lower() == '.webm':
                inputs.extend(['-c:v', 'libvpx-vp9', '-i', str(o_path)])
            else:
                inputs.extend(['-i', str(o_path)])

            tf = oc.get('transform') or {}
            sx = max(0.1, min(4.0, float(tf.get('scaleX', 1.0) or 1.0)))
            sy = max(0.1, min(4.0, float(tf.get('scaleY', 1.0) or 1.0)))
            px = float(tf.get('x', 0.0) or 0.0)
            py = float(tf.get('y', 0.0) or 0.0)
            cr = oc.get('crop') or {}
            ct = max(0.0, min(90.0, float(cr.get('top', 0.0) or 0.0)))
            cr_r = max(0.0, min(90.0, float(cr.get('right', 0.0) or 0.0)))
            cb = max(0.0, min(90.0, float(cr.get('bottom', 0.0) or 0.0)))
            cl = max(0.0, min(90.0, float(cr.get('left', 0.0) or 0.0)))
            tw = max(2, int(round(w * sx / 2.0) * 2))
            th = max(2, int(round(h * sy / 2.0) * 2))
            ox = int(round((w - tw) / 2.0 + (px / 100.0) * w))
            oy = int(round((h - th) / 2.0 + (py / 100.0) * h))
            crop_f = ""
            if (ct + cr_r + cb + cl) > 0.2:
                cx = max(0, int(round(tw * cl / 100.0 / 2.0) * 2))
                cy = max(0, int(round(th * ct / 100.0 / 2.0) * 2))
                cw = max(2, int(round(tw * max(0.05, 1.0 - (cl + cr_r) / 100.0) / 2.0) * 2))
                ch = max(2, int(round(th * max(0.05, 1.0 - (ct + cb) / 100.0) / 2.0) * 2))
                cw = min(cw, max(2, tw - cx))
                ch = min(ch, max(2, th - cy))
                crop_f = f",crop={cw}:{ch}:{cx}:{cy}"
                ox += cx
                oy += cy
            trim_src = f"setpts=PTS-STARTPTS+{o_start:.4f}/TB" if is_img else f"trim=start={o_in:.4f}:duration={o_dur * o_spd:.4f},setpts=(PTS-STARTPTS)/{o_spd:.4f}+{o_start:.4f}/TB"
            fparts.append(
                f"[{in_idx}:v]{trim_src},"
                f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps_val:.3f},format=yuva420p,"
                f"scale={tw}:{th}{crop_f}[ov{ov_idx}]"
            )
            next_v = f"[ovm{ov_idx}]"
            fparts.append(f"{cur_v}[ov{ov_idx}]overlay={ox}:{oy}:eof_action=pass:enable='between(t,{o_start:.3f},{o_end:.3f})'{next_v}")
            cur_v = next_v
            in_idx += 1
            ov_idx += 1

    # Mix Extra / Unlinked Audio Clips (Voice-over WAV/MP3/M4A across A1..A4)
    consumed_a_ids = {c.get('linkedAudioId') for c in v1_raw if c.get('linkedAudioId')}
    extra_a_labels = []
    ea_idx = 0
    for tr_name in ['A1', 'A2', 'A3', 'A4']:
        if (tl.get('trackMeta') or {}).get(tr_name, {}).get('muted', False):
            continue
        for ac in (tracks.get(tr_name) or []):
            if not ac.get('enabled', True) or ac.get('muted', False) or ac.get('kind', 'audio') != 'audio':
                continue
            if ac.get('id') in consumed_a_ids or (ac.get('linkId') and any(c.get('id') == ac.get('linkId') for c in v1_raw)):
                continue
            a_path = _resolve_timeline_clip_file(d, ac.get('file') or ac.get('mediaUrl', ''))
            if not a_path:
                continue
            a_start = max(0.0, float(ac.get('startSec', 0)))
            a_end = max(a_start + 0.04, float(ac.get('endSec', a_start + 1)))
            a_dur = a_end - a_start
            a_in = max(0.0, float(ac.get('sourceIn', 0)))
            a_spd = max(0.25, min(4.0, float(ac.get('speed', 1.0) or 1.0)))
            a_vol = max(0.0, min(2.0, float(ac.get('volume', 1.0))))
            if a_vol <= 0.005:
                continue
            inputs.extend(['-i', str(a_path)])
            atempo_e = ""
            sp_r = a_spd
            while sp_r < 0.5:
                atempo_e += ",atempo=0.5"
                sp_r /= 0.5
            while sp_r > 2.0:
                atempo_e += ",atempo=2.0"
                sp_r /= 2.0
            if abs(sp_r - 1.0) > 0.01:
                atempo_e += f",atempo={sp_r:.4f}"
            delay_ms = int(round(a_start * 1000))
            delay_f = f",adelay={delay_ms}|{delay_ms}" if delay_ms > 0 else ""
            fparts.append(
                f"[{in_idx}:a]atrim=start={a_in:.4f}:duration={a_dur * a_spd:.4f},asetpts=PTS-STARTPTS{atempo_e},"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume={a_vol:.3f}{delay_f}[ea{ea_idx}]"
            )
            extra_a_labels.append(f"[ea{ea_idx}]")
            in_idx += 1
            ea_idx += 1

    if extra_a_labels:
        mix_in = cur_a + ''.join(extra_a_labels)
        fc = ';'.join(fparts) + f";{cur_v}null[v];{mix_in}amix=inputs={1 + len(extra_a_labels)}:duration=first:dropout_transition=0:normalize=0[a]"
    else:
        fc = ';'.join(fparts) + f";{cur_v}null[v];{cur_a}anull[a]"
    out_tmp = d / 'draft.tmp.mp4'
    out_mp4 = d / 'draft.mp4'
    with (d / 'render.log').open('w') as log:
        subprocess.run(
            [FFMPEG_BIN, '-y', *inputs, '-filter_complex', fc, '-map', '[v]', '-map', '[a]',
             '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', str(out_tmp)],
            stdout=log, stderr=subprocess.STDOUT, check=True, timeout=240,
        )
    os.replace(out_tmp, out_mp4)

    m = json.loads(subprocess.check_output(
        [FFPROBE_BIN, '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(out_mp4)],
        text=True, timeout=15,
    ))
    v = next(s for s in m['streams'] if s['codec_type'] == 'video')
    a = next((s for s in m['streams'] if s['codec_type'] == 'audio'), None)
    subprocess.run([FFMPEG_BIN, '-v', 'error', '-i', str(out_mp4), '-f', 'null', '-'], check=True, timeout=30)

    dur = round(float(m['format']['duration']), 2)
    num2, den2 = (v.get('r_frame_rate', '24/1').split('/') + ['1'])[:2]
    fps2 = round(float(num2) / max(1.0, float(den2)), 2)
    frames = int(round(dur * fps2))
    tl_sig = hashlib.sha256(json.dumps(tracks, sort_keys=True).encode()).hexdigest()[:16]
    with LOCK:
        j = load(job_id)
        next_ver = int(j.get('master_version') or 0) + 1
        j.update(
            timeline=tl,
            state='VERIFIED',
            stage='POST_PRODUCTION',
            assembled_from_shots=True,
            assembled_shots_count=len(v1_raw),
            master_version=next_ver,
            master_stale=False,
            master_exported_at=time.time(),
            timeline_signature=tl_sig,
            qa={
                'mode': 'lightweight-timeline-export',
                'duration': dur,
                'fps': fps2,
                'frames': frames,
                'width': int(v['width']),
                'height': int(v['height']),
                'sha256': hashlib.sha256(out_mp4.read_bytes()).hexdigest(),
                'decode': 'PASS',
                'audio': a['codec_name'] if a else 'silent',
            },
            finished=time.time(),
        )
        j.pop('error', None)
        save(j)
    return j

def assemble_from_timeline(job_id, timeline):
    if isinstance(timeline, dict) and 'tracks' in timeline:
        return assemble_from_lightweight_timeline(job_id, timeline)
    d = JOBS / job_id
    v1_items = sorted(
        [c for c in ((timeline.get('video') or [{}])[0].get('items') or []) if c.get('enabled', True)],
        key=lambda x: int(x.get('start', 0)),
    )
    if not v1_items:
        raise ValueError('ไม่พบคลิปบน Video Track (V1) ใน FilmCraft Timeline')
    a1_items = ((timeline.get('audio') or [{}])[0].get('items') or [])
    a1_by_link = {c.get('link'): c for c in a1_items if c.get('link') is not None}

    first_file = _resolve_timeline_clip_file(d, v1_items[0].get('name', ''))
    if not first_file:
        raise ValueError(f"ไม่พบไฟล์ต้นฉบับสำหรับ {v1_items[0].get('name')}")
    probe0 = json.loads(subprocess.check_output(
        [FFPROBE_BIN, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', str(first_file)],
        text=True, timeout=15,
    ))
    st0 = probe0['streams'][0]
    w, h = int(st0['width']), int(st0['height'])
    num, den = (st0.get('r_frame_rate', '24/1').split('/') + ['1'])[:2]
    fps_val = max(1.0, float(num) / max(1.0, float(den)))

    inputs = []
    fparts = []
    seg_refs = []
    cursor = 0
    in_idx = 0
    seg_idx = 0

    for c in v1_items:
        src_path = _resolve_timeline_clip_file(d, c.get('name', ''))
        if not src_path:
            raise ValueError(f"ไม่พบไฟล์ต้นฉบับสำหรับ {c.get('name')}")
        start_t = int(c.get('start', 0))
        end_t = int(c.get('end', start_t))
        if start_t > cursor:
            gap_sec = (start_t - cursor) / TICKS_PER_SEC
            if gap_sec >= 0.02:
                fparts.append(f"color=c=black:s={w}x{h}:r={fps_val:.3f}:d={gap_sec:.4f},format=yuv420p[gv{seg_idx}]")
                fparts.append(f"anullsrc=r=32000:cl=stereo:d={gap_sec:.4f}[ga{seg_idx}]")
                seg_refs.append(f"[gv{seg_idx}][ga{seg_idx}]")
                seg_idx += 1

        src_in = max(0.0, int(c.get('sourceIn', 0)) / TICKS_PER_SEC)
        clip_dur = max(0.04, (end_t - start_t) / TICKS_PER_SEC)
        speed = max(0.1, float(c.get('speed', 1.0) or 1.0))
        src_dur = clip_dur * speed

        inputs.extend(['-i', str(src_path)])
        v_chain = (
            f"[{in_idx}:v]trim=start={src_in:.4f}:duration={src_dur:.4f},setpts=(PTS-STARTPTS)/{speed:.4f},"
            f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps_val:.3f},format=yuv420p[sv{seg_idx}]"
        )
        fparts.append(v_chain)

        a_item = a1_by_link.get(c.get('link'))
        a_muted = (a_item is not None and a_item.get('enabled') is False)
        gain_db = float(a_item.get('gainDb', 0) or 0) if a_item else 0.0
        vol_filter = ",volume=0" if a_muted else (f",volume={gain_db:.2f}dB" if abs(gain_db) > 0.01 else "")
        a_chain = (
            f"[{in_idx}:a]atrim=start={src_in:.4f}:duration={src_dur:.4f},asetpts=PTS-STARTPTS,"
            f"aresample=32000,aformat=sample_fmts=fltp:channel_layouts=stereo{vol_filter}[sa{seg_idx}]"
        )
        fparts.append(a_chain)
        seg_refs.append(f"[sv{seg_idx}][sa{seg_idx}]")
        in_idx += 1
        seg_idx += 1
        cursor = max(cursor, end_t)

    fc = ';'.join(fparts) + ';' + ''.join(seg_refs) + f"concat=n={seg_idx}:v=1:a=1[v][a]"
    out_tmp = d / 'draft.tmp.mp4'
    out_mp4 = d / 'draft.mp4'
    with (d / 'render.log').open('w') as log:
        subprocess.run(
            [FFMPEG_BIN, '-y', *inputs, '-filter_complex', fc, '-map', '[v]', '-map', '[a]',
             '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', str(out_tmp)],
            stdout=log, stderr=subprocess.STDOUT, check=True, timeout=240,
        )
    os.replace(out_tmp, out_mp4)

    m = json.loads(subprocess.check_output(
        [FFPROBE_BIN, '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(out_mp4)],
        text=True, timeout=15,
    ))
    v = next(s for s in m['streams'] if s['codec_type'] == 'video')
    a = next((s for s in m['streams'] if s['codec_type'] == 'audio'), None)
    subprocess.run([FFMPEG_BIN, '-v', 'error', '-i', str(out_mp4), '-f', 'null', '-'], check=True, timeout=30)

    dur = round(float(m['format']['duration']), 2)
    num2, den2 = (v.get('r_frame_rate', '24/1').split('/') + ['1'])[:2]
    fps2 = round(float(num2) / max(1.0, float(den2)), 2)
    frames = int(round(dur * fps2))
    timeline_sig = hashlib.sha256(json.dumps({
        'v1': [(c.get('name'), c.get('start'), c.get('end'), c.get('sourceIn'), c.get('sourceOut'), c.get('enabled', True)) for c in v1_items],
        'a1': [(c.get('name'), c.get('start'), c.get('end'), c.get('enabled', True), c.get('gainDb', 0)) for c in a1_items],
    }, sort_keys=True).encode()).hexdigest()[:16]
    with LOCK:
        j = load(job_id)
        next_ver = int(j.get('master_version') or 0) + 1
        j.update(
            state='VERIFIED',
            stage='POST_PRODUCTION',
            assembled_from_shots=True,
            assembled_shots_count=len(v1_items),
            master_version=next_ver,
            master_stale=False,
            master_exported_at=time.time(),
            timeline_signature=timeline_sig,
            qa={
                'mode': 'filmcraft-timeline-export',
                'duration': dur,
                'fps': fps2,
                'frames': frames,
                'width': int(v['width']),
                'height': int(v['height']),
                'sha256': hashlib.sha256(out_mp4.read_bytes()).hexdigest(),
                'decode': 'PASS',
                'audio': a['codec_name'] if a else 'silent',
            },
            finished=time.time(),
        )
        j.pop('error', None)
        save(j)
    return j

def assemble_shots(job_id, timeline=None):
    if isinstance(timeline, dict) and ('tracks' in timeline or ((timeline.get('video') or [{}])[0].get('items'))):
        return assemble_from_timeline(job_id, timeline)
    with LOCK:
        j = load(job_id)
    d = JOBS / job_id
    shots = (j.get('ai_storyboard') or {}).get('shots') or []
    if not shots:
        raise ValueError('No storyboard shots to assemble')
    missing = []
    files = []
    for idx, s in enumerate(shots):
        if s.get('included') is False:
            continue
        p = d / f'shot-{idx + 1}.mp4'
        if s.get('videoStatus') != 'done' or not p.is_file() or p.stat().st_size == 0:
            missing.append(f'Shot {idx + 1:02d}')
        else:
            files.append(p)
    if missing:
        raise ValueError(f"ยังผลิตวิดีโอไม่ครบทุกช็อต: ขาด {', '.join(missing)}")

    concat_txt = d / 'concat.txt'
    concat_txt.write_text(''.join(f"file '{p}'\n" for p in files), encoding='utf-8')
    out_tmp = d / 'draft.tmp.mp4'
    out_mp4 = d / 'draft.mp4'
    with (d / 'render.log').open('w') as log:
        try:
            subprocess.run(
                [FFMPEG_BIN, '-y', '-f', 'concat', '-safe', '0', '-i', str(concat_txt),
                 '-c', 'copy', '-movflags', '+faststart', str(out_tmp)],
                stdout=log, stderr=subprocess.STDOUT, check=True, timeout=120,
            )
        except subprocess.CalledProcessError:
            inputs = []
            for p in files:
                inputs.extend(['-i', str(p)])
            n = len(files)
            fc = ''.join(f'[{k}:v][{k}:a]' for k in range(n)) + f'concat=n={n}:v=1:a=1[v][a]'
            subprocess.run(
                [FFMPEG_BIN, '-y', *inputs, '-filter_complex', fc, '-map', '[v]', '-map', '[a]',
                 '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', str(out_tmp)],
                stdout=log, stderr=subprocess.STDOUT, check=True, timeout=240,
            )
    os.replace(out_tmp, out_mp4)

    m = json.loads(subprocess.check_output(
        [FFPROBE_BIN, '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(out_mp4)],
        text=True, timeout=15,
    ))
    v = next(s for s in m['streams'] if s['codec_type'] == 'video')
    a = next((s for s in m['streams'] if s['codec_type'] == 'audio'), None)
    subprocess.run([FFMPEG_BIN, '-v', 'error', '-i', str(out_mp4), '-f', 'null', '-'], check=True, timeout=30)

    dur = round(float(m['format']['duration']), 2)
    num, den = (v.get('r_frame_rate', '24/1').split('/') + ['1'])[:2]
    fps = round(float(num) / max(1.0, float(den)), 2)
    frames = int(round(dur * fps))
    with LOCK:
        j = load(job_id)
        j.update(
            state='VERIFIED',
            stage='POST_PRODUCTION',
            assembled_from_shots=True,
            assembled_shots_count=len(files),
            qa={
                'mode': 'shot-assembly',
                'duration': dur,
                'fps': fps,
                'frames': frames,
                'width': int(v['width']),
                'height': int(v['height']),
                'sha256': hashlib.sha256(out_mp4.read_bytes()).hexdigest(),
                'decode': 'PASS',
                'audio': a['codec_name'] if a else 'silent',
            },
            finished=time.time(),
        )
        j.pop('error', None)
        save(j)
    return j

def render(i):
    with LOCK:
        j = load(i)
    d = JOBS / i
    try:
        env = dict(os.environ, CI='1', REMOTION_DISABLE_TELEMETRY='1')
        cli = ROOT / 'renderer/node_modules/.bin/remotion'
        with (d / 'render.log').open('w') as log:
            subprocess.run(
                [str(cli), 'render', 'index.tsx', 'Pilot', str(d / 'draft.mp4'), '--props=' + str(d / 'props.json'),
                 '--concurrency=2', '--browser-executable=/usr/bin/google-chrome', '--gl=swangle', '--log=error'],
                cwd=ROOT / 'renderer', env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=240,
            )
        m = json.loads(subprocess.check_output(
            [FFPROBE_BIN, '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(d / 'draft.mp4')],
            text=True, timeout=15,
        ))
        v = next(s for s in m['streams'] if s['codec_type'] == 'video')
        assert v['codec_name'] == 'h264' and int(v['nb_frames']) == 192 and abs(float(m['format']['duration']) - 8) < .1
        assert (v['width'], v['height']) == ((540, 960) if j['portrait'] else (960, 540))
        subprocess.run([FFMPEG_BIN, '-v', 'error', '-i', str(d / 'draft.mp4'), '-f', 'null', '-'], check=True, timeout=30)
        j.update(
            state='VERIFIED',
            stage='POST_PRODUCTION',
            qa={'duration': 8, 'fps': 24, 'frames': 192, 'width': v['width'], 'height': v['height'],
                'sha256': hashlib.sha256((d / 'draft.mp4').read_bytes()).hexdigest(), 'decode': 'PASS', 'audio': 'silent'},
            finished=time.time(),
        )
    except Exception as e:
        j.update(state='FAILED', stage='PRODUCTION', error=type(e).__name__ + ': ' + str(e)[:220])
    with LOCK:
        save(j)

class H(BaseHTTPRequestHandler):
    server_version = 'KRAFTERZ-P0-PREVIEW'
    def log_message(self, *args):
        pass
    def auth(self):
        if STANDALONE:
            return self.client_address[0] in ('127.0.0.1', '::1') or self.headers.get('Tailscale-User-Login') == OWNER
        return self.headers.get('Tailscale-User-Login') == OWNER
    def headers_common(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'SAMEORIGIN')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cache-Control', 'no-store')
    def respond(self, status, data):
        raw = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.headers_common()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def file(self, p, download_name=None):
        if not p.is_file():
            return self.respond(404, {'error': 'Not found'})
        size = p.stat().st_size
        start, end, status = 0, size - 1, 200
        r = self.headers.get('Range')
        if r:
            m = re.fullmatch(r'bytes=(\d*)-(\d*)', r)
            if not m or not (m[1] or m[2]):
                return self.respond(416, {'error': 'Invalid range'})
            if m[1]:
                start = int(m[1])
                end = min(int(m[2]) if m[2] else end, end)
            else:
                start = max(0, size - int(m[2]))
            if start > end:
                return self.respond(416, {'error': 'Invalid range'})
            status = 206
        self.send_response(status)
        self.headers_common()
        self.send_header('Content-Type', mimetypes.guess_type(p.name)[0] or 'application/octet-stream')
        self.send_header('Accept-Ranges', 'bytes')
        if download_name:
            self.send_header('Content-Disposition', f'attachment; filename="{download_name}"')
        self.send_header('Content-Length', str(end - start + 1))
        if status == 206:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        try:
            with p.open('rb') as f:
                f.seek(start)
                left = end - start + 1
                while left:
                    chunk = f.read(min(left, 65536))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/health':
            return self.respond(200, {'status': 'ok', 'preview': True, 'port': PREVIEW_PORT})
        if not self.auth():
            return self.respond(403, {'error': 'Owner tailnet identity required'})
        try:
            if path == '/':
                return self.file(ROOT / 'public/index.html')
            if path in ('/app.js', '/app.css'):
                return self.file(ROOT / 'public' / path[1:])
            if path == '/audio-worklet.js' and ZEL4RT_CUT_DIR:
                return self.file(ZEL4RT_CUT_DIR / 'audio-worklet.js')
            if ZEL4RT_CUT_DIR and (path == '/zel4rt-cut' or path.startswith('/zel4rt-cut/')):
                rel = path[len('/zel4rt-cut'):].lstrip('/') or 'index.html'
                target = (ZEL4RT_CUT_DIR / rel).resolve()
                if not str(target).startswith(str(ZEL4RT_CUT_DIR.resolve())) or not target.is_file():
                    return self.respond(404, {'error': 'Not found'})
                return self.file(target)
            if path == '/api/engines':
                return self.respond(200, check_all_engines())
            if path == '/api/skills/index':
                entries = _parse_skills_index()
                l3 = sorted(p.name for p in AGENT_SKILLS_DIR.iterdir() if p.is_dir()) if AGENT_SKILLS_DIR.is_dir() else []
                return self.respond(200, {
                    'indexExists': (SKILLS_DIR / 'INDEX.md').is_file(),
                    'layer2Count': len(entries),
                    'layer3Count': len(l3),
                    'skills': entries[:40],
                    'agentSkills': l3[:40],
                    'localEngines': check_all_engines().get('statuses', {}),
                })
            if path == '/api/system/status':
                return self.respond(200, get_system_status())
            if path == '/api/jobs':
                return self.respond(200, alljobs())
            if path == '/api/catalog':
                cat_p = BASE / 'PRODUCTION-SYSTEMS.md'
                if not cat_p.is_file():
                    return self.respond(200, [])
                rows = []
                for line in cat_p.read_text().splitlines():
                    if re.match(r'^\| K\d+ \|', line):
                        a = [x.strip() for x in line.strip('|').split('|')]
                        rows.append(dict(zip(('id', 'name', 'use', 'state', 'route'), a)))
                return self.respond(200, rows)
            if path == '/reference/cinetic.mp4':
                return self.file(BASE / 'outputs/cinetic-pilot-20261201/L4ST-KRAFTERZ-CINETIC-PILOT.mp4')
            if path == '/api/motion-references':
                qs = {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}
                q = str(qs.get('q') or '').strip().lower()
                cat = str(qs.get('category') or '').strip().lower()
                limit = max(1, min(100, int(qs.get('limit') or 30)))
                items = load_motion_references()
                out = []
                for it in items:
                    if cat and cat != 'all' and str(it.get('category') or '').lower() != cat:
                        continue
                    if q:
                        blob = f"{it.get('id','')} {it.get('slug','')} {it.get('title','')} {it.get('category','')} {' '.join(it.get('tech_tags') or [])} {it.get('prompt','')}".lower()
                        if q not in blob:
                            continue
                    brief = (
                        f"Reference {it.get('id')} ({it.get('slug')}) [{it.get('category')}]\n"
                        f"Use movement language & choreography as reference only (create original assets/brand):\n"
                        f"{it.get('prompt', '')}"
                    )
                    out.append({**it, 'workerBrief': brief})
                    if len(out) >= limit:
                        break
                return self.respond(200, {'total': len(items), 'items': out})

            m_files = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/files', path)
            if m_files:
                jid = m_files[1]
                load(jid)
                jdir = (JOBS / jid).resolve()
                entries = []
                if jdir.is_dir():
                    for fp in sorted(jdir.iterdir(), key=lambda x: x.name):
                        if fp.is_file():
                            st = fp.stat()
                            entries.append({
                                'name': fp.name,
                                'path': str(fp),
                                'size': st.st_size,
                                'mtime': st.st_mtime,
                            })
                return self.respond(200, {
                    'jobId': jid,
                    'projectFolder': str(jdir),
                    'platform': sys.platform,
                    'files': entries,
                })

            m = re.fullmatch(r'/api/jobs/([0-9a-f]{16})', path)
            if m:
                return self.respond(200, load(m[1]))
            m = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/peaks/([a-zA-Z0-9_.-]+\.(?:mp4|mov|webm|m4v|wav|mp3|m4a|aac|ogg))', path)
            if m:
                d = JOBS / m[1]
                src = (d / m[2]).resolve()
                if src.parent != d.resolve() or not src.is_file():
                    return self.respond(404, {'error': 'Not found'})
                cache_p = d / f"{m[2]}.peaks.json"
                if cache_p.is_file():
                    return self.respond(200, json.loads(cache_p.read_text()))
                try:
                    raw = subprocess.check_output(
                        [FFMPEG_BIN, '-v', 'error', '-i', str(src), '-ac', '1', '-ar', '2000', '-f', 's16le', '-'],
                        timeout=20,
                    )
                    import struct
                    samples = struct.unpack(f'<{len(raw) // 2}h', raw[:len(raw) - (len(raw) % 2)])
                    bins = 80
                    step = max(1, len(samples) // bins)
                    peaks = []
                    for idx in range(bins):
                        chunk = samples[idx * step:(idx + 1) * step]
                        pk = max((abs(v) for v in chunk), default=0) / 32768.0
                        peaks.append(round(max(0.05, min(1.0, pk * 1.35)), 3))
                except Exception:
                    peaks = [0.25] * 80
                out = {'peaks': peaks}
                cache_p.write_text(json.dumps(out))
                return self.respond(200, out)
            m_zip = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/download-images\.zip', path)
            if m_zip:
                j = load(m_zip[1])
                shots = (j.get('ai_storyboard') or {}).get('shots') or []
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
                    for idx, s in enumerate(shots):
                        u = str(s.get('imageUrl') or '').split('?')[0]
                        if not u:
                            continue
                        fp = JOBS / m_zip[1] / Path(u).name
                        if fp.is_file():
                            sid = re.sub(r'[^a-zA-Z0-9_-]', '_', str(s.get('shotId') or f'SHOT_{idx+1:02d}'))
                            zf.write(fp, f"{idx + 1:02d}-{sid}{fp.suffix}")
                data = buf.getvalue()
                safe_title = re.sub(r'[^a-zA-Z0-9_-]', '_', str(j.get('title') or 'kraftcast'))[:40]
                self.send_response(200)
                self.headers_common()
                self.send_header('Content-Type', 'application/zip')
                self.send_header('Content-Disposition', f'attachment; filename="{safe_title}-images.zip"')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            m = re.fullmatch(r'/media/([0-9a-f]{16})/((?:shot|char)-\d+(?:-v\d+)?\.(?:svg|png|jpg|jpeg|webp)|storyboard-master-v\d+(?:-thumb)?\.(?:png|jpg)|shot-\d+(?:-v\d+)?(?:-proxy)?\.mp4|draft\.mp4|motions/mot-[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+|(?:imp|earshot)-[a-zA-Z0-9_.-]+\.(?:png|jpg|jpeg|webp|mp4|mov|webm|m4v|wav|mp3|m4a|aac|ogg))', path)
            if m:
                j = load(m[1])
                if m[2] == 'draft.mp4' and j['state'] not in ('VERIFIED', 'APPROVED'):
                    return self.respond(404, {'error': 'Not ready'})
                target = JOBS / m[1] / m[2]
                if not target.is_file() and m[2].endswith('-proxy.mp4'):
                    orig = JOBS / m[1] / m[2].replace('-proxy.mp4', '.mp4')
                    if orig.is_file():
                        target = orig
                qs = urlsplit(self.path).query
                if 'thumb=1' in qs and target.is_file():
                    target = _ensure_thumb(target)
                dl_name = target.name if 'download=1' in qs else None
                return self.file(target, download_name=dl_name)
            return self.respond(404, {'error': 'Not found'})
        except (FileNotFoundError, ValueError):
            return self.respond(404, {'error': 'Not found'})

    def do_POST(self):
        if not self.auth():
            return self.respond(403, {'error': 'Owner auth required'})
        origin = self.headers.get('Origin')
        allowed_origins = {HOST, f'http://127.0.0.1:{PREVIEW_PORT}', f'http://localhost:{PREVIEW_PORT}'}
        if STANDALONE:
            if origin and origin not in allowed_origins:
                return self.respond(403, {'error': 'Same origin required'})
        elif origin != HOST:
            return self.respond(403, {'error': 'Owner and same origin required'})
        try:
            path = urlsplit(self.path).path
            n = int(self.headers.get('Content-Length', '0'))

            # Binary upload for Media Bin (+ Import Media: image, video, WAV/MP3/M4A)
            m_mot = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/motion/render', path)
            if m_mot:
                if not 0 < n <= 524288:
                    raise ValueError('Invalid request size')
                mb = json.loads(self.rfile.read(n))
                return self.respond(200, render_motion_asset(m_mot[1], mb))

            m_imp = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/media/import', path)
            if m_imp:
                if not 0 < n <= 104_857_600:
                    raise ValueError('ขนาดไฟล์ต้องไม่เกิน 100 MB')
                raw_bytes = self.rfile.read(n)
                orig_name = unquote(self.headers.get('X-Filename', 'media.bin')).strip() or 'media.bin'
                ext = Path(orig_name).suffix.lower()
                img_exts = {'.png', '.jpg', '.jpeg', '.webp'}
                vid_exts = {'.mp4', '.mov', '.webm', '.m4v'}
                aud_exts = {'.wav', '.mp3', '.m4a', '.aac', '.ogg'}
                if ext not in (img_exts | vid_exts | aud_exts):
                    raise ValueError(f'ไม่รองรับนามสกุลไฟล์ {ext}')
                kind = 'image' if ext in img_exts else ('audio' if ext in aud_exts else 'video')
                stem = re.sub(r'[^a-zA-Z0-9_-]', '_', Path(orig_name).stem)[:32].strip('_') or 'media'
                safe_fname = f"imp-{int(time.time() * 1000)}-{stem}{ext}"
                job_id = m_imp[1]
                d = JOBS / job_id
                if not d.is_dir():
                    raise FileNotFoundError('Job not found')
                dest = d / safe_fname
                dest.write_bytes(raw_bytes)

                dur = 4.0
                if kind in ('audio', 'video'):
                    probed = None
                    try:
                        pr = json.loads(subprocess.check_output(
                            [FFPROBE_BIN, '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(dest)],
                            text=True, timeout=15,
                        ))
                        probed = float(pr.get('format', {}).get('duration') or 0)
                    except Exception:
                        probed = None
                    if (not probed or probed <= 0) and ext == '.wav':
                        try:
                            import wave
                            with wave.open(str(dest), 'rb') as wf:
                                probed = wf.getnframes() / float(wf.getframerate())
                        except Exception:
                            probed = None
                    if not probed or probed <= 0:
                        try:
                            res_ff = subprocess.run([FFMPEG_BIN, '-i', str(dest)], capture_output=True, text=True, timeout=15)
                            m_d = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', res_ff.stderr or '')
                            if m_d:
                                probed = int(m_d[1]) * 3600 + int(m_d[2]) * 60 + float(m_d[3])
                        except Exception:
                            probed = None
                    if probed and probed > 0:
                        dur = max(0.5, round(probed, 2))

                media_url = f"/media/{job_id}/{safe_fname}"
                item = {
                    'id': f"imp-{uuid.uuid4().hex[:10]}",
                    'title': Path(orig_name).name[:48],
                    'file': safe_fname,
                    'mediaUrl': media_url,
                    'thumbUrl': media_url if kind == 'image' else '',
                    'kind': kind,
                    'durationSec': dur,
                    'importedAt': time.time(),
                }
                with LOCK:
                    j = load(job_id)
                    j.setdefault('imported_media', []).append(item)
                    save(j)
                    return self.respond(200, {'item': item, 'job': j})

            max_body = 35 * 1024 * 1024 if path.endswith('/upload-image') else 524288
            if not 0 < n <= max_body:
                raise ValueError('Invalid request size')
            b = json.loads(self.rfile.read(n))

            if path == '/zel4rt-cut' or path.startswith('/zel4rt-cut/'):
                rel = path[len('/zel4rt-cut'):].lstrip('/') or 'index.html'
                target = (ZEL4RT_CUT_DIR / rel).resolve()
                if not str(target).startswith(str(ZEL4RT_CUT_DIR.resolve())) or not target.is_file():
                    return self.respond(404, {'error': 'Not found'})
                return self.file(target)
            if path == '/api/engines':
                with LOCK:
                    cur = load_engines()
                    for g in ('text', 'image', 'video', 'motion', 'audio', 'render'):
                        if isinstance(b.get(g), dict):
                            for f in ('provider', 'runtime', 'agent', 'endpoint', 'model'):
                                if f in b[g] and isinstance(b[g][f], str):
                                    cur[g][f] = b[g][f].strip()
                            if 'apiKey' in b[g] and isinstance(b[g]['apiKey'], str) and b[g]['apiKey'] != '********':
                                cur[g]['apiKey'] = b[g]['apiKey'].strip()
                    save_engines(cur)
                return self.respond(200, check_all_engines())

            if path == '/api/engines/service':
                service = str(b.get('service') or '').strip()
                action = str(b.get('action') or 'status').strip()
                return self.respond(200, control_local_service(service, action))

            if path == '/api/engines/models':
                group = b.get('group', '')
                cur = load_engines()
                saved_key = cur.get(group, {}).get('apiKey', '') if group in cur else ''
                endpoint = (b.get('endpoint') or '').strip()
                raw_key = b.get('apiKey')
                api_key = saved_key if raw_key == '********' else (raw_key or '').strip()
                try:
                    models = fetch_provider_models(endpoint, api_key, group=group)
                    return self.respond(200, {'ok': True, 'models': models})
                except Exception as e:
                    return self.respond(200, {'ok': False, 'models': [], 'error': str(e)[:220]})

            if path == '/api/engines/test':
                group = b.get('group', '')
                cur = load_engines()
                if group not in cur:
                    raise ValueError('Invalid engine group')
                cfg = dict(cur[group])
                if isinstance(b.get('override'), dict):
                    for f in ('provider', 'runtime', 'agent', 'endpoint', 'model', 'apiKey'):
                        if f in b['override'] and isinstance(b['override'][f], str) and b['override'][f] != '********':
                            cfg[f] = b['override'][f].strip()
                return self.respond(200, {'group': group, **test_engine(group, cfg)})

            if path == '/api/jobs':
                with LOCK:
                    return self.respond(201, newjob(b))

            m = re.fullmatch(r'/api/jobs/([0-9a-f]{16})/(storyboard|render|assemble|approve|breakdown|shots|select-version|upload-image|reveal-file|apply-proposal|cancel-proposal|generate-image|generate-video|generate-audio|vfx|stage|chat|timeline)', path)
            if not m:
                return self.respond(404, {'error': 'Not found'})
            job_id, action = m[1], m[2]

            if action == 'generate-audio':
                with LOCK:
                    j = load(job_id)
                try:
                    item, j_updated = generate_audio_for_job(j, b)
                    return self.respond(200, {'item': item, 'job': j_updated})
                except Exception as e:
                    return self.respond(400, {'error': str(e)})

            if action == 'breakdown':
                with LOCK:
                    j = load(job_id)
                try:
                    j = ai_breakdown_job(j, b)
                    return self.respond(200, j)
                except RuntimeError as e:
                    return self.respond(503, {'error': str(e)})

            if action == 'generate-image':
                with LOCK:
                    j = load(job_id)
                try:
                    j = generate_image_for_job(j, b)
                    return self.respond(200, j)
                except RuntimeError as e:
                    return self.respond(503, {'error': str(e)})

            if action == 'generate-video':
                engines = load_engines()
                vid_cfg = engines['video']
                if vid_cfg.get('provider') == 'unconfigured' or not vid_cfg.get('endpoint'):
                    return self.respond(503, {'error': 'Video Generation engine is not configured in Engine Settings'})
                with LOCK:
                    j = load(job_id)
                    sb = j.get('ai_storyboard')
                    if not sb or not sb.get('shots'):
                        raise ValueError('Run AI Script Breakdown first')
                    shot_idx = int(b.get('shotIndex', 0))
                    if not (0 <= shot_idx < len(sb['shots'])):
                        raise ValueError('Invalid shotIndex')
                    shot = sb['shots'][shot_idx]
                    active_img_url = str(shot.get('imageUrl') or '').split('?')[0]
                    img_name = Path(active_img_url).name if active_img_url else f'shot-{shot_idx + 1}.png'
                    img_file = JOBS / job_id / img_name
                    if not img_file.is_file():
                        img_file = JOBS / job_id / f'shot-{shot_idx + 1}.png'
                    if not img_file.is_file():
                        raise ValueError(f'Generate Shot {shot_idx + 1} image first before I2V video generation')
                    if shot.get('productionType') == 'motion_graphics':
                        raise ValueError('Shot นี้กำหนดเป็น Motion Graphics — กรุณาผลิตด้วย Motion Coding (Remotion/HyperFrames) แทน I2V Engine')
                    if any(s.get('videoStatus') == 'generating' for s in sb['shots']):
                        return self.respond(409, {'error': 'Another shot video is currently generating'})
                    prompt_text = clean(
                        b.get('prompt') or shot.get('i2vMotionPrompt') or shot.get('dialogueOrAction') or shot.get('sceneTitle', ''),
                        2000,
                    )
                    if not prompt_text:
                        raise ValueError('I2V Motion Prompt is empty')
                    shot['videoStatus'] = 'generating'
                    shot['videoError'] = None
                    shot['videoStartedAt'] = time.time()
                    save(j)
                threading.Thread(
                    target=run_video_job,
                    args=(job_id, shot_idx, prompt_text, b.get('seconds') or shot.get('durationSec', 3)),
                    daemon=True,
                ).start()
                return self.respond(200, j)

            if action == 'chat':
                msg = clean(b.get('message', ''), 2000)
                if not msg:
                    raise ValueError('Message required')
                client_timeline = b.get('timeline') if isinstance(b.get('timeline'), dict) else None
                expected_rev_raw = b.get('expectedRevision')
                if expected_rev_raw is None and isinstance(client_timeline, dict) and client_timeline.get('revision') is not None:
                    expected_rev_raw = client_timeline.get('revision')
                expected_rev = int(expected_rev_raw) if expected_rev_raw is not None else None
                with LOCK:
                    j = load(job_id)
                    server_tl = j.get('timeline')
                    server_rev = get_timeline_revision(j)
                    is_lw_timeline = (
                        (isinstance(server_tl, dict) and 'tracks' in server_tl)
                        or (isinstance(client_timeline, dict) and 'tracks' in client_timeline)
                    )
                    if is_lw_timeline:
                        if expected_rev is not None and expected_rev != server_rev:
                            raise StaleRevisionError(expected_rev, server_rev)
                        if isinstance(server_tl, dict) and 'tracks' in server_tl:
                            timeline = copy.deepcopy(server_tl)
                        else:
                            timeline = copy.deepcopy(client_timeline)
                        timeline['revision'] = server_rev
                        base_rev = server_rev
                    else:
                        timeline = client_timeline
                        base_rev = server_rev
                sb = j.get('ai_storyboard') or {}
                active_view = str(b.get('activeView') or j.get('stage') or 'DIRECTOR').upper()
                char_name_map = {c.get('id'): c.get('name') for c in (sb.get('characters') or []) if c.get('id')}
                chars_txt = "\n".join(
                    f"- [id={c.get('id')}] {c.get('name')} ({c.get('roleType', 'visual')}): {c.get('visualDescription', '')[:180]}"
                    for c in (sb.get('characters') or [])
                ) or "(none)"
                shots_list = sb.get('shots') or []
                target_indices, ref_indices = _resolve_director_targets(msg, shots_list)
                shots_lines = []
                for idx, s in enumerate(shots_list):
                    bnum = idx + 1
                    sid = s.get('shotId') or f'SHOT {bnum:02d}'
                    cids = s.get('characterIds') or []
                    cnames = [char_name_map.get(cid, cid) for cid in cids]
                    if idx in target_indices:
                        role_tag = 'TARGET (EDIT THIS SHOT)'
                    elif idx in ref_indices:
                        role_tag = 'REFERENCE ONLY (DO NOT EDIT - USE AS LOCATION/STYLE SOURCE)'
                    else:
                        role_tag = ''
                    if role_tag:
                        shots_lines.append(
                            f"[{role_tag} | Board #{bnum} | shotIndex={idx} | Stable shotId=\"{sid}\"] Title: {s.get('sceneTitle')} | Dur: {s.get('durationSec')}s | "
                            f"ProductionType: {s.get('productionType') or 'generative_video'} | ActiveImage: {s.get('imageUrl') or '(none)'} | VideoStatus: {s.get('videoStatus') or 'idle'} | ActiveVideo: {s.get('videoUrl') or '(none)'} (v{s.get('activeVideoVersion') or 0}, total={len(s.get('videoVersions') or [])}) | "
                            f"Characters: {cnames} (ids={cids}) | VO/Action: {s.get('dialogueOrAction')} | Camera: {s.get('cameraAngle')} / {s.get('cameraMovement')} | "
                            f"Current ImagePrompt: {s.get('imagePrompt')} | Current I2V: {s.get('i2vMotionPrompt')}"
                        )
                    else:
                        shots_lines.append(f"[Board #{bnum} | shotIndex={idx} | {sid}] {s.get('sceneTitle')} ({s.get('durationSec')}s) — {(s.get('dialogueOrAction') or '')[:90]}")
                ctx = (
                    f"Project: {j['title']}\nActiveView: {active_view} (ApprovalStage: {j['stage']})\n"
                    f"Visual DNA: {sb.get('visualDna', '')}\n"
                    f"Character Bible:\n{chars_txt}\n\n"
                    f"Storyboard Shots ({len(shots_list)} total):\n" + ("\n".join(shots_lines) or "(none)") + "\n\n"
                    f"Master Script:\n{j.get('brief', '')[:12000]}"
                )[:24000]

                filmcraft_commands = []
                timeline_ops = []
                proposal = None
                if timeline is not None and 'tracks' in timeline:
                    tracks = timeline.get('tracks') or {}
                    track_sections = []
                    intro_clips = []
                    for tr_name in ('V1', 'V2', 'V3', 'V4', 'A1', 'A2', 'A3', 'A4'):
                        arr = sorted(tracks.get(tr_name) or [], key=lambda x: float(x.get('startSec', 0)))
                        lines = []
                        for idx, c in enumerate(arr):
                            st_s = float(c.get('startSec') or 0)
                            en_s = float(c.get('endSec') or 0)
                            dur_s = max(0.0, en_s - st_s)
                            asset_id = c.get('motionId') or c.get('file') or '-'
                            ctype = c.get('motionMode') or c.get('kind') or 'clip'
                            line = (
                                f"[{idx}] clipId={c.get('id')} | assetId={asset_id} | track={tr_name} | "
                                f"title={c.get('title')} | type={ctype} | startSec={st_s:.2f} | endSec={en_s:.2f} | duration={dur_s:.2f}s"
                            )
                            lines.append(line)
                            if st_s < 5.0 and en_s > 0.0:
                                intro_clips.append(f"{tr_name}: clipId={c.get('id')} | assetId={asset_id} | title={c.get('title')} ({st_s:.2f}s..{en_s:.2f}s)")
                        track_sections.append(f"{tr_name} ({len(arr)} clips):\n" + ("\n".join(lines) if lines else "  (empty)"))
                    imp_list = [
                        f"- id={im.get('id')} | file={im.get('file')} | kind={im.get('kind')} | duration={im.get('durationSec', 4)}s | motionId={im.get('motionId') or '-'} | title={im.get('title')}"
                        for im in (j.get('imported_media') or [])
                    ]
                    skill_ctx, loaded_skills = load_openmontage_skill_context(msg, j.get('stage', 'POST_PRODUCTION'))
                    ref_ctx = ""
                    ref_hits = re.findall(r'\bOP-\d{4}\b', msg, re.I)
                    if ref_hits:
                        all_refs = {str(r.get('id') or '').upper(): r for r in load_motion_references()}
                        found_refs = [all_refs[rid.upper()] for rid in ref_hits if rid.upper() in all_refs]
                        if found_refs:
                            ref_ctx = "\nMatched Motion References:\n" + "\n".join(
                                f"- {r['id']} ({r.get('slug')}) [{r.get('category')}]: {(r.get('prompt') or '')[:260]}"
                                for r in found_refs[:3]
                            )
                    pre_preds = derive_goal_predicates(msg, timeline)
                    tl_ctx = (
                        f"Current Live 4V+4A Timeline (Server Revision: {base_rev}, ALL Tracks V1-V4 & A1-A4):\n"
                        + "\n".join(track_sections)
                        + "\n\nClips touching 0.00s..5.00s window:\n"
                        + ("\n".join(f"- {x}" for x in intro_clips) or "(none)")
                        + "\n\nMedia Bin Assets (NOT on Timeline unless listed above):\n"
                        + ("\n".join(imp_list) or "(none)")
                        + (
                            "\n\n[Goal Scope Pre-Check]: NO matching targets found for the requested scope/window "
                            + f"({pre_preds[0].get('mediaScope')} in [{pre_preds[0].get('windowStartSec')}, {pre_preds[0].get('windowEndSec')})). "
                            + 'You MUST return "ops":[] and explain clearly in Thai that no matching/overlapping clips need to be removed.'
                            if any(p.get('type') == 'no_matching_targets' for p in pre_preds)
                            else ""
                        )
                        + ref_ctx
                    )
                    sys_prompt = (
                        "You are the AI Film Director, Motion Coder & Editor Assistant for KRAFTCAST (4 Video V1-V4 + 4 Audio A1-A4), powered by OpenMontage Production Skills.\n"
                        f"{skill_ctx}\n\n"
                        "When designing, writing Motion Coding, arranging footage/audio, or executing auto-production, respond ONLY with valid JSON:\n"
                        '{"reply":"concise Thai explanation","ops":[...]}\n'
                        "Supported ops:\n"
                        '- {"op":"close_gap","fromIndex":<0-based V1 idx>,"toIndex":<0-based V1 idx>}\n'
                        '- {"op":"split","clipIndex":<0-based V1 idx>,"atOffsetSec":<sec into clip>}\n'
                        '- {"op":"trim","track":"V1|V2|V3|V4|A1|A2|A3|A4","clipId":"<stable clipId>","deltaStartSec":<num>,"deltaEndSec":<num>}\n'
                        '- {"op":"move","track":"V1|V2|V3|V4|A1|A2|A3|A4","clipId":"<stable clipId>","startSec":<new startSec or omit>,"deltaSec":<offset or omit>,"targetTrack":"<optional V1-V4/A1-A4>"} — PREFER track + clipId!\n'
                        '- {"op":"delete","track":"V1|V2|V3|V4|A1|A2|A3|A4","clipId":"<stable clipId>","ripple":false}\n'
                        '- {"op":"replace","track":"V1|V2|V3|V4|A1|A2|A3|A4","clipId":"<stable clipId>","file":"<asset file>","motionId":"<optional>","title":"<title>","durationSec":<num>}\n'
                        '- {"op":"set_volume","clipIndex":<0-based V1 idx>,"volume":<0.0..2.0>}\n'
                        '- {"op":"set_speed","clipIndex":<0-based V1 idx>,"speed":<0.25..4.0>}\n'
                        '- {"op":"set_transform","clipIndex":<0-based V1 idx>,"x":0,"y":0,"scaleX":1,"scaleY":1,"crop":{"top":0,"right":0,"bottom":0,"left":0}}\n'
                        '- {"op":"add_transition","type":"cross_fade|dissolve|dip_black|dip_white","fromIndex":0,"toIndex":1,"duration":0.5,"align":0.5}\n'
                        '- {"op":"add_clip_fade","clipIndex":0,"side":"in|out","type":"fade_in|fade_out|fade_white_in|fade_white_out","duration":0.5}\n'
                        '- {"op":"place_imported_media","file":"<filename from Imported Media Bin>","track":"A2|A3|V2|V3","startSec":0,"volume":1.0}\n'
                        '- {"op":"generate_audio","prompt":"<English sound prompt e.g. a crisp whoosh for a motion transition>","category":"sfx|bgm_loop|foley|ambience","track":"A2","startSec":0,"durationSec":0,"volume":1.0}\n'
                        '- {"op":"render_motion","mode":"full_scene|overlay","preset":"opening_intro|character_intro|chapter_break|tech_explainer|infographic|ending_logo|animated_typography|lower_third|hud|screen_graphics|logo_vfx","track":"V1|V2|V3|V4","insertAtStart":true,"startSec":0,"durationSec":5,"title":"<main title>","subtitle":"<subtitle>","accentColor":"#38BDF8","secondaryColor":"#C0C8D4","refId":"OP-0061","sourceCode":""} — ALWAYS use render_motion (NEVER add_motion_layer) when asked to create Motion Graphics, Full Scene, Opening Intro, Remotion, or Motion Reference OP-xxxx. For Full Scene inserted before Shot 01, set mode="full_scene", track="V1", insertAtStart=true (backend + timeline will shift existing V1 and A1-A4 clips forward cleanly to preserve sync).'
                        '\n- {"op":"add_motion_layer","track":"V2|V3|V4","title":"<text>","preset":"title-card|lower-third|cyan-grid|brand-reveal","startSec":0,"durationSec":4,"remotionCode":"<optional TSX>"}'
                        '\n- {"op":"undo"} / {"op":"redo"}\n'
                        "IMPORTANT: If the user asks to inspect, list overlaps, or PROPOSE a plan BEFORE executing (e.g. เสนอการจัดวางก่อนดำเนินการ / ยังไม่ต้องแก้ / ตรวจสอบ), you MUST return {\"reply\":\"...\",\"ops\":[]} with accurate clipIds, tracks, titles, and times across ALL tracks V1-V4 & A1-A4 without modifying anything."
                    )
                    parsed = None
                    model_name = 'The CoRE Ai'
                    try:
                        raw_reply, model_name = call_text_engine([
                            {'role': 'system', 'content': sys_prompt},
                            {'role': 'user', 'content': f"{ctx}\n\n{tl_ctx}\n\nUser: {msg}"},
                        ], temperature=0.2, max_tokens=700)
                        parsed = extract_json_object(raw_reply)
                        reply = (parsed or {}).get('reply') or raw_reply
                    except Exception as llm_err:
                        # Local Standalone Fallback for Earshot K06 Audio Coding when external/local LLM is offline
                        ql = msg.lower()
                        if any(k in ql for k in ('whoosh', 'sfx', 'foley', 'bgm', 'ambience', 'เสียง', 'earshot', 'sound')):
                            cat = 'bgm_loop' if any(k in ql for k in ('bgm', 'music', 'เพลง', 'loop')) else ('foley' if 'foley' in ql or 'ฝีเท้า' in ql else ('ambience' if 'ambience' in ql or 'บรรยากาศ' in ql or 'ฝน' in ql else 'sfx'))
                            snd_prompt = 'a crisp whoosh for a motion transition' if 'whoosh' in ql else (msg if re.search(r'[a-zA-Z]{3,}', msg) else f'{cat} sound effect')
                            parsed = {
                                'reply': f'สร้างเสียง ({cat}) ด้วย Earshot K06 v1.0.0 และวางลงบน Audio Track A2 เรียบร้อยแล้วครับ',
                                'ops': [{'op': 'generate_audio', 'prompt': snd_prompt, 'category': cat, 'track': 'A2', 'startSec': 0, 'durationSec': 8 if cat == 'bgm_loop' else 0, 'volume': 1.0}],
                            }
                            reply = parsed['reply']
                        else:
                            raise llm_err

                    if loaded_skills:
                        reply = f"{reply}\n\n[Skills: {', '.join(loaded_skills)}]"
                    raw_ops = [o for o in ((parsed or {}).get('ops') or []) if isinstance(o, dict)]
                    timeline_ops = []
                    timeline_applied = False
                    timeline_verification = None
                    predicates = derive_goal_predicates(msg, timeline)
                    try:
                        # Pre-flight strict validation on non-generator ops before generating any media assets
                        pre_ops = [o for o in raw_ops if o.get('op') not in ('generate_audio', 'render_motion', 'undo', 'redo')]
                        if pre_ops:
                            apply_timeline_ops_server(
                                timeline,
                                pre_ops,
                                job_id=job_id,
                                imported_media=j.get('imported_media') or [],
                            )
                        for o in raw_ops:
                            if o.get('op') == 'generate_audio':
                                item, j = generate_audio_for_job(j, o)
                                timeline_ops.append({
                                    'op': 'place_imported_media',
                                    'file': item['file'],
                                    'track': o.get('track') or 'A2',
                                    'startSec': float(o.get('startSec') or 0),
                                    'volume': float(o.get('volume') if o.get('volume') is not None else 1.0),
                                })
                            elif o.get('op') == 'render_motion':
                                m_req = dict(o)
                                rid = str(m_req.get('refId') or '').strip().upper()
                                if not rid:
                                    m_hits = re.findall(r'\bOP-\d{4}\b', msg, re.I)
                                    if m_hits:
                                        rid = m_hits[0].upper()
                                if rid:
                                    ref_obj = next((r for r in load_motion_references() if str(r.get('id') or '').upper() == rid), None)
                                    if ref_obj:
                                        m_req['refId'] = ref_obj.get('id', rid)
                                        m_req['refSlug'] = ref_obj.get('slug', '')
                                        m_req['refPrompt'] = ref_obj.get('prompt', '')
                                        m_req['workerBrief'] = (
                                            f"Reference {ref_obj.get('id')} ({ref_obj.get('slug')}) [{ref_obj.get('category')}]\n"
                                            f"{ref_obj.get('prompt', '')}"
                                        )
                                m_res = render_motion_asset(job_id, m_req)
                                rec, j = m_res['motion'], m_res['job']
                                timeline_ops.append({
                                    'op': 'place_rendered_motion',
                                    'motion': rec,
                                    'track': m_req.get('track') or ('V1' if rec.get('mode') == 'full_scene' else 'V2'),
                                    'insertAtStart': bool(m_req.get('insertAtStart') or (rec.get('mode') == 'full_scene' and float(m_req.get('startSec') or 0) == 0)),
                                    'startSec': float(m_req.get('startSec') or 0),
                                })
                            else:
                                timeline_ops.append(o)

                        client_stack_ops = [o for o in timeline_ops if o.get('op') in ('undo', 'redo')]
                        server_ops = [o for o in timeline_ops if o.get('op') not in ('undo', 'redo')]
                        if server_ops and any(p.get('type') == 'no_matching_targets' for p in predicates):
                            # Deterministic goal check proved 0 matching targets exist; enforce Verified No-op
                            server_ops = []
                            timeline_ops = []
                        if server_ops:
                            dry_res = apply_timeline_ops_server(
                                timeline,
                                server_ops,
                                job_id=job_id,
                                imported_media=j.get('imported_media') or [],
                            )
                            dry_verify = verify_timeline_transaction(
                                timeline,
                                dry_res['timeline'],
                                server_ops,
                                predicates,
                                affected_clip_ids=dry_res['affectedClipIds'],
                                allow_global_shift=dry_res['allowGlobalShift'],
                            )
                            if not dry_verify['verified']:
                                timeline_ops = []
                                timeline_verification = dry_verify
                                reply = '❌ ปฏิเสธการแก้ไข Timeline (Dry-Run Verification Failed): ' + '; '.join(dry_verify['errors'])
                            else:
                                with LOCK:
                                    latest_j = load(job_id)
                                    latest_rev = get_timeline_revision(latest_j)
                                    if latest_rev != base_rev:
                                        raise StaleRevisionError(base_rev, latest_rev)
                                    new_rev = base_rev + 1
                                    new_tl = dry_res['timeline']
                                    latest_j['timeline'] = new_tl
                                    sync_timeline_revision(latest_j, new_rev)
                                    new_sig = hashlib.sha256(json.dumps(new_tl['tracks'], sort_keys=True).encode()).hexdigest()[:16]
                                    if latest_j.get('timeline_signature') and new_sig != latest_j.get('timeline_signature'):
                                        latest_j['master_stale'] = True
                                        if latest_j.get('state') == 'APPROVED':
                                            latest_j['state'] = 'VERIFIED'
                                    dir_msg = {'role': 'director', 'text': reply, 'model': model_name, 'ts': time.time()}
                                    latest_j.setdefault('chat', []).extend([
                                        {'role': 'user', 'text': msg, 'ts': time.time()},
                                        dir_msg,
                                    ])
                                    save(latest_j)
                                    reloaded_j = load(job_id)
                                post_verify = verify_timeline_transaction(
                                    timeline,
                                    reloaded_j.get('timeline'),
                                    server_ops,
                                    predicates,
                                    affected_clip_ids=dry_res['affectedClipIds'],
                                    allow_global_shift=dry_res['allowGlobalShift'],
                                    expected_revision=new_rev,
                                    actual_revision=get_timeline_revision(reloaded_j),
                                )
                                timeline_verification = post_verify
                                if not post_verify['verified']:
                                    timeline_ops = []
                                    timeline_applied = False
                                    reply = '❌ การตรวจสอบผลลัพธ์หลังบันทึกไม่ผ่าน (Post-Save Verification Failed): ' + '; '.join(post_verify['errors'])
                                else:
                                    timeline_applied = True
                                    j = reloaded_j
                        elif client_stack_ops:
                            timeline_ops = client_stack_ops
                        elif any(p.get('type') == 'no_matching_targets' for p in predicates):
                            noop_verify = verify_timeline_transaction(
                                timeline,
                                timeline,
                                [],
                                predicates,
                                affected_clip_ids=[],
                                expected_revision=base_rev,
                                actual_revision=base_rev,
                            )
                            timeline_verification = noop_verify
                            timeline_applied = False
                            if not any(k in reply for k in ('ไม่มี', 'ไม่พบ', 'No-op', 'no-op')):
                                reply = 'ไม่มีรายการที่ต้องดำเนินการ (Verified No-op: ไม่พบคลิป Motion ที่ซ้อนทับในช่วงเวลาที่ระบุ)'
                            elif 'Verified No-op' not in reply:
                                reply = f'{reply}\n[Verified No-op: ไม่มีรายการที่ต้องดำเนินการ]'
                    except TimelineTxError as tx_err:
                        if isinstance(tx_err, StaleRevisionError):
                            raise
                        timeline_ops = []
                        timeline_applied = False
                        timeline_verification = {'verified': False, 'checks': [], 'errors': [str(tx_err)]}
                        reply = f'❌ ปฏิเสธการแก้ไข Timeline ({tx_err.code}): {tx_err}'
                elif timeline is not None:
                    v1_clips = sorted((timeline.get('video') or [{}])[0].get('items') or [], key=lambda x: x.get('start', 0))
                    a1_clips = sorted((timeline.get('audio') or [{}])[0].get('items') or [], key=lambda x: x.get('start', 0))
                    v1_summary = []
                    for idx, c in enumerate(v1_clips):
                        gap_prev = (c.get('start', 0) - v1_clips[idx - 1].get('end', 0)) if idx > 0 else 0
                        gap_frames = (c.get('startFrame', 0) - v1_clips[idx - 1].get('endFrame', 0)) if idx > 0 else 0
                        v1_summary.append(
                            f"[{idx}] clip={c.get('clip')} name={c.get('name')} frames={c.get('startFrame')}..{c.get('endFrame')} "
                            f"ticks={c.get('start')}..{c.get('end')} link={c.get('link')} gapFromPrevFrames={gap_frames} gapFromPrevTicks={gap_prev}"
                        )
                    tl_ctx = "Live Zel4RT Cut Timeline:\nV1:\n" + ("\n".join(v1_summary) or "(empty)") + f"\nA1 count: {len(a1_clips)}"
                    sys_prompt = (
                        "You are the AI Film Director & Editor Assistant for L4ST-KRAFTERZ Production House, connected directly to FilmCraft Engine (Zel4RT Cut Command API).\n"
                        "When the user asks to edit the Timeline (close gap, move clips, undo/redo, trim, etc.), respond ONLY with valid JSON:\n"
                        '{"reply":"concise Thai explanation","actions":[{"op":"close_gap","fromIndex":0,"toIndex":1,"linked":true}]}\n'
                        "Supported action ops:\n"
                        '- {"op":"close_gap","fromIndex":<0-based V1 index>,"toIndex":<0-based V1 index>,"linked":true} — removes gap between fromIndex and toIndex, keeping audio & video in sync and shifting later clips.\n'
                        '- {"op":"undo"} — executes edit.undo.\n'
                        '- {"op":"redo"} — executes edit.redo.\n'
                        '- {"op":"raw","cmd":"<filmcraft command>","params":{...}} — executes any FilmCraft Command API call.\n'
                        "If the user is only asking a question or creative advice (not a Timeline edit), still return JSON with \"actions\":[] and your Thai \"reply\"."
                    )
                    raw_reply, model_name = call_text_engine([
                        {'role': 'system', 'content': sys_prompt},
                        {'role': 'user', 'content': f"{ctx}\n\n{tl_ctx}\n\nUser: {msg}"},
                    ], temperature=0.2, max_tokens=800)
                    parsed = extract_json_object(raw_reply)
                    reply = (parsed or {}).get('reply') or raw_reply
                    for act in (parsed or {}).get('actions') or []:
                        if not isinstance(act, dict):
                            continue
                        op = act.get('op')
                        if op == 'close_gap':
                            i1 = int(act.get('fromIndex', 0))
                            i2 = int(act.get('toIndex', i1 + 1))
                            linked = bool(act.get('linked', True))
                            if 0 <= i1 < i2 < len(v1_clips):
                                gap_ticks = int(v1_clips[i2].get('start', 0)) - int(v1_clips[i1].get('end', 0))
                                gap_frames = int(v1_clips[i2].get('startFrame', 0)) - int(v1_clips[i1].get('endFrame', 0))
                                if gap_ticks > 0:
                                    moves = [
                                        {'clip': c['clip'], 'track': 'V1', 'time': max(0, int(c['start']) - gap_ticks)}
                                        for c in v1_clips[i2:]
                                    ]
                                    filmcraft_commands.append({
                                        'cmd': 'timeline.move',
                                        'params': {'moves': moves, 'linked': linked},
                                        'summary': f'Close {gap_frames}f gap between Shot {i1 + 1:02d} and Shot {i2 + 1:02d} (linked={linked})',
                                    })
                                else:
                                    reply = f"ไม่มีช่องว่างระหว่าง Shot {i1 + 1:02d} และ Shot {i2 + 1:02d} (อยู่ติดกันแล้วที่ frame {v1_clips[i1].get('endFrame')})"
                        elif op == 'undo':
                            filmcraft_commands.append({'cmd': 'edit.undo', 'params': {}, 'summary': 'Undo last Timeline edit'})
                        elif op == 'redo':
                            filmcraft_commands.append({'cmd': 'edit.redo', 'params': {}, 'summary': 'Redo Timeline edit'})
                        elif op == 'raw' and act.get('cmd'):
                            filmcraft_commands.append({'cmd': act['cmd'], 'params': act.get('params') or {}, 'summary': act['cmd']})
                else:
                    skill_ctx, loaded_skills = load_openmontage_skill_context(msg, active_view)
                    dir_sys = (
                        "You are the AI Film Director for KRAFTCAST Production Studio.\n"
                        f"{skill_ctx}\n\n"
                        "CRITICAL RULES:\n"
                        "1. Read the ACTUAL Board Shots (#1..N and Script ID), Master Script, Character Bible (with id and roleType), Visual DNA, and each target shot's Current ImagePrompt.\n"
                        "2. TARGET vs REFERENCE RESOLUTION (CRITICAL):\n"
                        "   - ONLY emit `ops` for shots marked `[TARGET (EDIT THIS SHOT)]`. NEVER emit `ops` for `[REFERENCE ONLY]` shots or any other shot.\n"
                        "   - Copy `shotIndex` (0-based) and `shotId` (Stable shotId) VERBATIM from `[TARGET ...]`. Example: Board #12 has `shotIndex=11` and `shotId=\"SHOT 10\"`.\n"
                        "   - When a `[REFERENCE ONLY]` shot is provided (e.g. 'same room as Shot 11'), read its setting/lighting/environment and apply that setting into the Target shot's `imagePrompt` while keeping the Target shot's own subject/tools/ActiveImage.\n"
                        "   - Include `refShotIndex` and `refShotId` in the op when referencing another shot.\n"
                        "3. CONTEXT PRESERVATION + REQUESTED EDIT (BOTH MANDATORY):\n"
                        "   - Start from each shot's Current ImagePrompt as the BASE.\n"
                        "   - KEEP all shot-specific tools/systems/UI (e.g. Shot 11: Zel4RT and L4ST-KRAFTERZ creative tools interface; Shot 12: LastCoRE Control Studio, Model Gateway, Agent Runtime) AND keep cinematic style/lighting/lens tags.\n"
                        "   - YOU MUST INTEGRATE the user's requested change into `imagePrompt` (e.g. add 'quiet private room, one person working alone at the desk' interacting with that shot's specific tools/workspace). NEVER return `imagePrompt` identical to the unedited base.\n"
                        "4. DISTINCT SHOTS: Each target shot MUST have its own distinct `imagePrompt` and `i2vMotionPrompt` matching its own tools/content.\n"
                        "5. CHARACTER IDS: For EVERY target shot that will show a person after the edit, include that visual character's `id` from Character Bible in `characterIds` (for both Shot 11 and Shot 12 when working alone). NEVER include `voice_only` characters.\n"
                        "6. Preserve original sceneTitle, durationSec, and dialogueOrAction unless explicitly asked to change them.\n"
                        "7. `imagePrompt` and `i2vMotionPrompt` MUST be 100% ENGLISH (never Thai).\n"
                        "8. MODE SELECTION (`edit_motion_prompt` vs `edit_shot` vs `update_shot`):\n"
                        "   - When ActiveView is PRODUCTION OR the user asks to adjust I2V motion / camera / video movement: use `op`: `edit_motion_prompt`, set `regenerate`: false, `regenerateVideo`: true, and keep `imagePrompt` unchanged.\n"
                        "   - I2V MOTION PROMPT PRINCIPLE (MANDATORY): Write ONLY concise camera movement, subject/object motion, and subtle lighting dynamics requested by the user, PRESERVING ActiveImage. STRICTLY OBEY user negative constraints (e.g. if user forbids business names, sentences, or text generation, do NOT mention business names, sentences, or on-screen text in `i2vMotionPrompt`).\n"
                        "   - Use `op`: `edit_shot` with `referenceImageUrl` set to the shot's `ActiveImage` when modifying an existing still image while keeping its layout/lighting/style/elements.\n"
                        "   - Use `op`: `update_shot` when generating a brand-new still image from scratch.\n"
                        "9. Respond ONLY with valid JSON. `reply`, `summary`, `changeSummary`, `preservedContext` must be real Thai explanations:\n"
                        '{"reply":"<Thai>","proposal":{"summary":"<Thai>","ops":[{"op":"edit_shot","shotIndex":11,"shotId":"SHOT 10","referenceImageUrl":"/media/.../shot-12-v3.png","sceneTitle":"<orig>","dialogueOrAction":"<orig>","changeSummary":"<Thai>","preservedContext":"<Thai>","characterIds":["<visual_id>"],"imagePrompt":"<edited English prompt>","i2vMotionPrompt":"<English motion prompt>","regenerate":true}]}}\n'
                        "9. If the user is only asking a question without requesting edits, set 'proposal': null."
                    )
                    raw_reply, model_name = call_text_engine([
                        {'role': 'system', 'content': dir_sys},
                        {'role': 'user', 'content': f"{ctx}\n\nUser: {msg}"},
                    ], temperature=0.25, max_tokens=2000)
                    parsed_dir = extract_json_object(raw_reply)
                    reply = (parsed_dir or {}).get('reply') or raw_reply
                    proposal = (parsed_dir or {}).get('proposal')
                    if isinstance(proposal, dict) and isinstance(proposal.get('ops'), list) and proposal['ops']:
                        vis_chars = [c for c in (sb.get('characters') or []) if c.get('id') and c.get('roleType') != 'voice_only']
                        wants_solo = any(k in msg.lower() for k in ('คนเดียว', 'ทำงานคนเดียว', 'private room', 'alone', 'solo'))
                        wants_fresh = any(k in msg.lower() for k in ('สร้างใหม่ตั้งแต่ต้น', 'from scratch', 'brand new'))
                        wants_edit = (not wants_fresh) and any(k in msg.lower() for k in ('แก้', 'เปลี่ยน', 'รักษา', 'edit', 'keep', 'preserve', 'modify', 'จากภาพเดิม'))
                        wants_motion = active_view == 'PRODUCTION' or any(k in msg.lower() for k in ('motion', 'i2v', 'วิดีโอ', 'คลิป', 'กล้องเคลื่อน', 'ขยับ', 'การเคลื่อนไหว'))
                        for _op in proposal['ops']:
                            if not isinstance(_op, dict):
                                continue
                            _sidx_tmp = int(_op.get('shotIndex', -1))
                            _orig_tmp = shots_list[_sidx_tmp] if 0 <= _sidx_tmp < len(shots_list) else {}
                            if wants_motion and _op.get('op') in ('update_shot', 'edit_shot', 'edit_motion_prompt'):
                                _op['op'] = 'edit_motion_prompt'
                                _op['regenerate'] = False
                                _op['regenerateVideo'] = True
                            elif _orig_tmp.get('imageUrl') and (_op.get('op') == 'edit_shot' or wants_edit):
                                _op['op'] = 'edit_shot'
                                if not _op.get('referenceImageUrl'):
                                    _op['referenceImageUrl'] = _orig_tmp['imageUrl']
                            for _k in ('changeSummary', 'preservedContext'):
                                if isinstance(_op.get(_k), str):
                                    _op[_k] = re.sub(r'^ภาษาไทย\s*:\s*', '', _op[_k]).strip()
                            _sidx = int(_op.get('shotIndex', -1))
                            _orig_s = shots_list[_sidx] if 0 <= _sidx < len(shots_list) else {}
                            _orig_p = (_orig_s.get('imagePrompt') or '').strip()
                            _new_p = (_op.get('imagePrompt') or '').strip()
                            if re.search(r'[\u0E00-\u0E7F]', _new_p):
                                # LLM slipped Thai into imagePrompt; fall back to clean English base + English edit terms
                                _new_p = _orig_p or 'cinematic film still, 35mm lens, photorealistic' 
                            # Preserve key proper nouns / system names from original prompt (e.g. Zel4RT, L4ST-KRAFTERZ, Control Studio)
                            if _orig_p and _new_p:
                                _missing_terms = [
                                    t for t in re.findall(r'\b(?:[A-Z][A-Za-z0-9-]{2,}|[A-Za-z]*[0-9]+[A-Za-z0-9-]*)\b', _orig_p)
                                    if t.lower() not in _new_p.lower() and t.lower() not in ('35mm', '8k', 'the', 'and', 'with')
                                ]
                                if _missing_terms:
                                    _op['imagePrompt'] = f"{_new_p}, featuring {', '.join(_missing_terms)}"
                                    _new_p = _op['imagePrompt']
                            if wants_solo and _new_p:
                                _low = _new_p.lower()
                                _has_priv = any(k in _low for k in ('private room', 'private workspace', 'private office'))
                                _has_solo = any(k in _low for k in ('alone', 'lone ', 'single person', 'one person', 'solo'))
                                if not (_has_priv and _has_solo):
                                    _op['imagePrompt'] = f"{_new_p}, inside a quiet private workspace room with only one lone person working alone at the desk"
                                    _new_p = _op['imagePrompt']
                            if wants_solo and vis_chars:
                                _cids = list(_op.get('characterIds') or [])
                                _primary_id = vis_chars[0]['id']
                                if _primary_id not in _cids:
                                    _cids.append(_primary_id)
                                _op['characterIds'] = _cids
                        for _op in proposal['ops']:
                            if not isinstance(_op, dict):
                                continue
                            _cs = _op.get('changeSummary') or ''
                            _pc = _op.get('preservedContext') or ''
                            _sidx = int(_op.get('shotIndex', -1))
                            _orig_s = shots_list[_sidx] if 0 <= _sidx < len(shots_list) else {}
                            _orig_p = (_orig_s.get('imagePrompt') or '').strip()
                            _kept_terms = [t for t in re.findall(r'\b(?:Zel4RT|L4ST-KRAFTERZ|LastCoRE Control Studio|Model Gateway|Agent Runtime|CoRE BRAiN|NeXuS|GitHub)\b', _orig_p, re.I)]
                            if not _cs or any(bad in _cs for bad in ('ไม่สามารถ', 'ขออภัย', 'ติดต่อผู้เชี่ยวชาญ')):
                                _op['changeSummary'] = 'เพิ่มบริบทห้องส่วนตัวทำงานคนเดียว และกำหนดตัวละครที่เกี่ยวข้องตามคำสั่ง' if wants_solo else f"ปรับรายละเอียดฉากตามคำสั่ง ({msg[:60]})"
                            if not _pc or any(bad in _pc for bad in ('ไม่สามารถ', 'ขออภัย', 'ติดต่อผู้เชี่ยวชาญ')):
                                _kept_txt = ', '.join(dict.fromkeys(_kept_terms)) if _kept_terms else (_orig_s.get('sceneTitle') or 'องค์ประกอบหลักของช็อต')
                                _op['preservedContext'] = f"รักษา {_kept_txt}, สไตล์ภาพ Cinematic และ Visual DNA เดิม"
                        # Validate Stable Shot ID and Target Lock (never allow LLM to redirect output to wrong shot)
                        _mismatch_errs = []
                        for _op in proposal['ops']:
                            if not isinstance(_op, dict) or _op.get('op') not in ('update_shot', 'edit_shot', 'edit_motion_prompt'):
                                continue
                            _sidx = int(_op.get('shotIndex', -1))
                            if not (0 <= _sidx < len(shots_list)):
                                _mismatch_errs.append(f"shotIndex={_sidx} ไม่อยู่ใน Storyboard")
                                continue
                            _actual_sid = str(shots_list[_sidx].get('shotId') or '').strip()
                            _op_sid = str(_op.get('shotId') or '').strip()
                            if _op_sid.upper() != _actual_sid.upper():
                                _mismatch_errs.append(f"Proposal ระบุ shotId='{_op_sid}' ไม่ตรงกับ Board #{_sidx+1} (Stable shotId='{_actual_sid}')")
                            if target_indices and _sidx not in target_indices:
                                _exp_desc = ', '.join(f"#{ti+1} ({shots_list[ti].get('shotId')})" for ti in target_indices)
                                _mismatch_errs.append(f"Proposal ชี้ไปที่ #{_sidx+1} ({_actual_sid}) ซึ่งไม่ตรงกับ Target ที่สั่ง ({_exp_desc})")
                            if ref_indices and _sidx in ref_indices:
                                _mismatch_errs.append(f"Proposal พยายามแก้ไข Reference Shot #{_sidx+1} ({_actual_sid})")
                            if target_indices and _sidx in target_indices:
                                _op['expectedShotIndex'] = _sidx
                                _op['expectedShotId'] = _actual_sid
                                _op['targetBoardNumber'] = _sidx + 1
                            if ref_indices and _op.get('refShotIndex') is None:
                                _op['refShotIndex'] = ref_indices[0]
                                _op['refShotId'] = shots_list[ref_indices[0]].get('shotId')
                        if _mismatch_errs:
                            proposal = None
                            reply = '❌ ปฏิเสธข้อเสนออัตโนมัติ (Shot Target / Stable Shot ID Validation Failed): ' + '; '.join(_mismatch_errs)
                        else:
                            if target_indices:
                                proposal['resolvedTargets'] = [{'boardNumber': ti + 1, 'shotIndex': ti, 'shotId': shots_list[ti].get('shotId')} for ti in target_indices]
                            if ref_indices:
                                proposal['resolvedReferences'] = [{'boardNumber': ri + 1, 'shotIndex': ri, 'shotId': shots_list[ri].get('shotId')} for ri in ref_indices]
                            if not reply or any(bad in reply for bad in ('คำอธิบายภาษาไทยสั้นๆ', '<Thai', 'ไม่สามารถเข้าถึง', 'ไม่สามารถแก้ไข', 'ขออภัย')):
                                _parts = [f"#{int(o.get('shotIndex', 0))+1} ({o.get('shotId', '')}): {o.get('changeSummary')}" for o in proposal['ops'] if isinstance(o, dict)]
                                reply = 'เตรียมข้อเสนอแก้ไขแล้ว (คงบริบทเดิมไว้ครบถ้วน): ' + ' | '.join(_parts)
                            proposal['status'] = 'pending'
                    else:
                        proposal = None
                    if loaded_skills:
                        reply = f"{reply}\n\n[Skills: {', '.join(loaded_skills)}]"

                if not (timeline is not None and 'tracks' in timeline and timeline_applied):
                    with LOCK:
                        j = load(job_id)
                        dir_msg = {'role': 'director', 'text': reply, 'model': model_name, 'ts': time.time()}
                        if timeline is None and proposal:
                            dir_msg['proposal'] = proposal
                        j.setdefault('chat', []).extend([
                            {'role': 'user', 'text': msg, 'ts': time.time()},
                            dir_msg,
                        ])
                        save(j)
                j['filmcraft_commands'] = filmcraft_commands
                j['timeline_ops'] = timeline_ops
                if timeline is not None and 'tracks' in timeline:
                    j['timeline_applied'] = timeline_applied
                    j['timeline_verification'] = timeline_verification
                return self.respond(200, j)

            if action == 'select-version':
                with LOCK:
                    j = load(job_id)
                    sb = j.get('ai_storyboard') or {}
                    ttype = str(b.get('targetType') or 'shot')
                    ver = int(b.get('version', 1))
                    if ttype == 'video':
                        shots = sb.get('shots') or []
                        sidx = int(b.get('shotIndex', 0))
                        if not (0 <= sidx < len(shots)):
                            raise ValueError('Invalid shotIndex')
                        item = shots[sidx]
                        hit = next((v for v in (item.get('videoVersions') or []) if int(v.get('version', 0)) == ver), None)
                        if not hit:
                            raise ValueError(f'Video version {ver} not found')
                        item['videoUrl'] = hit['videoUrl']
                        item['activeVideoVersion'] = ver
                        item['videoStatus'] = 'done'
                        if hit.get('meta'):
                            item['videoMeta'] = hit['meta']
                        if hit.get('prompt'):
                            item['i2vMotionPrompt'] = hit['prompt']
                        save(j)
                        return self.respond(200, j)
                    if ttype == 'character':
                        chars = sb.get('characters') or []
                        cidx = int(b.get('charIndex', 0))
                        if not (0 <= cidx < len(chars)):
                            raise ValueError('Invalid charIndex')
                        item = chars[cidx]
                    else:
                        shots = sb.get('shots') or []
                        sidx = int(b.get('shotIndex', 0))
                        if not (0 <= sidx < len(shots)):
                            raise ValueError('Invalid shotIndex')
                        item = shots[sidx]
                    hit = next((v for v in (item.get('imageVersions') or []) if int(v.get('version', 0)) == ver), None)
                    if not hit:
                        raise ValueError(f'Version {ver} not found')
                    item['imageUrl'] = hit['imageUrl']
                    item['activeVersion'] = ver
                    if ttype != 'character':
                        item['imagePrompt'] = hit.get('basePrompt') or hit.get('prompt') or item.get('imagePrompt', '')
                        if 'characterIds' in hit:
                            item['characterIds'] = list(hit.get('characterIds') or [])
                    save(j)
                return self.respond(200, j)

            if action == 'reveal-file':
                j = load(job_id)
                jdir = (JOBS / job_id).resolve()
                sb = j.get('ai_storyboard') or {}
                shots = sb.get('shots') or []
                ttype_rev = str(b.get('targetType') or 'shot')
                if ttype_rev == 'storyboard_master':
                    m_rec = j.get('storyboardMaster') or {}
                    ver = b.get('version')
                    if ver is not None:
                        m_hit = next((v for v in (j.get('storyboardMasterVersions') or []) if int(v.get('version', 0)) == int(ver)), None)
                        if m_hit:
                            m_rec = m_hit
                    target_url = str(b.get('fileName') or m_rec.get('imageUrl') or '').split('?')[0]
                else:
                    sidx = int(b.get('shotIndex', 0))
                    if not (0 <= sidx < len(shots)):
                        raise ValueError('Invalid shotIndex')
                    sh = shots[sidx]
                    ver = b.get('version')
                    target_url = str(sh.get('videoUrl') or sh.get('imageUrl') or '').split('?')[0]
                    if ver is not None:
                        hit = next((v for v in (sh.get('videoVersions') or []) if int(v.get('version', 0)) == int(ver)), None)
                        if hit and hit.get('videoUrl'):
                            target_url = str(hit['videoUrl']).split('?')[0]
                fname = Path(target_url).name if target_url else ''
                fpath = (jdir / fname).resolve() if fname else jdir
                if fname and not str(fpath).startswith(str(jdir)):
                    raise ValueError('Invalid file path')
                exists = fpath.is_file() if fname else False
                req_act = str(b.get('mode') or 'reveal')
                client_ip = (self.headers.get('X-Forwarded-For') or self.client_address[0] or '').split(',')[0].strip()
                is_local_mac = (sys.platform == 'darwin') and (client_ip in ('127.0.0.1', '::1', 'localhost'))
                opened = False
                if is_local_mac:
                    if req_act == 'open_folder':
                        subprocess.Popen(['open', str(jdir)])
                        opened = True
                    elif exists:
                        subprocess.Popen(['open', '-R', str(fpath)])
                        opened = True
                return self.respond(200, {
                    'ok': True,
                    'openedInFinder': opened,
                    'platform': sys.platform,
                    'reason': None if opened else ('remote_server_no_finder_mount' if sys.platform != 'darwin' else 'file_missing'),
                    'projectFolder': str(jdir),
                    'filePath': str(fpath) if fname else str(jdir),
                    'fileName': fname,
                    'exists': exists,
                    'sizeBytes': fpath.stat().st_size if exists else 0,
                })

            if action == 'upload-image':
                ttype = str(b.get('targetType') or 'shot')
                data_url = str(b.get('dataUrl') or '')
                if not data_url:
                    raise ValueError('Image dataUrl is required')
                b64_part = data_url.split(',', 1)[1] if ',' in data_url else data_url
                raw_bytes = base64.b64decode(b64_part)
                if not raw_bytes or len(raw_bytes) > 25 * 1024 * 1024:
                    raise ValueError('Invalid image size (max 25MB)')
                orig_name = clean(b.get('filename') or 'upload.png', 120)
                ext = Path(orig_name).suffix.lower()
                if ext not in ('.png', '.jpg', '.jpeg', '.webp'):
                    ext = '.png'
                with LOCK:
                    j = load(job_id)
                    sb = j.get('ai_storyboard') or {}
                    if ttype == 'character':
                        chars = sb.get('characters') or []
                        idx = int(b.get('charIndex', 0))
                        if not (0 <= idx < len(chars)):
                            raise ValueError('Invalid charIndex')
                        item = chars[idx]
                        prefix = f'char-{idx + 1}'
                    else:
                        shots = sb.get('shots') or []
                        idx = int(b.get('shotIndex', 0))
                        if not (0 <= idx < len(shots)):
                            raise ValueError('Invalid shotIndex')
                        item = shots[idx]
                        prefix = f'shot-{idx + 1}'
                    vers = item.setdefault('imageVersions', [])
                    next_ver = max([int(v.get('version', 0)) for v in vers] + [0]) + 1
                    fname = f'{prefix}{ext}' if next_ver == 1 and not (JOBS / j['id'] / f'{prefix}{ext}').is_file() else f'{prefix}-v{next_ver}{ext}'
                    out_p = JOBS / j['id'] / fname
                    out_p.write_bytes(raw_bytes)
                    _ensure_thumb(out_p)
                    new_url = f"/media/{j['id']}/{fname}"
                    item['imageUrl'] = new_url
                    item['status'] = 'done'
                    item['errorMsg'] = None
                    item['activeVersion'] = next_ver
                    vers.append({
                        'version': next_ver,
                        'imageUrl': new_url,
                        'mode': 'upload',
                        'filename': orig_name,
                        'prompt': item.get('visualDescription', '') if ttype == 'character' else item.get('imagePrompt', ''),
                        'model': 'user-upload',
                        'seed': None,
                        'createdAt': time.time(),
                    })
                    save(j)
                return self.respond(200, j)

            if action == 'apply-proposal':
                regen_indices = []
                regen_items = []
                with LOCK:
                    j = load(job_id)
                    cidx = int(b.get('chatIndex', -1))
                    chat_list = j.get('chat') or []
                    if not (0 <= cidx < len(chat_list)) or not isinstance(chat_list[cidx].get('proposal'), dict):
                        raise ValueError('Proposal not found')
                    prop = chat_list[cidx]['proposal']
                    if prop.get('status') != 'pending':
                        raise ValueError('Proposal already processed')
                    sb = j.get('ai_storyboard') or {}
                    shots = sb.get('shots') or []
                    chars = sb.get('characters') or []
                    # Pre-flight validation: verify Stable Shot ID & Target Lock before mutating any shot
                    for op in (prop.get('ops') or []):
                        if op.get('op') not in ('update_shot', 'edit_shot', 'edit_motion_prompt'):
                            continue
                        sidx = int(op.get('shotIndex', -1))
                        if not (0 <= sidx < len(shots)):
                            raise ValueError(f'Rejected: invalid shotIndex {sidx}')
                        actual_sid = str(shots[sidx].get('shotId') or '').strip().upper()
                        op_sid = str(op.get('shotId') or '').strip().upper()
                        if op_sid != actual_sid:
                            raise ValueError(f"Rejected: Stable Shot ID mismatch for #{sidx + 1} (got '{op.get('shotId')}', expected '{shots[sidx].get('shotId')}')")
                        if op.get('expectedShotIndex') is not None and int(op['expectedShotIndex']) != sidx:
                            raise ValueError(f"Rejected: shotIndex {sidx} does not match locked target {op['expectedShotIndex']}")
                        if op.get('expectedShotId') and str(op['expectedShotId']).strip().upper() != actual_sid:
                            raise ValueError(f"Rejected: shotId '{actual_sid}' does not match locked target '{op['expectedShotId']}'")
                    applied_count = 0
                    for op in (prop.get('ops') or []):
                        op_name = op.get('op')
                        if op_name in ('update_character_bible', 'update_character', 'edit_character'):
                            cidx = -1
                            if op.get('charIndex') is not None:
                                cidx = int(op.get('charIndex', -1))
                            elif op.get('characterId'):
                                cidx = next((i for i, c in enumerate(chars) if c.get('id') == op.get('characterId')), -1)
                            elif op.get('characterName'):
                                cname_l = str(op.get('characterName')).strip().lower()
                                cidx = next((i for i, c in enumerate(chars) if str(c.get('name', '')).strip().lower() == cname_l), -1)
                            if not (0 <= cidx < len(chars)):
                                continue
                            ch = chars[cidx]
                            prev_c_img = ch.get('imageUrl')
                            new_desc = op.get('updatedDescription') or op.get('visualDescription') or op.get('imagePrompt')
                            if isinstance(new_desc, str) and new_desc.strip():
                                ch['visualDescription'] = new_desc.strip()
                            if isinstance(op.get('characterName'), str) and op['characterName'].strip():
                                ch['name'] = op['characterName'].strip()
                            applied_count += 1
                            if ch.get('roleType') != 'voice_only' and op.get('regenerate', True):
                                is_c_edit = bool(op.get('referenceImageUrl') or prev_c_img)
                                regen_items.append({
                                    'targetType': 'character',
                                    'charIndex': cidx,
                                    'mode': 'edit' if is_c_edit else 'generate',
                                    'referenceImageUrl': (op.get('referenceImageUrl') or prev_c_img) if is_c_edit else None,
                                })
                            continue
                        if op_name not in ('update_shot', 'edit_shot', 'edit_motion_prompt'):
                            continue
                        sidx = int(op.get('shotIndex', -1))
                        if not (0 <= sidx < len(shots)):
                            continue
                        sh = shots[sidx]
                        prev_img_url = sh.get('imageUrl')
                        if op_name == 'edit_motion_prompt':
                            # Preserve ActiveImage, imagePrompt, Stable Shot ID, sceneTitle, dialogueOrAction
                            if isinstance(op.get('i2vMotionPrompt'), str) and op['i2vMotionPrompt'].strip():
                                sh['i2vMotionPrompt'] = op['i2vMotionPrompt'].strip()
                                applied_count += 1
                            for fld in ('cameraAngle', 'cameraMovement'):
                                if isinstance(op.get(fld), str) and op[fld].strip():
                                    sh[fld] = op[fld].strip()
                        else:
                            for fld in ('sceneTitle', 'dialogueOrAction', 'imagePrompt', 'i2vMotionPrompt', 'cameraAngle', 'cameraMovement', 'productionType'):
                                if isinstance(op.get(fld), str) and op[fld].strip():
                                    sh[fld] = op[fld].strip()
                            if isinstance(op.get('characterIds'), list):
                                valid_vis = {c.get('id') for c in chars if c.get('id') and c.get('roleType') != 'voice_only'}
                                sh['characterIds'] = [cid for cid in op['characterIds'] if cid in valid_vis]
                            applied_count += 1
                        if op_name == 'edit_motion_prompt' or op.get('regenerateVideo'):
                            regen_items.append({
                                'targetType': 'video',
                                'shotIndex': sidx,
                            })
                        elif op.get('regenerate', True):
                            regen_indices.append(sidx)
                            is_edit = op_name == 'edit_shot' and (op.get('referenceImageUrl') or prev_img_url)
                            regen_items.append({
                                'targetType': 'shot',
                                'shotIndex': sidx,
                                'mode': 'edit' if is_edit else 'generate',
                                'referenceImageUrl': (op.get('referenceImageUrl') or prev_img_url) if is_edit else None,
                            })
                    if applied_count == 0:
                        raise ValueError('No changes were applied from proposal; storyboard was not modified')
                    prop['status'] = 'approved'
                    prop['approvedAt'] = time.time()
                    save(j)
                j['regenerate_indices'] = regen_indices
                j['regenerate_items'] = regen_items
                return self.respond(200, j)

            if action == 'cancel-proposal':
                with LOCK:
                    j = load(job_id)
                    cidx = int(b.get('chatIndex', -1))
                    chat_list = j.get('chat') or []
                    if 0 <= cidx < len(chat_list) and isinstance(chat_list[cidx].get('proposal'), dict):
                        chat_list[cidx]['proposal']['status'] = 'cancelled'
                        save(j)
                return self.respond(200, j)

            if action == 'timeline':
                tl = b.get('timeline')
                if not isinstance(tl, dict) or 'tracks' not in tl:
                    raise ValueError('Valid timeline required')
                exp_rev_raw = b.get('expectedRevision')
                exp_rev = int(exp_rev_raw) if exp_rev_raw is not None else None
                with LOCK:
                    j = load(job_id)
                    cur_rev = get_timeline_revision(j)
                    if exp_rev is not None and exp_rev != cur_rev:
                        raise StaleRevisionError(exp_rev, cur_rev)
                    new_rev = cur_rev + 1
                    j['timeline'] = tl
                    sync_timeline_revision(j, new_rev)
                    new_sig = hashlib.sha256(json.dumps(tl['tracks'], sort_keys=True).encode()).hexdigest()[:16]
                    if j.get('timeline_signature') and new_sig != j.get('timeline_signature'):
                        j['master_stale'] = True
                        if j.get('state') == 'APPROVED':
                            j['state'] = 'VERIFIED'
                    save(j)
                return self.respond(200, j)

            if action == 'assemble':
                j = assemble_shots(job_id, b.get('timeline'))
                return self.respond(200, j)

            if action == 'vfx':
                with LOCK:
                    j = load(job_id)
                j = generate_vfx_for_shot(j, b)
                return self.respond(200, j)

            with LOCK:
                j = load(job_id)
                if action == 'stage':
                    target = b.get('stage', '')
                    if target not in STAGES:
                        raise ValueError('Invalid stage')
                    if b.get('master_stale') is True:
                        j['master_stale'] = True
                        if j.get('state') == 'APPROVED':
                            j['state'] = 'VERIFIED'
                    if b.get('approve'):
                        if j['stage'] in ('CREATIVE_DRAFT', 'SCRIPT') and target == 'DIRECTOR':
                            sb_chk = j.get('ai_storyboard') or {}
                            shots_chk = sb_chk.get('shots') or []
                            exp_cnt = int(sb_chk.get('expectedShotCount') or 0)
                            if exp_cnt and len(shots_chk) < exp_cnt:
                                raise ValueError(f'Breakdown ยังไม่ครบ ({len(shots_chk)}/{exp_cnt} ช็อต) กรุณา Breakdown ใหม่ก่อนส่งต่อ Director')
                        j.setdefault('approvals', {})[j['stage']] = {'approvedAt': time.time(), 'by': OWNER}
                        if target == 'PRODUCTION' and (j.get('ai_storyboard') or {}).get('shots'):
                            build_storyboard_master_sheet(j)
                    j['stage'] = target
                    if target == 'MASTER' and j['state'] == 'VERIFIED' and not j.get('master_stale'):
                        j['state'] = 'APPROVED'
                        j['approved_at'] = time.time()
                    save(j)
                elif action == 'storyboard':
                    if j['state'] != 'STORYBOARD':
                        raise ValueError('Storyboard is locked')
                    scene = b.get('scenes')
                    if not isinstance(scene, list) or len(scene) < 1:
                        raise ValueError('At least one scene required')
                    j['scenes'] = [clean(v, 130) for v in scene]
                    if not all(j['scenes']):
                        raise ValueError('All scenes required')
                    writeframes(j)
                    save(j)
                elif action == 'shots':
                    if j['state'] != 'STORYBOARD':
                        raise ValueError('Storyboard is locked')
                    sb = j.get('ai_storyboard') or {'projectTitle': j['title'], 'characters': [], 'shots': []}
                    if isinstance(b.get('characters'), list):
                        sb['characters'] = b['characters']
                    if isinstance(b.get('shots'), list):
                        sb['shots'] = b['shots']
                        if len(sb['shots']) >= 1:
                            j['scenes'] = [
                                clean(f"{s.get('shotId') or f'SHOT {idx+1:02d}'} · {s.get('sceneTitle', '')} — {s.get('dialogueOrAction', '')}" if s.get('dialogueOrAction') else s.get('sceneTitle', f'Shot {idx+1}'), 130)
                                for idx, s in enumerate(sb['shots'])
                            ]
                            writeframes(j)
                    j['ai_storyboard'] = sb
                    save(j)
                elif action == 'render':
                    if j['state'] not in ('STORYBOARD', 'FAILED'):
                        raise ValueError('Already submitted')
                    if any(x['state'] == 'RENDERING' for x in alljobs()):
                        return self.respond(409, {'error': 'One render at a time'})
                    j.update(state='RENDERING', stage='PRODUCTION')
                    j.pop('error', None)
                    save(j)
                    threading.Thread(target=render, args=(j['id'],), daemon=True).start()
                else:
                    if j['state'] != 'VERIFIED':
                        raise ValueError('Only verified draft can be approved')
                    j.update(state='APPROVED', stage='MASTER', approved_at=time.time())
                    j.setdefault('approvals', {})['POST_PRODUCTION'] = {'approvedAt': time.time(), 'by': OWNER}
                    save(j)
                return self.respond(200, j)
        except StaleRevisionError as e:
            return self.respond(409, {'error': str(e), 'code': e.code, **e.details})
        except TimelineTxError as e:
            return self.respond(422, {'error': str(e), 'code': e.code, **e.details})
        except (ValueError, KeyError, FileNotFoundError, TypeError, json.JSONDecodeError, URLError, HTTPError) as e:
            return self.respond(400, {'error': str(e)})
        except RuntimeError as e:
            return self.respond(503, {'error': str(e)})

if __name__ == '__main__':
    for j in alljobs():
        if j['state'] == 'RENDERING':
            j.update(state='FAILED', stage='PRODUCTION', error='Interrupted by restart')
            save(j)
    ThreadingHTTPServer(('127.0.0.1', PREVIEW_PORT), H).serve_forever()
