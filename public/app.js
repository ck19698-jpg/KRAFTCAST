"use strict";
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let jobs = [], active = null, viewStage = 'SCRIPT', engineState = null;
let chatCollapsed = false, pollTimer = null, busy = false, compareMode = false;
let videoQueueActive = false, videoTargetQueue = [], tlSelectedIdx = 0, tlPlayingAll = false, vfxRaf = null, vfxShowCode = false;
let genActive = new Map(); // key -> startTimeMs
let genTickTimer = null;

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined && text !== null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
function clear(node) { node.replaceChildren(); return node; }
function btn(text, fn, cls = 'btn-outline') {
  const b = el('button', text, cls);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
function setBtnLoading(b, loadingText) {
  b.disabled = true;
  clear(b);
  b.append(el('span', undefined, 'spinner'), document.createTextNode(loadingText));
}
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = isErr ? 'err' : '';
  t.style.display = 'block';
  clearTimeout(t._tm);
  t._tm = setTimeout(() => { t.style.display = 'none'; }, 4500);
}
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(data.error || `HTTP ${res.status}`);
  return data;
}
function engBadge(group, labelPrefix) {
  const st = engineState?.statuses?.[group];
  const ready = Boolean(st?.ready);
  const txt = `${labelPrefix}: ${ready ? 'READY' : (st?.status || 'NOT CONNECTED')}`;
  return el('span', txt, 'badge ' + (ready ? 'ok' : 'err'));
}
function fmtElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}
function makeGenOverlay(key, label = 'GENERATING WITH MOSS...') {
  const ov = el('div', undefined, 'gen-overlay');
  const tEl = el('span', fmtElapsed(Date.now() - (genActive.get(key) || Date.now())), 'gen-timer');
  tEl.dataset.genTimer = key;
  ov.append(
    el('span', undefined, 'spinner lg'),
    el('strong', label),
    tEl,
    el('span', 'RTX 4060 Ti · hybrid offload (~2–3 นาที)', 'stage-sub')
  );
  return ov;
}
function startGenTicker() {
  if (genTickTimer) return;
  genTickTimer = setInterval(() => {
    if (!genActive.size) { clearInterval(genTickTimer); genTickTimer = null; return; }
    $$('[data-gen-timer]').forEach(node => {
      const st = genActive.get(node.dataset.genTimer);
      if (st) node.textContent = fmtElapsed(Date.now() - st);
    });
  }, 500);
}

async function loadAll(selectId) {
  const [eng, list] = await Promise.all([api('/api/engines'), api('/api/jobs')]);
  engineState = eng;
  jobs = list;
  const sel = clear($('#jobSelect'));
  if (!jobs.length) {
    sel.append(el('option', 'No projects yet'));
    active = null;
  } else {
    jobs.forEach(j => {
      const o = el('option', `${j.title} (v${j.version} · ${j.stage})`);
      o.value = j.id;
      sel.append(o);
    });
    const savedJob = localStorage.getItem('lk_last_job');
    const targetId = selectId || active?.id || new URL(location.href).searchParams.get('job') || savedJob || jobs[0].id;
    active = jobs.find(x => x.id === targetId) || jobs[0];
    sel.value = active.id;
    const savedStage = localStorage.getItem('lk_stage_' + active.id);
    viewStage = savedStage || active.stage || 'SCRIPT';
    try { localStorage.setItem('lk_last_job', active.id); } catch {}
    history.replaceState(null, '', '/?job=' + active.id);
  }
  renderWorkspace();
  schedulePoll();
}

$('#jobSelect').onchange = async e => {
  const id = e.target.value;
  if (!id) return;
  active = await api('/api/jobs/' + id);
  const savedStage = localStorage.getItem('lk_stage_' + active.id);
  viewStage = savedStage || active.stage || 'SCRIPT';
  try { localStorage.setItem('lk_last_job', active.id); } catch {}
  history.replaceState(null, '', '/?job=' + active.id);
  renderWorkspace();
  schedulePoll();
};

$('#newProjectBtn').onclick = () => {
  active = null;
  viewStage = 'SCRIPT';
  renderWorkspace();
};

$('#settingsBtn').onclick = openEngineSettings;

$$('#pipelineTabs .ptab').forEach(b => {
  b.onclick = () => {
    viewStage = b.dataset.stage;
    if (active?.id) {
      try { localStorage.setItem('lk_stage_' + active.id, viewStage); } catch {}
    }
    renderWorkspace();
  };
});

function schedulePoll() {
  clearTimeout(pollTimer);
  const anyVideoGen = Boolean(active?.ai_storyboard?.shots?.some(s => s.videoStatus === 'generating'));
  if (active?.state === 'RENDERING' || anyVideoGen) {
    const id = active.id;
    pollTimer = setTimeout(async () => {
      try {
        const prevShots = (active?.ai_storyboard?.shots || []).map(s => s.videoStatus);
        const prevState = active?.state;
        const j = await api('/api/jobs/' + id);
        if (active?.id !== id) return;
        active = j;
        if (j.state === 'VERIFIED' && prevState === 'RENDERING' && viewStage === 'PRODUCTION') {
          viewStage = 'POST_PRODUCTION';
          renderWorkspace();
          return;
        }
        if (viewStage === 'PRODUCTION' && prevState === j.state) {
          const newShots = j.ai_storyboard?.shots || [];
          newShots.forEach((s, idx) => {
            if (prevShots[idx] !== s.videoStatus) {
              rebuildProdShotCard(idx, s);
            } else if (s.videoStatus === 'generating') {
              const tEl = document.querySelector(`[data-vid-timer="${idx}"]`);
              if (tEl && s.videoStartedAt) tEl.textContent = fmtElapsed(Date.now() - s.videoStartedAt * 1000);
            }
          });
          if ((videoTargetQueue.length || videoQueueActive) && !newShots.some(s => s.videoStatus === 'generating')) {
            advanceVideoQueue();
          }
        } else {
          renderWorkspace();
        }
        schedulePoll();
      } catch (e) { toast(e.message, true); }
    }, 2200);
  }
}

function updateTopTabs() {
  const order = ['SCRIPT', 'CREATIVE_DRAFT', 'DIRECTOR', 'PRODUCTION', 'POST_PRODUCTION', 'MASTER'];
  const curIdx = active ? order.indexOf(active.stage || 'SCRIPT') : 0;
  $$('#pipelineTabs .ptab').forEach(b => {
    const idx = order.indexOf(b.dataset.stage);
    b.classList.toggle('active', b.dataset.stage === viewStage);
    b.classList.toggle('done', Boolean(active && idx < curIdx));
  });
}

let assistantWidth = Math.max(240, Math.min(640, Number(localStorage.getItem('lk_assistant_w') || 340)));

function attachAssistantControls(chatEl, titleEl, toggleBtn) {
  if (!chatCollapsed) chatEl.style.width = `${assistantWidth}px`;
  const resizer = el('div', undefined, 'chat-resizer');
  resizer.title = 'ลากเพื่อปรับขนาด Assistant';
  resizer.onmousedown = ev => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = chatEl.getBoundingClientRect().width;
    chatEl.classList.add('resizing');
    const onMove = mv => {
      const next = Math.max(240, Math.min(640, Math.round(startW + (startX - mv.clientX))));
      assistantWidth = next;
      chatEl.style.width = `${next}px`;
    };
    const onUp = () => {
      chatEl.classList.remove('resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      try { localStorage.setItem('lk_assistant_w', String(assistantWidth)); } catch {}
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  chatEl.prepend(resizer);
  toggleBtn.onclick = () => {
    chatCollapsed = !chatCollapsed;
    chatEl.classList.toggle('collapsed', chatCollapsed);
    chatEl.style.width = chatCollapsed ? '' : `${assistantWidth}px`;
    if (titleEl) titleEl.style.display = chatCollapsed ? 'none' : '';
    toggleBtn.textContent = chatCollapsed ? '◀' : '▶';
  };
}

function renderWorkspace() {
  updateTopTabs();
  const ws = clear($('#workspace'));
  if (!active && viewStage !== 'SCRIPT') {
    const wrap = el('div', undefined, 'stage-scroll');
    wrap.append(el('div', 'กรุณาสร้างโปรเจกต์ใหม่ที่แท็บ 01 Script หรือเลือกโปรเจกต์จากด้านบน', 'panel'));
    ws.append(wrap);
    return;
  }
  if (viewStage === 'SCRIPT') renderScriptStage(ws);
  else if (viewStage === 'CREATIVE_DRAFT') renderCreativeDraftStage(ws);
  else if (viewStage === 'DIRECTOR') renderDirectorStage(ws);
  else if (viewStage === 'PRODUCTION') renderProductionStage(ws);
  else if (viewStage === 'POST_PRODUCTION') renderPostProductionStage(ws);
  else renderMasterStage(ws);
}

/* ===== 01 SCRIPT ===== */
function renderScriptStage(ws) {
  const wrap = el('div', undefined, 'stage-scroll');
  const head = el('div', undefined, 'stage-header');
  const left = el('div');
  left.append(el('h1', '01 · Script & Production Brief'), el('div', 'เริ่มต้นโปรเจกต์ กำหนดบทและอัตราส่วนก่อนส่งเข้า Creative Draft', 'stage-sub'));
  const right = el('div', undefined, 'stage-actions');
  right.append(engBadge('text', 'Text Engine'));
  head.append(left, right);
  wrap.append(head);

  const panel = el('div', undefined, 'panel');
  const grid = el('div', undefined, 'form-grid');
  const titleInp = el('input'); titleInp.value = active?.title || ''; titleInp.placeholder = 'ชื่อโปรเจกต์ (เช่น Cyberpunk Bangkok)';
  const aspectSel = el('select');
  [['landscape', '16:9 Landscape'], ['portrait', '9:16 Portrait']].forEach(([v, t]) => {
    const o = el('option', t); o.value = v;
    if ((active?.portrait ? 'portrait' : 'landscape') === v) o.selected = true;
    aspectSel.append(o);
  });
  const f1 = el('div', undefined, 'field'); f1.append(el('label', 'Project Title'), titleInp);
  const f2 = el('div', undefined, 'field'); f2.append(el('label', 'Aspect Ratio'), aspectSel);
  grid.append(f1, f2);

  const briefTa = el('textarea');
  briefTa.value = active?.brief || '';
  briefTa.placeholder = 'เขียนบทหรือไอเดียเป็นฉากๆ (เช่น ฉาก 1: ..., ฉาก 2: ..., ฉาก 3: ..., ฉาก 4: ...)';
  const f3 = el('div', undefined, 'field'); f3.style.marginTop = '12px';
  f3.append(el('label', 'Script / Production Brief'), briefTa);
  panel.append(grid, f3);

  const acts = el('div', undefined, 'stage-actions');
  acts.style.marginTop = '14px';
  if (!active) {
    const createBtn = btn('สร้างโปรเจกต์ & อนุมัติเข้าสู่ Creative Draft →', async () => {
      if (!briefTa.value.trim()) return toast('กรุณากรอก Script / Brief ก่อน', true);
      setBtnLoading(createBtn, 'กำลังสร้างโปรเจกต์...');
      try {
        const created = await api('/api/jobs', {
          title: titleInp.value.trim() || briefTa.value.trim().split('\n')[0].slice(0, 60),
          brief: briefTa.value.trim(),
          portrait: aspectSel.value === 'portrait',
        });
        active = await api(`/api/jobs/${created.id}/stage`, { stage: 'CREATIVE_DRAFT', approve: true });
        toast('สร้าง Job และอนุมัติเข้าสู่ Creative Draft แล้ว');
        await loadAll(active.id);
      } catch (e) { toast(e.message, true); renderWorkspace(); }
    }, 'btn-primary');
    acts.append(createBtn);
  } else {
    acts.append(btn('✓ อนุมัติ Script → ส่งต่อ Creative Draft', async () => {
      active = await api(`/api/jobs/${active.id}/stage`, { stage: 'CREATIVE_DRAFT', approve: true });
      viewStage = 'CREATIVE_DRAFT';
      toast('อนุมัติ Script แล้ว');
      renderWorkspace();
    }, 'btn-green'));
  }
  panel.append(acts);
  wrap.append(panel);
  layout.append(wrap, buildDirectorChatDrawer());
  ws.append(layout);
}

/* ===== 02 CREATIVE DRAFT ===== */
function renderCreativeDraftStage(ws) {
  const wrap = el('div', undefined, 'stage-scroll');
  const head = el('div', undefined, 'stage-header');
  const left = el('div');
  left.append(el('h1', '02 · Creative Draft'), el('div', 'แตกบทเป็นโครงสร้างช็อต Character Bible และ Prompt ด้วย Text Generation Engine', 'stage-sub'));
  const right = el('div', undefined, 'stage-actions');
  right.append(engBadge('text', 'Text Engine'));
  head.append(left, right);
  wrap.append(head);

  const panel = el('div', undefined, 'panel');
  const sb = active.ai_storyboard || {};
  const grid = el('div', undefined, 'form-grid');
  const styleSel = el('select');
  [['cinematic', 'Cinematic Film (35mm)'], ['cyberpunk', 'Cyberpunk'], ['commercial', 'Warm Commercial'], ['anime', 'Modern Anime'], ['3d', '3D Stylized'], ['noir', 'Neo-Noir']].forEach(([v, t]) => {
    const o = el('option', t); o.value = v; if ((sb.styleId || 'cinematic') === v) o.selected = true; styleSel.append(o);
  });
  const i2vSel = el('select');
  [['general', 'General I2V'], ['kling', 'Kling AI'], ['veo', 'Google Veo'], ['wan', 'Wan 2.1 / Local'], ['runway', 'Runway Gen-3/4']].forEach(([v, t]) => {
    const o = el('option', t); o.value = v; if ((sb.i2vTarget || 'general') === v) o.selected = true; i2vSel.append(o);
  });
  const modeSel = el('select');
  [['caption', '4K Natural Caption'], ['layout_json', 'MOSS Native Layout JSON']].forEach(([v, t]) => {
    const o = el('option', t); o.value = v; if ((sb.mossPromptMode || 'caption') === v) o.selected = true; modeSel.append(o);
  });
  const f1 = el('div', undefined, 'field'); f1.append(el('label', 'Visual Style'), styleSel);
  const f2 = el('div', undefined, 'field'); f2.append(el('label', 'I2V Motion Target'), i2vSel);
  const f3 = el('div', undefined, 'field'); f3.append(el('label', 'MOSS Prompt Mode'), modeSel);
  grid.append(f1, f2, f3);
  panel.append(grid);

  const acts = el('div', undefined, 'stage-actions');
  acts.style.marginTop = '14px';
  const bdBtn = btn(active.ai_storyboard ? '✨ แตกบทใหม่ (AI Breakdown)' : '✨ แตกบทเป็นช็อต + Character Bible', async () => {
    setBtnLoading(bdBtn, 'กำลังแตกบทผ่าน LastCoRE Gateway...');
    try {
      active = await api(`/api/jobs/${active.id}/breakdown`, {
        styleId: styleSel.value, i2vTarget: i2vSel.value, mossPromptMode: modeSel.value,
      });
      toast('แตกบทเป็นช็อตสำเร็จและบันทึกลง Job Storage แล้ว');
      renderWorkspace();
    } catch (e) { toast(e.message, true); renderWorkspace(); }
  }, 'btn-primary');
  acts.append(bdBtn);

  acts.append(btn('✓ อนุมัติ Creative Draft → ส่งต่อ Director', async () => {
    active = await api(`/api/jobs/${active.id}/stage`, { stage: 'DIRECTOR', approve: true });
    viewStage = 'DIRECTOR';
    toast('อนุมัติ Creative Draft แล้ว เข้าสู่ห้อง Director');
    renderWorkspace();
  }, 'btn-green'));
  panel.append(acts);
  wrap.append(panel);

  if (active.ai_storyboard?.shots?.length) {
    const sum = el('div', undefined, 'panel');
    sum.append(el('div', `CREATIVE OUTLINE (${active.ai_storyboard.shots.length} SHOTS · ${active.ai_storyboard.characters?.length || 0} CHARACTERS)`, 'badge gold'));
    const list = el('div'); list.style.marginTop = '10px'; list.style.display = 'grid'; list.style.gap = '8px';
    active.ai_storyboard.shots.forEach((s, idx) => {
      const row = el('div'); row.style.padding = '8px 10px'; row.style.background = 'var(--bg2)'; row.style.borderRadius = '8px';
      row.append(el('strong', `SHOT 0${idx + 1} · ${s.sceneTitle} (${s.durationSec || 2}s)`), el('div', s.dialogueOrAction || '', 'stage-sub'));
      list.append(row);
    });
    sum.append(list);
    wrap.append(sum);
  }
  ws.append(wrap);
}

/* ===== 03 DIRECTOR (VISUAL-FIRST) ===== */
function thumbUrlFor(u, cb = '') {
  if (!u) return '';
  const sep = u.includes('?') ? '&' : '?';
  return `${u}${sep}thumb=1${cb ? '&t=' + cb : ''}`;
}
function shotDisplayLabel(s, idx) {
  const bNum = `#${idx + 1}`;
  const sid = (s?.shotId || '').trim();
  const defId = `SHOT ${String(idx + 1).padStart(2, '0')}`;
  return sid && sid !== defId ? `${bNum} · ${sid}` : (sid || defId);
}

function refreshDirectorCardsOnly() {
  if (viewStage !== 'DIRECTOR' || !active?.ai_storyboard) { renderWorkspace(); return; }
  const shots = active.ai_storyboard.shots || [];
  const chars = active.ai_storyboard.characters || [];
  if (lwBinTab === 'media') shots.forEach((s, idx) => {
    const key = `shot:${idx}`;
    const card = document.querySelector(`.shot-card[data-gen-key="${key}"]`);
    if (!card) return;
    const isGen = genActive.has(key);
    const qPos = genQueue.findIndex(q => q.jobId === active.id && q.key === key);
    const isQueued = qPos >= 0;
    card.classList.toggle('generating', isGen);
    const media = card.querySelector('.shot-media');
    if (media) {
      let ov = media.querySelector('.gen-overlay');
      if (isGen) {
        if (!ov) media.append(makeGenOverlay(key, `GENERATING ${shotDisplayLabel(s, idx)}...`));
      } else if (ov) {
        ov.remove();
      }
      if (s.imageUrl) {
        let im = media.querySelector('img');
        if (!im) {
          media.innerHTML = '';
          im = el('img'); im.alt = shotDisplayLabel(s, idx);
          im.loading = 'lazy'; im.src = thumbUrlFor(s.imageUrl, Date.now());
          media.append(im);
        } else {
          const baseSrc = (im.getAttribute('src') || '').split('?')[0];
          if (baseSrc !== s.imageUrl) im.src = thumbUrlFor(s.imageUrl, Date.now());
        }
      } else {
        const strongEl = media.querySelector('.empty-frame strong');
        const subEl = media.querySelector('.empty-frame .stage-sub');
        const gBtn = media.querySelector('.empty-frame button');
        if (strongEl) strongEl.textContent = isQueued ? `QUEUED #${qPos + 1}` : 'EMPTY FRAME';
        if (subEl) subEl.textContent = isQueued ? 'อยู่ในคิวรอสร้างภาพอัตโนมัติ' : 'คลิกการ์ดเพื่อแก้ Prompt หรือกดสร้างภาพ';
        if (gBtn) {
          gBtn.textContent = isQueued ? `⏳ รอคิว (#${qPos + 1})` : '🎨 สร้างภาพ MOSS';
          gBtn.className = isQueued ? 'btn-outline' : 'btn-primary';
          gBtn.disabled = isQueued;
        }
      }
    }
    const meta = card.querySelector('.shot-meta');
    if (meta) {
      const badges = meta.querySelectorAll('.badge');
      const stB = badges[badges.length - 1];
      if (stB) {
        stB.textContent = isGen ? 'GENERATING' : (isQueued ? `QUEUED #${qPos + 1}` : (s.status || 'idle').toUpperCase());
        stB.className = 'badge ' + ((isGen || isQueued) ? 'gold' : (s.status === 'done' ? 'ok' : s.status === 'error' ? 'err' : ''));
      }
      const vers = s.imageVersions || [];
      let vB = meta.querySelector('.ver-badge');
      if (vers.length) {
        if (!vB) {
          vB = el('span', '', 'badge ver-badge');
          meta.insertBefore(vB, stB);
        }
        vB.textContent = vers.length > 1 ? `v${s.activeVersion || vers.length} (${vers.length})` : `v${s.activeVersion || 1}`;
      }
    }
  });
  chars.forEach((c, idx) => {
    const key = `character:${idx}`;
    const card = document.querySelector(`.char-card[data-gen-key="${key}"]`);
    if (!card) return;
    const isGen = genActive.has(key);
    const qPos = genQueue.findIndex(q => q.jobId === active.id && q.key === key);
    const isQueued = qPos >= 0;
    card.classList.toggle('generating', isGen);
    const thumb = card.querySelector('.char-thumb');
    if (thumb) {
      let ov = thumb.querySelector('.gen-overlay');
      if (isGen) { if (!ov) thumb.append(makeGenOverlay(key, 'GENERATING REF...')); }
      else if (ov) ov.remove();
      if (c.imageUrl) {
        let im = thumb.querySelector('img');
        if (!im) { thumb.innerHTML = ''; im = el('img'); im.src = c.imageUrl + '?t=' + Date.now(); thumb.append(im); }
        else if ((im.getAttribute('src') || '').split('?')[0] !== c.imageUrl) im.src = c.imageUrl + '?t=' + Date.now();
      }
    }
    const gBtn = card.querySelector('.char-info button');
    if (gBtn) {
      gBtn.disabled = isGen || isQueued;
      gBtn.textContent = isGen ? 'Gen...' : (isQueued ? `รอคิว #${qPos + 1}` : 'Gen Ref');
    }
  });
}

function buildDirectorChatDrawer() {
  const chat = el('aside', undefined, 'director-chat' + (chatCollapsed ? ' collapsed' : ''));
  const chHead = el('div', undefined, 'chat-head');
  const chTitle = el('span', 'AI Director Chat', 'chat-title');
  const chToggle = btn(chatCollapsed ? '◀' : '▶', () => {}, 'btn-outline');
  chHead.append(chTitle, chToggle);
  attachAssistantControls(chat, chTitle, chToggle);
  const chBody = el('div', undefined, 'chat-body');
  const msgs = active.chat || [];
  if (!msgs.length) {
    chBody.append(el('div', 'ถามหรือสั่งปรับทิศทางภาพ มุมกล้อง หรือ Motion Prompt กับ AI Director ได้เลย เช่น "Shot 13 ปรับ Motion ให้กล้องแพนช้าๆ"', 'chat-msg director'));
  } else {
    msgs.forEach((m, mIdx) => {
      const box = el('div', undefined, 'chat-msg ' + (m.role === 'user' ? 'user' : 'director'));
      box.append(el('div', m.text));
      if (m.proposal && m.proposal.ops?.length) {
        const pBox = el('div', undefined, 'proposal-box');
        const shotTags = m.proposal.ops.map(o => {
          if (['update_character_bible', 'update_character', 'edit_character'].includes(o.op)) {
            return `Character: ${o.characterName || o.characterId || 'Bible'}`;
          }
          return `#${Number(o.shotIndex) + 1}${o.shotId ? ' (' + o.shotId + ')' : ''}`;
        }).join(', ');
        pBox.append(el('div', `ข้อเสนอแก้ไข: ${shotTags}`, 'badge gold'));
        const charById = Object.fromEntries((active.ai_storyboard?.characters || []).map(c => [c.id, c.name]));
        m.proposal.ops.forEach(o => {
          const item = el('div');
          item.style.cssText = 'margin-top:6px;padding:6px 8px;border:1px solid rgba(255,255,255,.08);border-radius:6px;font-size:11px;line-height:1.45';
          if (['update_character_bible', 'update_character', 'edit_character'].includes(o.op)) {
            item.append(el('div', `Character Bible · ${o.characterName || o.characterId || ''} [EDIT/GEN]`));
            if (o.changeSummary) item.append(el('div', `• เปลี่ยน: ${o.changeSummary}`));
            const desc = o.updatedDescription || o.visualDescription;
            if (desc) {
              const pr = el('div');
              pr.style.cssText = 'margin-top:4px;opacity:.85';
              pr.append(el('span', 'Visual (EN): '), el('code', desc));
              item.append(pr);
            }
          } else if (o.op === 'edit_motion_prompt' || o.regenerateVideo) {
            item.append(el('div', `Target: #${Number(o.shotIndex) + 1} (${o.shotId || ''}) [EDIT MOTION PROMPT]`));
            if (o.refShotIndex !== undefined && o.refShotIndex !== null) {
              item.append(el('div', `• Reference (อ้างอิง): #${Number(o.refShotIndex) + 1} (${o.refShotId || ''})`));
            }
            if (o.changeSummary) item.append(el('div', `• เปลี่ยน: ${o.changeSummary}`));
            if (o.preservedContext) item.append(el('div', `• รักษาไว้: ${o.preservedContext}`));
            if (o.i2vMotionPrompt) {
              const pr = el('div');
              pr.style.cssText = 'margin-top:4px;opacity:.85';
              pr.append(el('span', 'I2V Motion (EN): '), el('code', o.i2vMotionPrompt));
              item.append(pr);
            }
          } else {
            const cNames = (o.characterIds || []).map(cid => charById[cid] || cid).join(', ') || '—';
            const modeTag = o.op === 'edit_shot' ? 'EDIT จากภาพเดิม' : 'GEN ใหม่';
            item.append(el('div', `Target: #${Number(o.shotIndex) + 1} (${o.shotId || ''}) [${modeTag}] · ตัวละคร: ${cNames}`));
            if (o.refShotIndex !== undefined && o.refShotIndex !== null) {
              item.append(el('div', `• Reference (อ้างอิง): #${Number(o.refShotIndex) + 1} (${o.refShotId || ''})`));
            }
            if (o.op === 'edit_shot' && o.referenceImageUrl) item.append(el('div', `• Input Image: ${o.referenceImageUrl.split('/').pop()} → Output: Shot #${Number(o.shotIndex) + 1}`));
            if (o.changeSummary) item.append(el('div', `• เปลี่ยน: ${o.changeSummary}`));
            if (o.preservedContext) item.append(el('div', `• รักษาไว้: ${o.preservedContext}`));
            if (o.imagePrompt) {
              const pr = el('div');
              pr.style.cssText = 'margin-top:4px;opacity:.85';
              pr.append(el('span', 'Prompt (EN): '), el('code', o.imagePrompt));
              item.append(pr);
            }
          }
          pBox.append(item);
        });
        if (m.proposal.status === 'pending') {
          const pActs = el('div', undefined, 'stage-actions');
          pActs.style.marginTop = '6px';
          const appBtn = btn('✓ อนุมัติ & เจนใหม่', async () => {
            setBtnLoading(appBtn, 'กำลังอนุมัติ...');
            try {
              const res = await api(`/api/jobs/${active.id}/apply-proposal`, { chatIndex: mIdx });
              active = res;
              toast(`อนุมัติแก้ไข ${shotTags} แล้ว กำลังเข้าคิว...`);
              renderWorkspace();
              const rItems = (res.regenerate_items && res.regenerate_items.length)
                ? res.regenerate_items
                : (res.regenerate_indices || []).map(sIdx => ({ targetType: 'shot', shotIndex: sIdx, mode: 'generate' }));
              const vidTargets = [];
              for (const it of rItems) {
                if (it.targetType === 'video') {
                  if (!vidTargets.includes(it.shotIndex) && !videoTargetQueue.includes(it.shotIndex)) {
                    vidTargets.push(it.shotIndex);
                  }
                } else if (it.targetType === 'character') {
                  triggerImageGen('character', it.charIndex, { mode: it.mode, referenceImageUrl: it.referenceImageUrl });
                } else {
                  triggerImageGen('shot', it.shotIndex, { mode: it.mode, referenceImageUrl: it.referenceImageUrl });
                }
              }
              if (vidTargets.length) {
                videoTargetQueue.push(...vidTargets);
                await advanceVideoQueue();
              }
            } catch (e) { toast(e.message, true); appBtn.disabled = false; appBtn.textContent = '✓ อนุมัติ & เจนใหม่'; }
          }, 'btn-green');
          const canBtn = btn('✕ ยกเลิก', async () => {
            active = await api(`/api/jobs/${active.id}/cancel-proposal`, { chatIndex: mIdx });
            toast('ยกเลิกข้อเสนอแล้ว');
            renderWorkspace();
          }, 'btn-outline');
          pActs.append(appBtn, canBtn);
          pBox.append(pActs);
        } else {
          pBox.append(el('span', m.proposal.status === 'approved' ? '✓ อนุมัติ & ส่งเจนแล้ว' : '✕ ยกเลิกแล้ว', 'badge ' + (m.proposal.status === 'approved' ? 'ok' : 'err')));
        }
        box.append(pBox);
      }
      chBody.append(box);
    });
  }
  const chFoot = el('div', undefined, 'chat-foot');
  const chInp = el('input'); chInp.placeholder = 'สั่ง AI Director...';
  const chBtn = btn('ส่ง', async () => {
    const txt = chInp.value.trim();
    if (!txt || busy) return;
    busy = true; chInp.disabled = true; setBtnLoading(chBtn, '...');
    try {
      await sendAssistantMessage(txt);
      chInp.value = '';
      renderWorkspace();
    } catch (e) { toast(e.message, true); renderWorkspace(); }
    finally { busy = false; }
  }, 'btn-primary');
  chInp.onkeydown = e => { if (e.key === 'Enter') chBtn.click(); };
  chFoot.append(chInp, chBtn);
  chat.append(chHead, chBody, chFoot);
  return chat;
}

function renderDirectorStage(ws) {
  const layout = el('div', undefined, 'director-layout');
  const main = el('div', undefined, 'director-main');

  const head = el('div', undefined, 'stage-header');
  const left = el('div');
  left.append(
    el('h1', active.title),
    el('div', `Visual Storyboard · ${(active.ai_storyboard?.shots || active.scenes).length} Shots · ${active.portrait ? '9:16' : '16:9'}`, 'stage-sub')
  );
  const right = el('div', undefined, 'stage-actions');
  right.append(
    engBadge('image', 'Image'),
    btn('+ Add Shot', addNewShot, 'btn-outline'),
    btn('🎨 Generate All (MOSS)', generateAllShots, 'btn-outline'),
    btn('📦 ดาวน์โหลดภาพทั้งหมด (.zip)', () => {
      const a = document.createElement('a');
      a.href = `/api/jobs/${active.id}/download-images.zip`;
      a.download = `${active.title || 'storyboard'}-images.zip`;
      document.body.appendChild(a); a.click(); a.remove();
    }, 'btn-outline'),
    btn('✓ อนุมัติ & ส่งต่อ Production →', async () => {
      active = await api(`/api/jobs/${active.id}/stage`, { stage: 'PRODUCTION', approve: true });
      viewStage = 'PRODUCTION';
      toast('อนุมัติ Storyboard แล้ว ส่งต่อไปยัง Production');
      renderWorkspace();
    }, 'btn-green')
  );
  head.append(left, right);
  main.append(head);

  // Character Bible Cards (Compact Visual Cards with Reference Image)
  const chars = active.ai_storyboard?.characters || [];
  const cHead = el('div', undefined, 'stage-actions');
  cHead.style.marginBottom = '10px';
  cHead.append(
    el('span', `CHARACTER BIBLE (${chars.length})`, 'badge gold'),
    btn('+ Add Character', addNewCharacter, 'btn-outline')
  );
  main.append(cHead);
  if (chars.length) {
    const strip = el('div', undefined, 'char-strip');
    chars.forEach((c, idx) => {
      const genKey = `character:${idx}`;
      const isGen = genActive.has(genKey);
      const qPos = genQueue.findIndex(q => q.jobId === active.id && q.key === genKey);
      const isQueued = qPos >= 0;
      const isVo = c.roleType === 'voice_only';
      const card = el('div', undefined, 'char-card' + (isGen ? ' generating' : ''));
      card.dataset.genKey = genKey;
      card.onclick = () => { if (!isGen) openCharModal(idx, chars); };
      const thumb = el('div', undefined, 'char-thumb');
      if (c.imageUrl && !isVo) {
        const img = el('img'); img.loading = 'lazy'; img.src = thumbUrlFor(c.imageUrl, Date.now()); img.alt = c.name;
        thumb.append(img);
        const cVers = c.imageVersions || [];
        const cActVer = c.activeVersion || cVers.length || 1;
        thumb.append(el('span', cVers.length > 1 ? `v${cActVer} (${cVers.length})` : `v${cActVer}`, 'ver-badge'));
      } else {
        const emp = el('div', undefined, 'empty-frame');
        emp.append(el('strong', isVo ? 'VOICE OVER' : 'NO REF IMAGE'));
        thumb.append(emp);
      }
      if (isGen) thumb.append(makeGenOverlay(genKey, 'GENERATING REF...'));
      const info = el('div', undefined, 'char-info');
      if (isVo) {
        info.append(el('div', c.name, 'char-name'), el('span', 'Voice Only', 'badge'));
      } else {
        const gBtn = btn(isGen ? 'Generating...' : (isQueued ? `รอคิว #${qPos + 1}` : 'Gen Ref'), async e => {
          e.stopPropagation();
          await triggerImageGen('character', idx);
        }, 'btn-outline');
        if (isGen) setBtnLoading(gBtn, 'Gen...');
        else if (isQueued) gBtn.disabled = true;
        info.append(el('div', c.name, 'char-name'), gBtn);
      }
      card.append(thumb, info);
      strip.append(card);
    });
    main.append(strip);
  }

  // Visual Storyboard Grid (Image, Shot #, Duration, Status ONLY)
  const shots = active.ai_storyboard?.shots || active.scenes.map((sc, i) => ({
    id: `legacy-${i}`, shotNumber: i + 1, sceneTitle: sc, cameraAngle: 'Medium Shot', cameraMovement: 'Static',
    dialogueOrAction: sc, imagePrompt: '', mossLayoutJson: '', negativePrompt: '', i2vMotionPrompt: '',
    durationSec: 2, imageUrl: null, status: 'idle',
  }));

  const grid = el('div', undefined, 'shot-grid');
  shots.forEach((s, idx) => {
    const genKey = `shot:${idx}`;
    const isGen = genActive.has(genKey);
    const qPos = genQueue.findIndex(q => q.jobId === active.id && q.key === genKey);
    const isQueued = qPos >= 0;
    const card = el('div', undefined, 'shot-card' + (isGen ? ' generating' : ''));
    card.dataset.genKey = genKey;
    card.onclick = () => { if (!isGen) openShotModal(idx, shots); };
    const media = el('div', undefined, 'shot-media' + (active.portrait ? ' portrait' : ''));
    if (s.imageUrl) {
      const img = el('img'); img.loading = 'lazy'; img.src = thumbUrlFor(s.imageUrl, Date.now()); img.alt = shotDisplayLabel(s, idx);
      media.append(img);
    } else {
      const emp = el('div', undefined, 'empty-frame');
      emp.append(
        el('strong', isQueued ? `QUEUED #${qPos + 1}` : 'EMPTY FRAME'),
        el('span', isQueued ? 'อยู่ในคิวรอสร้างภาพอัตโนมัติ' : 'คลิกการ์ดเพื่อแก้ Prompt หรือกดสร้างภาพ', 'stage-sub')
      );
      const gBtn = btn(isQueued ? `⏳ รอคิว (#${qPos + 1})` : '🎨 สร้างภาพ MOSS', async e => {
        e.stopPropagation();
        await triggerImageGen('shot', idx);
      }, isQueued ? 'btn-outline' : 'btn-primary');
      if (isQueued) gBtn.disabled = true;
      emp.append(gBtn);
      media.append(emp);
    }
    if (isGen) media.append(makeGenOverlay(genKey, `GENERATING ${shotDisplayLabel(s, idx)}...`));
    const stLabel = isGen ? 'GENERATING' : (isQueued ? `QUEUED #${qPos + 1}` : (s.status || 'idle').toUpperCase());
    const stCls = (isGen || isQueued) ? 'gold' : (s.status === 'done' ? 'ok' : s.status === 'error' ? 'err' : '');
    const meta = el('div', undefined, 'shot-meta');
    const vers = s.imageVersions || [];
    meta.append(
      el('span', shotDisplayLabel(s, idx), 'shot-num'),
      el('span', `${s.durationSec || 2}s`, 'shot-dur')
    );
    if (s.productionType && s.productionType !== 'generative_video') {
      const ptMap = { motion_graphics: ['MOTION', 'gold'], hybrid: ['HYBRID', 'gold'], existing_footage: ['FOOTAGE', 'ok'] };
      const [ptLbl, ptCls] = ptMap[s.productionType] || [s.productionType.toUpperCase(), ''];
      meta.append(el('span', ptLbl, 'badge ' + ptCls));
    }
    if (vers.length) {
      meta.append(el('span', vers.length > 1 ? `v${s.activeVersion || vers.length} (${vers.length})` : `v${s.activeVersion || 1}`, 'badge ver-badge'));
    }
    meta.append(el('span', stLabel, 'badge ' + stCls));
    if (s.imageUrl) {
      const dlB = btn('⬇', e => {
        e.stopPropagation();
        const a = document.createElement('a');
        a.href = `${s.imageUrl}?download=1`;
        a.download = `${shotDisplayLabel(s, idx)}.png`;
        document.body.appendChild(a); a.click(); a.remove();
      }, 'btn-outline');
      dlB.style.cssText = 'padding:1px 6px;font-size:11px;margin-left:auto';
      dlB.title = 'ดาวน์โหลดรูปขนาดจริง (Full-Res)';
      meta.append(dlB);
    }
    card.append(media, meta);
    grid.append(card);
  });
  main.append(grid);
  layout.append(main);

  layout.append(buildDirectorChatDrawer());
  ws.append(layout);
}

let genQueue = [];
let genQueueRunning = false;

async function processImageGenQueue() {
  if (genQueueRunning) return;
  genQueueRunning = true;
  try {
    while (genQueue.length) {
      const item = genQueue.shift();
      const { jobId, targetType, index, key, opts = {} } = item;
      genActive.set(key, Date.now());
      startGenTicker();
      refreshDirectorCardsOnly();
      toast(opts.mode === 'edit' ? `กำลังแก้ไขภาพ (${targetType} #${index + 1}) ด้วย Moss-Image-Edit...` : `กำลังสร้างภาพ (${targetType} #${index + 1}) ด้วย MOSS-Image 5B...`);
      try {
        const payload = targetType === 'shot'
          ? { targetType: 'shot', shotIndex: index, ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.referenceImageUrl ? { referenceImageUrl: opts.referenceImageUrl } : {}) }
          : { targetType: 'character', charIndex: index, ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.referenceImageUrl ? { referenceImageUrl: opts.referenceImageUrl } : {}) };
        const updated = await api(`/api/jobs/${jobId}/generate-image`, payload);
        if (active && active.id === jobId) active = updated;
        toast(`สร้างภาพจริงสำเร็จ (${targetType} #${index + 1})`);
      } catch (e) {
        toast(e.message, true);
      } finally {
        genActive.delete(key);
        refreshDirectorCardsOnly();
      }
    }
  } finally {
    genQueueRunning = false;
  }
}

