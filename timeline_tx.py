"""Server-authoritative Timeline Edit Transaction, State Guard, and Execution Verification.

Implements P0 controls for KRAFTCAST Issue #1 (inspired by ViMax State Guard &
Execution Verification patterns, without installing ViMax runtime):
1. Revisioned server timeline snapshots & Compare-And-Swap (CAS) stale-revision rejection.
2. Strict `track` + stable `clipId` resolution for move/delete/trim/replace (no V1 fallback).
3. Goal predicate extraction & dry-run validation before persistence.
4. Post-save re-read verification before reporting success.
"""

from __future__ import annotations

import copy
import math
import re
from typing import Any

ALL_TRACKS = ('V1', 'V2', 'V3', 'V4', 'A1', 'A2', 'A3', 'A4')
VIDEO_TRACKS = ('V1', 'V2', 'V3', 'V4')
AUDIO_TRACKS = ('A1', 'A2', 'A3', 'A4')
STRICT_TRACK_CLIP_OPS = frozenset({'move', 'delete', 'trim', 'replace'})


class TimelineTxError(ValueError):
    """Raised when a timeline operation or dry-run validation fails."""

    def __init__(self, message: str, code: str = 'TIMELINE_TX_ERROR', details: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


class StaleRevisionError(TimelineTxError):
    """Raised when client expectedRevision does not match current server revision."""

    def __init__(self, expected_revision: int | None, actual_revision: int):
        super().__init__(
            f'Timeline revision conflict: expected {expected_revision}, current server revision is {actual_revision}',
            code='STALE_REVISION',
            details={'expectedRevision': expected_revision, 'actualRevision': actual_revision},
        )
        self.expected_revision = expected_revision
        self.actual_revision = actual_revision


def get_timeline_revision(job: dict[str, Any]) -> int:
    """Return the monotonic integer revision of a job's persisted timeline."""
    rev = job.get('timeline_revision')
    if rev is not None:
        return int(rev)
    tl = job.get('timeline')
    if isinstance(tl, dict) and tl.get('revision') is not None:
        return int(tl['revision'])
    return 0


def sync_timeline_revision(job: dict[str, Any], revision: int) -> None:
    """Synchronize revision onto both job['timeline_revision'] and job['timeline']['revision']."""
    rev = int(revision)
    job['timeline_revision'] = rev
    tl = job.get('timeline')
    if isinstance(tl, dict):
        tl['revision'] = rev


def _find_clip_on_track(tl: dict[str, Any], track: str, clip_id: str) -> tuple[int, dict[str, Any], list[dict[str, Any]]] | None:
    tracks = tl.get('tracks') or {}
    arr = tracks.get(track)
    if not isinstance(arr, list):
        return None
    for idx, clip in enumerate(arr):
        if isinstance(clip, dict) and clip.get('id') == clip_id:
            return idx, clip, arr
    return None


def _find_clip_anywhere(tl: dict[str, Any], clip_id: str) -> tuple[str, int, dict[str, Any], list[dict[str, Any]]] | None:
    tracks = tl.get('tracks') or {}
    for tr in ALL_TRACKS:
        arr = tracks.get(tr)
        if not isinstance(arr, list):
            continue
        for idx, clip in enumerate(arr):
            if isinstance(clip, dict) and clip.get('id') == clip_id:
                return tr, idx, clip, arr
    return None


def _resolve_strict_target(tl: dict[str, Any], op: dict[str, Any], op_name: str) -> tuple[str, int, dict[str, Any], list[dict[str, Any]]]:
    """Strictly resolve (track, clipId) without any fallback to V1 or clipIndex."""
    track = op.get('track')
    if not isinstance(track, str) or track not in ALL_TRACKS:
        raise TimelineTxError(
            f"Operation '{op_name}' requires a valid track in {ALL_TRACKS}, got {track!r} (V1 fallback disabled)",
            code='INVALID_TRACK',
            details={'op': op_name, 'track': track},
        )
    clip_id = op.get('clipId')
    if not isinstance(clip_id, str) or not clip_id.strip():
        raise TimelineTxError(
            f"Operation '{op_name}' requires a non-empty stable clipId on track {track} (clipIndex/V1 fallback disabled)",
            code='MISSING_CLIP_ID',
            details={'op': op_name, 'track': track},
        )
    clip_id = clip_id.strip()
    hit = _find_clip_on_track(tl, track, clip_id)
    if hit is not None:
        idx, clip, arr = hit
        return track, idx, clip, arr

    other = _find_clip_anywhere(tl, clip_id)
    if other is not None:
        actual_track = other[0]
        raise TimelineTxError(
            f"Operation '{op_name}' track mismatch: clipId '{clip_id}' is on {actual_track}, not {track}",
            code='CLIP_TRACK_MISMATCH',
            details={'op': op_name, 'clipId': clip_id, 'expectedTrack': track, 'actualTrack': actual_track},
        )
    raise TimelineTxError(
        f"Operation '{op_name}' target not found: clipId '{clip_id}' does not exist on track {track}",
        code='CLIP_NOT_FOUND',
        details={'op': op_name, 'clipId': clip_id, 'track': track},
    )


def _is_motion_clip(clip: dict[str, Any], track: str | None = None) -> bool:
    """Return True only for Motion graphics/overlay clips on video tracks (never audio)."""
    if track and track in AUDIO_TRACKS:
        return False
    if clip.get('kind') == 'audio':
        return False
    file_name = str(clip.get('file') or '').lower()
    if file_name.endswith(('.wav', '.mp3', '.m4a', '.aac', '.ogg', '.flac')):
        return False
    if clip.get('motionId') or clip.get('motionMode') or clip.get('preset') or clip.get('remotionCode'):
        return True
    if clip.get('kind') == 'motion':
        return True
    title = str(clip.get('title') or '').lower()
    return 'motion' in title


def _clips_intersect(clip: dict[str, Any], win_start: float, win_end: float, eps: float = 1e-4) -> bool:
    st = float(clip.get('startSec') or 0.0)
    en = float(clip.get('endSec') or 0.0)
    return st < (win_end - eps) and en > (win_start + eps)


def derive_goal_predicates(message: str, base_tl: dict[str, Any]) -> list[dict[str, Any]]:
    """Derive verifiable goal predicates from user intent against the pre-edit timeline.

    Scopes targets by media type (Motion vs Audio), explicit track names,
    explicit clipIds, and time window. Never includes A1-A4 audio clips when
    the user asks to remove/clear Motion clips.
    """
    msg = (message or '').strip()
    if not msg:
        return []
    low = msg.lower()

    removal_kw = any(
        kw in low
        for kw in (
            'ลบ', 'เอาออก', 'กำจัด', 'ตัดออก', 'เคลียร์', 'ซ้อนทับ', 'ซ้อน', 'ชนกัน',
            'remove', 'delete', 'clear', 'overlap', 'overlapping', 'intersect', 'intersecting',
        )
    )
    if not removal_kw:
        return []

    win_start: float | None = None
    win_end: float | None = None

    m = re.search(
        r'(\d+(?:\.\d+)?)\s*(?:s|sec|วินาที)?\s*(?:[-–—~]|\.\.|to|ถึง)\s*(\d+(?:\.\d+)?)\s*(?:s|sec|วินาที)?',
        low,
    )
    if m:
        a, b = float(m.group(1)), float(m.group(2))
        if b > a >= 0:
            win_start, win_end = a, b
    else:
        m_first = re.search(r'(?:ช่วงแรก|first)\s*(\d+(?:\.\d+)?)\s*(?:s|sec|วินาที|seconds?)?|(\d+(?:\.\d+)?)\s*(?:วินาทีแรก)', low)
        if m_first:
            val = float(m_first.group(1) or m_first.group(2))
            if val > 0:
                win_start, win_end = 0.0, val

    if win_start is None or win_end is None:
        return []

    tracks = base_tl.get('tracks') or {}
    # Strip preservation/exclusion clauses (e.g. "โดยไม่กระทบคลิปอื่นและเสียงทั้งหมด", "preserve audio")
    # so preserved media words like "เสียง" do not pollute the removal target scope.
    target_text = re.split(
        r'(?:โดย\s*ไม่กระทบ|ไม่กระทบ|ห้ามกระทบ|ห้ามลบ|ไม่ลบ|โดยคง|รักษา|preserve|without\s+touching|do\s+not\s+touch|don\x27t\s+touch|keep\s+all)',
        low,
        maxsplit=1,
    )[0].strip() or low

    tracks_mentioned = [tr for tr in ALL_TRACKS if re.search(rf'\b{tr.lower()}\b', target_text)]
    all_clip_ids = {
        str(c['id'])
        for tr in ALL_TRACKS
        for c in (tracks.get(tr) or [])
        if isinstance(c, dict) and c.get('id')
    }
    clip_ids_mentioned = [cid for cid in all_clip_ids if cid in msg]

    wants_motion = any(k in target_text for k in ('motion', 'โมชัน', 'โมชั่น', 'overlay', 'remotion'))
    wants_audio = any(k in target_text for k in ('audio', 'sound', 'sfx', 'bgm', 'foley', 'ambience', 'เสียง', 'ดนตรี', 'เพลง')) or any(
        tr in AUDIO_TRACKS for tr in tracks_mentioned
    )
    if wants_motion and not wants_audio:
        media_scope = 'motion'
    elif wants_audio and not wants_motion:
        media_scope = 'audio'
    else:
        media_scope = 'any'

    overlap_only = any(k in target_text for k in ('ซ้อนทับ', 'ซ้อน', 'ชนกัน', 'overlap', 'overlapping', 'intersect', 'intersecting'))

    candidates: list[tuple[str, dict[str, Any]]] = []
    for tr in ALL_TRACKS:
        if tracks_mentioned and tr not in tracks_mentioned:
            continue
        if media_scope == 'motion' and tr not in VIDEO_TRACKS:
            continue
        if media_scope == 'audio' and tr not in AUDIO_TRACKS:
            continue
        for c in (tracks.get(tr) or []):
            if not isinstance(c, dict) or not c.get('id'):
                continue
            cid = str(c['id'])
            if clip_ids_mentioned and cid not in clip_ids_mentioned:
                continue
            if media_scope == 'motion' and not _is_motion_clip(c, tr):
                continue
            if media_scope == 'audio' and not (tr in AUDIO_TRACKS or c.get('kind') == 'audio'):
                continue
            if _clips_intersect(c, win_start, win_end):
                candidates.append((tr, c))

    if overlap_only and not clip_ids_mentioned:
        # Only target clips that actually overlap another video/candidate clip in the window.
        # A single uncontested clip in [win_start, win_end) is NOT overlapping -> Verified No-op.
        all_video_in_win = [
            (tr, c)
            for tr in VIDEO_TRACKS
            for c in (tracks.get(tr) or [])
            if isinstance(c, dict) and c.get('id') and _clips_intersect(c, win_start, win_end)
        ] if media_scope == 'motion' else candidates
        overlapping_ids: list[str] = []
        for tr, c in candidates:
            cid = str(c['id'])
            st_c = max(win_start, float(c.get('startSec') or 0.0))
            en_c = min(win_end, float(c.get('endSec') or 0.0))
            has_peer = any(
                str(oc.get('id')) != cid and _clips_intersect(oc, st_c, en_c)
                for _, oc in all_video_in_win
            )
            if has_peer:
                # If a primary V1 full_scene/opening_intro clip is overlapped by V2-V4 overlays/extras,
                # do not force-delete the primary V1 clip unless V1 itself has multiple overlapping clips.
                v1_peers = sum(1 for otr, oc in all_video_in_win if otr == 'V1' and str(oc.get('id')) != cid and _clips_intersect(oc, st_c, en_c))
                if tr == 'V1' and c.get('motionMode') == 'full_scene' and v1_peers == 0:
                    continue
                overlapping_ids.append(cid)
        targeted_ids = overlapping_ids
    else:
        targeted_ids = [str(c['id']) for _, c in candidates]

    if not targeted_ids:
        return [
            {
                'type': 'no_matching_targets',
                'windowStartSec': win_start,
                'windowEndSec': win_end,
                'targetClipIds': [],
                'mediaScope': media_scope,
                'tracksMentioned': tracks_mentioned,
                'clipIdsMentioned': clip_ids_mentioned,
            }
        ]

    return [
        {
            'type': 'no_targeted_intersection',
            'windowStartSec': win_start,
            'windowEndSec': win_end,
            'targetClipIds': targeted_ids,
            'mediaScope': media_scope,
            'tracksMentioned': tracks_mentioned,
            'clipIdsMentioned': clip_ids_mentioned,
        }
    ]


def _validate_timeline_bounds(tl: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    tracks = tl.get('tracks') or {}
    seen_ids: set[str] = set()
    for tr in ALL_TRACKS:
        for idx, c in enumerate(tracks.get(tr) or []):
            if not isinstance(c, dict):
                errors.append(f'{tr}[{idx}] is not an object')
                continue
            cid = c.get('id')
            if not cid:
                errors.append(f'{tr}[{idx}] missing clip id')
            elif cid in seen_ids:
                errors.append(f'Duplicate clip id {cid!r}')
            else:
                seen_ids.add(str(cid))
            st = float(c.get('startSec', 0))
            en = float(c.get('endSec', 0))
            if not (math.isfinite(st) and math.isfinite(en)):
                errors.append(f'{tr}/{cid} has non-finite bounds ({st}, {en})')
            elif st < 0 or en <= st:
                errors.append(f'{tr}/{cid} has invalid bounds [{st}, {en}]')
    return errors


def _snapshot_clips(tl: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    tracks = tl.get('tracks') or {}
    for tr in ALL_TRACKS:
        for c in (tracks.get(tr) or []):
            if isinstance(c, dict) and c.get('id'):
                out[str(c['id'])] = {
                    'track': tr,
                    'startSec': round(float(c.get('startSec') or 0), 2),
                    'endSec': round(float(c.get('endSec') or 0), 2),
                    'file': c.get('file'),
                    'motionId': c.get('motionId'),
                    'title': c.get('title'),
                }
    return out


def apply_timeline_ops_server(
    base_tl: dict[str, Any],
    ops: list[dict[str, Any]],
    *,
    job_id: str = '',
    imported_media: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Apply timeline operations to a deep-cloned timeline on the server.

    Returns dict with keys: timeline, changed, affectedClipIds, allowGlobalShift.
    Raises TimelineTxError on any invalid or mismatched operation.
    """
    if not isinstance(base_tl, dict) or not isinstance(base_tl.get('tracks'), dict):
        raise TimelineTxError('Invalid base timeline structure', code='INVALID_TIMELINE')

    tl = copy.deepcopy(base_tl)
    for tr in ALL_TRACKS:
        tl['tracks'].setdefault(tr, [])

    changed = False
    affected_ids: set[str] = set()
    allow_global_shift = False

    for raw_op in ops:
        if not isinstance(raw_op, dict):
            raise TimelineTxError('Each operation must be an object', code='INVALID_OP')
        kind = str(raw_op.get('op') or '').strip()
        if not kind:
            raise TimelineTxError('Operation missing "op" field', code='INVALID_OP')

        if kind == 'move':
            tr, idx, c, arr = _resolve_strict_target(tl, raw_op, 'move')
            dur = max(0.1, round(float(c.get('endSec') or 0) - float(c.get('startSec') or 0), 2))
            old_st = round(float(c.get('startSec') or 0), 2)
            old_en = round(float(c.get('endSec') or 0), 2)
            if raw_op.get('startSec') is not None:
                new_st = max(0.0, round(float(raw_op['startSec']), 2))
                new_en = round(new_st + dur, 2)
            elif raw_op.get('deltaSec') is not None:
                d_sec = float(raw_op['deltaSec'])
                new_st = max(0.0, round(old_st + d_sec, 2))
                new_en = round(new_st + dur, 2)
            else:
                new_st, new_en = old_st, old_en

            target_tr = raw_op.get('targetTrack') or tr
            if target_tr not in ALL_TRACKS:
                raise TimelineTxError(
                    f"Invalid targetTrack {target_tr!r} in move",
                    code='INVALID_TARGET_TRACK',
                    details={'targetTrack': target_tr},
                )
            if (tr in VIDEO_TRACKS and target_tr not in VIDEO_TRACKS) or (
                tr in AUDIO_TRACKS and target_tr not in AUDIO_TRACKS
            ):
                raise TimelineTxError(
                    f"Cannot move clip across video/audio domain ({tr} -> {target_tr})",
                    code='CROSS_DOMAIN_MOVE',
                    details={'fromTrack': tr, 'targetTrack': target_tr},
                )

            c['startSec'] = new_st
            c['endSec'] = new_en
            if target_tr != tr:
                arr.pop(idx)
                tl['tracks'][target_tr].append(c)

            linked_id = c.get('linkedAudioId') or c.get('linkId')
            if linked_id:
                l_hit = _find_clip_anywhere(tl, str(linked_id))
                if l_hit is not None:
                    l_hit[2]['startSec'] = new_st
                    l_hit[2]['endSec'] = new_en
                    affected_ids.add(str(linked_id))

            affected_ids.add(str(c['id']))
            if new_st != old_st or new_en != old_en or target_tr != tr:
                changed = True

        elif kind == 'delete':
            tr, idx, c, arr = _resolve_strict_target(tl, raw_op, 'delete')
            removed = arr.pop(idx)
            dur = round(float(removed.get('endSec') or 0) - float(removed.get('startSec') or 0), 2)
            affected_ids.add(str(removed['id']))

            linked_id = removed.get('linkedAudioId')
            if linked_id:
                l_hit = _find_clip_anywhere(tl, str(linked_id))
                if l_hit is not None:
                    l_hit[3].pop(l_hit[1])
                    affected_ids.add(str(linked_id))

            if raw_op.get('ripple'):
                allow_global_shift = True
                rem_end = float(removed.get('endSec') or 0)
                for other in arr:
                    if float(other.get('startSec') or 0) >= rem_end:
                        other['startSec'] = max(0.0, round(float(other['startSec']) - dur, 2))
                        other['endSec'] = max(other['startSec'] + 0.1, round(float(other['endSec']) - dur, 2))
                        affected_ids.add(str(other['id']))
                        o_link = other.get('linkedAudioId')
                        if o_link:
                            ol_hit = _find_clip_anywhere(tl, str(o_link))
                            if ol_hit is not None:
                                ol_hit[2]['startSec'] = other['startSec']
                                ol_hit[2]['endSec'] = other['endSec']
                                affected_ids.add(str(o_link))
            changed = True

        elif kind == 'trim':
            tr, _, c, _ = _resolve_strict_target(tl, raw_op, 'trim')
            ds = float(raw_op.get('deltaStartSec') or 0.0)
            de = float(raw_op.get('deltaEndSec') or 0.0)
            old_st = float(c.get('startSec') or 0.0)
            old_en = float(c.get('endSec') or 0.0)
            new_st = max(0.0, round(old_st + ds, 2))
            new_en = round(old_en + de, 2)
            if new_en < new_st + 0.2:
                raise TimelineTxError(
                    f"Trim on {tr}/{c['id']} would result in invalid duration ({new_st}s..{new_en}s, min 0.2s)",
                    code='INVALID_TRIM_BOUNDS',
                    details={'clipId': c['id'], 'track': tr, 'startSec': new_st, 'endSec': new_en},
                )
            new_src_in = max(0.0, round(float(c.get('sourceIn') or 0.0) + ds, 2))
            c['startSec'] = new_st
            c['endSec'] = new_en
            c['sourceIn'] = new_src_in

            linked_id = c.get('linkedAudioId') or c.get('linkId')
            if linked_id:
                l_hit = _find_clip_anywhere(tl, str(linked_id))
                if l_hit is not None:
                    l_hit[2]['startSec'] = new_st
                    l_hit[2]['endSec'] = new_en
                    l_hit[2]['sourceIn'] = new_src_in
                    affected_ids.add(str(linked_id))

            affected_ids.add(str(c['id']))
            if new_st != round(old_st, 2) or new_en != round(old_en, 2):
                changed = True

        elif kind == 'replace':
            tr, _, c, _ = _resolve_strict_target(tl, raw_op, 'replace')
            if raw_op.get('file'):
                c['file'] = str(raw_op['file'])
                if job_id:
                    c['mediaUrl'] = f"/media/{job_id}/{c['file']}"
            if raw_op.get('title'):
                c['title'] = str(raw_op['title'])
            if 'motionId' in raw_op:
                c['motionId'] = raw_op['motionId']
            if raw_op.get('durationSec') is not None:
                dur = max(0.2, round(float(raw_op['durationSec']), 2))
                c['endSec'] = round(float(c.get('startSec') or 0.0) + dur, 2)
                c['sourceOut'] = dur
                c['maxDur'] = dur
            affected_ids.add(str(c['id']))
            changed = True

        elif kind == 'close_gap':
            v1 = sorted(tl['tracks'].get('V1') or [], key=lambda x: float(x.get('startSec') or 0))
            i1 = int(raw_op.get('fromIndex', 0))
            i2 = int(raw_op.get('toIndex', i1 + 1))
            if not (0 <= i1 < i2 < len(v1)):
                raise TimelineTxError('Invalid close_gap indices', code='INVALID_OP_ARGS')
            gap = round(float(v1[i2]['startSec']) - float(v1[i1]['endSec']), 2)
            if gap > 0.01:
                allow_global_shift = True
                for k in range(i2, len(v1)):
                    vc = v1[k]
                    vc['startSec'] = max(0.0, round(float(vc['startSec']) - gap, 2))
                    vc['endSec'] = max(vc['startSec'] + 0.1, round(float(vc['endSec']) - gap, 2))
                    affected_ids.add(str(vc['id']))
                    if vc.get('linkedAudioId'):
                        l_hit = _find_clip_anywhere(tl, str(vc['linkedAudioId']))
                        if l_hit is not None:
                            l_hit[2]['startSec'] = vc['startSec']
                            l_hit[2]['endSec'] = vc['endSec']
                            affected_ids.add(str(vc['linkedAudioId']))
                changed = True

        elif kind == 'place_imported_media':
            media_list = imported_media or []
            target_file = raw_op.get('file')
            im = next((m for m in media_list if m.get('file') == target_file or m.get('title') == target_file), None)
            if im is None:
                raise TimelineTxError(f'Imported media {target_file!r} not found', code='MEDIA_NOT_FOUND')
            tr = raw_op.get('track') if raw_op.get('track') in ALL_TRACKS else ('A2' if im.get('kind') == 'audio' else 'V2')
            st = max(0.0, round(float(raw_op.get('startSec') or 0.0), 2))
            dur = max(0.5, round(float(im.get('durationSec') or 4.0), 2))
            cid = f"clip-{tr.lower()}-{len(tl['tracks'][tr]) + 1}-{abs(hash((im.get('file'), st))) % 100000:05d}"
            tl['tracks'][tr].append({
                'id': cid,
                'kind': im.get('kind'),
                'title': im.get('title'),
                'file': im.get('file'),
                'mediaUrl': im.get('mediaUrl'),
                'thumbUrl': im.get('thumbUrl') or '',
                'startSec': st,
                'endSec': round(st + dur, 2),
                'sourceIn': 0,
                'sourceOut': dur,
                'maxDur': 60 if im.get('kind') == 'image' else dur,
                'volume': max(0.0, min(2.0, float(raw_op.get('volume') if raw_op.get('volume') is not None else 1.0))),
                'muted': False,
                'enabled': True,
            })
            affected_ids.add(cid)
            changed = True

        elif kind == 'place_rendered_motion' and isinstance(raw_op.get('motion'), dict):
            rec = raw_op['motion']
            tr = raw_op.get('track') if raw_op.get('track') in VIDEO_TRACKS else ('V1' if rec.get('mode') == 'full_scene' else 'V2')
            dur = max(0.5, round(float(rec.get('durationSec') or 5.0), 2))
            insert_start = tr == 'V1' and bool(raw_op.get('insertAtStart'))
            if insert_start:
                allow_global_shift = True
                for t_name in ALL_TRACKS:
                    for c in tl['tracks'][t_name]:
                        c['startSec'] = round(float(c.get('startSec') or 0.0) + dur, 2)
                        c['endSec'] = round(float(c.get('endSec') or dur) + dur, 2)
                        affected_ids.add(str(c['id']))
            st = 0.0 if insert_start else max(0.0, round(float(raw_op.get('startSec') or 0.0), 2))
            cid = f"clip-mot-{rec.get('motionId') or len(tl['tracks'][tr]) + 1}"
            tl['tracks'][tr].append({
                'id': cid,
                'kind': 'video',
                'title': f"{rec.get('preset', 'motion')}: {rec.get('title', '')}".strip(': '),
                'file': rec.get('file'),
                'mediaUrl': rec.get('mediaUrl'),
                'thumbUrl': rec.get('thumbUrl') or '',
                'motionId': rec.get('motionId'),
                'motionMode': rec.get('mode'),
                'preset': rec.get('preset'),
                'startSec': st,
                'endSec': round(st + dur, 2),
                'sourceIn': 0,
                'sourceOut': dur,
                'maxDur': dur,
                'volume': 1.0,
                'muted': False,
                'enabled': True,
            })
            affected_ids.add(cid)
            changed = True

        elif kind in ('set_volume', 'set_speed', 'set_transform', 'add_clip_fade'):
            if raw_op.get('clipId'):
                tr, _, c, _ = _resolve_strict_target(tl, raw_op, kind)
            else:
                tr = raw_op.get('track') or 'V1'
                if tr != 'V1':
                    raise TimelineTxError(f"Operation '{kind}' without clipId is only allowed on V1", code='MISSING_CLIP_ID')
                v1 = sorted(tl['tracks'].get('V1') or [], key=lambda x: float(x.get('startSec') or 0))
                idx = int(raw_op.get('clipIndex', 0))
                if not (0 <= idx < len(v1)):
                    raise TimelineTxError(f"Invalid clipIndex {idx} on V1", code='CLIP_NOT_FOUND')
                c = v1[idx]
            if kind == 'set_volume':
                vol = max(0.0, min(2.0, float(raw_op.get('volume') if raw_op.get('volume') is not None else 1.0)))
                c['volume'] = vol
                if c.get('linkedAudioId'):
                    l_hit = _find_clip_anywhere(tl, str(c['linkedAudioId']))
                    if l_hit is not None:
                        l_hit[2]['volume'] = vol
                        affected_ids.add(str(c['linkedAudioId']))
            elif kind == 'set_speed':
                spd = max(0.25, min(4.0, float(raw_op.get('speed') or 1.0)))
                src_span = max(0.25, (float(c['endSec']) - float(c['startSec'])) * float(c.get('speed') or 1.0))
                c['speed'] = round(spd, 2)
                c['endSec'] = round(float(c['startSec']) + src_span / spd, 2)
                if c.get('linkedAudioId'):
                    l_hit = _find_clip_anywhere(tl, str(c['linkedAudioId']))
                    if l_hit is not None:
                        l_hit[2]['speed'] = c['speed']
                        l_hit[2]['endSec'] = c['endSec']
                        affected_ids.add(str(c['linkedAudioId']))
            elif kind == 'set_transform':
                tr_obj = c.get('transform') or {}
                c['transform'] = {
                    'x': float(raw_op.get('x', tr_obj.get('x', 0))),
                    'y': float(raw_op.get('y', tr_obj.get('y', 0))),
                    'scaleX': max(0.15, min(3.5, float(raw_op.get('scaleX', tr_obj.get('scaleX', 1))))),
                    'scaleY': max(0.15, min(3.5, float(raw_op.get('scaleY', tr_obj.get('scaleY', 1))))),
                }
                if isinstance(raw_op.get('crop'), dict):
                    cr = raw_op['crop']
                    c['crop'] = {
                        'top': float(cr.get('top', 0)),
                        'right': float(cr.get('right', 0)),
                        'bottom': float(cr.get('bottom', 0)),
                        'left': float(cr.get('left', 0)),
                    }
            elif kind == 'add_clip_fade':
                side = 'out' if raw_op.get('side') == 'out' else 'in'
                d = max(0.1, min(3.0, float(raw_op.get('duration') or 0.5)))
                f_type = raw_op.get('type') or ('fade_in' if side == 'in' else 'fade_out')
                c['inTransition' if side == 'in' else 'outTransition'] = {'type': f_type, 'duration': d}
            affected_ids.add(str(c['id']))
            changed = True

        else:
            raise TimelineTxError(f"Unsupported or invalid server timeline op: {kind!r}", code='UNSUPPORTED_OP')

    return {
        'timeline': tl,
        'changed': changed,
        'affectedClipIds': sorted(affected_ids),
        'allowGlobalShift': allow_global_shift,
    }


def verify_timeline_transaction(
    before_tl: dict[str, Any],
    after_tl: dict[str, Any] | None,
    ops: list[dict[str, Any]],
    predicates: list[dict[str, Any]],
    *,
    affected_clip_ids: list[str] | set[str],
    allow_global_shift: bool = False,
    expected_revision: int | None = None,
    actual_revision: int | None = None,
) -> dict[str, Any]:
    """Verify post-edit timeline state against bounds, preservation, revision, and goal predicates."""
    errors: list[str] = []
    checks: list[str] = []

    if not isinstance(after_tl, dict) or not isinstance(after_tl.get('tracks'), dict):
        return {
            'verified': False,
            'checks': checks,
            'errors': ['Persisted timeline is missing or invalid'],
        }

    if expected_revision is not None and actual_revision != expected_revision:
        errors.append(f'Revision mismatch after save: expected {expected_revision}, got {actual_revision}')
    else:
        checks.append(f'revision={actual_revision}')

    bound_errs = _validate_timeline_bounds(after_tl)
    if bound_errs:
        errors.extend(bound_errs)
    else:
        checks.append('bounds_valid')

    # Unrelated clip preservation check
    before_snap = _snapshot_clips(before_tl)
    after_snap = _snapshot_clips(after_tl)
    affected_set = set(affected_clip_ids)
    if not allow_global_shift:
        untouched_errors = []
        for cid, b_info in before_snap.items():
            if cid in affected_set:
                continue
            a_info = after_snap.get(cid)
            if a_info is None:
                untouched_errors.append(f'Unrelated clip {cid} was unexpectedly removed')
            elif a_info != b_info:
                untouched_errors.append(f'Unrelated clip {cid} was unexpectedly modified ({b_info} -> {a_info})')
        if untouched_errors:
            errors.extend(untouched_errors)
        else:
            checks.append('unrelated_clips_preserved')

    # Goal predicates check
    noop = False
    for pred in predicates:
        ptype = pred.get('type')
        if ptype == 'no_matching_targets':
            ws = float(pred['windowStartSec'])
            we = float(pred['windowEndSec'])
            if ops:
                errors.append(
                    f"Scope violation: no matching targets in [{ws}, {we}) for scope={pred.get('mediaScope')}, "
                    f"but operations affected {sorted(affected_set)}"
                )
            else:
                noop = True
                checks.append(f'verified_noop:no_matching_targets[{ws},{we})')
        elif ptype == 'no_targeted_intersection':
            ws = float(pred['windowStartSec'])
            we = float(pred['windowEndSec'])
            target_ids = [str(x) for x in (pred.get('targetClipIds') or [])]
            target_set = set(target_ids)
            if pred.get('mediaScope') == 'motion' and not allow_global_shift:
                extra_affected = sorted(affected_set - target_set)
                if extra_affected:
                    errors.append(
                        f'Scope violation: Motion edit affected non-Motion/non-target clips {extra_affected}'
                    )
            for tcid in target_ids:
                hit = _find_clip_anywhere(after_tl, tcid)
                if hit is not None and _clips_intersect(hit[2], ws, we):
                    errors.append(
                        f"Goal predicate failed: targeted clip '{tcid}' on {hit[0]} still intersects [{ws}, {we}) "
                        f"({hit[2].get('startSec')}s..{hit[2].get('endSec')}s)"
                    )
            if not any('Goal predicate failed' in e or 'Scope violation' in e for e in errors):
                checks.append(f'no_targeted_intersection[{ws},{we})')

    if ops and not changed_any(before_snap, after_snap):
        errors.append('Timeline operations produced no effective state change')

    return {
        'verified': len(errors) == 0,
        'noop': noop,
        'checks': checks,
        'errors': errors,
    }


def changed_any(before_snap: dict[str, dict[str, Any]], after_snap: dict[str, dict[str, Any]]) -> bool:
    return before_snap != after_snap
