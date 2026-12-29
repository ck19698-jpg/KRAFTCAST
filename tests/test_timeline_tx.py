"""Isolated Timeline Fixture tests for KRAFTCAST Issue #1 (P0 State Guard & Verification).

Tests run against an in-memory / tempdir fixture only — never touching real job
`fec15a1bcec9437a`, never generating media assets, and never touching production.
"""

from __future__ import annotations

import copy
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server as kraft_server
from timeline_tx import (
    StaleRevisionError,
    TimelineTxError,
    apply_timeline_ops_server,
    derive_goal_predicates,
    verify_timeline_transaction,
)


def make_fixture_timeline(revision: int = 3) -> dict:
    return {
        'revision': revision,
        'tracks': {
            'V1': [
                {
                    'id': 'clip-v1-shot01',
                    'kind': 'video',
                    'title': 'Shot 01 Opening',
                    'file': 'shot-1.mp4',
                    'startSec': 0.0,
                    'endSec': 6.0,
                    'sourceIn': 0.0,
                    'sourceOut': 6.0,
                    'linkedAudioId': 'clip-a1-shot01',
                },
                {
                    'id': 'clip-v1-shot02',
                    'kind': 'video',
                    'title': 'Shot 02 Studio',
                    'file': 'shot-2.mp4',
                    'startSec': 6.0,
                    'endSec': 12.0,
                    'sourceIn': 0.0,
                    'sourceOut': 6.0,
                    'linkedAudioId': 'clip-a1-shot02',
                },
            ],
            'V2': [
                {
                    'id': 'clip-v2-mot01',
                    'kind': 'motion',
                    'title': 'Motion HUD Overlay',
                    'file': 'mot-01.webm',
                    'motionId': 'mot-01',
                    'motionMode': 'overlay',
                    'startSec': 0.5,
                    'endSec': 4.5,
                    'sourceIn': 0.0,
                    'sourceOut': 4.0,
                },
                {
                    'id': 'clip-v2-mot-late',
                    'kind': 'motion',
                    'title': 'Motion Outro Callout',
                    'file': 'mot-late.webm',
                    'motionId': 'mot-late',
                    'motionMode': 'overlay',
                    'startSec': 8.0,
                    'endSec': 11.0,
                    'sourceIn': 0.0,
                    'sourceOut': 3.0,
                },
            ],
            'V3': [
                {
                    'id': 'clip-v3-mot02',
                    'kind': 'motion',
                    'title': 'Motion Lower Third',
                    'file': 'mot-02.webm',
                    'motionId': 'mot-02',
                    'motionMode': 'overlay',
                    'startSec': 1.0,
                    'endSec': 4.0,
                    'sourceIn': 0.0,
                    'sourceOut': 3.0,
                }
            ],
            'V4': [],
            'A1': [
                {
                    'id': 'clip-a1-shot01',
                    'kind': 'audio',
                    'title': 'VO Shot 01',
                    'file': 'vo-1.wav',
                    'linkId': 'clip-v1-shot01',
                    'startSec': 0.0,
                    'endSec': 6.0,
                },
                {
                    'id': 'clip-a1-shot02',
                    'kind': 'audio',
                    'title': 'VO Shot 02',
                    'file': 'vo-2.wav',
                    'linkId': 'clip-v1-shot02',
                    'startSec': 6.0,
                    'endSec': 12.0,
                },
            ],
            'A2': [
                {
                    'id': 'clip-a2-bgm',
                    'kind': 'audio',
                    'title': 'BGM Bed',
                    'file': 'bgm.wav',
                    'startSec': 0.0,
                    'endSec': 12.0,
                },
                {
                    'id': 'clip-a2-motion-whoosh',
                    'kind': 'audio',
                    'title': 'a crisp whoosh for a motion transition',
                    'file': 'sfx-motion-whoosh.wav',
                    'startSec': 0.0,
                    'endSec': 2.0,
                },
            ],
            'A3': [],
            'A4': [],
        },
    }