async function triggerImageGen(targetType, index, opts = {}) {
  const jobId = active?.id;
  if (!jobId) return;
  const key = `${targetType}:${index}`;
  if (genActive.has(key) || genQueue.some(q => q.jobId === jobId && q.key === key)) {
    return toast(`${targetType} #${index + 1} กำลังทำหรืออยู่ในคิวแล้ว`);
  }
  genQueue.push({ jobId, targetType, index, key, opts });
  if (genQueueRunning || genActive.size > 0) {
    toast(`เพิ่ม ${targetType} #${index + 1} เข้าคิวแล้ว (ลำดับที่ ${genQueue.length})`);
    refreshDirectorCardsOnly();
  }
  processImageGenQueue();
}

async function generateAllShots() {
  const shots = active.ai_storyboard?.shots || [];
  if (!shots.length) return toast('กรุณาแตกบทใน Creative Draft ก่อน', true);
  const pending = shots.map((s, i) => ({ s, i })).filter(({ s }) => !(s.status === 'done' && s.imageUrl));
  if (!pending.length) return toast('สร้างภาพครบทุกช็อตแล้ว (คลิกการ์ดเพื่อสร้างใหม่เฉพาะช็อต)');
  toast(`กำลังเข้าคิวสร้างภาพที่เหลือ ${pending.length} ช็อต (ข้ามช็อตที่สร้างเสร็จแล้ว)`);
  for (const { i } of pending) {
    triggerImageGen('shot', i);
  }
}

async function addNewCharacter() {
  const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots: [] };
  sb.characters = sb.characters || [];
  const n = sb.characters.length + 1;
  sb.characters.push({
    id: `char-${Date.now()}`,
    name: `Character ${n}`,
    visualDescription: '',
    imageUrl: null,
    status: 'idle',
  });
  active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots || [] });
  toast(`เพิ่มตัวละครที่ ${n} แล้ว`);
  renderWorkspace();
  openCharModal(sb.characters.length - 1, active.ai_storyboard.characters);
}

function openCharModal(idx, chars) {
  const c = chars[idx];
  const body = clear($('#shotModalBody'));
  const head = el('div', undefined, 'modal-head');
  head.append(el('h2', `Character Bible · ${c.name || 'Character'}`), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
  body.append(head);

  if (c.imageUrl) {
    const img = el('img', undefined, 'modal-preview'); img.src = c.imageUrl + '?t=' + Date.now();
    body.append(img);
  } else {
    const emp = el('div', undefined, 'panel');
    emp.append(el('div', 'EMPTY STATE · ยังไม่มีภาพ Reference ตัวละคร', 'badge err'));
    body.append(emp);
  }
  const cVers = c.imageVersions || [];
  if (cVers.length) {
    const vHead = el('div', `CHARACTER VERSION HISTORY (${cVers.length}) · คลิกเพื่อสลับ Active Image`, 'badge gold');
    vHead.style.marginTop = '10px';
    const vStrip = el('div', undefined, 'ver-strip');
    cVers.forEach(v => {
      const isAct = (c.activeVersion === v.version) || (c.imageUrl === v.imageUrl);
      const vCard = el('div', undefined, 'ver-item' + (isAct ? ' active' : ''));
      const vim = el('img'); vim.loading = 'lazy'; vim.src = thumbUrlFor(v.imageUrl, v.createdAt || '');
      const vLbl = el('div', `v${v.version}${v.mode === 'upload' ? ' · UP' : ''}${isAct ? ' · ACTIVE' : ''}`, 'ver-lbl');
      vCard.title = `v${v.version} | ${v.mode || 'generate'} | Model: ${v.model || '-'}`;
      vCard.append(vim, vLbl);
      vCard.onclick = async () => {
        active = await api(`/api/jobs/${active.id}/select-version`, { targetType: 'character', charIndex: idx, version: v.version });
        toast(`เปลี่ยนภาพตัวละครเป็น v${v.version} แล้ว`);
        renderWorkspace();
        openCharModal(idx, active.ai_storyboard.characters);
      };
      vStrip.append(vCard);
    });
    body.append(vHead, vStrip);
  }

  const fName = el('input'); fName.value = c.name || '';
  const fRole = el('select');
  [['visual', 'Visual Character (มีตัวตนในภาพ)'], ['voice_only', 'Voice Over Only (ไม่มีภาพตัวตน)']].forEach(([v, l]) => {
    const o = el('option', l); o.value = v; if ((c.roleType || 'visual') === v) o.selected = true; fRole.append(o);
  });
  const fDesc = el('textarea'); fDesc.value = c.visualDescription || ''; fDesc.placeholder = 'English visual description for MOSS character prompt composition...';
  const f1 = el('div', undefined, 'field'); f1.append(el('label', 'Character Name'), fName);
  const fR = el('div', undefined, 'field'); fR.style.marginTop = '10px'; fR.append(el('label', 'Role Type'), fRole);
  const f2 = el('div', undefined, 'field'); f2.style.marginTop = '10px'; f2.append(el('label', 'Visual / Text Reference'), fDesc);
  body.append(f1, fR, f2);

  const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '16px';
  acts.append(
    btn('💾 บันทึกตัวละคร', async () => {
      c.name = fName.value.trim() || `Character ${idx + 1}`;
      c.roleType = fRole.value;
      c.visualDescription = fDesc.value.trim();
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: chars, shots: [] };
      sb.characters = chars;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots || [] });
      $('#shotModal').style.display = 'none';
      toast('บันทึก Character Bible ลง Job Storage แล้ว');
      renderWorkspace();
    }, 'btn-primary')
  );
  if ((c.roleType || 'visual') !== 'voice_only') {
    acts.append(btn('🎨 สร้างภาพ Reference (MOSS)', async () => {
      c.name = fName.value.trim() || `Character ${idx + 1}`;
      c.roleType = fRole.value;
      c.visualDescription = fDesc.value.trim();
      if (c.roleType === 'voice_only') return toast('บทบาท Voice Over ไม่ต้องสร้างภาพ Reference', true);
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: chars, shots: [] };
      sb.characters = chars;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots || [] });
      $('#shotModal').style.display = 'none';
      await triggerImageGen('character', idx);
    }, 'btn-green'));
  }
  if ((c.roleType || 'visual') !== 'voice_only') {
    const upInp = document.createElement('input');
    upInp.type = 'file'; upInp.accept = 'image/png,image/jpeg,image/webp'; upInp.style.display = 'none';
    upInp.onchange = () => {
      const file = upInp.files?.[0];
      if (!file) return;
      const fr = new FileReader();
      fr.onload = async () => {
        try {
          active = await api(`/api/jobs/${active.id}/upload-image`, {
            targetType: 'character', charIndex: idx, filename: file.name, dataUrl: fr.result,
          });
          toast(`อัปโหลดภาพตัวละคร (${file.name}) เป็นเวอร์ชันใหม่แล้ว`);
          renderWorkspace();
          openCharModal(idx, active.ai_storyboard.characters);
        } catch (e) { toast(e.message, true); }
      };
      fr.readAsDataURL(file);
    };
    body.append(upInp);
    acts.append(btn('📤 อัปโหลดรูป', () => upInp.click(), 'btn-outline'));
  }
  acts.append(btn('🗑 ลบตัวละคร', async () => {
    chars.splice(idx, 1);
    const sb = active.ai_storyboard || { projectTitle: active.title, characters: chars, shots: [] };
    sb.characters = chars;
    active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots || [] });
    $('#shotModal').style.display = 'none';
    toast('ลบตัวละครแล้ว');
    renderWorkspace();
  }, 'btn-outline'));
  body.append(acts);
  $('#shotModal').style.display = 'flex';
}

async function addNewShot() {
  const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots: [] };
  const n = sb.shots.length + 1;
  sb.shots.push({
    id: `shot-${Date.now()}`, shotNumber: n, sceneTitle: `Shot ${n}`,
    cameraAngle: 'Medium Shot', cameraMovement: 'Static', dialogueOrAction: '',
    imagePrompt: '', mossLayoutJson: '', negativePrompt: 'motion blur, blurry, low quality',
    i2vMotionPrompt: '', durationSec: 2, referenceNote: '', imageUrl: null, status: 'idle',
  });
  active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
  toast(`เพิ่ม Shot ${n} แล้ว`);
  renderWorkspace();
}

function openShotModal(idx, shots) {
  const s = shots[idx];
  const body = clear($('#shotModalBody'));
  const head = el('div', undefined, 'modal-head');
  head.append(el('h2', `Shot Editor · ${shotDisplayLabel(s, idx)}`), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
  body.append(head);

  if (s.imageUrl) {
    const img = el('img', undefined, 'modal-preview'); img.src = s.imageUrl + '?t=' + Date.now();
    body.append(img);
  } else {
    const emp = el('div', undefined, 'panel');
    emp.append(el('div', 'EMPTY STATE · ยังไม่มีภาพจาก Image Engine', 'badge err'));
    body.append(emp);
  }

  // Image Version History Strip (click any version to set as Active Image immediately)
  const vers = s.imageVersions || [];
  if (vers.length) {
    const vHead = el('div', `IMAGE VERSION HISTORY (${vers.length}) · คลิกเพื่อสลับ Active Image`, 'badge gold');
    vHead.style.marginTop = '10px';
    const vStrip = el('div', undefined, 'ver-strip');
    vers.forEach(v => {
      const isAct = (s.activeVersion === v.version) || (s.imageUrl === v.imageUrl);
      const vCard = el('div', undefined, 'ver-item' + (isAct ? ' active' : ''));
      const vim = el('img'); vim.loading = 'lazy'; vim.src = thumbUrlFor(v.imageUrl, v.createdAt || '');
      const vLbl = el('div', `v${v.version}${isAct ? ' · ACTIVE' : ''}`, 'ver-lbl');
      vCard.title = `v${v.version} | Model: ${v.model || '-'} | Seed: ${v.seed || '-'}\nPrompt: ${(v.prompt || '').slice(0, 140)}`;
      vCard.append(vim, vLbl);
      vCard.onclick = async () => {
        active = await api(`/api/jobs/${active.id}/select-version`, { shotIndex: idx, version: v.version });
        toast(`เปลี่ยน Active Image เป็น v${v.version} แล้ว`);
        refreshDirectorCardsOnly();
        openShotModal(idx, active.ai_storyboard.shots);
      };
      vStrip.append(vCard);
    });
    body.append(vHead, vStrip);
  }

  const fTitle = el('input'); fTitle.value = s.sceneTitle || '';
  const fDur = el('input'); fDur.type = 'number'; fDur.min = '1'; fDur.value = s.durationSec || 2;
  const fAngle = el('input'); fAngle.value = s.cameraAngle || '';
  const fMove = el('input'); fMove.value = s.cameraMovement || '';
  const fDlg = el('textarea'); fDlg.value = s.dialogueOrAction || '';
  const fPrompt = el('textarea'); fPrompt.value = s.imagePrompt || '';
  const fLayout = el('textarea'); fLayout.value = s.mossLayoutJson || '';
  const fNeg = el('input'); fNeg.value = s.negativePrompt || '';
  const fI2V = el('textarea'); fI2V.value = s.i2vMotionPrompt || '';
  const fRef = el('input'); fRef.value = s.referenceNote || ''; fRef.placeholder = 'Reference / Continuity note';
  const fProdType = el('select');
  [
    ['generative_video', 'Generative Video (I2V AI)'],
    ['motion_graphics', 'Motion Graphics (Remotion/HF Full Scene)'],
    ['hybrid', 'Hybrid (Footage + Motion Overlay)'],
    ['existing_footage', 'Existing Footage (ใช้ฟุตเทจเดิม)'],
  ].forEach(([v, l]) => { const o = el('option', l); o.value = v; fProdType.append(o); });
  fProdType.value = s.productionType || 'generative_video';

  const g = el('div', undefined, 'form-grid');
  [
    ['Scene Title', fTitle], ['Duration (sec)', fDur],
    ['Production Type', fProdType], ['Camera Angle', fAngle],
    ['Camera Movement', fMove], ['Negative Prompt', fNeg],
    ['Reference Note', fRef],
  ].forEach(([l, inp]) => {
    const f = el('div', undefined, 'field'); f.append(el('label', l), inp); g.append(f);
  });
  body.append(g);

  const visChars = (active.ai_storyboard?.characters || []).filter(c => c.roleType !== 'voice_only');
  const selCharIds = new Set(s.characterIds || []);
  if (visChars.length) {
    const cField = el('div', undefined, 'field'); cField.style.marginTop = '10px';
    cField.append(el('label', 'Characters in this Shot (ประกอบเข้า Image Prompt อัตโนมัติ)'));
    const cWrap = el('div', undefined, 'char-pick');
    visChars.forEach(c => {
      const lb = el('label'); lb.style.cssText = 'display:inline-flex;align-items:center;gap:5px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;cursor:pointer;font-size:12px';
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = selCharIds.has(c.id);
      cb.onchange = () => { if (cb.checked) selCharIds.add(c.id); else selCharIds.delete(c.id); };
      lb.append(cb, el('span', c.name));
      cWrap.append(lb);
    });
    cField.append(cWrap);
    body.append(cField);
  }

  [
    ['Dialogue / Action', fDlg],
    ['Image Prompt (MOSS-Image 5B)', fPrompt],
    ['MOSS Native Layout JSON', fLayout],
    ['I2V Motion Prompt', fI2V],
  ].forEach(([l, ta]) => {
    const f = el('div', undefined, 'field'); f.style.marginTop = '10px';
    f.append(el('label', l), ta);
    body.append(f);
  });

  const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '16px';
  const sUpInp = document.createElement('input');
  sUpInp.type = 'file'; sUpInp.accept = 'image/png,image/jpeg,image/webp'; sUpInp.style.display = 'none';
  sUpInp.onchange = () => {
    const file = sUpInp.files?.[0];
    if (!file) return;
    const fr = new FileReader();
    fr.onload = async () => {
      try {
        active = await api(`/api/jobs/${active.id}/upload-image`, {
          targetType: 'shot', shotIndex: idx, filename: file.name, dataUrl: fr.result,
        });
        toast(`อัปโหลดภาพ Shot #${idx + 1} (${file.name}) เป็นเวอร์ชันใหม่แล้ว`);
        refreshDirectorCardsOnly();
        openShotModal(idx, active.ai_storyboard.shots);
      } catch (e) { toast(e.message, true); }
    };
    fr.readAsDataURL(file);
  };
  body.append(sUpInp);
  acts.append(btn('📤 อัปโหลดรูป', () => sUpInp.click(), 'btn-outline'));
  acts.append(
    btn('💾 บันทึก Shot', async () => {
      Object.assign(s, {
        sceneTitle: fTitle.value.trim(), durationSec: Number(fDur.value) || 2,
        cameraAngle: fAngle.value.trim(), cameraMovement: fMove.value.trim(),
        dialogueOrAction: fDlg.value.trim(), imagePrompt: fPrompt.value.trim(),
        mossLayoutJson: fLayout.value.trim(), negativePrompt: fNeg.value.trim(),
        i2vMotionPrompt: fI2V.value.trim(), referenceNote: fRef.value.trim(), productionType: fProdType.value, characterIds: [...selCharIds],
      });
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots };
      sb.shots = shots;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
      $('#shotModal').style.display = 'none';
      toast('บันทึก Shot ลง Job Storage แล้ว');
      renderWorkspace();
    }, 'btn-primary'),
    ...(s.imageUrl ? [btn('⬇ โหลดรูปขนาดจริง', () => {
      const a = document.createElement('a');
      a.href = `${s.imageUrl}?download=1`;
      a.download = `${shotDisplayLabel(s, idx)}.png`;
      document.body.appendChild(a); a.click(); a.remove();
    }, 'btn-outline')] : []),
    btn('✨ ผลิต Motion Coding', async () => {
      s.productionType = fProdType.value;
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots };
      sb.shots = shots;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
      openMotionStudioModal({
        shotIndex: idx,
        mode: fProdType.value === 'hybrid' ? 'overlay' : 'full_scene',
        preset: fProdType.value === 'hybrid' ? 'lower_third' : (idx === 0 ? 'opening_intro' : 'tech_explainer'),
        title: fTitle.value.trim() || s.sceneTitle || '',
        subtitle: (fDlg.value.trim() || '').slice(0, 120),
        durationSec: Number(fDur.value || s.durationSec || 5),
        track: fProdType.value === 'hybrid' ? 'V2' : 'V1',
      });
    }, 'btn-outline'),
    btn('🎨 สร้างภาพจริงด้วย MOSS', async () => {
      Object.assign(s, { imagePrompt: fPrompt.value.trim(), mossLayoutJson: fLayout.value.trim(), negativePrompt: fNeg.value.trim() });
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots };
      sb.shots = shots;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
      $('#shotModal').style.display = 'none';
      await triggerImageGen('shot', idx);
    }, 'btn-green')
  );
  body.append(acts);
  $('#shotModal').style.display = 'flex';
}

function openProdVideoModal(idx, shots) {
  const s = shots[idx];
  const body = clear($('#shotModalBody'));
  const head = el('div', undefined, 'modal-head');
  head.append(el('h2', `Video Shot Editor · ${shotDisplayLabel(s, idx)} · ${s.durationSec || 3}s`), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
  body.append(head);

  // Large Video Player (when video exists) or Source Keyframe Image
  if (s.videoUrl) {
    const vid = el('video', undefined, 'modal-preview');
    vid.controls = true; vid.playsInline = true; vid.preload = 'metadata';
    if (s.imageUrl) vid.poster = thumbUrlFor(s.imageUrl, active.ai_storyboard?.generatedAt || '');
    vid.src = s.videoUrl + '?t=' + Date.now();
    body.append(vid);
  } else if (s.imageUrl) {
    const img = el('img', undefined, 'modal-preview'); img.src = thumbUrlFor(s.imageUrl, active.ai_storyboard?.generatedAt || '');
    body.append(img);
  } else {
    const emp = el('div', undefined, 'panel');
    emp.append(el('div', 'NO KEYFRAME IMAGE · กรุณาสร้างภาพในแท็บ 03 Director ก่อน', 'badge err'));
    body.append(emp);
  }
  const infoRow = el('div', undefined, 'stage-actions'); infoRow.style.marginTop = '8px';
  infoRow.append(
    el('span', `Source Image: ${s.imageUrl ? s.imageUrl.split('/').pop() : '—'}`, 'badge gold'),
    el('span', `Duration: ${s.durationSec || 3}s`, 'badge'),
    el('span', `Video Status: ${(s.videoStatus || 'idle').toUpperCase()}`, 'badge ' + (s.videoStatus === 'done' ? 'ok' : ''))
  );
  body.append(infoRow);

  // Video Version History Strip (non-destructive)
  const vvers = s.videoVersions || [];
  if (vvers.length) {
    const vh = el('div', `VIDEO VERSION HISTORY (${vvers.length}) · คลิกเพื่อสลับ Active Video`, 'badge gold');
    vh.style.marginTop = '10px';
    const vs = el('div', undefined, 'ver-strip');
    vvers.forEach(v => {
      const isAct = (s.activeVideoVersion === v.version) || (s.videoUrl === v.videoUrl);
      const vc = el('div', undefined, 'ver-item' + (isAct ? ' active' : ''));
      vc.style.padding = '8px';
      const durTxt = v.meta?.duration ? `${v.meta.duration}s` : '';
      vc.append(el('div', `v${v.version}${isAct ? ' · ACTIVE' : ''} ${durTxt}`, 'ver-lbl'));
      vc.title = `v${v.version} | ${v.videoUrl.split('/').pop()} | ${v.prompt || ''}`;
      vc.onclick = async () => {
        active = await api(`/api/jobs/${active.id}/select-version`, { targetType: 'video', shotIndex: idx, version: v.version });
        toast(`เปลี่ยน Active Video เป็น v${v.version} แล้ว`);
        rebuildProdShotCard(idx, active.ai_storyboard.shots[idx]);
        openProdVideoModal(idx, active.ai_storyboard.shots);
      };
      vs.append(vc);
    });
    body.append(vh, vs);
  }

  const fI2V = el('textarea');
  fI2V.rows = 5;
  fI2V.value = s.i2vMotionPrompt || '';
  fI2V.placeholder = 'Describe camera, subject, object, and lighting motion while preserving source image...';
  const fField = el('div', undefined, 'field'); fField.style.marginTop = '12px';
  fField.append(el('label', 'I2V Motion Prompt (แบบเต็ม · บันทึกกลับไปยัง Storyboard เดิม)'), fI2V);
  body.append(fField);

  const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '14px';
  const saveOnlyBtn = btn('💾 บันทึกอย่างเดียว', async () => {
    setBtnLoading(saveOnlyBtn, 'กำลังบันทึก...');
    try {
      s.i2vMotionPrompt = fI2V.value.trim();
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots };
      sb.shots = shots;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
      $('#shotModal').style.display = 'none';
      toast(`บันทึก Motion Prompt Shot #${idx + 1} แล้ว`);
      rebuildProdShotCard(idx, active.ai_storyboard.shots[idx]);
    } catch (e) { toast(e.message, true); saveOnlyBtn.disabled = false; saveOnlyBtn.textContent = '💾 บันทึกอย่างเดียว'; }
  }, 'btn-primary');

  const saveGenBtn = btn('🎬 บันทึก & เจนวิดีโอใหม่ (I2V)', async () => {
    setBtnLoading(saveGenBtn, 'กำลังบันทึก & ส่งเจน...');
    try {
      s.i2vMotionPrompt = fI2V.value.trim();
      const sb = active.ai_storyboard || { projectTitle: active.title, characters: [], shots };
      sb.shots = shots;
      active = await api(`/api/jobs/${active.id}/shots`, { characters: sb.characters, shots: sb.shots });
      active = await api(`/api/jobs/${active.id}/generate-video`, { shotIndex: idx });
      $('#shotModal').style.display = 'none';
      toast(`บันทึกและเริ่มเจนวิดีโอ Shot #${idx + 1} (${s.durationSec || 3}s) แล้ว`);
      rebuildProdShotCard(idx, active.ai_storyboard.shots[idx]);
      schedulePoll();
    } catch (e) { toast(e.message, true); saveGenBtn.disabled = false; saveGenBtn.textContent = '🎬 บันทึก & เจนวิดีโอใหม่ (I2V)'; }
  }, 'btn-green');
  saveGenBtn.disabled = (s.videoStatus === 'generating') || !s.imageUrl;

  const activeVerNum = s.activeVideoVersion || (vvers.find(v => v.videoUrl === s.videoUrl)?.version) || null;
  const activeVidName = s.videoUrl ? s.videoUrl.split('?')[0].split('/').pop() : '';
  const pathBox = el('div', undefined, 'panel');
  pathBox.style.cssText = 'margin-top:12px;padding:10px 12px;font-size:12px';
  const pathTitle = el('div', 'SOURCE FILE & PROJECT FOLDER (CoRE Server Storage)', 'badge gold');
  const pathLine = el('div', `ไฟล์เวอร์ชันปัจจุบัน: ${activeVidName || '—'}`, 'stage-sub');
  pathLine.style.marginTop = '6px';
  const folderList = el('div');
  folderList.style.cssText = 'display:none;margin-top:8px;max-height:170px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-family:monospace;font-size:11px;background:rgba(0,0,0,.35)';

  async function inspectOrReveal(mode) {
    const res = await api(`/api/jobs/${active.id}/reveal-file`, { shotIndex: idx, version: activeVerNum, mode });
    pathLine.textContent = `Path: ${res.filePath} (${res.exists ? (res.sizeBytes / 1024).toFixed(1) + ' KB' : 'missing'})`;
    if (res.openedInFinder) {
      toast(mode === 'open_folder' ? 'เปิด Project Folder ใน Finder แล้ว' : `เลือกไฟล์ ${res.fileName} ใน Finder แล้ว`);
      return res;
    }
    const listing = await api(`/api/jobs/${active.id}/files`);
    folderList.innerHTML = '';
    folderList.style.display = 'block';
    const hdr = el('div', `Folder: ${listing.projectFolder} (${listing.files.length} files · Remote ${listing.platform} — ไม่ได้ mount Finder)`);
    hdr.style.cssText = 'color:#f5c451;margin-bottom:4px;font-weight:600';
    folderList.append(hdr);
    listing.files.forEach(f => {
      const isTarget = f.name === res.fileName;
      const row = el('div', `${isTarget ? '▶ ' : '  '}${f.name} (${(f.size / 1024).toFixed(1)} KB)`);
      if (isTarget) row.style.cssText = 'color:#4ade80;font-weight:700;background:rgba(74,222,128,.12);padding:2px 4px;border-radius:4px';
      folderList.append(row);
    });
    toast(mode === 'open_folder'
      ? `แสดงโฟลเดอร์จริงบน CoRE Server (${listing.files.length} ไฟล์) — Finder บน Mac ยังไม่ได้ mount`
      : `ระบุตำแหน่งไฟล์จริง ${res.fileName} บน CoRE Server แล้ว (Finder บน Mac ยังไม่ได้ mount)`);
    return res;
  }

  const fileActs = el('div', undefined, 'stage-actions');
  fileActs.style.marginTop = '8px';
  fileActs.append(
    btn('📂 Reveal Source File', () => inspectOrReveal('reveal').catch(e => toast(e.message, true)), 'btn-outline'),
    btn('🗂 Open Project Folder', () => inspectOrReveal('open_folder').catch(e => toast(e.message, true)), 'btn-outline'),
    btn('📋 Copy File Path', async () => {
      try {
        const res = await api(`/api/jobs/${active.id}/reveal-file`, { shotIndex: idx, version: activeVerNum, mode: 'copy' });
        await navigator.clipboard.writeText(res.filePath);
        pathLine.textContent = `Copied: ${res.filePath}`;
        toast(`คัดลอก File Path แล้ว: ${res.filePath}`);
      } catch (e) { toast(e.message, true); }
    }, 'btn-outline')
  );
  pathBox.append(pathTitle, pathLine, fileActs, folderList);

  acts.append(saveOnlyBtn, saveGenBtn);
  body.append(acts, pathBox);
  $('#shotModal').style.display = 'flex';
}

