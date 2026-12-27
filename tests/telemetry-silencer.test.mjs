import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTelemetryUrl } from '../src/core/telemetry-silencer.js';

test('classifyTelemetryUrl silences telemetry while preserving watchtime, att, and googlevideo', () => {
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/log_event?alt=json'), 'json200');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/qoe?event=streamingstats'), 'empty204');
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/ptracking?ei=123'), 'empty204');

  // Must NEVER be silenced
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/watchtime?docid=abc'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/playback?docid=abc'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/api/stats/atr?docid=abc'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/att/get'), null);
  assert.equal(classifyTelemetryUrl('https://www.youtube.com/youtubei/v1/player'), null);
  assert.equal(classifyTelemetryUrl('https://rr3---sn-4g5e6nsz.googlevideo.com/videoplayback'), null);
  assert.equal(
    classifyTelemetryUrl('https://www.youtube.com/api/timedtext?v=abc204&lang=ru&tlang=en&exp=xpo,xpe&potc=1&pot=xyz'),
    null
  );
  assert.equal(classifyTelemetryUrl('https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create'), null);
});