class TimelineTxUnitTests(unittest.TestCase):
    def test_strict_track_and_clip_id_rejects_v1_fallback(self):
        tl = make_fixture_timeline()
        with self.assertRaises(TimelineTxError) as ctx1:
            apply_timeline_ops_server(tl, [{'op': 'delete', 'clipIndex': 0}])
        self.assertEqual(ctx1.exception.code, 'INVALID_TRACK')

        with self.assertRaises(TimelineTxError) as ctx2:
            apply_timeline_ops_server(tl, [{'op': 'move', 'track': 'V2', 'clipIndex': 0, 'startSec': 5.5}])
        self.assertEqual(ctx2.exception.code, 'MISSING_CLIP_ID')

        with self.assertRaises(TimelineTxError) as ctx3:
            apply_timeline_ops_server(tl, [{'op': 'delete', 'track': 'V1', 'clipId': 'clip-v2-mot01'}])
        self.assertEqual(ctx3.exception.code, 'CLIP_TRACK_MISMATCH')

    def test_incident_move_to_v4_still_overlapping_0_5_is_rejected(self):
        tl = make_fixture_timeline()
        msg = 'ลบ Motion ที่ซ้อนทับช่วง 0–5 วินาที ออกทั้งหมด'
        predicates = derive_goal_predicates(msg, tl)
        self.assertTrue(predicates)
        self.assertEqual(set(predicates[0]['targetClipIds']), {'clip-v2-mot01', 'clip-v3-mot02'})

        # Simulate buggy LLM move to V4 without moving out of [0, 5)
        bad_ops = [
            {'op': 'move', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'targetTrack': 'V4'},
            {'op': 'move', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'targetTrack': 'V4'},
        ]
        res = apply_timeline_ops_server(tl, bad_ops)
        ver = verify_timeline_transaction(
            tl,
            res['timeline'],
            bad_ops,
            predicates,
            affected_clip_ids=res['affectedClipIds'],
        )
        self.assertFalse(ver['verified'])
        self.assertTrue(any('Goal predicate failed' in e for e in ver['errors']))

    def test_delete_0_5_motion_preserves_unrelated_clips(self):
        tl = make_fixture_timeline()
        msg = 'remove overlapping Motion at 0-5s'
        predicates = derive_goal_predicates(msg, tl)
        ops = [
            {'op': 'delete', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'ripple': False},
            {'op': 'delete', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'ripple': False},
        ]
        res = apply_timeline_ops_server(tl, ops)
        ver = verify_timeline_transaction(
            tl,
            res['timeline'],
            ops,
            predicates,
            affected_clip_ids=res['affectedClipIds'],
        )
        self.assertTrue(ver['verified'], ver['errors'])
        # Unrelated Motion at 8..11s and V1/A1/A2 clips remain untouched
        v2_ids = [c['id'] for c in res['timeline']['tracks']['V2']]
        self.assertEqual(v2_ids, ['clip-v2-mot-late'])
        self.assertEqual(res['timeline']['tracks']['V1'], tl['tracks']['V1'])
        self.assertEqual(res['timeline']['tracks']['A2'], tl['tracks']['A2'])

    def test_move_out_of_0_5_passes_predicate_and_preserves_unrelated(self):
        tl = make_fixture_timeline()
        msg = 'เอา Motion ช่วง 0-5 วินาที ออก'
        predicates = derive_goal_predicates(msg, tl)
        ops = [
            {'op': 'move', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'startSec': 5.0},
            {'op': 'move', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'startSec': 5.5},
        ]
        res = apply_timeline_ops_server(tl, ops)
        ver = verify_timeline_transaction(
            tl,
            res['timeline'],
            ops,
            predicates,
            affected_clip_ids=res['affectedClipIds'],
        )
        self.assertTrue(ver['verified'], ver['errors'])
        v2_clip = next(c for c in res['timeline']['tracks']['V2'] if c['id'] == 'clip-v2-mot01')
        self.assertEqual(v2_clip['startSec'], 5.0)
        self.assertEqual(v2_clip['endSec'], 9.0)

    def test_trim_and_replace_operations(self):
        tl = make_fixture_timeline()
        # Trim V2 clip start forward by +4.5s (0.5 -> 5.0) and V3 clip start forward by +4.0s?
        # Wait: V3 clip is 1.0..4.0, trimming +4.0 would invert, so let's trim V2 clip (0.5..4.5 -> 2.0..4.5)
        ops = [
            {'op': 'trim', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'deltaStartSec': 1.5, 'deltaEndSec': 0.0},
            {
                'op': 'replace',
                'track': 'V3',
                'clipId': 'clip-v3-mot02',
                'file': 'mot-02-clean.webm',
                'title': 'Motion Lower Third Clean',
                'motionId': 'mot-02-clean',
                'durationSec': 2.5,
            },
        ]
        res = apply_timeline_ops_server(tl, ops, job_id='0123456789abcdef')
        ver = verify_timeline_transaction(
            tl,
            res['timeline'],
            ops,
            [],
            affected_clip_ids=res['affectedClipIds'],
        )
        self.assertTrue(ver['verified'], ver['errors'])
        v2_c = next(c for c in res['timeline']['tracks']['V2'] if c['id'] == 'clip-v2-mot01')
        self.assertEqual((v2_c['startSec'], v2_c['endSec'], v2_c['sourceIn']), (2.0, 4.5, 1.5))
        v3_c = res['timeline']['tracks']['V3'][0]
        self.assertEqual(v3_c['file'], 'mot-02-clean.webm')
        self.assertEqual(v3_c['mediaUrl'], '/media/0123456789abcdef/mot-02-clean.webm')
        self.assertEqual(v3_c['endSec'], 3.5)

    def test_motion_predicate_excludes_a2_audio_with_motion_in_title(self):
        tl = make_fixture_timeline()
        msg = 'ลบ Motion ที่ซ้อนทับช่วง 0–5 วินาที'
        preds = derive_goal_predicates(msg, tl)
        self.assertEqual(len(preds), 1)
        self.assertEqual(preds[0]['type'], 'no_targeted_intersection')
        self.assertEqual(preds[0]['mediaScope'], 'motion')
        # Must include only V2/V3 Motion clips, NEVER A2 audio clip-a2-motion-whoosh
        self.assertEqual(set(preds[0]['targetClipIds']), {'clip-v2-mot01', 'clip-v3-mot02'})
        self.assertNotIn('clip-a2-motion-whoosh', preds[0]['targetClipIds'])

        # If ops mistakenly delete A2 audio clip, scope guard must reject
        bad_ops = [
            {'op': 'delete', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'ripple': False},
            {'op': 'delete', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'ripple': False},
            {'op': 'delete', 'track': 'A2', 'clipId': 'clip-a2-motion-whoosh', 'ripple': False},
        ]
        res = apply_timeline_ops_server(tl, bad_ops)
        ver = verify_timeline_transaction(
            tl,
            res['timeline'],
            bad_ops,
            preds,
            affected_clip_ids=res['affectedClipIds'],
        )
        self.assertFalse(ver['verified'])
        self.assertTrue(any('Scope violation' in e for e in ver['errors']))


class ServerHttpIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_jobs = kraft_server.JOBS
        self.orig_call_text = kraft_server.call_text_engine
        kraft_server.JOBS = Path(self.tmp.name)

        self.job_id = 'deadbeefcafebabe'
        job_dir = kraft_server.JOBS / self.job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        self.fixture_tl = make_fixture_timeline(revision=3)
        job_data = {
            'id': self.job_id,
            'title': 'Isolated Timeline Fixture',
            'brief': 'Fixture test only',
            'portrait': False,
            'created': 1700000000.0,
            'stage': 'POST_PRODUCTION',
            'state': 'VERIFIED',
            'scenes': ['Shot 01', 'Shot 02'],
            'ai_storyboard': {'shots': [], 'characters': []},
            'timeline': copy.deepcopy(self.fixture_tl),
            'timeline_revision': 3,
            'chat': [],
            'imported_media': [],
        }
        (job_dir / 'job.json').write_text(json.dumps(job_data, indent=2))

        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), kraft_server.H)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        kraft_server.JOBS = self.orig_jobs
        kraft_server.call_text_engine = self.orig_call_text
        self.tmp.cleanup()

    def _post(self, path: str, payload: dict) -> tuple[int, dict]:
        req = Request(
            f'http://127.0.0.1:{self.port}{path}',
            data=json.dumps(payload).encode(),
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        try:
            with urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode())
        except HTTPError as err:
            return err.code, json.loads(err.read().decode())

    def test_stale_revision_rejected_409_without_mutation(self):
        called = {'llm': 0}

        def fake_llm(*args, **kwargs):
            called['llm'] += 1
            return json.dumps({'reply': 'ok', 'ops': []}), 'mock-llm'

        kraft_server.call_text_engine = fake_llm
        status, data = self._post(
            f'/api/jobs/{self.job_id}/chat',
            {
                'message': 'ลบ Motion ที่ซ้อนทับช่วง 0-5 วินาที',
                'timeline': make_fixture_timeline(revision=2),
                'expectedRevision': 2,
                'activeView': 'POST_PRODUCTION',
            },
        )
        self.assertEqual(status, 409)
        self.assertEqual(data.get('code'), 'STALE_REVISION')
        self.assertEqual(called['llm'], 0)

        saved = json.loads((kraft_server.JOBS / self.job_id / 'job.json').read_text())
        self.assertEqual(saved['timeline_revision'], 3)
        self.assertEqual(len(saved['timeline']['tracks']['V2']), 2)

    def test_buggy_move_to_v4_rejected_and_ai_does_not_claim_success(self):
        def fake_llm(*args, **kwargs):
            return json.dumps({
                'reply': 'ย้าย Motion ไป V4 เรียบร้อยแล้วครับ',
                'ops': [
                    {'op': 'move', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'targetTrack': 'V4'},
                    {'op': 'move', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'targetTrack': 'V4'},
                ],
            }), 'mock-llm'

        kraft_server.call_text_engine = fake_llm
        status, data = self._post(
            f'/api/jobs/{self.job_id}/chat',
            {
                'message': 'ลบ Motion ที่ซ้อนทับช่วง 0-5 วินาที',
                'expectedRevision': 3,
                'activeView': 'POST_PRODUCTION',
            },
        )
        self.assertEqual(status, 200)
        self.assertFalse(data.get('timeline_applied'))
        self.assertEqual(data.get('timeline_ops'), [])
        self.assertFalse(data.get('timeline_verification', {}).get('verified'))
        last_msg = data['chat'][-1]['text']
        self.assertIn('ปฏิเสธการแก้ไข Timeline', last_msg)
        self.assertNotIn('เรียบร้อยแล้วครับ', last_msg)

        saved = json.loads((kraft_server.JOBS / self.job_id / 'job.json').read_text())
        self.assertEqual(saved['timeline_revision'], 3)
        self.assertEqual(len(saved['timeline']['tracks']['V4']), 0)

    def test_valid_delete_commits_atomically_and_verifies_on_reread(self):
        def fake_llm(*args, **kwargs):
            return json.dumps({
                'reply': 'ลบ Motion ที่ซ้อนทับช่วง 0-5 วินาทีเรียบร้อยแล้วครับ',
                'ops': [
                    {'op': 'delete', 'track': 'V2', 'clipId': 'clip-v2-mot01', 'ripple': False},
                    {'op': 'delete', 'track': 'V3', 'clipId': 'clip-v3-mot02', 'ripple': False},
                ],
            }), 'mock-llm'

        kraft_server.call_text_engine = fake_llm
        status, data = self._post(
            f'/api/jobs/{self.job_id}/chat',
            {
                'message': 'ลบ Motion ที่ซ้อนทับช่วง 0-5 วินาที',
                'expectedRevision': 3,
                'activeView': 'POST_PRODUCTION',
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(data.get('timeline_applied'))
        self.assertTrue(data.get('timeline_verification', {}).get('verified'))
        self.assertEqual(data.get('timeline_revision'), 4)
        self.assertEqual(data['timeline']['revision'], 4)
        self.assertEqual([c['id'] for c in data['timeline']['tracks']['V2']], ['clip-v2-mot-late'])
        self.assertEqual(data['timeline']['tracks']['V3'], [])
        self.assertEqual(data['timeline']['tracks']['V1'], self.fixture_tl['tracks']['V1'])
        self.assertEqual(data['timeline']['tracks']['A2'], self.fixture_tl['tracks']['A2'])

    def test_verified_noop_when_no_motion_in_window_and_a2_audio_untouched(self):
        # Remove V2/V3 0-5s Motion clips from fixture so only A2 motion-whoosh audio & V1 footage remain in 0-5s
        job_path = kraft_server.JOBS / self.job_id / 'job.json'
        jdata = json.loads(job_path.read_text())
        jdata['timeline']['tracks']['V2'] = [
            c for c in jdata['timeline']['tracks']['V2'] if c['id'] != 'clip-v2-mot01'
        ]
        jdata['timeline']['tracks']['V3'] = []
        job_path.write_text(json.dumps(jdata, indent=2))

        def fake_llm(*args, **kwargs):
            return json.dumps({
                'reply': 'ลบเรียบร้อยแล้วครับ',
                'ops': [],
            }), 'mock-llm'

        kraft_server.call_text_engine = fake_llm
        status, data = self._post(
            f'/api/jobs/{self.job_id}/chat',
            {
                'message': 'ลบ Motion ที่ซ้อนทับช่วง 0–5 วินาที',
                'expectedRevision': 3,
                'activeView': 'POST_PRODUCTION',
            },
        )
        self.assertEqual(status, 200)
        self.assertFalse(data.get('timeline_applied'))
        ver = data.get('timeline_verification') or {}
        self.assertTrue(ver.get('verified'))
        self.assertTrue(ver.get('noop'))
        self.assertEqual(data.get('timeline_revision'), 3)
        self.assertIn('ไม่มีรายการที่ต้องดำเนินการ', data['chat'][-1]['text'])
        self.assertEqual(len(data['timeline']['tracks']['A2']), 2)


if __name__ == '__main__':
    unittest.main()