function buildProdShotCard(s, idx) {
  const isVGen = s.videoStatus === 'generating';
  const card = el('div', undefined, 'shot-card' + (isVGen ? ' generating' : ''));
  card.dataset.prodShot = String(idx);
  card.style.cursor = 'pointer';

  const media = el('div', undefined, 'shot-media' + (active.portrait ? ' portrait' : ''));
  if (s.videoUrl) {
    const v = el('video');
    v.controls = true; v.playsInline = true; v.preload = 'metadata';
    if (s.imageUrl) v.poster = thumbUrlFor(s.imageUrl, active.ai_storyboard?.generatedAt || '');
    v.src = s.videoUrl + '?t=' + Date.now();
    v.onclick = e => e.stopPropagation();
    media.append(v);
  } else if (s.imageUrl) {
    const img = el('img'); img.loading = 'lazy'; img.src = thumbUrlFor(s.imageUrl, active.ai_storyboard?.generatedAt || ''); img.alt = `Shot ${idx + 1}`;
    media.append(img);
  } else {
    const emp = el('div', undefined, 'empty-frame');
    emp.append(el('strong', 'NO KEYFRAME IMAGE'), el('span', 'กรุณาสร้างภาพในแท็บ 03 Director ก่อน', 'stage-sub'));
    media.append(emp);
  }
  media.onclick = () => { if (!s.videoUrl) openProdVideoModal(idx, active.ai_storyboard.shots); };

  if (isVGen) {
    const ov = el('div', undefined, 'gen-overlay');
    const elapsed = s.videoStartedAt ? fmtElapsed(Date.now() - s.videoStartedAt * 1000) : '00:00';
    const tEl = el('span', elapsed, 'gen-timer');
    tEl.dataset.vidTimer = String(idx);
    ov.append(
      el('span', undefined, 'spinner lg'),
      el('strong', `GENERATING VIDEO SHOT ${String(idx + 1).padStart(2, '0')}...`),
      tEl,
      el('span', 'FreeVideo · MiniMax H3 I2V', 'stage-sub')
    );
    media.append(ov);
  }

  const vSt = (s.videoStatus || 'idle').toUpperCase();
  const vCls = isVGen ? 'gold' : (s.videoStatus === 'done' ? 'ok' : s.videoStatus === 'error' ? 'err' : '');
  const meta = el('div', undefined, 'shot-meta');
  meta.append(
    el('span', shotDisplayLabel(s, idx), 'shot-num'),
    el('span', `${s.durationSec || 3}s`, 'shot-dur'),
    el('span', vSt, 'badge ' + vCls)
  );

  const foot = el('div'); foot.style.padding = '0 12px 12px'; foot.style.display = 'grid'; foot.style.gap = '8px';
  const pTxt = el('div', s.i2vMotionPrompt || s.dialogueOrAction || 'No I2V prompt', 'stage-sub');
  pTxt.style.display = '-webkit-box'; pTxt.style.webkitLineClamp = '2'; pTxt.style.webkitBoxOrient = 'vertical'; pTxt.style.overflow = 'hidden';

  pTxt.title = 'คลิกเพื่อแก้ไข I2V Motion Prompt';
  pTxt.onclick = () => openProdVideoModal(idx, active.ai_storyboard.shots);
  meta.onclick = () => openProdVideoModal(idx, active.ai_storyboard.shots);
  const btnRow = el('div', undefined, 'stage-actions');
  const editBtn = btn('✏️ แก้ Motion', () => openProdVideoModal(idx, active.ai_storyboard.shots), 'btn-outline');
  const gBtn = btn(isVGen ? 'กำลังสร้างวิดีโอ...' : (s.videoUrl ? '🔄 สร้างวิดีโอใหม่' : '🎬 สร้างวิดีโอ (I2V)'), async () => {
    try {
      const updated = await api(`/api/jobs/${active.id}/generate-video`, { shotIndex: idx });
      active = updated;
      rebuildProdShotCard(idx, active.ai_storyboard.shots[idx]);
      toast(`เริ่มสร้างวิดีโอ Shot ${idx + 1} ด้วย MiniMax H3 (FreeVideo) แล้ว`);
      schedulePoll();
    } catch (e) { toast(e.message, true); }
  }, s.videoUrl ? 'btn-outline' : 'btn-primary');
  gBtn.disabled = isVGen || !s.imageUrl;
  btnRow.append(editBtn, gBtn);
  foot.append(pTxt, btnRow);
  if (s.videoError) {
    const err = el('div', s.videoError, 'stage-sub'); err.style.color = '#ff9e80'; foot.append(err);
  }

  card.append(media, meta, foot);
  return card;
}

function rebuildProdShotCard(idx, shot) {
  const oldCard = document.querySelector(`[data-prod-shot="${idx}"]`);
  if (!oldCard) return renderWorkspace();
  oldCard.replaceWith(buildProdShotCard(shot, idx));
}

async function advanceVideoQueue() {
  if (!active?.ai_storyboard?.shots) return;
  const shots = active.ai_storyboard.shots;
  if (shots.some(s => s.videoStatus === 'generating')) return;
  let nextIdx = -1;
  if (videoTargetQueue.length) {
    nextIdx = videoTargetQueue.shift();
  } else if (videoQueueActive) {
    nextIdx = shots.findIndex(s => s.imageUrl && !s.videoUrl && s.videoStatus !== 'error');
  } else {
    return;
  }
  if (nextIdx === -1) {
    videoQueueActive = false;
    updateQueueBtn();
    toast('คิวสร้างวิดีโอทั้งหมดเสร็จสิ้นแล้ว');
    return;
  }
  try {
    active = await api(`/api/jobs/${active.id}/generate-video`, { shotIndex: nextIdx });
    rebuildProdShotCard(nextIdx, active.ai_storyboard.shots[nextIdx]);
    toast(`คิวอัตโนมัติ: เริ่มสร้างวิดีโอ Shot ${nextIdx + 1}`);
    schedulePoll();
  } catch (e) {
    videoQueueActive = false;
    updateQueueBtn();
    toast(e.message, true);
  }
}

function updateQueueBtn() {
  const b = document.querySelector('#vidQueueBtn');
  if (!b) return;
  b.textContent = videoQueueActive ? '⏹ หยุดคิวอัตโนมัติ' : '🎬 เจนวิดีโอทั้งหมดตามคิว';
  b.className = videoQueueActive ? 'btn-outline' : 'btn-primary';
}

/* ===== 04 PRODUCTION (I2V VIDEO GENERATION + REMOTION RENDER RUNTIME) ===== */
function renderProductionStage(ws) {
  const layout = el('div', undefined, 'director-layout');
  const wrap = el('div', undefined, 'director-main');
  const head = el('div', undefined, 'stage-header');
  const left = el('div');
  left.append(
    el('h1', '04 · Video Production'),
    el('div', 'สร้างวิดีโอ I2V รายช็อตจากภาพ Storyboard + I2V Motion Prompt (แยกจาก Remotion Render Runtime)', 'stage-sub')
  );
  const right = el('div', undefined, 'stage-actions');
  const qBtn = btn(videoQueueActive ? '⏹ หยุดคิวอัตโนมัติ' : '🎬 เจนวิดีโอทั้งหมดตามคิว', () => {
    videoQueueActive = !videoQueueActive;
    updateQueueBtn();
    if (videoQueueActive) {
      const hasRunning = active.ai_storyboard?.shots?.some(s => s.videoStatus === 'generating');
      if (hasRunning) {
        toast('เปิดคิวอัตโนมัติแล้ว: จะเจนช็อตที่เหลือต่อทันทีเมื่อช็อตนี้เสร็จ');
      } else {
        advanceVideoQueue();
      }
    } else {
      toast('หยุดคิวอัตโนมัติแล้ว (ช็อตที่กำลังเจนจะทำงานจนเสร็จ)');
    }
  }, videoQueueActive ? 'btn-outline' : 'btn-primary');
  qBtn.id = 'vidQueueBtn';
  right.append(qBtn, engBadge('video', 'Video I2V'), engBadge('motion', 'Remotion'), engBadge('audio', 'Audio'));
  head.append(left, right);
  wrap.append(head);

  // Approved Storyboard Master Sheet card
  const sbm = active.storyboardMaster;
  if (sbm && sbm.imageUrl) {
    const mCard = el('div', undefined, 'panel');
    mCard.style.cssText = 'margin-bottom:14px;display:flex;gap:14px;align-items:center;flex-wrap:wrap';
    const mThumb = el('img');
    mThumb.loading = 'lazy';
    mThumb.src = thumbUrlFor(sbm.imageUrl, sbm.approvedAt || '');
    mThumb.alt = `Storyboard Master v${sbm.version}`;
    mThumb.style.cssText = 'width:220px;max-height:130px;object-fit:contain;border-radius:6px;border:1px solid var(--line);cursor:pointer;background:#0b0d12';
    const openMasterModal = () => {
      const mb = clear($('#shotModalBody'));
      const mh = el('div', undefined, 'modal-head');
      mh.append(el('h2', `Storyboard Master Sheet · v${sbm.version} (${sbm.shotCount} Shots · ${sbm.totalDurationSec}s)`), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
      mb.append(mh);
      const fullImg = el('img', undefined, 'modal-preview');
      fullImg.src = sbm.imageUrl + '?t=' + Date.now();
      mb.append(fullImg);
      const metaLine = el('div', `Approved: ${sbm.approvedDate || ''} · ${sbm.width || ''}×${sbm.height || ''} (${sbm.cols}×${sbm.rows} Grid) · File: ${sbm.fileName}`, 'stage-sub');
      metaLine.style.marginTop = '8px';
      mb.append(metaLine);
      const mvers = active.storyboardMasterVersions || [];
      if (mvers.length > 1) {
        const vh = el('div', `MASTER SHEET VERSIONS (${mvers.length})`, 'badge gold');
        vh.style.marginTop = '10px';
        const vs = el('div', undefined, 'ver-strip');
        mvers.forEach(mv => {
          const vc = el('div', undefined, 'ver-item' + (mv.version === sbm.version ? ' active' : ''));
          const vim = el('img'); vim.loading = 'lazy'; vim.src = thumbUrlFor(mv.imageUrl, mv.approvedAt || '');
          vc.append(vim, el('div', `v${mv.version}`, 'ver-lbl'));
          vc.onclick = () => { fullImg.src = mv.imageUrl + '?t=' + Date.now(); metaLine.textContent = `Approved: ${mv.approvedDate || ''} · ${mv.width || ''}×${mv.height || ''} · File: ${mv.fileName}`; };
          vs.append(vc);
        });
        mb.append(vh, vs);
      }
      const mActs = el('div', undefined, 'stage-actions'); mActs.style.marginTop = '10px';
      const fBox = el('div'); fBox.style.cssText = 'display:none;margin-top:8px;max-height:150px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-family:monospace;font-size:11px;background:rgba(0,0,0,.35)';
      mActs.append(
        btn('📂 Reveal Source File', async () => {
          const res = await api(`/api/jobs/${active.id}/reveal-file`, { targetType: 'storyboard_master', version: sbm.version, mode: 'reveal' });
          if (res.openedInFinder) return toast(`เลือกไฟล์ ${res.fileName} ใน Finder แล้ว`);
          const listing = await api(`/api/jobs/${active.id}/files`);
          fBox.innerHTML = ''; fBox.style.display = 'block';
          fBox.append(el('div', `Folder: ${listing.projectFolder}`));
          listing.files.forEach(f => {
            const r = el('div', `${f.name === res.fileName ? '▶ ' : '  '}${f.name} (${(f.size / 1024).toFixed(1)} KB)`);
            if (f.name === res.fileName) r.style.cssText = 'color:#4ade80;font-weight:700';
            fBox.append(r);
          });
          toast(`ตำแหน่งจริง: ${res.filePath}`);
        }, 'btn-outline'),
        btn('📋 Copy File Path', async () => {
          const res = await api(`/api/jobs/${active.id}/reveal-file`, { targetType: 'storyboard_master', version: sbm.version, mode: 'copy' });
          await navigator.clipboard.writeText(res.filePath);
          toast(`คัดลอก Path แล้ว: ${res.filePath}`);
        }, 'btn-outline')
      );
      mb.append(mActs, fBox);
      $('#shotModal').style.display = 'flex';
    };
    mThumb.onclick = openMasterModal;
    const mInfo = el('div'); mInfo.style.flex = '1'; mInfo.style.minWidth = '240px';
    mInfo.append(
      el('div', `STORYBOARD MASTER SHEET · v${sbm.version} APPROVED`, 'badge ok'),
      el('div', `${sbm.fileName} · ${sbm.shotCount} Shots · ${sbm.totalDurationSec}s · ${sbm.width || ''}×${sbm.height || ''} (${sbm.approvedDate || ''})`, 'stage-sub')
    );
    const mBtns = el('div', undefined, 'stage-actions'); mBtns.style.marginTop = '8px';
    mBtns.append(
      btn('🔍 เปิดดูภาพเต็ม', openMasterModal, 'btn-primary'),
      btn('📂 Reveal Source File', async () => {
        const res = await api(`/api/jobs/${active.id}/reveal-file`, { targetType: 'storyboard_master', version: sbm.version, mode: 'reveal' });
        if (res.openedInFinder) return toast(`เลือกไฟล์ ${res.fileName} ใน Finder แล้ว`);
        toast(`ตำแหน่งจริง: ${res.filePath}`);
        openMasterModal();
      }, 'btn-outline')
    );
    mInfo.append(mBtns);
    mCard.append(mThumb, mInfo);
    wrap.append(mCard);
  }

  const shots = active.ai_storyboard?.shots || [];
  if (shots.length) {
    const vLabel = el('div', `SHOT VIDEO PRODUCTION (${shots.length} SHOTS · MINIMAX H3 / FREEVIDEO)`, 'badge gold');
    vLabel.style.marginBottom = '10px';
    wrap.append(vLabel);

    const grid = el('div', undefined, 'shot-grid');
    grid.style.marginBottom = '18px';
    shots.forEach((s, idx) => grid.append(buildProdShotCard(s, idx)));
    wrap.append(grid);
  }

  const panel = el('div', undefined, 'panel');
  const doneCount = shots.filter(s => s.videoStatus === 'done' && s.videoUrl).length;
  if (shots.length) {
    panel.append(el('div', `SHOT ASSEMBLY · ผลิตวิดีโอแล้ว ${doneCount}/${shots.length} ช็อต${active.assembled_from_shots && active.qa?.duration ? ` · ประกอบล่าสุด ${active.qa.duration}s (${active.qa.width}×${active.qa.height})` : ''}`, 'badge ' + (doneCount === shots.length ? 'ok' : 'gold')));
  } else {
    panel.append(el('div', `RENDER RUNTIME (REMOTION) · Job State: ${active.state} · Composition: Pilot (24fps, 8s)`, 'badge gold'));
  }
  if (active.error) {
    const err = el('p', active.error); err.style.color = '#ff9e80'; panel.append(err);
  }
  const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '14px';
  if (shots.length) {
    acts.append(btn('✓ ส่งช็อตเข้าห้องตัดต่อ (Post-Production) →', async () => {
      active = await api(`/api/jobs/${active.id}/stage`, { stage: 'POST_PRODUCTION', approve: true });
      viewStage = 'POST_PRODUCTION';
      tlSelectedIdx = 0;
      toast('ส่งไฟล์ MP4 รายช็อตเข้าสู่ Post-Production Timeline แล้ว');
      renderWorkspace();
    }, 'btn-green'));
  } else {
    if (active.state === 'STORYBOARD' || active.state === 'FAILED') {
      const rBtn = btn('▶ Render Pilot MP4 ด้วย Remotion', async () => {
        setBtnLoading(rBtn, 'กำลังส่งเข้า Remotion...');
        active = await api(`/api/jobs/${active.id}/render`, {});
        toast('เริ่ม Render MP4 บน CoRE Server แล้ว');
        renderWorkspace();
        schedulePoll();
      }, 'btn-outline');
      acts.append(rBtn);
    } else if (active.state === 'RENDERING') {
      const sp = el('span', undefined, 'badge gold');
      sp.append(el('span', undefined, 'spinner'), document.createTextNode('Remotion กำลัง Render MP4 บน CoRE Server…'));
      acts.append(sp);
    }
    acts.append(btn('✓ ส่งต่อไปยัง Post-Production →', async () => {
      active = await api(`/api/jobs/${active.id}/stage`, { stage: 'POST_PRODUCTION', approve: true });
      viewStage = 'POST_PRODUCTION';
      renderWorkspace();
    }, 'btn-green'));
  }
  panel.append(acts);
  wrap.append(panel);
  layout.append(wrap, buildDirectorChatDrawer());
  ws.append(layout);
}

function stopVfxLoop() {
  if (vfxRaf) { cancelAnimationFrame(vfxRaf); vfxRaf = null; }
}

function startVfxLoop(canvas, videoEl, vfx) {
  stopVfxLoop();
  if (!canvas || !vfx || !vfx.enabled) return;
  const ctx = canvas.getContext('2d');
  const draw = () => {
    const w = canvas.clientWidth || 832;
    const h = canvas.clientHeight || 480;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.clearRect(0, 0, w, h);

    const t = (videoEl && !videoEl.paused) ? videoEl.currentTime : (performance.now() / 1000);
    const hz = Number(vfx.flickerHz || 6.5);
    const baseI = Number(vfx.intensity || 0.65);
    // Authentic broken neon tube flicker wave
    const wave = Math.sin(t * hz * Math.PI * 2) * 0.4 + Math.sin(t * hz * 2.7 * Math.PI * 2) * 0.35 + Math.cos(t * 17.3) * 0.25;
    const gate = wave > -0.35 ? (0.45 + 0.55 * Math.abs(wave)) : 0.08;
    const alpha1 = Math.min(0.9, baseI * gate);
    const alpha2 = Math.min(0.85, baseI * (0.4 + 0.6 * Math.abs(Math.cos(t * (hz * 0.8) * Math.PI * 2))));

    // Left / Top Cyan Neon Glow
    const g1 = ctx.createRadialGradient(w * 0.18, h * 0.28, w * 0.02, w * 0.18, h * 0.28, w * 0.62);
    g1.addColorStop(0, hexRgba(vfx.primaryColor || '#00f0ff', alpha1 * 0.85));
    g1.addColorStop(0.45, hexRgba(vfx.primaryColor || '#00f0ff', alpha1 * 0.28));
    g1.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, w, h);

    // Right / Alley Magenta Neon Glow
    const g2 = ctx.createRadialGradient(w * 0.82, h * 0.42, w * 0.02, w * 0.82, h * 0.42, w * 0.58);
    g2.addColorStop(0, hexRgba(vfx.secondaryColor || '#ff2a85', alpha2 * 0.8));
    g2.addColorStop(0.5, hexRgba(vfx.secondaryColor || '#ff2a85', alpha2 * 0.25));
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, w, h);

    // Brief neon tube flash spike
    if (gate > 0.82) {
      ctx.fillStyle = hexRgba(vfx.primaryColor || '#00f0ff', (gate - 0.82) * 0.35);
      ctx.fillRect(0, 0, w, h);
    }

    if (vfx.scanlines) {
      ctx.fillStyle = 'rgba(255,255,255,0.03)';
      for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1);
    }
    vfxRaf = requestAnimationFrame(draw);
  };
  vfxRaf = requestAnimationFrame(draw);
}

function hexRgba(hex, a) {
  const h = (hex || '#00f0ff').replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 240;
  const b = parseInt(full.slice(4, 6), 16) || 255;
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

/* ===== 05 POST-PRODUCTION (LIGHTWEIGHT 4V+4A TIMELINE FOR AI PRODUCTION) ===== */
const LW_VIDEO_TRACKS = ['V4', 'V3', 'V2', 'V1'];
const LW_AUDIO_TRACKS = ['A1', 'A2', 'A3', 'A4'];
let lwPlayhead = 0;
let lwPlaying = false;
let lwPlayTimer = null;
let lwSelectedId = null;
let lwSelectedIds = new Set();
let lwSelectedTransId = null;
let lwPlayheadPinned = true;
let lwPreviewMode = 'transform'; // 'transform' | 'crop'
let lwPreviewZoom = Number(localStorage.getItem('lk_prev_zoom') || 1);
let lwBinTab = 'media'; // 'media' | 'transitions'
let lwMediaFilter = localStorage.getItem('lk_media_filter') || 'footage'; // 'footage' | 'audio' | 'motion'
let lwDraggedTransition = null;
let lwTool = 'select'; // 'select' (V) | 'razor' (C) | 'forward' (A) | 'rate' (X)
let lwSnap = localStorage.getItem('lk_tl_snap') !== '0';
const DEFAULT_KEYMAP = {
  select: 'KeyV',
  razor: 'KeyC',
  trackForward: 'KeyA',
  rateStretch: 'KeyX',
  snap: 'KeyS',
  togglePin: 'KeyH',
  stepBack1: 'Digit1',
  stepFwd1: 'Digit2',
  stepBack5: 'Digit3',
  stepFwd5: 'Digit4',
  playPause: 'Space',
  undo: 'KeyZ',
  deleteClip: 'Delete',
};
let lwKeymap = (() => {
  try { return { ...DEFAULT_KEYMAP, ...JSON.parse(localStorage.getItem('lk_keymap') || '{}') }; }
  catch { return { ...DEFAULT_KEYMAP }; }
})();
function keyLabel(code) {
  if (!code) return '-';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'Space') return 'Space';
  return code;
}
let lwPxPerSec = Math.max(6, Math.min(80, Number(localStorage.getItem('lk_tl_zoom') || 18)));
let lwTlHeight = Math.max(160, Math.min(560, Number(localStorage.getItem('lk_tl_h') || 270)));
let lwTrackHeights = (() => {
  try { return JSON.parse(localStorage.getItem('lk_tr_h') || '{}'); } catch { return {}; }
})();
const lwPeakCache = new Map();
let lwDragging = false;
let lwScrubRaf = 0;
let lwUndo = [];
let lwRedo = [];
let lwLastJobId = null;

function cloneTl(tl) { return JSON.parse(JSON.stringify(tl)); }

function buildInitialLightweightTimeline(job) {
  const shots = (job?.ai_storyboard?.shots || []).filter(s => s.videoStatus === 'done' && s.videoUrl && s.included !== false);
  const tracks = { V4: [], V3: [], V2: [], V1: [], A1: [], A2: [], A3: [], A4: [] };
  const trackMeta = {};
  [...LW_VIDEO_TRACKS, ...LW_AUDIO_TRACKS].forEach(t => { trackMeta[t] = { muted: false, locked: false, hidden: false }; });

  let cursor = 0;
  shots.forEach((s, idx) => {
    const dur = Math.max(1, Number(s.durationSec || 4));
    const vidId = `clip-v1-${idx + 1}`;
    const audId = `clip-a1-${idx + 1}`;
    const fname = `shot-${idx + 1}.mp4`;
    const thumb = s.imageUrl || '';
    tracks.V1.push({
      id: vidId,
      kind: 'video',
      title: `S${String(idx + 1).padStart(2, '0')} · ${s.sceneTitle || fname}`,
      file: fname,
      mediaUrl: s.videoUrl,
      thumbUrl: thumb,
      startSec: Number(cursor.toFixed(2)),
      endSec: Number((cursor + dur).toFixed(2)),
      sourceIn: 0,
      sourceOut: dur,
      maxDur: dur,
      volume: 1.0,
      muted: false,
      enabled: true,
      linkedAudioId: audId,
    });
    tracks.A1.push({
      id: audId,
      kind: 'audio',
      title: `A · S${String(idx + 1).padStart(2, '0')}`,
      file: fname,
      mediaUrl: s.videoUrl,
      startSec: Number(cursor.toFixed(2)),
      endSec: Number((cursor + dur).toFixed(2)),
      sourceIn: 0,
      sourceOut: dur,
      maxDur: dur,
      volume: 1.0,
      muted: false,
      enabled: true,
      linkId: vidId,
    });
    cursor += dur;
  });
  return { tracks, trackMeta };
}

let lwScrollLeft = 0;
function saveLwUiState() {
  if (!active?.id) return;
  try {
    localStorage.setItem('lk_tl_ui_' + active.id, JSON.stringify({
      playhead: lwPlayhead,
      selectedId: lwSelectedId,
      selectedIds: [...lwSelectedIds],
      scrollLeft: lwScrollLeft,
    }));
    sessionStorage.setItem('lk_undo_' + active.id, JSON.stringify(lwUndo));
    sessionStorage.setItem('lk_redo_' + active.id, JSON.stringify(lwRedo));
  } catch {}
}

function getOrInitTimeline(job) {
  if (lwLastJobId !== job.id) {
    lwLastJobId = job.id;
    lwUndo = [];
    lwRedo = [];
    lwPlayhead = 0;
    lwSelectedId = null;
    lwSelectedIds = new Set();
    lwScrollLeft = 0;
    try {
      const ui = JSON.parse(localStorage.getItem('lk_tl_ui_' + job.id) || 'null');
      if (ui) {
        lwPlayhead = Number(ui.playhead || 0);
        lwSelectedId = ui.selectedId || null;
        lwSelectedIds = new Set(ui.selectedIds || (lwSelectedId ? [lwSelectedId] : []));
        lwScrollLeft = Number(ui.scrollLeft || 0);
      }
      lwUndo = JSON.parse(sessionStorage.getItem('lk_undo_' + job.id) || '[]');
      lwRedo = JSON.parse(sessionStorage.getItem('lk_redo_' + job.id) || '[]');
    } catch {}
  }
  if (!job.timeline || !job.timeline.tracks) {
    job.timeline = buildInitialLightweightTimeline(job);
  }
  if (!lwSelectedId && job.timeline.tracks.V1?.length) {
    lwSelectedId = job.timeline.tracks.V1[0].id;
    lwSelectedIds = new Set([lwSelectedId]);
  }
  return job.timeline;
}

function tlDuration(tl) {
  let mx = 10;
  Object.values(tl.tracks || {}).forEach(arr => {
    (arr || []).forEach(c => { if (c.endSec > mx) mx = c.endSec; });
  });
  return Number(mx.toFixed(2));
}

function findFreeTrackForClip(tObj, preferredTr, startSec, endSec, excludeId, isAudio) {
  const pool = isAudio ? ['A1', 'A2', 'A3', 'A4'] : ['V1', 'V2', 'V3', 'V4'];
  const startIdx = Math.max(0, pool.indexOf(preferredTr));
  const order = [...pool.slice(startIdx), ...pool.slice(0, startIdx).reverse()];
  for (const tn of order) {
    const clash = (tObj.tracks?.[tn] || []).some(x =>
      x.id !== excludeId && !(x.endSec <= startSec + 0.02 || x.startSec >= endSec - 0.02)
    );
    if (!clash) return tn;
  }
  return preferredTr;
}

