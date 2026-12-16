import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Clap2EncoderClient, decodeClap2Audio, decodeClap2Text } from '../src/music/clap2-encoder-client.js';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
const unit = (i: number) => Array.from({ length: 640 }, (_, j) => j === i ? 1 : 0);
const audio = () => ({ generation: CLAP2_GENERATION, identity_l2: unit(0),
  audio_l2: [unit(1), unit(0), unit(0), unit(0), unit(2)],
  start_frame: [0, 150, 450, 750, 900], end_frame: [100, 250, 550, 850, 1000],
  audio_raw_norm: [1, 2, 3, 4, 5], rms_linear: [.1, .2, .3, .4, .5],
  source_frames: 1000, sample_rate_hz: 10, source_channels: 2 });
test('audio decode preserves all windows, rejects wrong summary, dimensions and frame policy', () => {
  const a = audio(); const result = decodeClap2Audio(a, 'track');
  assert.ok(result); assert.equal(result.temporal.windows[4].vector[2], 1);
  assert.equal(result.temporal.windows[3].rawNorm, 4);
  assert.equal(result.temporal.id, 'track');
  assert.equal(decodeClap2Audio({ ...a, identity_l2: unit(1) }, 'track'), null);
  assert.equal(decodeClap2Audio({ ...a, source_frames: 1001 }, 'track'), null);
  assert.equal(decodeClap2Audio({ ...a, generation: 'legacy' }, 'track'), null);
  assert.equal(decodeClap2Audio({ ...a, audio_l2: [unit(1)] }, 'track'), null);
});
test('text requires matching generation, unit norms, count and positive raw norms', () => {
  const text = { generation: CLAP2_GENERATION, text_l2: [unit(0)], text_raw_norm: [2] };
  assert.equal(decodeClap2Text(text, 1)?.[0].rawNorm, 2);
  assert.equal(decodeClap2Text(text, 2), null);
  assert.equal(decodeClap2Text({ ...text, text_l2: [Array(640).fill(0)] }, 1), null);
  assert.equal(decodeClap2Text({ ...text, text_raw_norm: [0] }, 1), null);
});
// Actual child process, synthetic model output, no Python/model/native SQLite.
function client(mode = 'good', idleMs = 10000) {
  const fixture = `const gen=${JSON.stringify(CLAP2_GENERATION)};
const mode=${JSON.stringify(mode)};
const send=r=>process.stdout.write(JSON.stringify(r)+'\\n');
const vector=Array.from({length:640},(_,i)=>i===0?1:0);
if(mode==='cold-stall')setInterval(()=>{},1000);else {
send({ready:true,generation:mode==='bad-ready'?'legacy':gen,dimension:640,model_loaded:false});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);
 if(mode==='stall')return;
 if(mode==='huge'){process.stdout.write('x'.repeat(9*1024*1024));return;}
 if(mode==='exit'){process.exit(1);}
 if(q.op==='clap2.audio'){send({id:q.id,ok:true,...${JSON.stringify(audio())}});return;}
 send({id:mode==='wrong-id'?'wrong':q.id,ok:true,generation:gen,text_l2:q.texts.map(()=>vector),text_raw_norm:q.texts.map(()=>mode==='invalid-vector'?0:1)});
});}`;
  return new Clap2EncoderClient({ executable: process.execPath, args: ['-e', fixture], env: {}, idleMs });
}
test('real process handles repeated text and audio requests without reloading transport', async () => {
  const c = client();
  try {
    const first = await c.text(['warm'], 2000);
    assert.ok(first.ok); assert.equal(first.value[0].vector.values[0], 1);
    const second = await c.text(['dark', 'bright'], 2000);
    assert.ok(second.ok); assert.equal(second.value.length, 2);
    const a = await c.audio('track', { path: '/fake/complete', expectedBytes: 1, complete: true }, 2000);
    assert.ok(a.ok); assert.equal(a.value.temporal.windows.length, 5);
  } finally { c.close(); }
  assert.deepEqual(await c.text(['warm'], 2000), { ok: false, reason: 'closed' });
});
test('busy, caller cancellation and absolute cold deadline are explicit', async () => {
  const c = client('stall'); const abort = new AbortController();
  try {
    const pending = c.text(['warm'], 2000, abort.signal);
    assert.deepEqual(await c.text(['other'], 2000), { ok: false, reason: 'busy' });
    abort.abort(); assert.deepEqual(await pending, { ok: false, reason: 'aborted' });
  } finally { c.close(); }
  const cold = client('cold-stall');
  try { assert.deepEqual(await cold.text(['warm'], 100), { ok: false, reason: 'deadline' }); }
  finally { cold.close(); }
});
test('wrong handshake, wrong correlation, oversized reply, malformed vector and exit fail closed', async () => {
  for (const mode of ['bad-ready', 'wrong-id', 'huge', 'invalid-vector', 'exit']) {
    const c = client(mode);
    try { assert.deepEqual(await c.text(['warm'], 2000), { ok: false, reason: mode === 'exit' ? 'worker-unavailable' : 'protocol' }); }
    finally { c.close(); }
  }
});
test('idle unloading permits fresh process on later request; pre-aborted call does not launch', async () => {
  const c = client('good', 25);
  try {
    assert.deepEqual(await c.text(['x'], 2000, AbortSignal.abort()), { ok: false, reason: 'aborted' });
    assert.ok((await c.text(['a'], 2000)).ok);
    await sleep(200);
    assert.ok((await c.text(['b'], 2000)).ok);
  } finally { c.close(); }
});