function findClipInTl(tl, id) {
  for (const [track, arr] of Object.entries(tl.tracks || {})) {
    const idx = (arr || []).findIndex(c => c.id === id);
    if (idx >= 0) return { track, idx, clip: arr[idx], arr };
  }
  return null;
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec || 0));
  const m = Math.floor(s / 60);
  const rem = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${rem}`;
}

async function commitLightweightTimeline(tl, pushUndo = true, prevSnap = null) {
  if (pushUndo && prevSnap) {
    lwUndo.push(prevSnap);
    if (lwUndo.length > 40) lwUndo.shift();
    lwRedo = [];
  }
  const expRev = active?.timeline_revision ?? tl?.revision;
  active.timeline = tl;
  saveLwUiState();
  try {
    const payload = { timeline: tl };
    if (expRev !== undefined && expRev !== null) payload.expectedRevision = Number(expRev);
    active = await api(`/api/jobs/${active.id}/timeline`, payload);
  } catch (e) { toast(e.message, true); }
}

function applyTimelineOps(tl, ops) {
  const prev = cloneTl(tl);
  let changed = false;
  for (const op of (ops || [])) {
    const kind = op.op;
    const v1 = (tl.tracks.V1 || []).sort((a, b) => a.startSec - b.startSec);
    if (kind === 'undo') {
      if (lwUndo.length) {
        lwRedo.push(cloneTl(tl));
        active.timeline = lwUndo.pop();
        return { tl: active.timeline, changed: true, skipPush: true };
      }
    } else if (kind === 'redo') {
      if (lwRedo.length) {
        lwUndo.push(cloneTl(tl));
        active.timeline = lwRedo.pop();
        return { tl: active.timeline, changed: true, skipPush: true };
      }
    } else if (kind === 'close_gap') {
      const i1 = Number(op.fromIndex ?? 0);
      const i2 = Number(op.toIndex ?? i1 + 1);
      if (i1 >= 0 && i2 > i1 && i2 < v1.length) {
        const gap = v1[i2].startSec - v1[i1].endSec;
        if (gap > 0.01) {
          for (let k = i2; k < v1.length; k++) {
            const c = v1[k];
            c.startSec = Number((c.startSec - gap).toFixed(2));
            c.endSec = Number((c.endSec - gap).toFixed(2));
            const a = c.linkedAudioId ? findClipInTl(tl, c.linkedAudioId)?.clip : null;
            if (a) { a.startSec = c.startSec; a.endSec = c.endSec; }
          }
          changed = true;
        }
      }
    } else if (kind === 'split') {
      const c = v1[Number(op.clipIndex ?? 0)];
      if (c) {
        const at = c.startSec + Number(op.atOffsetSec ?? ((c.endSec - c.startSec) / 2));
        if (at > c.startSec + 0.1 && at < c.endSec - 0.1) {
          splitClipAt(tl, c.id, at);
          changed = true;
        }
      }
    } else if (kind === 'trim') {
      const hit = (op.clipId && op.track) ? findClipInTl(tl, op.clipId) : null;
      const c = (hit && hit.track === op.track) ? hit.clip : null;
      if (c) {
        const ds = Number(op.deltaStartSec || 0), de = Number(op.deltaEndSec || 0);
        c.startSec = Math.max(0, Number((c.startSec + ds).toFixed(2)));
        c.sourceIn = Math.max(0, Number(((c.sourceIn || 0) + ds).toFixed(2)));
        c.endSec = Math.max(c.startSec + 0.2, Number((c.endSec + de).toFixed(2)));
        const a = (c.linkedAudioId || c.linkId) ? findClipInTl(tl, c.linkedAudioId || c.linkId)?.clip : null;
        if (a) { a.startSec = c.startSec; a.endSec = c.endSec; a.sourceIn = c.sourceIn; }
        changed = true;
      }
    } else if (kind === 'move') {
      const hit = (op.clipId && op.track) ? findClipInTl(tl, op.clipId) : null;
      const c = (hit && hit.track === op.track) ? hit.clip : null;
      const curTr = hit ? hit.track : null;
      if (c && curTr) {
        const dur = Math.max(0.1, (c.endSec || 0) - (c.startSec || 0));
        if (op.startSec !== undefined && op.startSec !== null) {
          c.startSec = Math.max(0, Number(Number(op.startSec).toFixed(2)));
          c.endSec = Number((c.startSec + dur).toFixed(2));
        } else {
          const dSec = Number(op.deltaSec || 0);
          c.startSec = Math.max(0, Number((c.startSec + dSec).toFixed(2)));
          c.endSec = Number((c.endSec + dSec).toFixed(2));
        }
        if (op.targetTrack && tl.tracks[op.targetTrack] && op.targetTrack !== curTr) {
          tl.tracks[curTr] = (tl.tracks[curTr] || []).filter(x => x.id !== c.id);
          tl.tracks[op.targetTrack].push(c);
        }
        const a = (c.linkedAudioId || c.linkId) ? findClipInTl(tl, c.linkedAudioId || c.linkId)?.clip : null;
        if (a) { a.startSec = c.startSec; a.endSec = c.endSec; }
        changed = true;
      }
    } else if (kind === 'delete') {
      const hit = (op.clipId && op.track) ? findClipInTl(tl, op.clipId) : null;
      const c = (hit && hit.track === op.track) ? hit.clip : null;
      if (c) {
        deleteClipById(tl, c.id, Boolean(op.ripple));
        changed = true;
      }
    } else if (kind === 'replace') {
      const hit = (op.clipId && op.track) ? findClipInTl(tl, op.clipId) : null;
      const c = (hit && hit.track === op.track) ? hit.clip : null;
      if (c) {
        if (op.file) {
          c.file = op.file;
          c.mediaUrl = `/media/${active.id}/${op.file}`;
        }
        if (op.title) c.title = op.title;
        if (op.motionId !== undefined) c.motionId = op.motionId;
        if (op.durationSec) {
          const dur = Math.max(0.2, Number(op.durationSec));
          c.endSec = Number((c.startSec + dur).toFixed(2));
          c.sourceOut = dur;
          c.maxDur = dur;
        }
        changed = true;
      }
    } else if (kind === 'set_volume') {
      const c = v1[Number(op.clipIndex ?? 0)];
      if (c) {
        const vol = Math.max(0, Math.min(2, Number(op.volume ?? 1)));
        c.volume = vol;
        const a = c.linkedAudioId ? findClipInTl(tl, c.linkedAudioId)?.clip : null;
        if (a) a.volume = vol;
        changed = true;
      }
    } else if (kind === 'place_rendered_motion' && op.motion) {
      const rec = op.motion;
      const tr = LW_VIDEO_TRACKS.includes(op.track) ? op.track : (rec.mode === 'full_scene' ? 'V1' : 'V2');
      const dur = Math.max(0.5, Number(rec.durationSec || 5));
      const insertStart = (tr === 'V1' && op.insertAtStart);
      if (insertStart) {
        [...LW_VIDEO_TRACKS, ...LW_AUDIO_TRACKS].forEach(tName => {
          (tl.tracks[tName] || []).forEach(c => {
            c.startSec = Number(((c.startSec || 0) + dur).toFixed(2));
            c.endSec = Number(((c.endSec || dur) + dur).toFixed(2));
          });
        });
      }
      const st = insertStart ? 0 : Math.max(0, Number(op.startSec ?? lwPlayhead));
      const cid = `clip-mot-${Date.now().toString(36)}`;
      tl.tracks[tr] = tl.tracks[tr] || [];
      tl.tracks[tr].push({
        id: cid,
        kind: 'video',
        title: `${rec.preset}: ${rec.title}`,
        file: rec.file,
        mediaUrl: rec.mediaUrl,
        thumbUrl: rec.thumbUrl || '',
        motionId: rec.motionId,
        motionMode: rec.mode,
        preset: rec.preset,
        startSec: Number(st.toFixed(2)),
        endSec: Number((st + dur).toFixed(2)),
        sourceIn: 0,
        sourceOut: dur,
        maxDur: dur,
        volume: 1.0,
        muted: false,
        enabled: true,
      });
      lwSelectedId = cid;
      lwSelectedIds = new Set([cid]);
      if (insertStart) lwPlayhead = 0;
      changed = true;
    } else if (kind === 'add_motion_layer') {
      const tr = LW_VIDEO_TRACKS.includes(op.track) ? op.track : 'V2';
      const start = Math.max(0, Number(op.startSec ?? lwPlayhead));
      const dur = Math.max(1, Number(op.durationSec ?? 4));
      tl.tracks[tr].push({
        id: 'motion-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        kind: 'motion',
        title: op.title || 'LASTCORE ECOSYSTEM · Motion Layer',
        preset: op.preset || 'title-card',
        remotionCode: op.remotionCode || '',
        engine: 'Remotion + HyperFrames',
        startSec: Number(start.toFixed(2)),
        endSec: Number((start + dur).toFixed(2)),
        enabled: true,
      });
      changed = true;
    } else if (kind === 'add_transition') {
      const i1 = Number(op.fromIndex ?? 0);
      const i2 = Number(op.toIndex ?? i1 + 1);
      if (i1 >= 0 && i2 < v1.length) {
        const lClip = v1[i1], rClip = v1[i2];
        tl.transitions = tl.transitions || [];
        const tType = ['cross_fade', 'dissolve', 'dip_black', 'dip_white'].includes(op.type) ? op.type : 'cross_fade';
        const d = Math.max(0.1, Math.min(3.5, Number(op.duration || 0.5)));
        const align = Math.max(0, Math.min(1, Number(op.align ?? 0.5)));
        const exist = tl.transitions.find(t => t.leftClipId === lClip.id && t.rightClipId === rClip.id);
        if (exist) {
          exist.type = tType; exist.duration = d; exist.align = align;
        } else {
          tl.transitions.push({ id: `tr-${Date.now().toString(36)}-${i1}`, type: tType, duration: d, align, leftClipId: lClip.id, rightClipId: rClip.id });
        }
        changed = true;
      }
    } else if (kind === 'add_clip_fade') {
      const c = v1[Number(op.clipIndex ?? 0)];
      if (c) {
        const side = op.side === 'out' ? 'out' : 'in';
        const d = Math.max(0.1, Math.min(3.0, Number(op.duration || 0.5)));
        const fType = op.type || (side === 'in' ? 'fade_in' : 'fade_out');
        if (side === 'in') c.inTransition = { type: fType, duration: d };
        else c.outTransition = { type: fType, duration: d };
        changed = true;
      }
    } else if (kind === 'set_speed') {
      const c = v1[Number(op.clipIndex ?? 0)];
      if (c) {
        const spd = Math.max(0.25, Math.min(4.0, Number(op.speed || 1.0)));
        const srcSpan = Math.max(0.25, (c.endSec - c.startSec) * Number(c.speed || 1));
        c.speed = Number(spd.toFixed(2));
        c.endSec = Number((c.startSec + srcSpan / spd).toFixed(2));
        const a = c.linkedAudioId ? findClipInTl(tl, c.linkedAudioId)?.clip : null;
        if (a) { a.speed = c.speed; a.endSec = c.endSec; }
        changed = true;
      }
    } else if (kind === 'set_transform') {
      const c = v1[Number(op.clipIndex ?? 0)];
      if (c) {
        c.transform = {
          x: Number(op.x ?? c.transform?.x ?? 0),
          y: Number(op.y ?? c.transform?.y ?? 0),
          scaleX: Math.max(0.15, Math.min(3.5, Number(op.scaleX ?? c.transform?.scaleX ?? 1))),
          scaleY: Math.max(0.15, Math.min(3.5, Number(op.scaleY ?? c.transform?.scaleY ?? 1))),
        };
        if (op.crop && typeof op.crop === 'object') {
          c.crop = {
            top: Number(op.crop.top ?? 0),
            right: Number(op.crop.right ?? 0),
            bottom: Number(op.crop.bottom ?? 0),
            left: Number(op.crop.left ?? 0),
          };
        }
        changed = true;
      }
    } else if (kind === 'place_imported_media') {
      const im = (active?.imported_media || []).find(m => m.file === op.file || m.title === op.file);
      if (im) {
        const tr = [...LW_VIDEO_TRACKS, ...LW_AUDIO_TRACKS].includes(op.track) ? op.track : (im.kind === 'audio' ? 'A2' : 'V2');
        const st = Math.max(0, Number(op.startSec ?? 0));
        const dur = Math.max(0.5, Number(im.durationSec || 4));
        tl.tracks[tr] = tl.tracks[tr] || [];
        tl.tracks[tr].push({
          id: `clip-${tr.toLowerCase()}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          kind: im.kind,
          title: im.title,
          file: im.file,
          mediaUrl: im.mediaUrl,
          thumbUrl: im.thumbUrl || '',
          startSec: Number(st.toFixed(2)),
          endSec: Number((st + dur).toFixed(2)),
          sourceIn: 0,
          sourceOut: dur,
          maxDur: im.kind === 'image' ? 60 : dur,
          volume: Math.max(0, Math.min(2, Number(op.volume ?? 1.0))),
          muted: false,
          enabled: true,
        });
        changed = true;
      }
    }
  }
  return { tl, changed, prev };
}

function splitClipAt(tl, clipId, atSec) {
  const hit = findClipInTl(tl, clipId);
  if (!hit) return false;
  const c = hit.clip;
  if (atSec <= c.startSec + 0.1 || atSec >= c.endSec - 0.1) return false;
  const leftDur = Number((atSec - c.startSec).toFixed(2));
  const rightId = c.id + '-b' + (Date.now() % 1000);
  const right = {
    ...cloneTl(c),
    id: rightId,
    title: c.title + ' (B)',
    startSec: Number(atSec.toFixed(2)),
    sourceIn: Number(((c.sourceIn || 0) + leftDur).toFixed(2)),
  };
  c.endSec = Number(atSec.toFixed(2));
  if (c.linkedAudioId) {
    const aHit = findClipInTl(tl, c.linkedAudioId);
    if (aHit) {
      const a = aHit.clip;
      const rightAudId = a.id + '-b' + (Date.now() % 1000);
      right.linkedAudioId = rightAudId;
      aHit.arr.push({
        ...cloneTl(a),
        id: rightAudId,
        linkId: rightId,
        startSec: Number(atSec.toFixed(2)),
        sourceIn: Number(((a.sourceIn || 0) + leftDur).toFixed(2)),
      });
      a.endSec = Number(atSec.toFixed(2));
    }
  }
  hit.arr.push(right);
  lwSelectedId = rightId;
  return true;
}

function deleteClipById(tl, clipId, ripple = false) {
  const hit = findClipInTl(tl, clipId);
  if (!hit) return false;
  const removed = hit.arr.splice(hit.idx, 1)[0];
  const dur = removed.endSec - removed.startSec;
  if (removed.linkedAudioId) {
    const aHit = findClipInTl(tl, removed.linkedAudioId);
    if (aHit) aHit.arr.splice(aHit.idx, 1);
  }
  if (ripple) {
    hit.arr.forEach(c => {
      if (c.startSec >= removed.endSec) {
        c.startSec = Number((c.startSec - dur).toFixed(2));
        c.endSec = Number((c.endSec - dur).toFixed(2));
        const a = c.linkedAudioId ? findClipInTl(tl, c.linkedAudioId)?.clip : null;
        if (a) { a.startSec = c.startSec; a.endSec = c.endSec; }
      }
    });
  }
  if (lwSelectedId === clipId) lwSelectedId = (tl.tracks.V1[0]?.id || null);
  return true;
}

function renderPostProductionStage(ws) {
  stopVfxLoop();
  clearInterval(lwPlayTimer);
  lwPlaying = false;
  const shots = active.ai_storyboard?.shots || [];
  const tl = getOrInitTimeline(active);
  const totalDur = tlDuration(tl);

  const layout = el('div', undefined, 'post-layout');
  const main = el('div', undefined, 'post-main');

  // Top Bar
  const bar = el('div', undefined, 'post-bar');
  const titleSide = el('div', undefined, 'stage-actions');
  const statusEl = el('span', `${tl.tracks.V1.length} ช็อต · ${totalDur}s · 4V/4A Timeline`, 'badge ok');
  titleSide.append(el('h1', '05 · Post-Production Studio'), statusEl);

  const actSide = el('div', undefined, 'stage-actions');
  actSide.append(
    btn('↺ รีเซ็ตจาก Storyboard', async () => {
      const prev = cloneTl(tl);
      const fresh = buildInitialLightweightTimeline(active);
      await commitLightweightTimeline(fresh, true, prev);
      renderWorkspace();
    }, 'btn-outline')
  );

  if (tl.tracks.V1.length) {
    const masterBtn = btn('✓ Export & ส่งเข้า Master →', async () => {
      setBtnLoading(masterBtn, 'กำลัง Export (FFmpeg)...');
      try {
        active = await api(`/api/jobs/${active.id}/assemble`, { timeline: active.timeline });
        active = await api(`/api/jobs/${active.id}/approve`, {});
        viewStage = 'MASTER';
        toast(`Export Master v${active.master_version || 1} (${active.qa?.duration || '?'}s) สำเร็จ`);
        renderWorkspace();
      } catch (e) { toast(e.message, true); renderWorkspace(); }
    }, 'btn-primary');
    actSide.append(masterBtn);
  }
  bar.append(titleSide, actSide);
  main.append(bar);

  // Upper Visual Area: Media Bin + Preview Monitor
  const visRow = el('div', undefined, 'post-visual-row');

  // Media Bin + Draggable Transitions Palette
  const bin = el('div', undefined, 'lw-bin');
  const binTabs = el('div', undefined, 'lw-bin-tabs');
  const tabMedia = el('button', `📁 Media (${shots.length})`, 'lw-bin-tab' + (lwBinTab === 'media' ? ' active' : ''));
  tabMedia.type = 'button'; tabMedia.onclick = () => { lwBinTab = 'media'; renderWorkspace(); };
  const tabTrans = el('button', '✦ Transitions', 'lw-bin-tab' + (lwBinTab === 'transitions' ? ' active' : ''));
  tabTrans.type = 'button'; tabTrans.onclick = () => { lwBinTab = 'transitions'; renderWorkspace(); };
  binTabs.append(tabMedia, tabTrans);
  bin.append(binTabs);

  const renderTransitionsBin = () => {
    const durRow = el('div'); durRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;margin-bottom:4px';
    const durInp = el('input'); durInp.type = 'number'; durInp.min = '0.1'; durInp.max = '3'; durInp.step = '0.1';
    durInp.value = '0.5'; durInp.style.cssText = 'width:58px;padding:2px 5px;font-size:11px';
    durRow.append(el('span', 'Duration (s):'), durInp);
    bin.append(durRow, el('div', 'ลาก Transition ไปวางที่หัวคลิป / ท้ายคลิป / รอยต่อ บน Timeline', 'stage-sub'));

    const allTr = [
      ['fade_in', 'Fade In (ดำ)', 'หัวคลิป · จากดำ'],
      ['fade_out', 'Fade Out (ดำ)', 'ท้ายคลิป · สู่ดำ'],
      ['fade_white_in', 'Fade White In', 'หัวคลิป · จากขาว'],
      ['fade_white_out', 'Fade White Out', 'ท้ายคลิป · สู่ขาว'],
      ['cross_fade', 'Cross Fade', 'รอยต่อ / หัว-ท้าย'],
      ['dissolve', 'Dissolve', 'ซ้อนละลาย'],
      ['dip_black', 'Dip to Black', 'ตัดผ่านสีดำ'],
      ['dip_white', 'Dip to White', 'ตัดผ่านสีขาว'],
    ];
    allTr.forEach(([tKey, tLbl, tSub]) => {
      const card = el('div', undefined, 'lw-tr-card');
      card.draggable = true;
      const prevBox = el('div', undefined, `lw-tr-prev ${tKey}`);
      const info = el('div'); info.style.minWidth = '0';
      const ttl = el('div', tLbl); ttl.style.cssText = 'font-size:11px;font-weight:700';
      const sub = el('div', tSub, 'stage-sub');
      info.append(ttl, sub);
      card.append(prevBox, info);
      card.ondragstart = ev => {
        lwDraggedTransition = { type: tKey, label: tLbl, duration: Math.max(0.1, Number(durInp.value || 0.5)) };
        if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', 'tr:' + tKey);
      };
      card.ondragend = () => { lwDraggedTransition = null; };
      card.onclick = async () => {
        const target = (selClip && selClip.kind === 'video') ? selClip : (tl.tracks.V1 || []).find(x => lwPlayhead >= x.startSec && lwPlayhead <= x.endSec);
        if (!target) return toast('คลิกเลือกคลิปบน Timeline หรือวางลากลงคลิปโดยตรง', true);
        const dur = Math.max(0.1, Math.min(3, Number(durInp.value || 0.5)));
        const prev = cloneTl(tl);
        if (tKey === 'fade_in' || tKey === 'fade_white_in') target.inTransition = { type: tKey, duration: dur };
        else if (tKey === 'fade_out' || tKey === 'fade_white_out') target.outTransition = { type: tKey, duration: dur };
        else {
          const isHead = Math.abs(lwPlayhead - target.startSec) <= Math.abs(target.endSec - lwPlayhead);
          if (isHead) target.inTransition = { type: tKey.includes('white') ? 'fade_white_in' : 'fade_in', duration: dur };
          else target.outTransition = { type: tKey.includes('white') ? 'fade_white_out' : 'fade_out', duration: dur };
        }
        await commitLightweightTimeline(tl, true, prev);
        toast(`ใส่ ${tLbl} (${dur}s) ให้ ${target.title} แล้ว`);
        renderWorkspace();
      };
      bin.append(card);
    });
  };
  if (lwBinTab === 'transitions') {
    renderTransitionsBin();
  }

  if (lwBinTab === 'media') bin.append(btn('+ ✨ Motion Studio (Remotion/HF)', () => openMotionStudioModal({ mode: 'overlay', track: 'V2' }), 'btn-outline'));

  // + Import Media (Image, Video, Audio WAV/MP3/M4A)
  let lwDraggedMedia = null;
  const impInput = document.createElement('input');
  impInput.type = 'file';
  impInput.multiple = true;
  impInput.accept = 'image/*,video/*,.wav,.mp3,.m4a,.aac,.ogg,audio/wav,audio/mpeg,audio/mp4';
  impInput.style.display = 'none';
  impInput.onchange = async () => {
    const files = [...(impInput.files || [])];
    impInput.value = '';
    if (!files.length) return;
    for (const f of files) {
      try {
        toast(`กำลังนำเข้า ${f.name}...`);
        const res = await fetch(`/api/jobs/${active.id}/media/import`, {
          method: 'POST',
          headers: { 'X-Filename': encodeURIComponent(f.name) },
          body: f,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
        if (data.job) {
          active = data.job;
          const ji = jobs.findIndex(x => x.id === active.id);
          if (ji >= 0) jobs[ji] = active;
        }
        toast(`นำเข้า ${f.name} เรียบร้อย (ลากลง Timeline ได้เลย)`);
      } catch (err) {
        toast(err.message || 'นำเข้าไฟล์ไม่สำเร็จ', true);
      }
    }
    renderWorkspace();
  };
  const impBtn = btn('+ Import Media', () => impInput.click(), 'btn-primary');
  impBtn.style.cssText = 'width:100%;padding:6px 8px;font-size:12px';
  impBtn.title = 'นำเข้าไฟล์ภาพ, วิดีโอ และเสียง WAV / MP3 / M4A';

  const earshotBtn = btn('🎵 Earshot K06 (Audio)', () => {
    const body = clear($('#shotModalBody'));
    const head = el('div', undefined, 'modal-head');
    head.append(el('h2', '🎵 Earshot K06 v1.0.0 · CPU Audio Coding'), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
    body.append(head);

    const catSel = el('select');
    [['sfx', 'SFX (Sound Effect)'], ['bgm_loop', 'BGM Loop (เพลงประกอบ)'], ['foley', 'Foley (เสียงวัตถุ/การเคลื่อนไหว)'], ['ambience', 'Ambience (เสียงบรรยากาศ)']].forEach(([v, l]) => {
      const o = el('option', l); o.value = v; catSel.append(o);
    });
    const promptInp = el('input');
    promptInp.value = 'a crisp whoosh for a motion transition';
    promptInp.placeholder = 'อธิบายเสียงที่ต้องการ (English prompt)...';
    const durInp = el('input');
    durInp.type = 'number'; durInp.min = '0.5'; durInp.max = '60'; durInp.step = '0.5'; durInp.value = '2';
    const trSel = el('select');
    ['A2', 'A3', 'A4', 'A1'].forEach(t => { const o = el('option', t); o.value = t; trSel.append(o); });

    const grid = el('div', undefined, 'form-grid');
    [['ประเภทเสียง (Category)', catSel], ['คำสั่งเสียง (Prompt)', promptInp], ['ความยาว (วินาที สำหรับ Loop/BGM)', durInp], ['Audio Track', trSel]].forEach(([lbl, inp]) => {
      const f = el('div', undefined, 'field'); f.append(el('label', lbl), inp); grid.append(f);
    });
    body.append(grid);
    const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '14px';
    const genBtn = btn('⚡ สร้างเสียงด้วย Earshot K06 & วางบน Timeline', async () => {
      setBtnLoading(genBtn, 'กำลังสังเคราะห์เสียง...');
      try {
        const res = await api(`/api/jobs/${active.id}/generate-audio`, {
          prompt: promptInp.value.trim(),
          category: catSel.value,
          durationSec: Number(durInp.value || 0),
          track: trSel.value,
          startSec: Number(lwPlayhead.toFixed(2)),
        });
        if (res.job) {
          active = res.job;
          const ji = jobs.findIndex(x => x.id === active.id);
          if (ji >= 0) jobs[ji] = active;
        }
        if (res.item) {
          const prev = cloneTl(tl);
          const dur = Math.max(0.2, Number(res.item.durationSec || 1));
          const tr = trSel.value || 'A2';
          const cid = `clip-${tr.toLowerCase()}-${Date.now().toString(36)}`;
          tl.tracks[tr] = tl.tracks[tr] || [];
          tl.tracks[tr].push({
            id: cid, kind: 'audio', title: res.item.title, file: res.item.file, mediaUrl: res.item.mediaUrl,
            startSec: Number(lwPlayhead.toFixed(2)), endSec: Number((lwPlayhead + dur).toFixed(2)),
            sourceIn: 0, sourceOut: dur, maxDur: dur, volume: 1.0, muted: false, enabled: true,
          });
          lwSelectedId = cid;
          lwSelectedIds = new Set([cid]);
          await commitLightweightTimeline(tl, true, prev);
        }
        $('#shotModal').style.display = 'none';
        toast(`สร้างเสียง ${res.item?.title || 'Earshot'} สำเร็จ!`);
        renderWorkspace();
      } catch (e) { toast(e.message, true); }
      finally { genBtn.disabled = false; genBtn.textContent = '⚡ สร้างเสียงด้วย Earshot K06 & วางบน Timeline'; }
    }, 'btn-primary');
    acts.append(genBtn);
    body.append(acts);
    $('#shotModal').style.display = 'flex';
  }, 'btn-outline');
  earshotBtn.style.cssText = 'width:100%;padding:5px 8px;font-size:11.5px';
  earshotBtn.title = 'สร้างเสียง BGM Loop, SFX, Foley, Ambience ด้วย Earshot K06 (CPU)';
  if (lwBinTab === 'media') {
    bin.append(impInput, impBtn, earshotBtn);
    const impList = active.imported_media || [];
    const motIdsInImp = new Set(impList.filter(x => x.motionId || x.isMotion).map(x => x.motionId || x.id));
    const extraMots = (active.motions || []).filter(m => m.motionId && !motIdsInImp.has(m.motionId)).map(m => ({
      id: m.motionId,
      title: `[${String(m.mode || 'motion').toUpperCase()} · ${m.preset || ''}] ${m.title || ''}`,
      file: m.file,
      mediaUrl: m.mediaUrl,
      thumbUrl: m.thumbUrl || '',
      kind: 'video',
      durationSec: m.durationSec || 4,
      isMotion: true,
      motionId: m.motionId,
      motionMode: m.mode,
      preset: m.preset,
    }));
    const allImp = [...impList, ...extraMots];
    const motionItems = allImp.filter(im => im.motionId || im.isMotion);
    const audioItems = allImp.filter(im => im.kind === 'audio');
    const footageImp = allImp.filter(im => !(im.motionId || im.isMotion) && im.kind !== 'audio');
    const footageShots = shots.filter(s => s.videoUrl);

    const subTabs = el('div');
    subTabs.style.cssText = 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;margin:2px 0 4px';
    [
      ['footage', `🎬 ฟุต (${footageShots.length + footageImp.length})`],
      ['audio', `🎵 เสียง (${audioItems.length})`],
      ['motion', `✨ Motion (${motionItems.length})`],
    ].forEach(([fk, fl]) => {
      const tb = el('button', fl, 'lw-bin-tab' + (lwMediaFilter === fk ? ' active' : ''));
      tb.type = 'button';
      tb.style.fontSize = '10.5px';
      tb.onclick = () => {
        lwMediaFilter = fk;
        try { localStorage.setItem('lk_media_filter', fk); } catch {}
        renderWorkspace();
      };
      subTabs.append(tb);
    });
    bin.append(subTabs);

    const visibleImp = lwMediaFilter === 'motion' ? motionItems : (lwMediaFilter === 'audio' ? audioItems : footageImp);
    visibleImp.forEach(im => {
      const item = el('div', undefined, 'lw-bin-item');
      item.draggable = true;
      if (im.kind === 'image' && im.mediaUrl) {
        const img = el('img'); img.src = im.mediaUrl; img.loading = 'lazy'; item.append(img);
      } else {
        item.append(el('div', im.kind === 'audio' ? '🎵' : (im.motionId ? '✨' : '🎬'), 'lw-bin-thumb-icon'));
      }
      const info = el('div'); info.style.minWidth = '0'; info.style.flex = '1';
      const ttl = el('div', `${im.title} (${Number(im.durationSec || 4).toFixed(1)}s)`);
      ttl.style.cssText = 'font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      const motMeta = im.motionId ? (active.motions || []).find(m => m.motionId === im.motionId) : null;
      const subTxt = im.motionId
        ? `${im.motionId}${motMeta?.refId ? ' · ' + motMeta.refId : ''} · ดับเบิลคลิก/✏️ เพื่อแก้`
        : (im.kind === 'audio' ? 'Voice-over / Audio · ลากลง A1-A4' : `${im.kind} · ลากลง V1-V4`);
      const sub = el('div', subTxt, 'stage-sub');
      info.append(ttl, sub);
      item.append(info);
      if (im.motionId) {
        const eb = btn('✏️', ev => { ev.stopPropagation(); openMotionStudioModal({ motionId: im.motionId }); }, 'btn-outline');
        eb.style.cssText = 'padding:2px 6px;font-size:11px;flex-shrink:0';
        eb.title = 'แก้ไข Motion & Re-render';
        item.append(eb);
      }
      item.title = im.motionId ? 'ลากลง Timeline หรือกด ✏️ เพื่อแก้ไข Motion' : 'ลากลง Track บน Timeline หรือกด + เพื่อวาง ณ Playhead';
      item.ondragstart = ev => {
        lwDraggedMedia = { ...im };
        if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', im.id);
      };
      const insertBinItem = async () => {
        const prev = cloneTl(tl);
        const dur = Number(im.durationSec || 4);
        const st = Number(lwPlayhead.toFixed(2));
        const tr = findFreeTrackForClip(tl, im.kind === 'audio' ? 'A2' : (im.motionMode === 'full_scene' ? 'V1' : 'V2'), st, st + dur, null, im.kind === 'audio');
        const cid = `clip-${tr.toLowerCase()}-${Date.now().toString(36)}`;
        tl.tracks[tr] = tl.tracks[tr] || [];
        tl.tracks[tr].push({
          id: cid, kind: im.kind, title: im.title, file: im.file, mediaUrl: im.mediaUrl, thumbUrl: im.thumbUrl || '',
          motionId: im.motionId || null, motionMode: im.motionMode || null, preset: im.preset || null,
          startSec: st, endSec: Number((st + dur).toFixed(2)), sourceIn: 0, sourceOut: dur, maxDur: im.kind === 'image' ? 60 : dur,
          volume: 1.0, muted: false, enabled: true,
        });
        lwSelectedId = cid;
        lwSelectedIds = new Set([cid]);
        await commitLightweightTimeline(tl, true, prev);
        renderWorkspace();
      };
      item.onclick = () => toast(`เลือก ${im.title} · ลากลง Timeline หรือกด + เพื่อวาง ณ Playhead`);
      item.ondblclick = () => im.motionId ? openMotionStudioModal({ motionId: im.motionId }) : insertBinItem();
      const addB = btn('+', ev => { ev.stopPropagation(); insertBinItem(); }, 'btn-outline');
      addB.style.cssText = 'padding:2px 6px;font-size:11px;flex-shrink:0';
      addB.title = 'วางลง Timeline ณ ตำแหน่ง Playhead';
      item.append(addB);
      bin.append(item);
    });
  }

  if (lwBinTab === 'media' && lwMediaFilter === 'footage') shots.forEach((s, idx) => {
    if (!s.videoUrl) return;
    const item = el('div', undefined, 'lw-bin-item');
    item.draggable = true;
    item.ondragstart = ev => {
      lwDraggedMedia = {
        id: `shot-${idx + 1}`, kind: 'video', title: `S${String(idx + 1).padStart(2, '0')}`,
        file: `shot-${idx + 1}.mp4`, mediaUrl: s.videoUrl, thumbUrl: s.imageUrl || '',
        durationSec: Number(s.durationSec || 4),
      };
      if (ev.dataTransfer) ev.dataTransfer.setData('text/plain', lwDraggedMedia.id);
    };
    if (s.imageUrl) {
      const im = el('img'); im.src = s.imageUrl; im.loading = 'lazy'; item.append(im);
    }
    const info = el('div'); info.style.minWidth = '0'; info.style.flex = '1';
    const ttl = el('div', `S${String(idx + 1).padStart(2, '0')} (${Number(s.durationSec || 4).toFixed(1)}s)`);
    ttl.style.fontSize = '11px'; ttl.style.fontWeight = '600';
    const sub = el('div', s.sceneTitle || '', 'stage-sub');
    sub.style.whiteSpace = 'nowrap'; sub.style.overflow = 'hidden'; sub.style.textOverflow = 'ellipsis';
    info.append(ttl, sub);
    item.append(info);
    item.title = 'คลิกเพื่อ Insert เข้า V1+A1 ณ Playhead';
    item.onclick = async () => {
      const prev = cloneTl(tl);
      const dur = Number(s.durationSec || 4);
      const vidId = `clip-v1-${Date.now()}`;
      const audId = `clip-a1-${Date.now()}`;
      const st = Number(lwPlayhead.toFixed(2));
      tl.tracks.V1.push({
        id: vidId, kind: 'video', title: `S${String(idx + 1).padStart(2, '0')}`,
        file: `shot-${idx + 1}.mp4`, mediaUrl: s.videoUrl, thumbUrl: s.imageUrl || '',
        startSec: st, endSec: Number((st + dur).toFixed(2)), sourceIn: 0, sourceOut: dur, maxDur: dur,
        volume: 1.0, muted: false, enabled: true, linkedAudioId: audId,
      });
      tl.tracks.A1.push({
        id: audId, kind: 'audio', title: `A · S${String(idx + 1).padStart(2, '0')}`,
        file: `shot-${idx + 1}.mp4`, mediaUrl: s.videoUrl,
        startSec: st, endSec: Number((st + dur).toFixed(2)), sourceIn: 0, sourceOut: dur, maxDur: dur,
        volume: 1.0, muted: false, enabled: true, linkId: vidId,
      });
      lwSelectedId = vidId;
      await commitLightweightTimeline(tl, true, prev);
      renderWorkspace();
    };
    bin.append(item);
  });
  visRow.append(bin);

  // Visual-First Preview Monitor (480p proxy preview + next-clip preload + buffer sync + Transform + Transitions)
  const monitor = el('div', undefined, 'lw-monitor');
  const stage = el('div', undefined, 'lw-stage');
  const vid = el('video');
  vid.id = 'lwPreviewVideo';
  vid.preload = 'auto';
  vid.playsInline = true;
  const crossVid = el('video', undefined, 'lw-cross-vid');
  crossVid.preload = 'auto';
  crossVid.muted = true;
  crossVid.playsInline = true;
  const fadeOverlay = el('div', undefined, 'lw-fade-overlay');
  const preloadVid = el('video');
  preloadVid.preload = 'auto';
  preloadVid.muted = true;
  preloadVid.style.display = 'none';
  const bufEl = el('div', undefined, 'lw-buf');
  bufEl.append(el('span', undefined, 'spinner'), el('span', 'Buffering...'));
  const motionOverlay = el('div', undefined, 'lw-motion-overlay');
  const baseImg = el('img', undefined, 'lw-stage-img');
  baseImg.style.zIndex = '1';
  const extraAudioPool = new Map(); // clipId -> <audio> for Voice-over / A1-A4 playback

  // Upper video/image layer elements (V2, V3, V4) for live multi-layer / crop compositing
  const layerVids = {};
  const layerImgs = {};
  const loadedLayerUrls = {};
  ['V2', 'V3', 'V4'].forEach((tr, idx) => {
    const lv = el('video', undefined, 'lw-layer-vid');
    lv.preload = 'auto';
    lv.muted = true;
    lv.playsInline = true;
    lv.style.zIndex = String(2 + idx);
    layerVids[tr] = lv;
    const li = el('img', undefined, 'lw-stage-img');
    li.style.zIndex = String(2 + idx);
    layerImgs[tr] = li;
  });

  // Interactive Transform & Crop Box on Preview Monitor
  const tfBox = el('div', undefined, 'lw-transform-box');
  ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach(dir => {
    const h = el('div', undefined, `lw-tf-h ${dir}`);
    h.dataset.dir = dir;
    tfBox.append(h);
  });
  const stageModePill = el('button', '⬚ Transform (ดับเบิลคลิกสลับ Crop)', 'lw-stage-mode-pill');
  stageModePill.type = 'button';
  stageModePill.onclick = () => {
    lwPreviewMode = lwPreviewMode === 'crop' ? 'transform' : 'crop';
    syncPreviewToPlayhead(false);
  };
  const tfResetBtn = btn('↺ Reset', async () => {
    const hit = lwSelectedId ? findClipInTl(tl, lwSelectedId) : null;
    if (!hit?.clip) return;
    const prev = cloneTl(tl);
    hit.clip.transform = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    hit.clip.crop = { top: 0, right: 0, bottom: 0, left: 0 };
    await commitLightweightTimeline(tl, true, prev);
    syncPreviewToPlayhead(false);
  }, 'lw-tf-reset');

  const stageCanvas = el('div', undefined, 'lw-stage-canvas');
  const applyStageZoom = () => {
    stageCanvas.style.transform = `scale(${lwPreviewZoom})`;
    stageCanvas.classList.toggle('zoomed-out', lwPreviewZoom < 0.99);
  };
  applyStageZoom();
  const stageZoomWrap = el('div', undefined, 'lw-stage-zoom');
  stageZoomWrap.append(el('span', 'มุมมอง'));
  const stageZoomSel = el('select');
  stageZoomSel.title = 'ย่อมุมมองจอ Preview เพื่อจับจุดที่ขยายล้นเฟรม';
  [[1, 'Fit (100%)'], [0.75, '75%'], [0.5, '50%'], [0.25, '25%']].forEach(([v, l]) => {
    const o = el('option', l); o.value = String(v); stageZoomSel.append(o);
  });
  stageZoomSel.value = String(lwPreviewZoom);
  stageZoomSel.onchange = () => {
    lwPreviewZoom = Number(stageZoomSel.value || 1);
    try { localStorage.setItem('lk_prev_zoom', String(lwPreviewZoom)); } catch {}
    applyStageZoom();
    syncPreviewToPlayhead(false);
  };
  stageZoomWrap.append(stageZoomSel);

  const stageFrameGuide = el('div', undefined, 'lw-stage-frame-guide');
  stageCanvas.append(vid, baseImg, crossVid, layerVids.V2, layerVids.V3, layerVids.V4, layerImgs.V2, layerImgs.V3, layerImgs.V4, fadeOverlay, preloadVid, motionOverlay, stageFrameGuide, tfBox);
  stage.append(stageCanvas, bufEl, stageModePill, tfResetBtn, stageZoomWrap);
  monitor.append(stage);

  const timeLbl = el('span', `${fmtSec(lwPlayhead)} / ${fmtSec(totalDur)}`, 'badge gold');
  let loadedClipUrl = '';
  let loadedCrossUrl = '';
  let preloadedUrl = '';
  let lastSeekAt = 0;
  let pendingSeekTimer = 0;

  const previewUrlFor = c => (c?.mediaUrl || '').replace(/(\/shot-\d+)\.mp4$/i, '$1-proxy.mp4');

  const applyClipTransformCss = (clipEl, c) => {
    const tf = c?.transform || {};
    const sx = Number(tf.scaleX ?? 1);
    const sy = Number(tf.scaleY ?? 1);
    const tx = Number(tf.x ?? 0);
    const ty = Number(tf.y ?? 0);
    const cr = c?.crop || {};
    const ct = Number(cr.top ?? 0);
    const crr = Number(cr.right ?? 0);
    const cb = Number(cr.bottom ?? 0);
    const cl = Number(cr.left ?? 0);
    clipEl.style.transform = `translate(${tx}%, ${ty}%) scale(${sx}, ${sy})`;
    clipEl.style.clipPath = (ct || crr || cb || cl) ? `inset(${ct}% ${crr}% ${cb}% ${cl}%)` : '';
  };

  const getActiveLayerEl = c => {
    const hit = c ? findClipInTl(tl, c.id) : null;
    if (hit && layerVids[hit.track]) return c.kind === 'image' ? layerImgs[hit.track] : layerVids[hit.track];
    return c?.kind === 'image' ? baseImg : vid;
  };

  const updateTransformBoxUi = targetV => {
    const isSel = targetV && targetV.id === lwSelectedId && lwTool === 'select';
    tfBox.classList.toggle('on', Boolean(isSel));
    tfBox.classList.toggle('crop-mode', Boolean(isSel && lwPreviewMode === 'crop'));
    stageModePill.classList.toggle('on', Boolean(isSel));
    stageModePill.classList.toggle('crop', Boolean(isSel && lwPreviewMode === 'crop'));
    stageModePill.textContent = lwPreviewMode === 'crop'
      ? '✂ Crop Mode (ลากขอบเพื่อครอป · ดับเบิลคลิกกลับ Transform)'
      : '⬚ Transform Mode (ดับเบิลคลิกเพื่อ Crop)';

    const tf = targetV?.transform || { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    const cr = targetV?.crop || { top: 0, right: 0, bottom: 0, left: 0 };
    const sx = Number(tf.scaleX ?? 1), sy = Number(tf.scaleY ?? 1);
    const tx = Number(tf.x ?? 0), ty = Number(tf.y ?? 0);
    const ct = Number(cr.top ?? 0), crr = Number(cr.right ?? 0), cb = Number(cr.bottom ?? 0), cl = Number(cr.left ?? 0);
    const hasTf = Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01 || Math.abs(tx) > 0.2 || Math.abs(ty) > 0.2 || (ct + crr + cb + cl) > 0.2;
    tfResetBtn.classList.toggle('on', Boolean(isSel && hasTf));
    const scEl = document.getElementById('lwTfScaleInp');
    const xEl = document.getElementById('lwTfXInp');
    const yEl = document.getElementById('lwTfYInp');
    if (scEl && document.activeElement !== scEl) scEl.value = String(Math.round(sx * 100));
    if (xEl && document.activeElement !== xEl) xEl.value = String(Math.round(tx));
    if (yEl && document.activeElement !== yEl) yEl.value = String(Math.round(ty));
    if (!isSel) return;
    const sw = stageCanvas.clientWidth || 640;
    const sh = stageCanvas.clientHeight || 360;
    const fullW = Math.max(24, sw * sx);
    const fullH = Math.max(24, sh * sy);
    const fullLeft = (sw - fullW) / 2 + (tx / 100) * sw;
    const fullTop = (sh - fullH) / 2 + (ty / 100) * sh;
    if (lwPreviewMode === 'crop') {
      tfBox.style.left = `${fullLeft + (cl / 100) * fullW}px`;
      tfBox.style.top = `${fullTop + (ct / 100) * fullH}px`;
      tfBox.style.width = `${Math.max(18, fullW * (1 - (cl + crr) / 100))}px`;
      tfBox.style.height = `${Math.max(18, fullH * (1 - (ct + cb) / 100))}px`;
    } else {
      tfBox.style.left = `${fullLeft}px`;
      tfBox.style.top = `${fullTop}px`;
      tfBox.style.width = `${fullW}px`;
      tfBox.style.height = `${fullH}px`;
    }
  };

  tfBox.onmousedown = ev => {
    const hit = lwSelectedId ? findClipInTl(tl, lwSelectedId) : null;
    const c = hit?.clip;
    if (!c || (c.kind !== 'video' && c.kind !== 'image')) return;
    ev.stopPropagation(); ev.preventDefault();
    const handle = ev.target.closest('.lw-tf-h');
    const dir = handle?.dataset.dir || 'move';
    const sw = stageCanvas.clientWidth || 640;
    const sh = stageCanvas.clientHeight || 360;
    const orig = { x: 0, y: 0, scaleX: 1, scaleY: 1, ...(c.transform || {}) };
    const origCrop = { top: 0, right: 0, bottom: 0, left: 0, ...(c.crop || {}) };
    c.transform = { ...orig };
    c.crop = { ...origCrop };
    const prev = cloneTl(tl);
    const sx0 = ev.clientX, sy0 = ev.clientY;
    const targetEl = getActiveLayerEl(c);
    let changed = false;
    const onMove = mv => {
      const z = Math.max(0.15, lwPreviewZoom || 1);
      const dx = (mv.clientX - sx0) / z;
      const dy = (mv.clientY - sy0) / z;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) changed = true;
      if (!changed) return;
      if (dir === 'move') {
        c.transform.x = Number((orig.x + (dx / sw) * 100).toFixed(2));
        c.transform.y = Number((orig.y + (dy / sh) * 100).toFixed(2));
      } else if (lwPreviewMode === 'crop') {
        const fw = Math.max(24, sw * orig.scaleX);
        const fh = Math.max(24, sh * orig.scaleY);
        const dPctX = (dx / fw) * 100;
        const dPctY = (dy / fh) * 100;
        if (dir.includes('w')) c.crop.left = Number(Math.max(0, Math.min(90 - c.crop.right, origCrop.left + dPctX)).toFixed(2));
        if (dir.includes('e')) c.crop.right = Number(Math.max(0, Math.min(90 - c.crop.left, origCrop.right - dPctX)).toFixed(2));
        if (dir.includes('n')) c.crop.top = Number(Math.max(0, Math.min(90 - c.crop.bottom, origCrop.top + dPctY)).toFixed(2));
        if (dir.includes('s')) c.crop.bottom = Number(Math.max(0, Math.min(90 - c.crop.top, origCrop.bottom - dPctY)).toFixed(2));
      } else {
        const signX = dir.includes('e') ? 1 : (dir.includes('w') ? -1 : 0);
        const signY = dir.includes('s') ? 1 : (dir.includes('n') ? -1 : 0);
        let nextSx = orig.scaleX + (signX * dx * 2) / sw;
        let nextSy = orig.scaleY + (signY * dy * 2) / sh;
        if (dir.length === 2 && !mv.shiftKey) {
          const delta = Math.abs(dx / sw) > Math.abs(dy / sh) ? (signX * dx * 2) / sw : (signY * dy * 2) / sh;
          nextSx = orig.scaleX + delta;
          nextSy = orig.scaleY + delta;
        }
        c.transform.scaleX = Number(Math.max(0.15, Math.min(3.5, nextSx)).toFixed(3));
        c.transform.scaleY = Number(Math.max(0.15, Math.min(3.5, nextSy)).toFixed(3));
      }
      applyClipTransformCss(targetEl, c);
      updateTransformBoxUi(c);
    };
    const onUp = async () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (changed) await commitLightweightTimeline(tl, true, prev);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  tfBox.ondblclick = ev => {
    ev.stopPropagation();
    lwPreviewMode = lwPreviewMode === 'crop' ? 'transform' : 'crop';
    syncPreviewToPlayhead(false);
  };
  stage.ondblclick = () => {
    if (!lwSelectedId) return;
    lwPreviewMode = lwPreviewMode === 'crop' ? 'transform' : 'crop';
    syncPreviewToPlayhead(false);
  };

  let bufDelayTimer = null;
  const setBuf = (on, immediate = false) => {
    clearTimeout(bufDelayTimer);
    if (!on) {
      bufEl.classList.remove('on');
      return;
    }
    if (immediate) {
      bufEl.classList.add('on');
      return;
    }
    bufDelayTimer = setTimeout(() => {
      if (vid.seeking || vid.readyState < 3) bufEl.classList.add('on');
    }, 180);
  };
  vid.onwaiting = () => setBuf(true);
  vid.onseeking = () => setBuf(true);
  vid.onloadeddata = () => {
    if (!vid.seeking) setBuf(false);
  };
  vid.oncanplay = () => {
    setBuf(false);
    if (lwPlaying && vid.paused) vid.play().catch(() => {});
  };
  vid.oncanplaythrough = () => setBuf(false);
  vid.onseeked = () => {
    setBuf(false);
    if (lwPlaying && vid.paused && vid.readyState >= 3) vid.play().catch(() => {});
  };

  const renderMotionAt = t => {
    motionOverlay.innerHTML = '';
    for (const tr of ['V2', 'V3', 'V4']) {
      if (tl.trackMeta?.[tr]?.hidden) continue;
      (tl.tracks[tr] || []).forEach(mc => {
        if (mc.kind === 'motion' && mc.enabled !== false && t >= mc.startSec && t < mc.endSec) {
          const card = el('div', undefined, 'lw-motion-card');
          card.append(el('div', `${mc.engine || 'Remotion + HyperFrames'} · ${tr}`, 'gold'));
          const h = el('div', mc.title || 'Motion Overlay');
          h.style.fontSize = '15px'; h.style.fontWeight = '700';
          card.append(h);
          motionOverlay.append(card);
        }
      });
    }
  };

  const findActiveAndNext = t => {
    const activeV = tl.trackMeta?.V1?.hidden
      ? null
      : (tl.tracks.V1 || []).find(c => (c.kind === 'video' || c.kind === 'image') && c.enabled !== false && t >= c.startSec && t < c.endSec) || null;
    const v1Sorted = [...(tl.tracks.V1 || [])].filter(c => (c.kind === 'video' || c.kind === 'image') && c.enabled !== false).sort((a, b) => a.startSec - b.startSec);
    const nextV = activeV ? v1Sorted.find(c => c.startSec >= activeV.endSec - 0.05 && c.id !== activeV.id) : v1Sorted[0];
    return { activeV, nextV };
  };

  const seekVideoThrottled = (targetOffset, immediate = false) => {
    const now = performance.now();
    if (!immediate && (vid.seeking || now - lastSeekAt < 85)) {
      clearTimeout(pendingSeekTimer);
      pendingSeekTimer = setTimeout(() => {
        if (!lwPlaying && loadedClipUrl && Math.abs((vid.currentTime || 0) - targetOffset) > 0.06) {
          lastSeekAt = performance.now();
          try { vid.currentTime = targetOffset; } catch {}
        }
      }, 95);
      return;
    }
    if (vid.readyState >= 1 && Math.abs((vid.currentTime || 0) - targetOffset) > 0.08) {
      lastSeekAt = now;
      try { vid.currentTime = targetOffset; } catch {}
    }
  };

  const syncPreviewToPlayhead = (autoPlay = false) => {
    timeLbl.textContent = `${fmtSec(lwPlayhead)} / ${fmtSec(totalDur)}`;
    const needle = document.querySelector('#lwPlayhead');
    if (needle) {
      needle.style.left = `${92 + lwPlayhead * lwPxPerSec}px`;
      needle.classList.toggle('pinned', lwPlayheadPinned);
    }
    saveLwUiState();
    renderMotionAt(lwPlayhead);

    const { activeV, nextV } = findActiveAndNext(lwPlayhead);
    if (nextV) {
      const nUrl = previewUrlFor(nextV);
      if (nUrl && preloadedUrl !== nUrl) {
        preloadedUrl = nUrl;
        preloadVid.src = nUrl;
      }
    }

    // Reset transition visuals before evaluating active transitions
    crossVid.style.opacity = '0';
    fadeOverlay.style.opacity = '0';

    if (activeV && activeV.kind === 'image') {
      if (!vid.paused) vid.pause();
      vid.style.display = 'none';
      baseImg.style.display = 'block';
      if (baseImg.src !== activeV.mediaUrl) baseImg.src = activeV.mediaUrl;
      applyClipTransformCss(baseImg, activeV);
      setBuf(false);
    } else if (activeV) {
      baseImg.style.display = 'none';
      vid.style.display = 'block';
      const pUrl = previewUrlFor(activeV);
      const switching = loadedClipUrl !== pUrl;
      if (switching) {
        loadedClipUrl = pUrl;
        setBuf(true);
        vid.src = pUrl;
        if (activeV.thumbUrl) vid.poster = activeV.thumbUrl;
      }
      applyClipTransformCss(vid, activeV);

      const targetOffset = Math.max(0, (activeV.sourceIn || 0) + (lwPlayhead - activeV.startSec) * Number(activeV.speed || 1));
      const aClip = activeV.linkedAudioId ? findClipInTl(tl, activeV.linkedAudioId)?.clip : null;
      const muted = Boolean(tl.trackMeta?.A1?.muted || aClip?.muted || activeV.muted);
      const vol = muted ? 0 : Math.min(1, Number(aClip?.volume ?? activeV.volume ?? 1));
      vid.volume = vol;
      vid.muted = muted;
      try { vid.playbackRate = Math.max(0.25, Math.min(4, Number(activeV.speed || 1))); } catch {}

      if (autoPlay) {
        if (switching || Math.abs((vid.currentTime || 0) - targetOffset) > 0.45) {
          seekVideoThrottled(targetOffset, true);
        }
        if (vid.readyState >= 3 && !vid.seeking) {
          setBuf(false);
          if (vid.paused) vid.play().catch(() => {});
        } else {
          setBuf(true);
          if (!vid.paused) vid.pause();
        }
      } else {
        if (!vid.paused) vid.pause();
        seekVideoThrottled(targetOffset, switching);
        if (vid.readyState >= 2 && !vid.seeking) setBuf(false);
      }

      // Live Preview: Clip Head/Tail Fades
      let overlayColor = '#000';
      let overlayOp = 0;
      if (activeV.inTransition?.type) {
        const d = Math.max(0.05, Number(activeV.inTransition.duration || 0.5));
        const elap = lwPlayhead - activeV.startSec;
        if (elap >= 0 && elap < d) {
          overlayColor = String(activeV.inTransition.type).includes('white') ? '#fff' : '#000';
          overlayOp = Math.max(overlayOp, 1 - elap / d);
        }
      }
      if (activeV.outTransition?.type) {
        const d = Math.max(0.05, Number(activeV.outTransition.duration || 0.5));
        const rem = activeV.endSec - lwPlayhead;
        if (rem >= 0 && rem < d) {
          overlayColor = String(activeV.outTransition.type).includes('white') ? '#fff' : '#000';
          overlayOp = Math.max(overlayOp, 1 - rem / d);
        }
      }

      // Live Preview: Junction Transitions (Cross Fade, Dissolve, Dip to Black/White)
      for (const tr of (tl.transitions || [])) {
        const lClip = findClipInTl(tl, tr.leftClipId)?.clip;
        const rClip = findClipInTl(tl, tr.rightClipId)?.clip;
        if (!lClip || !rClip) continue;
        const d = Math.max(0.08, Number(tr.duration || 0.5));
        const align = Math.max(0, Math.min(1, Number(tr.align ?? 0.5)));
        const cutT = lClip.endSec;
        const tStart = Math.max(lClip.startSec + 0.05, cutT - d * align);
        const tEnd = Math.min(rClip.endSec - 0.05, tStart + d);
        if (lwPlayhead >= tStart && lwPlayhead <= tEnd && tEnd > tStart) {
          const p = (lwPlayhead - tStart) / (tEnd - tStart);
          if (tr.type === 'dip_black' || tr.type === 'dip_white') {
            overlayColor = tr.type === 'dip_white' ? '#fff' : '#000';
            overlayOp = Math.max(overlayOp, p < 0.5 ? p * 2 : (1 - p) * 2);
          } else if (tr.type === 'cross_fade' || tr.type === 'dissolve') {
            const otherClip = lwPlayhead < cutT ? rClip : lClip;
            const cUrl = previewUrlFor(otherClip);
            if (cUrl) {
              if (loadedCrossUrl !== cUrl) {
                loadedCrossUrl = cUrl;
                crossVid.src = cUrl;
              }
              applyClipTransformCss(crossVid, otherClip);
              const cOff = Math.max(0, (otherClip.sourceIn || 0) + (lwPlayhead - otherClip.startSec) * Number(otherClip.speed || 1));
              if (crossVid.readyState >= 1 && Math.abs((crossVid.currentTime || 0) - cOff) > 0.12) {
                try { crossVid.currentTime = cOff; } catch {}
              }
              crossVid.style.opacity = String(lwPlayhead < cutT ? p : (1 - p));
            }
          }
          break;
        }
      }
      if (overlayOp > 0.005) {
        fadeOverlay.style.background = overlayColor;
        fadeOverlay.style.opacity = String(Math.min(1, overlayOp));
      }
    } else {
      baseImg.style.display = 'none';
      vid.style.display = 'block';
      setBuf(false);
      if (!vid.paused) vid.pause();
    }

    // Composite V2, V3, V4 overlay video/image clips & show Transform/Crop box on selected active clip
    let selActive = (activeV && activeV.id === lwSelectedId) ? activeV : null;
    ['V2', 'V3', 'V4'].forEach(tr => {
      const lv = layerVids[tr];
      const li = layerImgs[tr];
      if (!lv) return;
      const hidden = Boolean(tl.trackMeta?.[tr]?.hidden);
      const ovClip = !hidden ? (tl.tracks[tr] || []).find(c => (c.kind === 'video' || c.kind === 'image') && c.enabled !== false && lwPlayhead >= c.startSec && lwPlayhead < c.endSec) : null;
      if (!ovClip) {
        lv.style.display = 'none';
        if (li) li.style.display = 'none';
        if (!lv.paused) lv.pause();
        return;
      }
      if (ovClip.id === lwSelectedId) selActive = ovClip;
      if (ovClip.kind === 'image') {
        lv.style.display = 'none';
        if (!lv.paused) lv.pause();
        if (li) {
          li.style.display = 'block';
          if (li.src !== ovClip.mediaUrl) li.src = ovClip.mediaUrl;
          applyClipTransformCss(li, ovClip);
        }
        return;
      }
      if (li) li.style.display = 'none';
      lv.style.display = 'block';
      const oUrl = previewUrlFor(ovClip);
      if (oUrl && loadedLayerUrls[tr] !== oUrl) {
        loadedLayerUrls[tr] = oUrl;
        lv.src = oUrl;
      }
      applyClipTransformCss(lv, ovClip);
      const oOff = Math.max(0, (ovClip.sourceIn || 0) + (lwPlayhead - ovClip.startSec) * Number(ovClip.speed || 1));
      try { lv.playbackRate = Math.max(0.25, Math.min(4, Number(ovClip.speed || 1))); } catch {}
      if (autoPlay) {
        if (Math.abs((lv.currentTime || 0) - oOff) > 0.35 && lv.readyState >= 1) {
          try { lv.currentTime = oOff; } catch {}
        }
        if (lv.paused && lv.readyState >= 2) lv.play().catch(() => {});
      } else {
        if (!lv.paused) lv.pause();
        if (lv.readyState >= 1 && Math.abs((lv.currentTime || 0) - oOff) > 0.08 && !lv.seeking) {
          try { lv.currentTime = oOff; } catch {}
        }
      }
    });

    // Live Audio Playback for Voice-over / A1..A4 clips (excluding V1's linkedAudioId when V1 video plays it)
    const activeAudioIds = new Set();
    const v1LinkedAud = (activeV && activeV.kind === 'video') ? activeV.linkedAudioId : null;
    ['A1', 'A2', 'A3', 'A4'].forEach(tr => {
      const trMuted = Boolean(tl.trackMeta?.[tr]?.muted);
      (tl.tracks[tr] || []).forEach(ac => {
        if (ac.kind !== 'audio' || ac.enabled === false) return;
        if (ac.id === v1LinkedAud) return;
        if (lwPlayhead >= ac.startSec && lwPlayhead < ac.endSec) {
          activeAudioIds.add(ac.id);
          let aEl = extraAudioPool.get(ac.id);
          if (!aEl) {
            aEl = new Audio();
            aEl.preload = 'auto';
            extraAudioPool.set(ac.id, aEl);
          }
          const aSrc = ac.mediaUrl || '';
          if (aSrc && aEl.dataset.src !== aSrc) {
            aEl.dataset.src = aSrc;
            aEl.src = aSrc;
          }
          const muted = trMuted || Boolean(ac.muted);
          aEl.muted = muted;
          aEl.volume = muted ? 0 : Math.min(1, Math.max(0, Number(ac.volume ?? 1)));
          try { aEl.playbackRate = Math.max(0.25, Math.min(4, Number(ac.speed || 1))); } catch {}
          const aOff = Math.max(0, (ac.sourceIn || 0) + (lwPlayhead - ac.startSec) * Number(ac.speed || 1));
          if (autoPlay) {
            if (aEl.readyState >= 1 && Math.abs((aEl.currentTime || 0) - aOff) > 0.35) {
              try { aEl.currentTime = aOff; } catch {}
            }
            if (aEl.paused && !muted) aEl.play().catch(() => {});
          } else {
            if (!aEl.paused) aEl.pause();
            if (aEl.readyState >= 1 && Math.abs((aEl.currentTime || 0) - aOff) > 0.1) {
              try { aEl.currentTime = aOff; } catch {}
            }
          }
        }
      });
    });
    extraAudioPool.forEach((aEl, cid) => {
      if (!activeAudioIds.has(cid) && !aEl.paused) aEl.pause();
    });

    updateTransformBoxUi(selActive);
  };

  // Transport & Lightweight Editing Tools
  const transport = el('div', undefined, 'lw-transport');
  const playBtn = btn('▶ Play', () => {
    lwPlaying = !lwPlaying;
    playBtn.textContent = lwPlaying ? '⏸ Pause' : '▶ Play';
    if (lwPlaying) {
      syncPreviewToPlayhead(true);
      lwPlayTimer = setInterval(() => {
        const { activeV } = findActiveAndNext(lwPlayhead);
        if (activeV) {
          // Hold playhead & audio if buffering or seeking so A/V stays synced
          if (vid.readyState < 3 || vid.seeking) {
            setBuf(true);
            if (!vid.paused) vid.pause();
            return;
          }
          setBuf(false);
          if (vid.paused) vid.play().catch(() => {});
          const clockT = activeV.startSec + ((vid.currentTime || 0) - (activeV.sourceIn || 0));
          lwPlayhead = Number(Math.max(activeV.startSec, Math.min(activeV.endSec, clockT + 0.02)).toFixed(2));
          if ((vid.currentTime || 0) >= (activeV.sourceIn || 0) + (activeV.endSec - activeV.startSec) - 0.05 || vid.ended) {
            lwPlayhead = Number((activeV.endSec + 0.01).toFixed(2));
          }
        } else {
          lwPlayhead = Number((lwPlayhead + 0.1).toFixed(2));
        }
        if (lwPlayhead >= totalDur) {
          lwPlayhead = 0;
          lwPlaying = false;
          playBtn.textContent = '▶ Play';
          clearInterval(lwPlayTimer);
          vid.pause();
          setBuf(false);
        }
        syncPreviewToPlayhead(lwPlaying);
      }, 80);
    } else {
      clearInterval(lwPlayTimer);
      vid.pause();
      Object.values(layerVids).forEach(lv => { try { lv.pause(); } catch {} });
      extraAudioPool.forEach(aEl => { try { aEl.pause(); } catch {} });
      setBuf(false);
    }
  }, 'btn-primary');
  playBtn.id = 'lwPlayBtn';
  if (!window.__lwSpaceBound) {
    window.__lwSpaceBound = true;
    window.addEventListener('keydown', async ev => {
      if (viewStage !== 'POST_PRODUCTION') return;
      const tag = (ev.target?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ev.target?.isContentEditable) return;
      if (document.querySelector('#shotModal')?.style.display === 'flex') return;

      if ((ev.metaKey || ev.ctrlKey) && ev.code === (lwKeymap.undo || 'KeyZ')) {
        ev.preventDefault();
        if (ev.shiftKey) document.querySelector('#lwRedoBtn')?.click();
        else document.querySelector('#lwUndoBtn')?.click();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && ev.code === 'KeyD') {
        ev.preventDefault();
        document.querySelector('#lwDupLayerBtn')?.click();
        return;
      }
      if (ev.code === 'Backspace' || ev.code === (lwKeymap.deleteClip || 'Delete')) {
        ev.preventDefault();
        document.querySelector('#lwDeleteBtn')?.click();
        return;
      }
      const stepFrame = frames => {
        const dt = frames / 24;
        const maxT = Math.max(1, ...(active?.timeline?.tracks?.V1 || []).map(c => c.endSec || 0));
        lwPlayheadPinned = true;
        lwPlayhead = Math.max(0, Math.min(maxT, Number((lwPlayhead + dt).toFixed(3))));
        document.querySelector('#lwPinBtn')?.classList.toggle('active', true);
        if (document.querySelector('#lwPinBtn')) document.querySelector('#lwPinBtn').innerHTML = '📌';
        renderWorkspace();
      };
      if (ev.altKey && !ev.metaKey && !ev.ctrlKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(ev.code)) {
        const hit = lwSelectedId && active?.timeline ? findClipInTl(active.timeline, lwSelectedId) : null;
        if (hit?.clip && hit.clip.kind === 'video') {
          ev.preventDefault();
          const prev = cloneTl(active.timeline);
          const tf = hit.clip.transform || { x: 0, y: 0, scaleX: 1, scaleY: 1 };
          if (ev.code === 'ArrowLeft') tf.x = Number((tf.x - 1).toFixed(2));
          if (ev.code === 'ArrowRight') tf.x = Number((tf.x + 1).toFixed(2));
          if (ev.code === 'ArrowUp') tf.y = Number((tf.y - 1).toFixed(2));
          if (ev.code === 'ArrowDown') tf.y = Number((tf.y + 1).toFixed(2));
          hit.clip.transform = tf;
          await commitLightweightTimeline(active.timeline, true, prev);
          renderWorkspace();
          return;
        }
      }
      if (!ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (ev.code === 'ArrowLeft') { ev.preventDefault(); stepFrame(ev.shiftKey ? -5 : -1); return; }
        if (ev.code === 'ArrowRight') { ev.preventDefault(); stepFrame(ev.shiftKey ? 5 : 1); return; }
        if (ev.code === lwKeymap.stepBack1) { ev.preventDefault(); stepFrame(-1); return; }
        if (ev.code === lwKeymap.stepFwd1) { ev.preventDefault(); stepFrame(1); return; }
        if (ev.code === lwKeymap.stepBack5) { ev.preventDefault(); stepFrame(-5); return; }
        if (ev.code === lwKeymap.stepFwd5) { ev.preventDefault(); stepFrame(5); return; }
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.code === (lwKeymap.playPause || 'Space')) {
        const b = document.querySelector('#lwPlayBtn');
        if (b) { ev.preventDefault(); b.click(); }
      } else if (ev.code === lwKeymap.select) {
        lwTool = 'select'; renderWorkspace();
      } else if (ev.code === lwKeymap.razor) {
        lwTool = 'razor'; renderWorkspace();
      } else if (ev.code === lwKeymap.trackForward) {
        lwTool = 'forward'; renderWorkspace();
      } else if (ev.code === lwKeymap.rateStretch) {
        lwTool = 'rate'; renderWorkspace();
      } else if (ev.code === lwKeymap.snap) {
        lwSnap = !lwSnap;
        try { localStorage.setItem('lk_tl_snap', lwSnap ? '1' : '0'); } catch {}
        renderWorkspace();
      } else if (ev.code === lwKeymap.togglePin) {
        lwPlayheadPinned = !lwPlayheadPinned;
        renderWorkspace();
      }
    });
  }

  const selHit = lwSelectedId ? findClipInTl(tl, lwSelectedId) : null;
  const selClip = selHit?.clip;

  let tfWrap = null;
  if (selClip && (selClip.kind === 'video' || selClip.kind === 'image')) {
    tfWrap = el('span', undefined, 'lw-tf-inputs');
    const curTf = selClip.transform || { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    const scInp = el('input'); scInp.id = 'lwTfScaleInp'; scInp.type = 'number'; scInp.min = '15'; scInp.max = '350'; scInp.step = '5';
    scInp.value = String(Math.round(Number(curTf.scaleX ?? 1) * 100)); scInp.title = 'Scale (%)';
    const xInp = el('input'); xInp.id = 'lwTfXInp'; xInp.type = 'number'; xInp.min = '-200'; xInp.max = '200'; xInp.step = '1';
    xInp.value = String(Math.round(Number(curTf.x ?? 0))); xInp.title = 'Position X (%)';
    const yInp = el('input'); yInp.id = 'lwTfYInp'; yInp.type = 'number'; yInp.min = '-200'; yInp.max = '200'; yInp.step = '1';
    yInp.value = String(Math.round(Number(curTf.y ?? 0))); yInp.title = 'Position Y (%)';
    let tfPrevSnap = null;
    const applyTfInputs = (commit) => {
      if (!tfPrevSnap) tfPrevSnap = cloneTl(tl);
      const s = Math.max(0.15, Math.min(3.5, Number(scInp.value || 100) / 100));
      const tx = Math.max(-200, Math.min(200, Number(xInp.value || 0)));
      const ty = Math.max(-200, Math.min(200, Number(yInp.value || 0)));
      selClip.transform = { ...(selClip.transform || {}), scaleX: Number(s.toFixed(3)), scaleY: Number(s.toFixed(3)), x: Number(tx.toFixed(2)), y: Number(ty.toFixed(2)) };
      applyClipTransformCss(getActiveLayerEl(selClip), selClip);
      updateTransformBoxUi(selClip);
      if (commit) {
        const snap = tfPrevSnap; tfPrevSnap = null;
        commitLightweightTimeline(tl, true, snap);
      }
    };
    [scInp, xInp, yInp].forEach(inp => {
      inp.oninput = () => applyTfInputs(false);
      inp.onchange = () => applyTfInputs(true);
    });
    tfWrap.append(el('span', 'Scale%'), scInp, el('span', 'X'), xInp, el('span', 'Y'), yInp);
  }

  const volWrap = el('span');
  volWrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px';
  const volInp = el('input');
  volInp.type = 'range'; volInp.min = '0'; volInp.max = '2'; volInp.step = '0.1';
  volInp.value = String(selClip?.volume ?? 1);
  volInp.style.width = '70px';
  const volLbl = el('span', `${Math.round((selClip?.volume ?? 1) * 100)}%`);
  volInp.oninput = () => { volLbl.textContent = `${Math.round(Number(volInp.value) * 100)}%`; };
  volInp.onchange = async () => {
    if (!selClip) return;
    const prev = cloneTl(tl);
    const v = Number(volInp.value);
    selClip.volume = v;
    const a = selClip.linkedAudioId ? findClipInTl(tl, selClip.linkedAudioId)?.clip : null;
    if (a) a.volume = v;
    await commitLightweightTimeline(tl, true, prev);
    syncPreviewToPlayhead(false);
  };
  volWrap.append(el('span', '🔊'), volInp, volLbl);

  const zoomWrap = el('span');
  zoomWrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin-left:auto';
  const zoomInp = el('input');
  zoomInp.type = 'range'; zoomInp.min = '6'; zoomInp.max = '80'; zoomInp.step = '2';
  zoomInp.value = String(lwPxPerSec);
  zoomInp.style.width = '75px';
  const setZoom = next => {
    lwPxPerSec = Math.max(6, Math.min(80, Math.round(next)));
    try { localStorage.setItem('lk_tl_zoom', String(lwPxPerSec)); } catch {}
    renderWorkspace();
  };
  zoomInp.onchange = () => setZoom(Number(zoomInp.value));
  zoomWrap.append(
    btn('🔍-', () => setZoom(lwPxPerSec - 6), 'btn-outline'),
    zoomInp,
    btn('🔍+', () => setZoom(lwPxPerSec + 6), 'btn-outline'),
    btn('Fit', () => {
      const avail = Math.max(400, (document.querySelector('.lw-tracks')?.clientWidth || 900) - 110);
      setZoom(avail / Math.max(10, totalDur));
    }, 'btn-outline')
  );

  const partnerOf = c => {
    const pid = c?.linkedAudioId || c?.linkId;
    return pid ? findClipInTl(tl, pid)?.clip : null;
  };
  const isLinked = Boolean(selClip && (selClip.linkedAudioId || selClip.linkId));
  const groupBtn = btn(isLinked ? '🔓 Ungroup' : '🔗 Group', async () => {
    const targets = [...lwSelectedIds].map(id => findClipInTl(tl, id)?.clip).filter(Boolean);
    if (!targets.length && selClip) targets.push(selClip);
    if (!targets.length) return toast('เลือกคลิปที่ต้องการ Group / Ungroup ก่อน', true);
    const prev = cloneTl(tl);
    if (isLinked) {
      targets.forEach(c => {
        const p = partnerOf(c);
        if (p) { p.linkedAudioId = null; p.linkId = null; }
        c.linkedAudioId = null; c.linkId = null;
      });
      await commitLightweightTimeline(tl, true, prev);
      toast('แยกภาพและเสียง (Ungroup) แล้ว');
    } else {
      const vids = targets.filter(c => c.kind === 'video');
      const auds = targets.filter(c => c.kind === 'audio');
      if (vids.length === 1 && auds.length === 1) {
        vids[0].linkedAudioId = auds[0].id;
        auds[0].linkId = vids[0].id;
        await commitLightweightTimeline(tl, true, prev);
        toast('รวมกลุ่มภาพและเสียง (Group) แล้ว');
      } else {
        return toast('ลากกรอบเลือกคลิปภาพ 1 ชิ้น + เสียง 1 ชิ้น เพื่อ Group', true);
      }
    }
    renderWorkspace();
  }, 'btn-outline');

  const mkIconBtn = (html, title, fn, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lw-icon-btn ' + cls;
    b.innerHTML = html;
    b.title = title;
    b.onclick = fn;
    return b;
  };
  const undoSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';
  const redoSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H13"/></svg>';
  const undoBtn = mkIconBtn(undoSvg, `Undo (${lwUndo.length}) · Cmd/Ctrl+${keyLabel(lwKeymap.undo)}`, async () => {
    if (!lwUndo.length) return toast('ไม่มีขั้นตอนให้ Undo', true);
    lwRedo.push(cloneTl(active.timeline));
    await commitLightweightTimeline(lwUndo.pop(), false);
    renderWorkspace();
  }, 'circle');
  undoBtn.id = 'lwUndoBtn';
  const redoBtn = mkIconBtn(redoSvg, `Redo (${lwRedo.length}) · Cmd/Ctrl+Shift+${keyLabel(lwKeymap.undo)}`, async () => {
    if (!lwRedo.length) return toast('ไม่มีขั้นตอนให้ Redo', true);
    lwUndo.push(cloneTl(active.timeline));
    await commitLightweightTimeline(lwRedo.pop(), false);
    renderWorkspace();
  }, 'circle');
  redoBtn.id = 'lwRedoBtn';

  const toolSelectBtn = mkIconBtn('↖', `Selection (${keyLabel(lwKeymap.select)})`, () => { lwTool = 'select'; renderWorkspace(); }, lwTool === 'select' ? 'active' : '');
  const toolRazorBtn = mkIconBtn('✂', `Cut / Razor (${keyLabel(lwKeymap.razor)}) · คลิกบนคลิปเพื่อตัด`, () => { lwTool = 'razor'; renderWorkspace(); }, lwTool === 'razor' ? 'active' : '');
  const toolFwdBtn = mkIconBtn('⇥', `Track Select Forward (${keyLabel(lwKeymap.trackForward)}) · คลิกเพื่อเลือกทั้งหมดไปด้านหลัง`, () => { lwTool = 'forward'; renderWorkspace(); }, lwTool === 'forward' ? 'active' : '');
  const toolRateBtn = mkIconBtn('⇄', `Rate Stretch Slow/Fast (${keyLabel(lwKeymap.rateStretch)}) · ลากขอบคลิปเพื่อยืด Slow / หดเร็ว`, () => { lwTool = 'rate'; renderWorkspace(); }, lwTool === 'rate' ? 'active' : '');
  const snapBtn = mkIconBtn('🧲', `Snap แม่เหล็ก (${keyLabel(lwKeymap.snap)}): ${lwSnap ? 'ON (ไม่กินเนื้อคลิปข้างเคียง)' : 'OFF'}`, () => {
    lwSnap = !lwSnap;
    try { localStorage.setItem('lk_tl_snap', lwSnap ? '1' : '0'); } catch {}
    renderWorkspace();
  }, lwSnap ? 'active' : '');

  const keyCfgBtn = mkIconBtn('⌨', 'ตั้งค่า Keyboard Shortcuts', () => {
    const body = clear($('#shotModalBody'));
    const head = el('div', undefined, 'modal-head');
    head.append(el('h2', '⌨ ตั้งค่า Keyboard Shortcuts (Timeline)'), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
    body.append(head);
    const list = el('div'); list.style.cssText = 'display:grid;gap:8px';
    const labels = [
      ['select', 'Selection Tool (เลือก/ย้าย/Transform จอพรีวิว)'],
      ['razor', 'Razor / Cut Tool (คลิกตัดคลิป)'],
      ['trackForward', 'Track Select Forward (เลือกทั้งหมดไปด้านหลัง)'],
      ['rateStretch', 'Rate Stretch (ยืดหด Slow/Fast)'],
      ['snap', 'Snap แม่เหล็ก (เปิด/ปิด)'],
      ['togglePin', 'ล็อค/ปลดล็อคเส้น Playhead (Pin / Hover Scrub)'],
      ['stepBack1', 'เลื่อนทีละเฟรม: ถอยหลัง 1 เฟรม'],
      ['stepFwd1', 'เลื่อนทีละเฟรม: เดินหน้า 1 เฟรม'],
      ['stepBack5', 'เลื่อนทีละเฟรม: ถอยหลัง 5 เฟรม'],
      ['stepFwd5', 'เลื่อนทีละเฟรม: เดินหน้า 5 เฟรม'],
      ['playPause', 'Play / Pause'],
      ['deleteClip', 'Delete Selected Clip / Transition'],
    ];
    labels.forEach(([k, lbl]) => {
      const row = el('div'); row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;background:var(--bg2);border:1px solid var(--line);border-radius:8px';
      const kb = btn(keyLabel(lwKeymap[k]), () => {
        kb.textContent = 'กดปุ่มที่ต้องการ...';
        const cap = ev => {
          ev.preventDefault(); ev.stopPropagation();
          window.removeEventListener('keydown', cap, true);
          lwKeymap[k] = ev.code;
          try { localStorage.setItem('lk_keymap', JSON.stringify(lwKeymap)); } catch {}
          kb.textContent = keyLabel(ev.code);
        };
        window.addEventListener('keydown', cap, true);
      }, 'btn-outline');
      row.append(el('span', lbl), kb);
      list.append(row);
    });
    body.append(list);
    const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '14px';
    acts.append(
      btn('↺ รีเซ็ตค่าเริ่มต้น (Premiere)', () => {
        lwKeymap = { ...DEFAULT_KEYMAP };
        try { localStorage.setItem('lk_keymap', JSON.stringify(lwKeymap)); } catch {}
        $('#shotModal').style.display = 'none';
        renderWorkspace();
      }, 'btn-outline'),
      btn('✓ เสร็จสิ้น', () => { $('#shotModal').style.display = 'none'; renderWorkspace(); }, 'btn-primary')
    );
    body.append(acts);
    $('#shotModal').style.display = 'flex';
  });

  const openTransitionModal = (editTransId = null) => {
    const body = clear($('#shotModalBody'));
    const head = el('div', undefined, 'modal-head');
    head.append(el('h2', '✦ ใส่ / แก้ไข Transition'), btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; }));
    body.append(head);

    tl.transitions = tl.transitions || [];
    const existingJunc = editTransId ? tl.transitions.find(t => t.id === editTransId) : null;
    const v1Sorted = [...(tl.tracks.V1 || [])].filter(c => c.kind === 'video' && c.enabled !== false).sort((a, b) => a.startSec - b.startSec);

    // Find nearest junction between 2 adjacent clips on V1
    let juncLeft = existingJunc ? findClipInTl(tl, existingJunc.leftClipId)?.clip : null;
    let juncRight = existingJunc ? findClipInTl(tl, existingJunc.rightClipId)?.clip : null;
    if (!juncLeft || !juncRight) {
      let bestDist = 9999;
      for (let i = 0; i < v1Sorted.length - 1; i++) {
        const a = v1Sorted[i], b = v1Sorted[i + 1];
        if (Math.abs(b.startSec - a.endSec) <= 0.15) {
          const dist = Math.abs(lwPlayhead - a.endSec);
          if (dist < bestDist) { bestDist = dist; juncLeft = a; juncRight = b; }
        }
      }
    }
    const targetClip = selClip?.kind === 'video' ? selClip : v1Sorted.find(c => lwPlayhead >= c.startSec && lwPlayhead <= c.endSec) || v1Sorted[0];

    const durRow = el('div'); durRow.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:12px';
    const durInp = el('input'); durInp.type = 'number'; durInp.min = '0.1'; durInp.max = '3'; durInp.step = '0.1';
    durInp.value = String(existingJunc?.duration || 0.5); durInp.style.width = '80px';
    durRow.append(el('span', 'ระยะเวลา (วินาที):'), durInp);
    body.append(durRow);

    const grid = el('div'); grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px';
    const juncTypes = [
      ['cross_fade', 'Cross Fade (ละลายภาพ+เสียง)'],
      ['dissolve', 'Dissolve (ซ้อนละลาย)'],
      ['dip_black', 'Fade Black / Flat Black (รอยต่อดำ)'],
      ['dip_white', 'Fade White / Flat White (รอยต่อขาว)'],
    ];
    const edgeTypes = [
      ['fade_in', 'Fade In (หัวคลิป - ดำ)', 'in'],
      ['fade_out', 'Fade Out (ท้ายคลิป - ดำ)', 'out'],
      ['fade_white_in', 'Fade White In (หัวคลิป - ขาว)', 'in'],
      ['fade_white_out', 'Fade White Out (ท้ายคลิป - ขาว)', 'out'],
    ];

    juncTypes.forEach(([tKey, tLbl]) => {
      const b = btn(tLbl, async () => {
        if (!juncLeft || !juncRight) return toast('ต้องมีคลิป 2 ชิ้นติดกันบน V1 เพื่อใส่ Transition รอยต่อ', true);
        const prev = cloneTl(tl);
        const d = Math.max(0.1, Math.min(3, Number(durInp.value) || 0.5));
        const exist = tl.transitions.find(x => (x.leftClipId === juncLeft.id && x.rightClipId === juncRight.id) || x.id === editTransId);
        if (exist) {
          exist.type = tKey;
          exist.duration = d;
        } else {
          tl.transitions.push({ id: `tr-${Date.now().toString(36)}`, type: tKey, duration: d, align: 0.5, leftClipId: juncLeft.id, rightClipId: juncRight.id });
        }
        await commitLightweightTimeline(tl, true, prev);
        $('#shotModal').style.display = 'none';
        renderWorkspace();
      }, existingJunc?.type === tKey ? 'btn-primary' : 'btn-outline');
      grid.append(b);
    });
    edgeTypes.forEach(([tKey, tLbl, side]) => {
      const b = btn(tLbl, async () => {
        if (!targetClip) return toast('เลือกคลิปภาพบน Timeline ก่อน', true);
        const prev = cloneTl(tl);
        const d = Math.max(0.1, Math.min(3, Number(durInp.value) || 0.5));
        if (side === 'in') targetClip.inTransition = { type: tKey, duration: d };
        else targetClip.outTransition = { type: tKey, duration: d };
        await commitLightweightTimeline(tl, true, prev);
        $('#shotModal').style.display = 'none';
        renderWorkspace();
      }, 'btn-outline');
      grid.append(b);
    });
    body.append(grid);

    const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '12px';
    if (existingJunc) {
      acts.append(btn('🗑 ลบ Transition นี้', async () => {
        const prev = cloneTl(tl);
        tl.transitions = tl.transitions.filter(t => t.id !== existingJunc.id);
        lwSelectedTransId = null;
        await commitLightweightTimeline(tl, true, prev);
        $('#shotModal').style.display = 'none';
        renderWorkspace();
      }, 'btn-outline'));
    }
    if (targetClip && (targetClip.inTransition || targetClip.outTransition)) {
      acts.append(btn('🗑 ล้าง Fade หัว/ท้ายคลิปที่เลือก', async () => {
        const prev = cloneTl(tl);
        delete targetClip.inTransition;
        delete targetClip.outTransition;
        await commitLightweightTimeline(tl, true, prev);
        $('#shotModal').style.display = 'none';
        renderWorkspace();
      }, 'btn-outline'));
    }
    body.append(acts);
    $('#shotModal').style.display = 'flex';
  };

  const pinBtn = mkIconBtn(lwPlayheadPinned ? '📌' : '🖱', lwPlayheadPinned ? `Playhead ล็อคอยู่ (${keyLabel(lwKeymap.togglePin)}) · คลิกเพื่อกลับเป็น Hover Scrub` : `Hover Scrub (${keyLabel(lwKeymap.togglePin)}) · คลิก Ruler/ไทม์ไลน์ 1 ครั้งเพื่อหยุดล็อคเส้น`, () => {
    lwPlayheadPinned = !lwPlayheadPinned;
    renderWorkspace();
  }, lwPlayheadPinned ? 'active' : '');
  pinBtn.id = 'lwPinBtn';
  const transIconBtn = mkIconBtn('✦', 'เปิด/ปิดแผง Transition (ดูตัวอย่าง & ลากวางที่หัว/ท้าย/รอยต่อคลิป)', () => { lwBinTab = lwBinTab === 'transitions' ? 'media' : 'transitions'; renderWorkspace(); }, lwBinTab === 'transitions' ? 'active' : '');
  const editMotionBtn = selClip?.motionId
    ? mkIconBtn('✏️', 'แก้ไข Motion (Remotion/HF) & Re-render โดยไม่กระทบฟุตเทจเดิม', () => openMotionStudioModal({ motionId: selClip.motionId }), 'active')
    : null;
  const dupLayerBtn = mkIconBtn('⧉', 'Copy Layer ขึ้นแทร็กบน (V2/V3/V4) · Cmd/Ctrl+D (ใช้ซ้อนภาพ/ครอปแยกส่วน)', async () => {
    if (!selHit?.clip) return toast('เลือกคลิปที่ต้องการ Copy ขึ้น Layer บนก่อน', true);
    const curTr = selHit.track;
    const isAud = curTr.startsWith('A');
    const order = isAud ? ['A1', 'A2', 'A3', 'A4'] : ['V1', 'V2', 'V3', 'V4'];
    let targetTr = null;
    const startIdx = order.indexOf(curTr);
    for (let i = startIdx + 1; i < order.length; i++) {
      const trName = order[i];
      const clash = (tl.tracks[trName] || []).some(x => !(x.endSec <= selHit.clip.startSec + 0.02 || x.startSec >= selHit.clip.endSec - 0.02));
      if (!clash) { targetTr = trName; break; }
    }
    if (!targetTr) targetTr = order[Math.min(order.length - 1, startIdx + 1)];
    if (!targetTr || targetTr === curTr) return toast('ไม่มี Layer ว่างด้านบนแล้ว', true);
    const prev = cloneTl(tl);
    const copy = cloneTl(selHit.clip);
    copy.id = `clip-${targetTr.toLowerCase()}-${Date.now().toString(36)}`;
    delete copy.linkedAudioId;
    delete copy.linkId;
    tl.tracks[targetTr] = tl.tracks[targetTr] || [];
    tl.tracks[targetTr].push(copy);
    lwSelectedId = copy.id;
    lwSelectedIds = new Set([copy.id]);
    await commitLightweightTimeline(tl, true, prev);
    toast(`Copy คลิปขึ้น ${targetTr} แล้ว (ดับเบิลคลิกจอพรีวิวเพื่อ Crop ได้เลย)`);
    renderWorkspace();
  });
  dupLayerBtn.id = 'lwDupLayerBtn';

  const groupIconBtn = mkIconBtn(isLinked ? '🔓' : '🔗', isLinked ? 'Ungroup (แยกภาพและเสียง)' : 'Group (รวมภาพและเสียง)', () => groupBtn.click());
  const splitIconBtn = mkIconBtn('✂️', 'Split ณ Playhead', async () => {
    const target = selClip || (tl.tracks.V1 || []).find(c => lwPlayhead > c.startSec + 0.1 && lwPlayhead < c.endSec - 0.1);
    if (!target) return toast('วาง Playhead ภายในคลิปที่ต้องการ Split', true);
    const prev = cloneTl(tl);
    if (!splitClipAt(tl, target.id, lwPlayhead)) return toast('วาง Playhead ภายในคลิปก่อน Split', true);
    await commitLightweightTimeline(tl, true, prev);
    renderWorkspace();
  });
  const trimInBtn = mkIconBtn('[', 'Trim In ณ Playhead', async () => {
    if (!selClip || lwPlayhead <= selClip.startSec || lwPlayhead >= selClip.endSec - 0.2) return toast('วาง Playhead ในช่วงคลิปเพื่อ Trim In', true);
    const prev = cloneTl(tl);
    const d = Number((lwPlayhead - selClip.startSec).toFixed(2));
    selClip.startSec = Number(lwPlayhead.toFixed(2));
    selClip.sourceIn = Number(((selClip.sourceIn || 0) + d).toFixed(2));
    const partner = partnerOf(selClip);
    if (partner) { partner.startSec = selClip.startSec; partner.sourceIn = selClip.sourceIn; }
    await commitLightweightTimeline(tl, true, prev);
    renderWorkspace();
  });
  const trimOutBtn = mkIconBtn(']', 'Trim Out ณ Playhead', async () => {
    if (!selClip || lwPlayhead <= selClip.startSec + 0.2 || lwPlayhead >= selClip.endSec) return toast('วาง Playhead ในช่วงคลิปเพื่อ Trim Out', true);
    const prev = cloneTl(tl);
    selClip.endSec = Number(lwPlayhead.toFixed(2));
    const partner = partnerOf(selClip);
    if (partner) partner.endSec = selClip.endSec;
    await commitLightweightTimeline(tl, true, prev);
    renderWorkspace();
  });
  const delIconBtn = mkIconBtn('🗑', `Delete (${keyLabel(lwKeymap.deleteClip)})`, async () => {
    if (lwSelectedTransId) {
      const prev = cloneTl(tl);
      tl.transitions = (tl.transitions || []).filter(t => t.id !== lwSelectedTransId);
      lwSelectedTransId = null;
      await commitLightweightTimeline(tl, true, prev);
      renderWorkspace();
      return;
    }
    const ids = lwSelectedIds.size ? [...lwSelectedIds] : (selClip ? [selClip.id] : []);
    if (!ids.length) return toast('คลิกเลือกคลิปบน Timeline ก่อน', true);
    const prev = cloneTl(tl);
    ids.forEach(id => deleteClipById(tl, id, false));
    await commitLightweightTimeline(tl, true, prev);
    renderWorkspace();
  });
  delIconBtn.id = 'lwDeleteBtn';

  transport.append(
    playBtn,
    timeLbl,
    undoBtn,
    redoBtn,
    toolSelectBtn,
    toolRazorBtn,
    toolFwdBtn,
    toolRateBtn,
    snapBtn,
    pinBtn,
    transIconBtn,
    ...(editMotionBtn ? [editMotionBtn] : []),
    dupLayerBtn,
    groupIconBtn,
    splitIconBtn,
    trimInBtn,
    trimOutBtn,
    delIconBtn,
    keyCfgBtn,
    ...(tfWrap ? [tfWrap] : []),
    volWrap,
    zoomWrap
  );
  monitor.append(transport);
  visRow.append(monitor);
  main.append(visRow);

  // Multi-track 4V + 4A Lightweight Timeline (Resizable height + Zoomable + Tool Modes)
  const tlWrap = el('div', undefined, 'lw-timeline tool-' + lwTool);
  tlWrap.style.height = `${lwTlHeight}px`;
  const tlResizer = el('div', undefined, 'lw-tl-resizer');
  tlResizer.title = 'ลากขึ้น/ลงเพื่อขยายความสูง Timeline';
  tlResizer.onmousedown = ev => {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = tlWrap.getBoundingClientRect().height;
    tlWrap.classList.add('resizing');
    const onMove = mv => {
      const next = Math.max(160, Math.min(560, Math.round(startH + (startY - mv.clientY))));
      lwTlHeight = next;
      tlWrap.style.height = `${next}px`;
    };
    const onUp = () => {
      tlWrap.classList.remove('resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      try { localStorage.setItem('lk_tl_h', String(lwTlHeight)); } catch {}
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  tlWrap.append(tlResizer);
  tlWrap.onwheel = ev => {
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) return;
    ev.preventDefault();
    setZoom(lwPxPerSec + (ev.deltaY < 0 ? 4 : -4));
  };

  const laneWidth = Math.max(1200, Math.ceil((totalDur + 10) * lwPxPerSec));
  const ruler = el('div', undefined, 'lw-ruler');
  ruler.style.width = `${laneWidth}px`;
  const stepSec = lwPxPerSec >= 36 ? 2 : (lwPxPerSec >= 14 ? 5 : 10);
  for (let s = 0; s <= Math.ceil(totalDur + 5); s += stepSec) {
    const tick = el('span', fmtSec(s));
    tick.style.cssText = `position:absolute;left:${s * lwPxPerSec}px;top:4px;border-left:1px solid #3a4252;padding-left:3px`;
    ruler.append(tick);
  }
  const startPlayheadDrag = (ev, laneRectLeft) => {
    ev.preventDefault();
    ev.stopPropagation();
    lwDragging = true;
    lwPlayheadPinned = true;
    pinBtn.classList.add('active');
    pinBtn.innerHTML = '📌';
    const updateAt = clientX => {
      const t = Math.max(0, Math.min(totalDur, Number(((clientX - laneRectLeft) / lwPxPerSec).toFixed(2))));
      lwPlayhead = t;
      if (lwScrubRaf) cancelAnimationFrame(lwScrubRaf);
      lwScrubRaf = requestAnimationFrame(() => syncPreviewToPlayhead(false));
    };
    updateAt(ev.clientX);
    const onMove = mv => updateAt(mv.clientX);
    const onUp = () => {
      lwDragging = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      syncPreviewToPlayhead(lwPlaying);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  ruler.onmousedown = e => {
    if (e.button !== 0) return;
    startPlayheadDrag(e, ruler.getBoundingClientRect().left);
  };
  const scrubAtClientX = (clientX, rectLeft) => {
    if (lwPlaying || lwDragging || lwPlayheadPinned) return;
    const t = Math.max(0, Math.min(totalDur, Number(((clientX - rectLeft) / lwPxPerSec).toFixed(2))));
    lwPlayhead = t;
    if (lwScrubRaf) cancelAnimationFrame(lwScrubRaf);
    lwScrubRaf = requestAnimationFrame(() => syncPreviewToPlayhead(false));
  };
  ruler.onmousemove = e => {
    const rect = ruler.getBoundingClientRect();
    scrubAtClientX(e.clientX, rect.left);
  };
  tlWrap.append(ruler);

  const tracksBox = el('div', undefined, 'lw-tracks');
  const needle = el('div', undefined, 'lw-playhead' + (lwPlayheadPinned ? ' pinned' : ''));
  needle.id = 'lwPlayhead';
  needle.title = 'ลากเส้น Playhead เพื่อเลื่อนตำแหน่ง';
  needle.style.left = `${92 + lwPlayhead * lwPxPerSec}px`;
  needle.onmousedown = e => {
    if (e.button !== 0) return;
    const lane = tracksBox.querySelector('.lw-track-lane');
    const laneLeft = lane ? lane.getBoundingClientRect().left : (tracksBox.getBoundingClientRect().left + 92);
    startPlayheadDrag(e, laneLeft);
  };
  tracksBox.append(needle);
  tracksBox.onmousemove = e => {
    const lane = e.target.closest('.lw-track-lane') || tracksBox.querySelector('.lw-track-lane');
    if (!lane) return;
    const rect = lane.getBoundingClientRect();
    if (e.clientX >= rect.left) scrubAtClientX(e.clientX, rect.left);
  };
  tracksBox.onmousedown = ev => {
    if (ev.button !== 0 || ev.target.closest('.lw-clip') || ev.target.closest('.lw-track-head') || ev.target.closest('.lw-playhead')) return;
    const lane = ev.target.closest('.lw-track-lane');
    if (!lane) return;
    ev.preventDefault();
    lwDragging = true;
    const tbRect = tracksBox.getBoundingClientRect();
    const sx = ev.clientX - tbRect.left + tracksBox.scrollLeft;
    const sy = ev.clientY - tbRect.top + tracksBox.scrollTop;
    let marquee = null;
    let dragged = false;
    const onMove = mv => {
      const cx = mv.clientX - tbRect.left + tracksBox.scrollLeft;
      const cy = mv.clientY - tbRect.top + tracksBox.scrollTop;
      if (!dragged && (Math.abs(cx - sx) > 5 || Math.abs(cy - sy) > 5)) {
        dragged = true;
        marquee = el('div', undefined, 'lw-marquee');
        tracksBox.append(marquee);
      }
      if (!dragged || !marquee) return;
      const x1 = Math.min(sx, cx), y1 = Math.min(sy, cy);
      const w = Math.abs(cx - sx), h = Math.abs(cy - sy);
      marquee.style.left = `${x1}px`; marquee.style.top = `${y1}px`;
      marquee.style.width = `${w}px`; marquee.style.height = `${h}px`;

      const mRect = marquee.getBoundingClientRect();
      lwSelectedIds.clear();
      tracksBox.querySelectorAll('.lw-clip').forEach(node => {
        const nr = node.getBoundingClientRect();
        const hit = !(nr.right < mRect.left || nr.left > mRect.right || nr.bottom < mRect.top || nr.top > mRect.bottom);
        node.classList.toggle('selected', hit);
        if (hit && node.dataset.clipId) lwSelectedIds.add(node.dataset.clipId);
      });
      lwSelectedId = [...lwSelectedIds][0] || null;
    };
    const onUp = () => {
      lwDragging = false;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (marquee) marquee.remove();
      if (!dragged) {
        const rect = lane.getBoundingClientRect();
        lwPlayhead = Math.max(0, Number(((ev.clientX - rect.left) / lwPxPerSec).toFixed(2)));
        lwPlayheadPinned = true;
        pinBtn.classList.add('active');
        pinBtn.innerHTML = '📌';
        syncPreviewToPlayhead(lwPlaying);
      } else {
        renderWorkspace();
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const renderTrackRow = (trName, isAudio) => {
    const trH = Math.max(26, Math.min(120, Number(lwTrackHeights[trName] || 29)));
    const row = el('div', undefined, 'lw-track-row' + (isAudio ? ' audio' : ''));
    row.style.height = `${trH}px`;
    const head = el('div', undefined, 'lw-track-head');
    const lblTr = el('span', trName, 'lw-track-lbl');
    lblTr.title = `คลิกเพื่อขยาย/ย่อแทร็ก ${trName}`;
    lblTr.onclick = () => {
      lwTrackHeights[trName] = trH >= 50 ? 29 : 68;
      try { localStorage.setItem('lk_tr_h', JSON.stringify(lwTrackHeights)); } catch {}
      renderWorkspace();
    };
    const trResizer = el('div', undefined, 'lw-track-resizer');
    trResizer.title = `ลากเพื่อปรับความสูงแทร็ก ${trName}`;
    trResizer.onmousedown = ev => {
      ev.stopPropagation();
      ev.preventDefault();
      const startY = ev.clientY;
      const startH = row.getBoundingClientRect().height;
      const onMove = mv => {
        const next = Math.max(26, Math.min(120, Math.round(startH + (mv.clientY - startY))));
        lwTrackHeights[trName] = next;
        row.style.height = `${next}px`;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        try { localStorage.setItem('lk_tr_h', JSON.stringify(lwTrackHeights)); } catch {}
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };
    const meta = tl.trackMeta?.[trName] || {};
    const toggleBtn = btn(isAudio ? (meta.muted ? '🔇' : '🔊') : (meta.hidden ? '🚫' : '👁'), async () => {
      const prev = cloneTl(tl);
      tl.trackMeta[trName] = tl.trackMeta[trName] || {};
      if (isAudio) tl.trackMeta[trName].muted = !tl.trackMeta[trName].muted;
      else tl.trackMeta[trName].hidden = !tl.trackMeta[trName].hidden;
      await commitLightweightTimeline(tl, true, prev);
      renderWorkspace();
    }, 'btn-outline');
    toggleBtn.style.cssText = 'padding:1px 5px;font-size:10px';
    head.append(lblTr, toggleBtn, trResizer);

    const lane = el('div', undefined, 'lw-track-lane');
    lane.dataset.track = trName;
    lane.style.width = `${laneWidth}px`;
    lane.onclick = e => {
      if (e.target !== lane) return;
      const rect = lane.getBoundingClientRect();
      lwPlayhead = Math.max(0, Number(((e.clientX - rect.left) / lwPxPerSec).toFixed(2)));
      lwPlayheadPinned = true;
      pinBtn.classList.add('active');
      pinBtn.innerHTML = '📌';
      syncPreviewToPlayhead(lwPlaying);
    };
    lane.ondragover = e => {
      if (!lwDraggedMedia) return;
      e.preventDefault();
      lane.classList.add('drop-hover');
    };
    lane.ondragleave = () => {
      lane.classList.remove('drop-hover');
    };
    lane.ondrop = async e => {
      lane.classList.remove('drop-hover');
      if (!lwDraggedMedia) return;
      e.preventDefault();
      e.stopPropagation();
      const dm = lwDraggedMedia;
      lwDraggedMedia = null;
      const rect = lane.getBoundingClientRect();
      const dropSec = Math.max(0, Number(((e.clientX - rect.left) / lwPxPerSec).toFixed(2)));
      const dur = Math.max(0.5, Number(dm.durationSec || 4));
      let prefTr = trName;
      const dropIsAud = dm.kind === 'audio';
      if (dropIsAud && !isAudio) prefTr = 'A2';
      if (!dropIsAud && isAudio) prefTr = 'V2';
      const targetTr = findFreeTrackForClip(tl, prefTr, dropSec, dropSec + dur, null, dropIsAud);
      const prev = cloneTl(tl);
      const cid = `clip-${targetTr.toLowerCase()}-${Date.now().toString(36)}`;
      tl.tracks[targetTr] = tl.tracks[targetTr] || [];
      tl.tracks[targetTr].push({
        id: cid,
        kind: dm.kind,
        title: dm.title,
        file: dm.file,
        mediaUrl: dm.mediaUrl,
        thumbUrl: dm.thumbUrl || '',
        startSec: dropSec,
        endSec: Number((dropSec + dur).toFixed(2)),
        sourceIn: 0,
        sourceOut: dur,
        maxDur: dm.kind === 'image' ? 60 : dur,
        volume: 1.0,
        muted: false,
        enabled: true,
      });
      lwSelectedId = cid;
      lwSelectedIds = new Set([cid]);
      await commitLightweightTimeline(tl, true, prev);
      toast(`วาง ${dm.title} บน ${targetTr} (${fmtSec(dropSec)}) แล้ว`);
      renderWorkspace();
    };

    // Render clickable gaps on V1 (click to ripple-delete space)
    if (trName === 'V1') {
      const sortedV1 = [...(tl.tracks.V1 || [])].sort((a, b) => a.startSec - b.startSec);
      let gCursor = 0;
      sortedV1.forEach((vc, vIdx) => {
        if (vc.startSec - gCursor > 0.08) {
          const gStart = gCursor;
          const gEnd = vc.startSec;
          const gapDur = Number((gEnd - gStart).toFixed(2));
          const gapEl = el('div', `✕ ${gapDur}s`, 'lw-gap');
          gapEl.title = `คลิกเพื่อลบช่องว่าง (${gapDur}s)`;
          gapEl.style.left = `${gStart * lwPxPerSec}px`;
          gapEl.style.width = `${Math.max(18, gapDur * lwPxPerSec)}px`;
          gapEl.onmousedown = e => e.stopPropagation();
          gapEl.onclick = async e => {
            e.stopPropagation();
            const prev = cloneTl(tl);
            Object.values(tl.tracks).forEach(arr => {
              (arr || []).forEach(item => {
                if (item.startSec >= gEnd - 0.01) {
                  item.startSec = Number((item.startSec - gapDur).toFixed(2));
                  item.endSec = Number((item.endSec - gapDur).toFixed(2));
                }
              });
            });
            await commitLightweightTimeline(tl, true, prev);
            toast(`ลบช่องว่าง ${gapDur}s แล้ว`);
            renderWorkspace();
          };
          lane.append(gapEl);
        }
        gCursor = Math.max(gCursor, vc.endSec);
      });

      // Render Junction Transitions on V1 (draggable duration handles + left/right alignment slide)
      const trNames = { cross_fade: 'XFade', dissolve: 'Dissolve', dip_black: 'FadeBlk', dip_white: 'FadeWht' };
      (tl.transitions || []).forEach(tr => {
        const lClip = findClipInTl(tl, tr.leftClipId)?.clip;
        const rClip = findClipInTl(tl, tr.rightClipId)?.clip;
        if (!lClip || !rClip) return;
        const d = Math.max(0.1, Number(tr.duration || 0.5));
        const align = Math.max(0, Math.min(1, Number(tr.align ?? 0.5)));
        const cutT = lClip.endSec;
        const tStart = Math.max(lClip.startSec + 0.05, cutT - d * align);
        const tEnd = Math.min(rClip.endSec - 0.05, tStart + d);
        const jBox = el('div', `${trNames[tr.type] || tr.type} ${d.toFixed(1)}s`, 'lw-trans-junc' + (lwSelectedTransId === tr.id ? ' selected' : ''));
        jBox.style.left = `${tStart * lwPxPerSec}px`;
        jBox.style.width = `${Math.max(18, (tEnd - tStart) * lwPxPerSec)}px`;
        jBox.title = `${trNames[tr.type] || tr.type} (${d.toFixed(2)}s) · ลากขอบซ้าย/ขวาเพื่อยืดหด หรือลากกลางเพื่อเลื่อนกินคลิปหน้า/หลัง · ดับเบิลคลิกเพื่อแก้ไข`;

        const hL = el('div', undefined, 'lw-trans-h l');
        const hR = el('div', undefined, 'lw-trans-h r');
        jBox.append(hL, hR);

        const startTrDrag = (ev, mode) => {
          ev.stopPropagation(); ev.preventDefault();
          lwSelectedTransId = tr.id;
          lwDragging = true;
          const sx = ev.clientX;
          const origD = d, origAlign = align;
          const origStart = cutT - origD * origAlign;
          const origEnd = origStart + origD;
          const prev = cloneTl(tl);
          let changed = false;
          const onMove = mv => {
            const dt = Number(((mv.clientX - sx) / lwPxPerSec).toFixed(2));
            if (Math.abs(dt) > 0.02) changed = true;
            if (!changed) return;
            if (mode === 'slide') {
              const nextStart = Math.max(lClip.startSec + 0.05, Math.min(cutT, Math.max(cutT - origD, origStart + dt)));
              const nextAlign = origD > 0.01 ? (cutT - nextStart) / origD : 0.5;
              tr.align = Number(Math.max(0, Math.min(1, nextAlign)).toFixed(3));
            } else if (mode === 'left') {
              const nextStart = Math.max(lClip.startSec + 0.05, Math.min(cutT, origStart + dt));
              const nextD = Math.max(0.1, Math.min(3.5, origEnd - nextStart));
              tr.duration = Number(nextD.toFixed(2));
              tr.align = Number(Math.max(0, Math.min(1, (cutT - nextStart) / nextD)).toFixed(3));
            } else if (mode === 'right') {
              const nextEnd = Math.min(rClip.endSec - 0.05, Math.max(cutT, origEnd + dt));
              const nextD = Math.max(0.1, Math.min(3.5, nextEnd - origStart));
              tr.duration = Number(nextD.toFixed(2));
              tr.align = Number(Math.max(0, Math.min(1, (cutT - origStart) / nextD)).toFixed(3));
            }
            const curS = Math.max(lClip.startSec + 0.05, cutT - tr.duration * tr.align);
            const curE = Math.min(rClip.endSec - 0.05, curS + tr.duration);
            jBox.style.left = `${curS * lwPxPerSec}px`;
            jBox.style.width = `${Math.max(18, (curE - curS) * lwPxPerSec)}px`;
            jBox.firstChild.textContent = `${trNames[tr.type] || tr.type} ${tr.duration.toFixed(1)}s`;
          };
          const onUp = async () => {
            lwDragging = false;
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            if (changed) await commitLightweightTimeline(tl, true, prev);
            renderWorkspace();
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        };
        hL.onmousedown = ev => startTrDrag(ev, 'left');
        hR.onmousedown = ev => startTrDrag(ev, 'right');
        jBox.onmousedown = ev => {
          if (ev.target === hL || ev.target === hR) return;
          startTrDrag(ev, 'slide');
        };
        jBox.ondblclick = ev => { ev.stopPropagation(); openTransitionModal(tr.id); };
        lane.append(jBox);
      });
    }

    (tl.tracks[trName] || []).forEach(c => {
      const isSel = c.id === lwSelectedId || lwSelectedIds.has(c.id);
      const cls = 'lw-clip' + (isAudio ? ' audio' : '') + (c.kind === 'motion' ? ' motion' : '') + (isSel ? ' selected' : '');
      const box = el('div', undefined, cls);
      box.dataset.clipId = c.id;
      box.style.left = `${c.startSec * lwPxPerSec}px`;
      box.style.width = `${Math.max(24, (c.endSec - c.startSec) * lwPxPerSec)}px`;
      if (c.thumbUrl && !isAudio) {
        const im = el('img'); im.src = c.thumbUrl; im.loading = 'lazy';
        im.style.height = `${Math.max(20, trH - 8)}px`;
        box.append(im);
      }
      if (isAudio && c.file) {
        const waveSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        waveSvg.setAttribute('class', 'lw-wave');
        waveSvg.setAttribute('preserveAspectRatio', 'none');
        waveSvg.setAttribute('viewBox', '0 0 80 40');
        box.append(waveSvg);
        const drawWave = peaks => {
          const vol = c.muted ? 0 : Math.min(1.5, Number(c.volume ?? 1));
          waveSvg.innerHTML = peaks.map((p, idx) => {
            const h = Math.max(2, Math.min(38, p * 34 * vol));
            const y = (40 - h) / 2;
            return `<rect x="${idx}" y="${y.toFixed(1)}" width="0.7" height="${h.toFixed(1)}" fill="#38bdf8" rx="0.3"/>`;
          }).join('');
        };
        const pKey = `${active.id}:${c.file}`;
        if (lwPeakCache.has(pKey)) {
          drawWave(lwPeakCache.get(pKey));
        } else {
          api(`/api/jobs/${active.id}/peaks/${encodeURIComponent(c.file)}`).then(res => {
            if (res?.peaks?.length) {
              lwPeakCache.set(pKey, res.peaks);
              drawWave(res.peaks);
            }
          }).catch(() => {});
        }
      }
      const linkIcon = (c.linkedAudioId || c.linkId) ? '🔗 ' : '';
      const spdTag = (c.speed && Math.abs(c.speed - 1) > 0.02) ? ` · ${Number(c.speed).toFixed(2)}x` : '';
      const lbl = el('span', `${linkIcon}${c.title} (${(c.endSec - c.startSec).toFixed(1)}s${spdTag})`);
      lbl.style.whiteSpace = 'nowrap';
      const trimL = el('div', undefined, 'lw-trim-h l');
      trimL.title = 'ลากเพื่อยืด/หดหัวคลิป (Trim In)';
      const trimR = el('div', undefined, 'lw-trim-h r');
      trimR.title = 'ลากเพื่อยืด/หดท้ายคลิป (Trim Out)';
      box.append(trimL, lbl, trimR);

      // Clip Head/Tail Fade Badges (draggable duration)
      const renderClipEdgeFade = (edgeObj, isOut) => {
        if (!edgeObj?.type) return;
        const fd = Math.max(0.1, Number(edgeObj.duration || 0.5));
        const eBox = el('div', `${isOut ? 'Out' : 'In'} ${fd.toFixed(1)}s`, 'lw-trans-edge' + (isOut ? ' out' : ''));
        eBox.style.width = `${Math.max(18, fd * lwPxPerSec)}px`;
        eBox.style[isOut ? 'right' : 'left'] = '0px';
        eBox.title = 'ลากขอบด้านในเพื่อยืด/หด Duration หรือดับเบิลคลิกเพื่อแก้ไข';
        const fh = el('div', undefined, 'lw-trans-h ' + (isOut ? 'l' : 'r'));
        eBox.append(fh);
        fh.onmousedown = ev => {
          ev.stopPropagation(); ev.preventDefault();
          lwDragging = true;
          const sx = ev.clientX, origD = fd, prev = cloneTl(tl);
          let changed = false;
          const onMove = mv => {
            const dt = Number(((mv.clientX - sx) / lwPxPerSec).toFixed(2));
            if (Math.abs(dt) > 0.02) changed = true;
            if (!changed) return;
            const maxD = Math.max(0.2, (c.endSec - c.startSec) * 0.48);
            edgeObj.duration = Number(Math.max(0.1, Math.min(maxD, origD + (isOut ? -dt : dt))).toFixed(2));
            eBox.style.width = `${Math.max(18, edgeObj.duration * lwPxPerSec)}px`;
            eBox.firstChild.textContent = `${isOut ? 'Out' : 'In'} ${edgeObj.duration.toFixed(1)}s`;
          };
          const onUp = async () => {
            lwDragging = false;
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            if (changed) await commitLightweightTimeline(tl, true, prev);
            renderWorkspace();
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        };
        eBox.ondblclick = ev => { ev.stopPropagation(); lwSelectedId = c.id; openTransitionModal(null); };
        box.append(eBox);
      };
      renderClipEdgeFade(c.inTransition, false);
      renderClipEdgeFade(c.outTransition, true);

      if (c.kind === 'video') {
        const resolveDropSide = ev => {
          const tKey = lwDraggedTransition?.type || '';
          if (tKey === 'fade_in' || tKey === 'fade_white_in') return 'in';
          if (tKey === 'fade_out' || tKey === 'fade_white_out') return 'out';
          const r = box.getBoundingClientRect();
          return ((ev.clientX - r.left) / Math.max(1, r.width)) < 0.5 ? 'in' : 'out';
        };
        box.ondragover = ev => {
          if (!lwDraggedTransition) return;
          ev.preventDefault();
          ev.stopPropagation();
          const side = resolveDropSide(ev);
          box.classList.toggle('drop-tr-in', side === 'in');
          box.classList.toggle('drop-tr-out', side === 'out');
        };
        box.ondragleave = () => {
          box.classList.remove('drop-tr-in', 'drop-tr-out');
        };
        box.ondrop = async ev => {
          if (!lwDraggedTransition) return;
          ev.preventDefault();
          ev.stopPropagation();
          box.classList.remove('drop-tr-in', 'drop-tr-out');
          const trData = lwDraggedTransition;
          lwDraggedTransition = null;
          const side = resolveDropSide(ev);
          const dur = Math.max(0.1, Math.min(3, Number(trData.duration || 0.5)));
          const prev = cloneTl(tl);
          const trType = trData.type;
          const isJuncType = ['cross_fade', 'dissolve', 'dip_black', 'dip_white'].includes(trType);
          const sameTr = [...(tl.tracks[trName] || [])].filter(x => x.kind === 'video' && x.enabled !== false).sort((a, b) => a.startSec - b.startSec);
          const adjLeft = side === 'in' ? sameTr.find(x => x.id !== c.id && Math.abs(c.startSec - x.endSec) <= 0.15) : null;
          const adjRight = side === 'out' ? sameTr.find(x => x.id !== c.id && Math.abs(x.startSec - c.endSec) <= 0.15) : null;
          if (isJuncType && (adjLeft || adjRight)) {
            const leftClip = adjLeft || c;
            const rightClip = adjRight || c;
            tl.transitions = (tl.transitions || []).filter(t => !(t.leftClipId === leftClip.id && t.rightClipId === rightClip.id));
            tl.transitions.push({ id: 'tr-' + Date.now().toString(36), type: trType, leftClipId: leftClip.id, rightClipId: rightClip.id, duration: dur, align: 0.5 });
            toast(`วาง ${trData.label} (${dur}s) ระหว่าง ${leftClip.title} ↔ ${rightClip.title}`);
          } else if (side === 'in') {
            c.inTransition = { type: trType.includes('white') ? 'fade_white_in' : 'fade_in', duration: dur };
            toast(`วาง ${trData.label} (${dur}s) ที่หัวคลิป ${c.title}`);
          } else {
            c.outTransition = { type: trType.includes('white') ? 'fade_white_out' : 'fade_out', duration: dur };
            toast(`วาง ${trData.label} (${dur}s) ที่ท้ายคลิป ${c.title}`);
          }
          await commitLightweightTimeline(tl, true, prev);
          renderWorkspace();
        };
      }

      const attachTrimDrag = (handle, isLeft) => {
        handle.onmousedown = ev => {
          ev.stopPropagation();
          ev.preventDefault();
          lwSelectedId = c.id;
          lwDragging = true;
          const startX = ev.clientX;
          const origStart = c.startSec;
          const origEnd = c.endSec;
          const origIn = c.sourceIn || 0;
          const snapPrev = cloneTl(tl);
          let changed = false;
          const onMove = mv => {
            const dt = Number(((mv.clientX - startX) / lwPxPerSec).toFixed(2));
            if (Math.abs(dt) > 0.02) changed = true;
            if (!changed) return;
            if (lwTool === 'rate') {
              const srcSpan = Math.max(0.25, (origEnd - origStart) * Number(c.speed || 1));
              if (isLeft) {
                const nextStart = Math.max(0, Math.min(origEnd - 0.25, origStart + dt));
                const nextDur = Math.max(0.25, origEnd - nextStart);
                c.startSec = Number(nextStart.toFixed(2));
                c.speed = Number(Math.max(0.25, Math.min(4.0, srcSpan / nextDur)).toFixed(2));
              } else {
                const nextDur = Math.max(0.25, (origEnd - origStart) + dt);
                c.endSec = Number((origStart + nextDur).toFixed(2));
                c.speed = Number(Math.max(0.25, Math.min(4.0, srcSpan / nextDur)).toFixed(2));
              }
            } else if (isLeft) {
              const minDt = -Math.min(origStart, origIn);
              const maxDt = (origEnd - origStart) - 0.25;
              const clamped = Math.max(minDt, Math.min(maxDt, dt));
              c.startSec = Number((origStart + clamped).toFixed(2));
              c.sourceIn = Number((origIn + clamped).toFixed(2));
            } else {
              const maxDur = (c.kind === 'motion' || !c.maxDur) ? 600 : (c.maxDur - origIn) / Number(c.speed || 1);
              const nextDur = Math.max(0.25, Math.min(maxDur, (origEnd - origStart) + dt));
              c.endSec = Number((origStart + nextDur).toFixed(2));
              c.sourceOut = Number((origIn + nextDur * Number(c.speed || 1)).toFixed(2));
            }
            box.style.left = `${c.startSec * lwPxPerSec}px`;
            box.style.width = `${Math.max(24, (c.endSec - c.startSec) * lwPxPerSec)}px`;
            const sTag = (c.speed && Math.abs(c.speed - 1) > 0.02) ? ` · ${Number(c.speed).toFixed(2)}x` : '';
            lbl.textContent = `${linkIcon}${c.title} (${(c.endSec - c.startSec).toFixed(1)}s${sTag})`;
            const partner = (c.linkedAudioId || c.linkId) ? findClipInTl(tl, c.linkedAudioId || c.linkId)?.clip : null;
            if (partner) {
              partner.startSec = c.startSec;
              partner.endSec = c.endSec;
              partner.sourceIn = c.sourceIn;
              partner.sourceOut = c.sourceOut;
              partner.speed = c.speed;
            }
          };
          const onUp = async () => {
            lwDragging = false;
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            if (changed) await commitLightweightTimeline(tl, true, snapPrev);
            renderWorkspace();
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        };
      };
      attachTrimDrag(trimL, true);
      attachTrimDrag(trimR, false);

      box.onmousedown = async ev => {
        if (lwTool === 'razor') {
          ev.stopPropagation(); ev.preventDefault();
          const rect = lane.getBoundingClientRect();
          const atSec = Number(((ev.clientX - rect.left) / lwPxPerSec).toFixed(2));
          const prev = cloneTl(tl);
          if (splitClipAt(tl, c.id, atSec)) {
            await commitLightweightTimeline(tl, true, prev);
            renderWorkspace();
          }
          return;
        }
        if (lwTool === 'forward') {
          ev.stopPropagation(); ev.preventDefault();
          lwSelectedIds.clear();
          const t0 = c.startSec;
          const scopeTracks = ev.shiftKey ? [trName] : Object.keys(tl.tracks);
          scopeTracks.forEach(tn => {
            (tl.tracks[tn] || []).forEach(item => {
              if (item.startSec >= t0 - 0.01) lwSelectedIds.add(item.id);
            });
          });
          lwSelectedId = c.id;
          // Allow immediate drag after selecting forward!
        } else if (ev.shiftKey) {
          if (lwSelectedIds.has(c.id)) lwSelectedIds.delete(c.id);
          else lwSelectedIds.add(c.id);
          lwSelectedId = c.id;
        } else if (!lwSelectedIds.has(c.id)) {
          lwSelectedIds = new Set([c.id]);
          lwSelectedId = c.id;
        }
        lwDragging = true;
        const startX = ev.clientX;
        const startY = ev.clientY;
        const origStart = c.startSec;
        const origEnd = c.endSec;
        const snapPrev = cloneTl(tl);
        const canCrossTrack = lwSelectedIds.size <= 1 && !c.linkedAudioId && !c.linkId;
        const allowedTracks = isAudio ? LW_AUDIO_TRACKS : LW_VIDEO_TRACKS;
        let hoverTrack = trName;

        // Snapshot all clips being moved (selected + their linked partners)
        const moveGroup = new Map();
        const addMoveItem = item => {
          if (!item || moveGroup.has(item.id)) return;
          moveGroup.set(item.id, { item, origS: item.startSec, origE: item.endSec });
          const p = (item.linkedAudioId || item.linkId) ? findClipInTl(tl, item.linkedAudioId || item.linkId)?.clip : null;
          if (p && !moveGroup.has(p.id)) moveGroup.set(p.id, { item: p, origS: p.startSec, origE: p.endSec });
        };
        [...lwSelectedIds].forEach(id => addMoveItem(findClipInTl(tl, id)?.clip));
        addMoveItem(c);

        const snapEdges = [0, lwPlayhead];
        Object.values(tl.tracks).forEach(arr => (arr || []).forEach(o => {
          if (!moveGroup.has(o.id)) { snapEdges.push(o.startSec, o.endSec); }
        }));

        let moved = false;
        const onMove = mv => {
          const dx = mv.clientX - startX;
          const dy = mv.clientY - startY;
          if (Math.abs(dx) > 4 || (canCrossTrack && Math.abs(dy) > 10)) moved = true;
          if (!moved) return;
          let dt = Number((dx / lwPxPerSec).toFixed(2));
          if (lwSnap) {
            const thresh = 10 / lwPxPerSec;
            for (const edge of snapEdges) {
              if (Math.abs((origStart + dt) - edge) < thresh) { dt = edge - origStart; break; }
              if (Math.abs((origEnd + dt) - edge) < thresh) { dt = edge - origEnd; break; }
            }
          }
          const minZero = -Math.min(...[...moveGroup.values()].map(m => m.origS));
          dt = Number(Math.max(minZero, dt).toFixed(2));
          moveGroup.forEach(({ item, origS, origE }) => {
            item.startSec = Number((origS + dt).toFixed(2));
            item.endSec = Number((origE + dt).toFixed(2));
          });
          box.style.left = `${c.startSec * lwPxPerSec}px`;

          if (canCrossTrack) {
            const lanes = [...tracksBox.querySelectorAll('.lw-track-lane')];
            lanes.forEach(l => l.classList.remove('drop-hover'));
            const hitLane = lanes.find(l => {
              const r = l.getBoundingClientRect();
              return mv.clientY >= r.top && mv.clientY <= r.bottom && allowedTracks.includes(l.dataset.track);
            });
            if (hitLane) {
              hoverTrack = hitLane.dataset.track;
              hitLane.classList.add('drop-hover');
            }
          }
        };
        const onUp = async () => {
          lwDragging = false;
          tracksBox.querySelectorAll('.lw-track-lane').forEach(l => l.classList.remove('drop-hover'));
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          if (moved) {
            if (canCrossTrack) {
              const finalTr = findFreeTrackForClip(tl, hoverTrack, c.startSec, c.endSec, c.id, isAudio);
              if (finalTr !== trName) {
                tl.tracks[trName] = (tl.tracks[trName] || []).filter(x => x.id !== c.id);
                tl.tracks[finalTr] = tl.tracks[finalTr] || [];
                tl.tracks[finalTr].push(c);
                toast(`วาง ${c.title} บน ${finalTr} (ไม่ชนคลิปอื่น)`);
              }
            } else {
              moveGroup.forEach(({ item }) => {
                const hit = findClipInTl(tl, item.id);
                if (!hit) return;
                const itemIsAud = LW_AUDIO_TRACKS.includes(hit.track);
                const freeTr = findFreeTrackForClip(tl, hit.track, item.startSec, item.endSec, item.id, itemIsAud);
                if (freeTr !== hit.track && !item.linkedAudioId && !item.linkId) {
                  tl.tracks[hit.track] = (tl.tracks[hit.track] || []).filter(x => x.id !== item.id);
                  tl.tracks[freeTr] = tl.tracks[freeTr] || [];
                  tl.tracks[freeTr].push(item);
                }
              });
            }
            await commitLightweightTimeline(tl, true, snapPrev);
          }
          renderWorkspace();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };
      box.ondblclick = ev => {
        if (ev.target.closest('.lw-trans-edge') || ev.target.closest('.lw-trim-h')) return;
        ev.stopPropagation();
        const mid = c.motionId || (String(c.file || '').match(/mot-[a-zA-Z0-9_-]+/) || [])[0];
        if (mid) {
          openMotionStudioModal({ motionId: mid });
          return;
        }
        const mShot = String(c.file || '').match(/^shot-(\d+)/);
        if (mShot) {
          const sIdx = Number(mShot[1]) - 1;
          if (shots[sIdx]) openProdVideoModal(sIdx, shots);
        }
      };
      lane.append(box);
    });

    row.append(head, lane);
    tracksBox.append(row);
  };

  LW_VIDEO_TRACKS.forEach(t => renderTrackRow(t, false));
  LW_AUDIO_TRACKS.forEach(t => renderTrackRow(t, true));
  tlWrap.append(tracksBox);
  if (lwScrollLeft > 0) requestAnimationFrame(() => { tracksBox.scrollLeft = lwScrollLeft; });
  tracksBox.onscroll = () => {
    lwScrollLeft = tracksBox.scrollLeft;
    saveLwUiState();
  };
  main.append(tlWrap);

  // Right Collapsible & Resizable AI Assistant (edits the SAME active.timeline!)
  const chat = el('aside', undefined, 'chat-pane' + (chatCollapsed ? ' collapsed' : ''));
  const chHead = el('div', undefined, 'chat-head');
  const chTitle = el('strong', 'AI Assistant · Timeline', 'chat-title');
  const chToggle = btn(chatCollapsed ? '◀' : '▶', () => {}, 'btn-outline');
  chHead.append(chTitle, chToggle);
  attachAssistantControls(chat, chTitle, chToggle);

  const chBody = el('div', undefined, 'chat-body');
  const msgs = active.chat || [];
  if (!msgs.length) {
    chBody.append(el('div', 'สั่ง AI Assistant ตัดต่อบน Timeline เดียวกันได้เลย เช่น "ลบช่องว่างระหว่าง Shot 01 และ Shot 02" หรือ "เพิ่ม Motion Layer หัวข้อเรื่อง"', 'chat-msg director'));
  } else {
    msgs.forEach(m => chBody.append(el('div', m.text, 'chat-msg ' + (m.role === 'user' ? 'user' : 'director'))));
  }
  const chFoot = el('div', undefined, 'chat-foot');
  chFoot.style.flexWrap = 'wrap';
  const autoProduceBtn = btn('✨ Auto-Produce (OpenMontage Skills)', async () => {
    if (busy) return;
    const prompt = 'ใช้ OpenMontage Skills ออกแบบและผลิตอัตโนมัติบน Timeline ตามสคริปต์และ Voice-over ของผู้ใช้เป็นหลัก: เพิ่ม Title Card เปิดเรื่อง, Lower Third, Transition รอยต่อที่เหมาะสม และจัดระดับเสียงให้สมดุล';
    busy = true; autoProduceBtn.disabled = true;
    try {
      await sendAssistantMessage(prompt);
      renderWorkspace();
    } catch (e) { toast(e.message, true); renderWorkspace(); }
    finally { busy = false; }
  }, 'btn-outline');
  autoProduceBtn.style.cssText = 'width:100%;font-size:11px;padding:4px 8px;margin-bottom:4px';
  const chInp = el('input');
  chInp.className = 'cut-cmd-input';
  chInp.placeholder = 'สั่ง AI Assistant แก้ไข Timeline...';
  const chBtn = btn('ส่ง', async () => {
    const txt = chInp.value.trim();
    if (!txt || busy) return;
    busy = true; chInp.disabled = true; chBtn.disabled = true;
    try {
      await sendAssistantMessage(txt);
      chInp.value = '';
      renderWorkspace();
    } catch (e) { toast(e.message, true); renderWorkspace(); }
    finally { busy = false; }
  }, 'btn-primary');
  chInp.onkeydown = e => { if (e.key === 'Enter') chBtn.click(); };
  chFoot.append(autoProduceBtn, chInp, chBtn);
  chat.append(chHead, chBody, chFoot);

  layout.append(main, chat);
  ws.append(layout);
  syncPreviewToPlayhead(false);
}

/* ===== 06 MASTER ===== */
function renderMasterStage(ws) {
  const wrap = el('div', undefined, 'stage-scroll');
  const head = el('div', undefined, 'stage-header');
  head.append(el('h1', '06 · Master Delivery'));
  wrap.append(head);

  const panel = el('div', undefined, 'panel');
  const ver = active.master_version || 1;
  const sha = (active.qa?.sha256 || '').slice(0, 8);
  const mediaUrl = `/media/${active.id}/draft.mp4?v=${ver}&sha=${sha}`;

  if (active.master_stale) {
    panel.append(el('div', `รออัปเดต · Timeline ถูกแก้ไขหลัง Master v${ver} (กรุณากด Export & ส่งเข้า Master ในหน้า 05 Post-Production)`, 'badge gold'));
  } else if (active.state !== 'APPROVED') {
    panel.append(el('div', 'งานยังไม่ได้รับการอนุมัติเป็น Master', 'badge err'));
  } else {
    panel.append(el('div', `MASTER APPROVED · v${ver} · ${active.qa?.duration || '?'}s · ${active.qa?.frames || '?'}f`, 'badge ok'));
  }

  if (active.state === 'APPROVED' || active.master_stale) {
    const v = el('video', undefined, 'video-player');
    v.controls = true;
    v.src = mediaUrl;
    v.style.marginTop = '12px';
    panel.append(v);
    const acts = el('div', undefined, 'stage-actions');
    acts.style.marginTop = '12px';
    const a = el('a', `⬇ ดาวน์โหลด Master MP4 (v${ver})`, 'btn-primary');
    a.href = mediaUrl; a.download = `${active.title}-v${ver}.mp4`;
    a.style.textDecoration = 'none';
    acts.append(a);
    if (active.master_stale) {
      acts.append(btn('← กลับไป Export ใหม่ใน 05 Post-Production', () => {
        viewStage = 'POST_PRODUCTION';
        renderWorkspace();
      }, 'btn-outline'));
    }
    panel.append(acts);
  }
  wrap.append(panel);
  ws.append(wrap);
}

/* ===== ENGINE SETTINGS MODAL (CAPABILITY-SEPARATED) ===== */

async function openEngineSettings() {
  engineState = await api('/api/engines');
  const catalog = engineState.catalog || {};
  const body = clear($('#settingsModalBody'));
  const head = el('div', undefined, 'modal-head');
  head.append(
    el('h2', '⚙ Engine & Runtime Settings (Standalone)'),
    btn('✕ ปิด', () => { $('#settingsModal').style.display = 'none'; })
  );
  body.append(head);

  const drafts = {};
  const buildCard = g => {
    const cfg = engineState.engines[g];
    const st = engineState.statuses[g];
    const cat = catalog[g] || { providers: [], runtimes: [], agents: [] };
    drafts[g] = {
      provider: cfg.provider || '',
      runtime: cfg.runtime || '',
      agent: cfg.agent || '',
      endpoint: cfg.endpoint || '',
      model: cfg.model || '',
      apiKey: cfg.hasApiKey ? '********' : '',
    };

    const card = el('div', undefined, 'engine-card');
    const ch = el('div', undefined, 'engine-card-head');
    const titleWrap = el('div'); titleWrap.style.cssText = 'display:flex;align-items:center;gap:8px';
    titleWrap.append(el('strong', cfg.label), el('span', (cfg.capability || g).toUpperCase(), 'badge'));
    const statusBadge = el('span', st?.status || 'UNKNOWN', 'badge ' + (st?.ready ? 'ok' : 'err'));
    ch.append(titleWrap, statusBadge);
    card.append(ch);

    // 1. Provider (Capability-filtered: Local / Cloud / Custom)
    const pSel = el('select');
    const provList = cat.providers || [];
    const knownIds = new Set(provList.map(p => p.id));
    if (drafts[g].provider && !knownIds.has(drafts[g].provider)) {
      const curOpt = el('option', drafts[g].provider); curOpt.value = drafts[g].provider; pSel.append(curOpt);
    }
    provList.forEach(p => {
      const tag = p.scope ? `[${p.scope.toUpperCase()}] ` : '';
      const o = el('option', `${tag}${p.label}`); o.value = p.id;
      if (drafts[g].provider === p.id) o.selected = true;
      pSel.append(o);
    });

    // 2. Runtime (separated from Provider & Model)
    let rSel = null;
    if ((cat.runtimes || []).length) {
      rSel = el('select');
      (cat.runtimes || []).forEach(r => {
        const o = el('option', r.label); o.value = r.id;
        if (drafts[g].runtime === r.id) o.selected = true;
        rSel.append(o);
      });
      rSel.onchange = () => {
        drafts[g].runtime = rSel.value;
        const rObj = (cat.runtimes || []).find(x => x.id === rSel.value);
        if (rObj?.models?.length) {
          syncModelSelect(rObj.models);
          if (!rObj.models.includes(drafts[g].model)) {
            drafts[g].model = rObj.models[0];
            mInp.value = rObj.models[0];
          }
        }
      };
    }

    // 3. Agent (Motion Coding Agent separated from Coding Model & Runtime)
    let aSel = null;
    if ((cat.agents || []).length) {
      aSel = el('select');
      (cat.agents || []).forEach(a => {
        const o = el('option', a.label); o.value = a.id;
        if (drafts[g].agent === a.id) o.selected = true;
        aSel.append(o);
      });
      aSel.onchange = () => { drafts[g].agent = aSel.value; };
    }

    const eInp = el('input'); eInp.value = drafts[g].endpoint; eInp.placeholder = 'http://127.0.0.1:... or cli://...';
    eInp.oninput = e => { drafts[g].endpoint = e.target.value; };

    const mWrap = el('div'); mWrap.style.cssText = 'display:grid;gap:6px';
    const mSel = el('select');
    const mInp = el('input'); mInp.value = drafts[g].model; mInp.placeholder = 'Model ID (พิมพ์เองหรือเลือกด้านบน)';
    mInp.oninput = e => { drafts[g].model = e.target.value; };
    const syncModelSelect = (models = []) => {
      clear(mSel);
      const curM = drafts[g].model || '';
      const defOpt = el('option', models.length ? `-- เลือกโมเดลที่รองรับ (${models.length}) --` : '-- พิมพ์ Model หรือกรอก API Key เพื่อดึงอัตโนมัติ --');
      defOpt.value = '';
      mSel.append(defOpt);
      models.forEach(id => {
        const o = el('option', id); o.value = id;
        if (id === curM) o.selected = true;
        mSel.append(o);
      });
      const customOpt = el('option', '✎ กำหนดชื่อ Model เอง (Custom)'); customOpt.value = '__custom__';
      if (curM && !models.includes(curM)) customOpt.selected = true;
      mSel.append(customOpt);
    };
    const curProvObj = provList.find(p => p.id === drafts[g].provider);
    syncModelSelect(st?.models?.length ? st.models : (curProvObj?.models || []));
    mSel.onchange = () => {
      if (mSel.value && mSel.value !== '__custom__') {
        drafts[g].model = mSel.value;
        mInp.value = mSel.value;
      }
    };
    mWrap.append(mSel, mInp);

    const kInp = el('input'); kInp.type = 'password'; kInp.value = drafts[g].apiKey; kInp.placeholder = 'Optional API Key / Bearer';
    const detail = el('div', st?.detail || '', 'stage-sub');

    const loadModelsForCard = async () => {
      const ep = (drafts[g].endpoint || '').trim();
      if (!ep.startsWith('http')) return;
      detail.textContent = 'กำลังดึงรายการโมเดลที่ตรงกับ Capability...';
      try {
        const res = await api('/api/engines/models', { group: g, provider: drafts[g].provider, endpoint: ep, apiKey: drafts[g].apiKey });
        if (res.ok && res.models?.length) {
          syncModelSelect(res.models);
          if (!drafts[g].model || !res.models.includes(drafts[g].model)) {
            drafts[g].model = res.models[0];
            mInp.value = res.models[0];
            mSel.value = res.models[0];
          }
          detail.textContent = `พบ ${res.models.length} โมเดลที่รองรับ ${cfg.label}`;
          statusBadge.textContent = 'READY';
          statusBadge.className = 'badge ok';
        } else {
          detail.textContent = res.error ? `ดึงโมเดลไม่สำเร็จ: ${res.error}` : 'ไม่พบรายการโมเดล';
        }
      } catch (e) { detail.textContent = e.message; }
    };

    const svcWrap = el('span'); svcWrap.style.cssText = 'display:inline-flex;gap:6px';
    const renderSvcBtns = provId => {
      clear(svcWrap);
      const pObj = provList.find(p => p.id === provId);
      if (!pObj?.service) return;
      const svcName = pObj.service;
      svcWrap.append(
        btn('▶ Start', async () => {
          detail.textContent = `กำลังสั่ง Start ${svcName}...`;
          try {
            const res = await api('/api/engines/service', { service: svcName, action: 'start' });
            detail.textContent = res.detail || `${svcName} started`;
            testBtn.click();
          } catch (e) { toast(e.message, true); }
        }, 'btn-outline'),
        btn('■ Stop', async () => {
          detail.textContent = `กำลังสั่ง Stop ${svcName}...`;
          try {
            const res = await api('/api/engines/service', { service: svcName, action: 'stop' });
            detail.textContent = res.detail || `${svcName} stopped`;
            testBtn.click();
          } catch (e) { toast(e.message, true); }
        }, 'btn-outline')
      );
    };

    pSel.onchange = () => {
      drafts[g].provider = pSel.value;
      const preset = provList.find(p => p.id === pSel.value);
      if (preset) {
        if (preset.url) {
          drafts[g].endpoint = preset.url;
          eInp.value = preset.url;
        }
        if (preset.runtime && rSel) {
          drafts[g].runtime = preset.runtime;
          rSel.value = preset.runtime;
        }
        if (preset.models?.length) {
          syncModelSelect(preset.models);
          drafts[g].model = preset.models[0];
          mInp.value = preset.models[0];
        } else {
          syncModelSelect([]);
        }
        if ((!preset.needsKey || (drafts[g].apiKey && drafts[g].apiKey.trim())) && preset.url?.startsWith('http')) {
          loadModelsForCard();
        }
      }
      renderSvcBtns(pSel.value);
    };

    let keyTimer = 0;
    kInp.oninput = e => {
      drafts[g].apiKey = e.target.value;
      clearTimeout(keyTimer);
      if (e.target.value.trim().length >= 8) keyTimer = setTimeout(loadModelsForCard, 600);
    };
    kInp.onblur = () => {
      if (drafts[g].apiKey && drafts[g].apiKey !== '********' && drafts[g].apiKey.trim().length >= 8) loadModelsForCard();
    };

    const fields = [['Provider', pSel]];
    if (aSel) fields.push(['Coding Agent', aSel]);
    if (rSel) fields.push(['Runtime', rSel]);
    if (g !== 'render') {
      fields.push(['Endpoint', eInp]);
      if (curProvObj?.scope !== 'local' || drafts[g].endpoint.startsWith('http')) {
        fields.push(['API Key (Stored Server-Side)', kInp]);
      }
      fields.push(['Model', mWrap]);
    }
    fields.forEach(([lbl, inp]) => {
      const f = el('div', undefined, 'field'); f.append(el('label', lbl), inp); card.append(f);
    });

    const cardActs = el('div', undefined, 'stage-actions');
    const testBtn = btn('Test Readiness', async () => {
      setBtnLoading(testBtn, 'Testing...');
      try {
        const res = await api('/api/engines/test', { group: g, override: drafts[g] });
        statusBadge.textContent = `${res.status} (${res.ms}ms)`;
        statusBadge.className = 'badge ' + (res.ready ? 'ok' : 'err');
        detail.textContent = res.detail || '';
        if (res.models?.length) syncModelSelect(res.models);
      } catch (e) { toast(e.message, true); }
      finally { testBtn.disabled = false; testBtn.textContent = 'Test Readiness'; }
    });
    cardActs.append(testBtn);
    if (g !== 'render') cardActs.append(btn('↻ ดึงโมเดล', loadModelsForCard, 'btn-outline'));
    renderSvcBtns(drafts[g].provider);
    cardActs.append(svcWrap);
    card.append(detail, cardActs);
    return card;
  };

  body.append(el('div', 'Generation Engine Groups (Capability-Separated)', 'badge gold'));
  const grid = el('div', undefined, 'engine-grid');
  grid.style.marginTop = '8px';
  ['text', 'image', 'video', 'motion', 'audio'].forEach(g => grid.append(buildCard(g)));
  body.append(grid);

  if (engineState.engines.render) {
    const rTitle = el('div', 'Render & Assembly Runtime (แยกจาก Generation Engines)', 'badge');
    rTitle.style.marginTop = '16px';
    body.append(rTitle);
    const rGrid = el('div', undefined, 'engine-grid');
    rGrid.style.marginTop = '8px';
    rGrid.append(buildCard('render'));
    body.append(rGrid);
  }

  const acts = el('div', undefined, 'stage-actions'); acts.style.marginTop = '16px';
  acts.append(btn('💾 บันทึกการตั้งค่าทั้งหมดฝั่ง Server', async () => {
    engineState = await api('/api/engines', drafts);
    toast('บันทึก Engine Settings ฝั่ง Server เรียบร้อยแล้ว');
    $('#settingsModal').style.display = 'none';
    renderWorkspace();
  }, 'btn-primary'));
  body.append(acts);
  $('#settingsModal').style.display = 'flex';
}

async function refreshSystemBar() {
  try {
    const st = await api('/api/system/status');
    const bar = clear($('#sysBar'));
    const addDot = (ok, txt) => {
      const sp = el('span', undefined, 'sys-item');
      sp.append(el('i', undefined, 'sys-dot ' + (ok ? 'ok' : 'err')), el('span', txt));
      bar.append(sp);
    };
    addDot(st.gatewayReady, `LLM: ${st.gatewayReady ? 'READY' : 'OFFLINE'}`);
    bar.append(el('span', '|', 'sys-sep'));
    addDot(st.mossReady, `MOSS: ${st.mossReady ? 'READY' : 'OFFLINE'}`);
    bar.append(el('span', '|', 'sys-sep'));
    addDot(st.videoReady, `FreeVideo/H3: ${st.videoReady ? 'READY' : 'OFFLINE'}`);
    if (st.gpus?.length) {
      st.gpus.forEach(g => {
        bar.append(el('span', '|', 'sys-sep'));
        const vramPct = Math.round((g.memUsedMiB / Math.max(1, g.memTotalMiB)) * 100);
        const item = el('span', undefined, 'sys-item');
        item.append(
          el('i', undefined, 'sys-dot ' + (g.util > 20 ? 'warn' : 'ok')),
          el('span', `GPU${g.index} ${g.name}: ${g.memUsedMiB}/${g.memTotalMiB}MiB (${vramPct}%) · ${g.util}% · ${g.temp}°C`)
        );
        bar.append(item);
      });
    }
    if (st.ram?.totalGiB) {
      bar.append(el('span', '|', 'sys-sep'));
      bar.append(el('span', `RAM: ${st.ram.usedGiB}/${st.ram.totalGiB} GiB`, 'sys-item'));
    }
    if (genActive.size) {
      bar.append(el('span', '|', 'sys-sep'));
      const activeSp = el('span', undefined, 'sys-item');
      activeSp.append(el('span', undefined, 'spinner'), el('span', `Generating (${genActive.size})`, 'gold'));
      bar.append(activeSp);
    }
  } catch {}
}

async function sendAssistantMessage(txt) {
  const tl = active?.stage === 'POST_PRODUCTION' || viewStage === 'POST_PRODUCTION'
    ? getOrInitTimeline(active)
    : null;
  const prevSnap = tl ? cloneTl(tl) : null;
  const expectedRevision = tl ? (active?.timeline_revision ?? tl.revision ?? null) : null;
  const payload = { message: txt, timeline: tl, activeView: viewStage };
  if (expectedRevision !== null && expectedRevision !== undefined) {
    payload.expectedRevision = Number(expectedRevision);
  }
  const res = await api(`/api/jobs/${active.id}/chat`, payload);
  active = res;
  if (tl && res.timeline_applied) {
    if (prevSnap) {
      lwUndo.push(prevSnap);
      if (lwUndo.length > 40) lwUndo.shift();
      lwRedo = [];
    }
    saveLwUiState();
  } else if (tl && res.timeline_ops?.length) {
    const out = applyTimelineOps(getOrInitTimeline(active), res.timeline_ops);
    if (out.changed) {
      await commitLightweightTimeline(out.tl, !out.skipPush, out.prev);
    }
  }
  return active;
}

loadAll().catch(e => toast(e.message, true));
refreshSystemBar();
setInterval(refreshSystemBar, 5000);


async function openMotionStudioModal(opts = {}) {
  const existing = opts.motionId ? (active?.motions || []).find(m => m.motionId === opts.motionId) : null;
  const body = clear($('#shotModalBody'));
  const head = el('div', undefined, 'modal-head');
  head.append(
    el('h2', existing ? `✏️ แก้ไข Motion (${existing.motionId})` : '✨ Motion Studio (Remotion + HyperFrames)'),
    btn('✕ ปิด', () => { $('#shotModal').style.display = 'none'; })
  );
  body.append(head);

  const FULL_PRESETS = [
    ['opening_intro', 'Opening Intro (Title Sequence)'],
    ['character_intro', 'Character Introduction'],
    ['chapter_break', 'Chapter Break / Section Card'],
    ['tech_explainer', 'Technology Explainer'],
    ['infographic', 'Infographic / Data Callout'],
    ['ending_logo', 'Ending / Logo Animation'],
  ];
  const OVERLAY_PRESETS = [
    ['animated_typography', 'Animated Typography (Kinetic Text)'],
    ['lower_third', 'Lower Third (Speaker / Topic)'],
    ['hud', 'HUD / Telemetry Overlay'],
    ['screen_graphics', 'Screen Graphics / Callout'],
    ['logo_vfx', 'Logo & Visual Effects'],
  ];

  const modeSel = el('select');
  [['full_scene', 'Full Scene — สร้างทั้งซีน (.mp4 บน V1)'], ['overlay', 'Overlay — โปร่งใสวางทับฟุตเทจ (.webm บน V2–V4)']].forEach(([v, l]) => {
    const o = el('option', l); o.value = v; modeSel.append(o);
  });
  modeSel.value = existing?.mode || opts.mode || 'overlay';

  const presetSel = el('select');
  const syncPresets = (keepVal) => {
    presetSel.innerHTML = '';
    const list = modeSel.value === 'full_scene' ? FULL_PRESETS : OVERLAY_PRESETS;
    list.forEach(([v, l]) => { const o = el('option', l); o.value = v; presetSel.append(o); });
    if (keepVal && list.some(([v]) => v === keepVal)) presetSel.value = keepVal;
  };
  syncPresets(existing?.preset || opts.preset);

  const trSel = el('select');
  ['V1', 'V2', 'V3', 'V4'].forEach(v => { const o = el('option', v); o.value = v; trSel.append(o); });
  trSel.value = existing?.track || opts.track || (modeSel.value === 'full_scene' ? 'V1' : 'V2');

  modeSel.onchange = () => {
    syncPresets();
    if (!existing) trSel.value = modeSel.value === 'full_scene' ? 'V1' : 'V2';
  };

  const titleInp = el('input');
  titleInp.value = existing?.title ?? opts.title ?? (active?.title || 'LASTCORE ECOSYSTEM');
  titleInp.placeholder = 'หัวข้อหลักบน Motion Graphics';

  const subInp = el('input');
  subInp.value = existing?.subtitle ?? opts.subtitle ?? 'THE FUTURE WE BUILD';
  subInp.placeholder = 'คำอธิบาย / Subtitle / Tagline';

  const durInp = el('input');
  durInp.type = 'number'; durInp.min = '0.5'; durInp.max = '60'; durInp.step = '0.5';
  durInp.value = String(existing?.durationSec ?? opts.durationSec ?? (modeSel.value === 'full_scene' ? 5 : 4));

  const accentInp = el('input');
  accentInp.type = 'color'; accentInp.value = existing?.accentColor || '#f5b841';
  const secInp = el('input');
  secInp.type = 'color'; secInp.value = existing?.secondaryColor || '#38bdf8';

  const grid = el('div', undefined, 'form-grid');
  [
    ['รูปแบบการผลิต (Mode)', modeSel],
    ['ประเภทซีน / Overlay (Preset)', presetSel],
    ['Video Track', trSel],
    ['ความยาว (วินาที)', durInp],
    ['ข้อความหลัก (Title)', titleInp],
    ['ข้อความรอง (Subtitle)', subInp],
    ['สีหลัก (Accent Color)', accentInp],
    ['สีรอง (Secondary Color)', secInp],
  ].forEach(([lbl, inp]) => {
    const f = el('div', undefined, 'field'); f.append(el('label', lbl), inp); grid.append(f);
  });
  body.append(grid);

  // Opus Motion Reference Gallery (703 References)
  let selRef = existing?.refId ? {
    id: existing.refId, slug: existing.refSlug || '', prompt: existing.refPrompt || '', workerBrief: existing.workerBrief || '',
  } : null;

  const refSec = el('div', undefined, 'panel');
  refSec.style.marginTop = '12px';
  const refHead = el('div', undefined, 'stage-actions');
  refHead.style.justifyContent = 'space-between';
  refHead.append(el('div', 'OPUS MOTION REFERENCE GALLERY (703 References)', 'badge gold'));
  const refInfo = el('div', selRef ? `เลือก Reference: ${selRef.id} (${selRef.slug})` : 'คลิกเลือก Reference เพื่อดึง Movement Language & Worker Brief', 'stage-sub');
  refSec.append(refHead, refInfo);

  const searchRow = el('div', undefined, 'stage-actions');
  searchRow.style.marginTop = '8px';
  const qInp = el('input'); qInp.placeholder = 'ค้นหา Reference (เช่น intro, kinetic, hud, tech, 3d)...'; qInp.style.flex = '1';
  const catSel = el('select'); catSel.style.width = '140px';
  [['all', 'ทุกหมวด (703)'], ['motion', 'Motion'], ['explainer', 'Explainer'], ['3d', '3D'], ['interactive', 'Interactive']].forEach(([v, l]) => {
    const o = el('option', l); o.value = v; catSel.append(o);
  });
  const refStrip = el('div');
  refStrip.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(135px,1fr));gap:8px;max-height:190px;overflow-y:auto;margin-top:8px';
  const briefBox = el('div', selRef?.workerBrief || selRef?.prompt || '', 'stage-sub');
  briefBox.style.cssText = 'margin-top:6px;padding:6px 8px;background:var(--bg);border:1px solid var(--line);border-radius:6px;font-size:11px;white-space:pre-wrap;display:' + (selRef ? 'block' : 'none');

  const loadRefs = async () => {
    refStrip.innerHTML = '<div class="stage-sub">กำลังโหลด Reference...</div>';
    try {
      const qs = new URLSearchParams({ q: qInp.value.trim(), category: catSel.value, limit: '24' });
      const res = await fetch(`/api/motion-references?${qs.toString()}`).then(r => r.json());
      refStrip.innerHTML = '';
      (res.items || []).forEach(it => {
        const card = el('div');
        const isOn = selRef?.id === it.id;
        card.style.cssText = `border:1px solid ${isOn ? 'var(--gold)' : 'var(--line)'};border-radius:6px;overflow:hidden;cursor:pointer;background:var(--bg2)`;
        if (it.poster_url) {
          const im = el('img'); im.src = it.poster_url; im.loading = 'lazy';
          im.style.cssText = 'width:100%;height:68px;object-fit:cover;display:block';
          card.append(im);
        }
        const meta = el('div'); meta.style.cssText = 'padding:4px 6px';
        meta.append(el('div', `${it.id} · ${it.category}`, 'badge gold'));
        const t = el('div', it.title || it.slug); t.style.cssText = 'font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px';
        meta.append(t);
        card.append(meta);
        card.onclick = () => {
          selRef = it;
          refInfo.textContent = `เลือก Reference: ${it.id} · ${it.title}`;
          briefBox.textContent = `Worker Brief: ${it.workerBrief || ''}\nReference Prompt: ${it.prompt || ''}`;
          briefBox.style.display = 'block';
          [...refStrip.children].forEach(ch => { ch.style.borderColor = 'var(--line)'; });
          card.style.borderColor = 'var(--gold)';
        };
        refStrip.append(card);
      });
    } catch (e) { refStrip.innerHTML = `<div class="badge err">${e.message}</div>`; }
  };
  searchRow.append(qInp, catSel, btn('🔍 ค้นหา', loadRefs, 'btn-outline'));
  qInp.onkeydown = e => { if (e.key === 'Enter') loadRefs(); };
  catSel.onchange = loadRefs;
  refSec.append(searchRow, refStrip, briefBox);
  body.append(refSec);
  loadRefs();

  // Optional Editable Source Code (source.tsx)
  const srcDet = document.createElement('details');
  srcDet.style.marginTop = '10px';
  const srcSum = document.createElement('summary');
  srcSum.textContent = '💻 Motion Source Code (source.tsx — เว้นว่างเพื่อให้ระบบสร้างจาก Preset + Reference อัตโนมัติ)';
  srcSum.style.cssText = 'cursor:pointer;font-size:12px;color:var(--muted)';
  const srcTa = el('textarea');
  srcTa.rows = 6;
  srcTa.style.cssText = 'margin-top:6px;font-family:monospace;font-size:11px';
  srcTa.value = existing?.sourceCode || '';
  srcDet.append(srcSum, srcTa);
  body.append(srcDet);

  const acts = el('div', undefined, 'stage-actions');
  acts.style.marginTop = '16px';
  const renderBtn = btn(existing ? '✨ Re-render Motion & อัปเดต Timeline' : '✨ Render Motion & วางบน Timeline', async () => {
    const title = titleInp.value.trim();
    if (!title) return toast('กรุณาใส่ข้อความหลักบน Motion', true);
    setBtnLoading(renderBtn, 'กำลัง Render ด้วย Remotion...');
    try {
      const payload = {
        motionId: existing?.motionId || null,
        mode: modeSel.value,
        preset: presetSel.value,
        track: trSel.value,
        title,
        subtitle: subInp.value.trim(),
        durationSec: Math.max(0.5, Number(durInp.value || 4)),
        accentColor: accentInp.value,
        secondaryColor: secInp.value,
        shotIndex: opts.shotIndex ?? null,
        refId: selRef?.id || '',
        refSlug: selRef?.slug || '',
        refPrompt: selRef?.prompt || '',
        workerBrief: selRef?.workerBrief || '',
        sourceCode: srcTa.value.trim(),
      };
      const res = await api(`/api/jobs/${active.id}/motion/render`, payload);
      active = res.job;
      const rec = res.motion;

      // Insert into Timeline if creating a new motion
      if (!existing) {
        const tl = active.timeline || buildInitialLightweightTimeline(active);
        const prev = cloneTl(tl);
        const tr = trSel.value || (rec.mode === 'full_scene' ? 'V1' : 'V2');
        tl.tracks[tr] = tl.tracks[tr] || [];
        const st = (tr === 'V1' && !(tl.tracks.V1 || []).length) ? 0 : Number((lwPlayhead || 0).toFixed(2));
        const dur = Number(rec.durationSec || 4);
        const cid = `clip-mot-${Date.now().toString(36)}`;
        tl.tracks[tr].push({
          id: cid,
          kind: 'video',
          title: `${rec.preset}: ${rec.title}`,
          file: rec.file,
          mediaUrl: rec.mediaUrl,
          thumbUrl: rec.thumbUrl || '',
          motionId: rec.motionId,
          motionMode: rec.mode,
          preset: rec.preset,
          startSec: st,
          endSec: Number((st + dur).toFixed(2)),
          sourceIn: 0,
          sourceOut: dur,
          maxDur: dur,
          volume: 1.0,
          muted: false,
          enabled: true,
        });
        lwSelectedId = cid;
        lwSelectedIds = new Set([cid]);
        await commitLightweightTimeline(tl, true, prev);
      }

      $('#shotModal').style.display = 'none';
      viewStage = 'POST_PRODUCTION';
      toast(`Render Motion (${rec.motionId}) สำเร็จและอัปเดต Timeline แล้ว`);
      renderWorkspace();
    } catch (e) {
      toast(e.message, true);
      renderBtn.disabled = false;
      renderBtn.textContent = existing ? '✨ Re-render Motion & อัปเดต Timeline' : '✨ Render Motion & วางบน Timeline';
    }
  }, 'btn-primary');

  acts.append(renderBtn, btn('ยกเลิก', () => { $('#shotModal').style.display = 'none'; }, 'btn-outline'));
  body.append(acts);
  $('#shotModal').style.display = 'flex';
}
