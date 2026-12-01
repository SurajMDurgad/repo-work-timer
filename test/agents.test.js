const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { consume, newState, LogReader, historicalIntervals, AgentScanner, parseAntigravitySummaries } = require('../src/agents');
const stamp = ms => new Date(ms).toISOString();
const codex = (ms, type) => ({ timestamp: stamp(ms), type: 'event_msg', payload: { type } });
function encodeVarint(n) {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}
const pbVarint = (field, value) => Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
const pbBytes = (field, buf) => {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
};
function agySummaryProto(entries) {
  return Buffer.concat(entries.map(({ id, status, workspaces }) => {
    const inner = Buffer.concat([
      ...(status !== undefined ? [pbVarint(5, status)] : []),
      ...workspaces.map(ws => pbBytes(9, pbBytes(1, pathToFileURL(ws).href)))
    ]);
    return pbBytes(1, Buffer.concat([pbBytes(1, id), pbBytes(2, inner)]));
  }));
}
function writeAgyTranscript(home, id, rows) {
  const dir = path.join(home, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  return file;
}
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-agents-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const homes = { codex: path.join(base, 'codex'), claude: path.join(base, 'claude'), antigravity: path.join(base, 'antigravity') };
  fs.mkdirSync(path.join(homes.codex, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(homes.claude, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(homes.antigravity, 'brain'), { recursive: true });
  const repo = { id: 'example', root: path.join(base, 'project'), name: 'Example' };
  return { base, homes, repo };
}
test('Codex interruption and Claude tool loop boundaries', () => {
  const state = newState(), collected = [];
  consume(state, 'Codex', codex(1000, 'task_started'), r => collected.push(r));
  consume(state, 'Codex', codex(2000, 'turn_aborted'), r => collected.push(r));
  assert.equal(state.active, false);
  assert.equal(collected[0].end - collected[0].start, 1000);
  const claude = newState();
  consume(claude, 'Claude', { timestamp: stamp(1000), type: 'user', message: { content: 'build' } });
  consume(claude, 'Claude', { timestamp: stamp(2000), type: 'assistant', message: { stop_reason: 'tool_use' } });
  assert.equal(claude.active, true);
  consume(claude, 'Claude', { timestamp: stamp(3000), type: 'assistant', message: { stop_reason: 'end_turn' } });
  assert.equal(claude.active, false);
  consume(claude, 'Claude', { timestamp: stamp(4000), type: 'user', message: { content: [{ type: 'tool_result' }] } });
  assert.equal(claude.active, false);
});
test('an abandoned turn does not span a long gap before the next prompt', () => {
  const state = newState(), intervals = [];
  for (const row of [codex(1000, 'task_started'), codex(2000, 'token_count'), codex(7200000, 'task_started'), codex(7201000, 'task_complete')]) consume(state, 'Codex', row, interval => intervals.push(interval));
  assert.deepEqual(intervals.map(r => [r.start, r.end]), [[1000, 2000], [7200000, 7201000]]);
});
test('incremental reader retains partial JSON and UTF-8 across appends', async t => {
  const { base } = fixture(t), file = path.join(base, 'partial.jsonl');
  const content = Buffer.from(JSON.stringify({ timestamp: stamp(1000), type: 'user', cwd: path.join(base, 'é'), message: { content: 'start' } }) + '\n');
  const split = content.indexOf(Buffer.from('é')) + 1;
  fs.writeFileSync(file, content.subarray(0, split));
  const reader = new LogReader();
  await reader.read(file, split, 'Claude');
  assert.equal(reader.state.active, false);
  fs.appendFileSync(file, content.subarray(split));
  await reader.read(file, content.length, 'Claude');
  assert.equal(reader.state.active, true);
  assert.equal(reader.state.cwd, path.join(base, 'é'));
});
test('history clips month bounds, ignores unrelated repos, and prefers original replay timestamps', async t => {
  const { homes, repo } = fixture(t);
  const meta = { type: 'session_meta', payload: { id: 'original', cwd: repo.root } };
  const rows = [meta, codex(1000, 'task_started'), codex(5000, 'task_complete')];
  fs.writeFileSync(path.join(homes.codex, 'sessions', 'rollout-original.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  fs.writeFileSync(path.join(homes.codex, 'sessions', 'rollout-copy.jsonl'), [meta, codex(10000, 'task_started'), codex(20000, 'task_complete')].map(JSON.stringify).join('\n') + '\n');
  const intervals = await historicalIntervals(repo, homes, 2000, 15000);
  assert.deepEqual(intervals, [{ start: 2000, end: 5000, sources: ['Codex'] }]);
  assert.deepEqual(await historicalIntervals({ ...repo, root: repo.root + '-other' }, homes, 0, 30000), []);
});
test('live scanner requires process presence and rejects stale unfinished turns', async t => {
  const { homes, repo } = fixture(t), now = Date.now();
  const rows = [{ type: 'session_meta', payload: { id: 'live', cwd: repo.root } }, codex(now - 1000, 'task_started')];
  fs.writeFileSync(path.join(homes.codex, 'sessions', 'live.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  const scanner = new AgentScanner();
  assert.deepEqual([...(await scanner.sample([repo], homes, new Set(['Codex']), 60000, now)).get(repo.id)], ['Codex']);
  assert.equal((await scanner.sample([repo], homes, new Set(), 60000, now)).get(repo.id).size, 0);
  assert.equal((await scanner.sample([repo], homes, new Set(['Codex']), 60000, now + 120000)).get(repo.id).size, 0);
});
test('Antigravity turn lifecycle handles tool loops, ask_question pauses, subagents, and cancellations', () => {
  const state = newState(), intervals = [];
  consume(state, 'Antigravity', { created_at: stamp(1000), type: 'USER_INPUT', status: 'DONE', content: 'run tests' }, r => intervals.push(r));
  consume(state, 'Antigravity', { created_at: stamp(2000), type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] }, r => intervals.push(r));
  consume(state, 'Antigravity', { created_at: stamp(3000), type: 'GENERIC', status: 'DONE', content: 'ok' }, r => intervals.push(r));
  assert.equal(state.active, true);
  consume(state, 'Antigravity', { created_at: stamp(4000), type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question' }] }, r => intervals.push(r));
  assert.equal(state.active, false);
  // Waiting hours for the user's answer must not be counted.
  consume(state, 'Antigravity', { created_at: stamp(5000), type: 'GENERIC', status: 'DONE', content: 'asked' }, r => intervals.push(r));
  assert.equal(state.active, false);
  consume(state, 'Antigravity', { created_at: stamp(3600000), type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] }, r => intervals.push(r));
  assert.equal(state.active, true);
  consume(state, 'Antigravity', { created_at: stamp(3605000), type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' }, r => intervals.push(r));
  assert.equal(state.active, false);
  // Subagent / background wakeup triggered by SYSTEM_MESSAGE.
  consume(state, 'Antigravity', { created_at: stamp(3610000), type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'subagent prompt' }, r => intervals.push(r));
  assert.equal(state.active, true);
  consume(state, 'Antigravity', { created_at: stamp(3612000), type: 'GENERIC', status: 'CANCELLED', content: 'cancelled' }, r => intervals.push(r));
  assert.equal(state.active, false);
  assert.deepEqual(intervals.map(r => [r.start, r.end, r.sources]), [
    [1000, 4000, ['Antigravity']],
    [3600000, 3605000, ['Antigravity']],
    [3610000, 3612000, ['Antigravity']]
  ]);
});
test('Antigravity live scanner and history import resolve workspaces from summaries and transcript fallbacks', async t => {
  const { homes, repo, base } = fixture(t);
  const otherRepo = { id: 'other', root: path.join(base, 'other'), name: 'Other' };
  const now = Date.now();
  const liveId = '11111111-1111-1111-1111-111111111111';
  const idleId = '22222222-2222-2222-2222-222222222222';
  const fallbackId = '33333333-3333-3333-3333-333333333333';
  const pb = agySummaryProto([
    { id: liveId, status: 2, workspaces: [repo.root] },
    { id: idleId, status: 1, workspaces: [otherRepo.root] }
  ]);
  const parsed = parseAntigravitySummaries(pb);
  assert.deepEqual(parsed.get(liveId), { status: 2, workspaces: [repo.root] });
  const summaryPath = path.join(homes.antigravity, 'agyhub_summaries_proto.pb');
  fs.writeFileSync(summaryPath, pb);

  writeAgyTranscript(homes.antigravity, liveId, [
    { created_at: stamp(now - 5000), type: 'USER_INPUT', status: 'DONE', content: 'fix bug' },
    { created_at: stamp(now - 2000), type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] }
  ]);
  // Even if transcript lacked a final stop row, a newer IDLE summary stops counting.
  const idleFile = writeAgyTranscript(homes.antigravity, idleId, [
    { created_at: stamp(now - 10000), type: 'USER_INPUT', status: 'DONE', content: 'aborted' }
  ]);
  const past = new Date(now - 5000);
  fs.utimesSync(idleFile, past, past);
  const newer = new Date(now);
  fs.utimesSync(summaryPath, newer, newer);

  const scanner = new AgentScanner();
  const sampled = await scanner.sample([repo, otherRepo], homes, new Set(['Antigravity']), 60000, now);
  assert.deepEqual([...sampled.get(repo.id)], ['Antigravity']);
  assert.equal(sampled.get(otherRepo.id).size, 0);
  assert.equal((await scanner.sample([repo], homes, new Set(), 60000, now)).get(repo.id).size, 0);

  // Transcript without a summary entry still resolves workspace from tool/context fallback.
  writeAgyTranscript(homes.antigravity, fallbackId, [
    { created_at: stamp(now - 40000), type: 'USER_INPUT', status: 'DONE', content: `Command Working Directory: ${repo.root}` },
    { created_at: stamp(now - 30000), type: 'PLANNER_RESPONSE', status: 'DONE', content: 'finished' }
  ]);
  const intervals = await historicalIntervals(repo, homes, now - 60000, now);
  assert.deepEqual(intervals.sort((a, b) => a.start - b.start), [
    { start: now - 40000, end: now - 30000, sources: ['Antigravity'] },
    { start: now - 5000, end: now - 2000, sources: ['Antigravity'] }
  ]);
  assert.deepEqual(await historicalIntervals({ ...repo, root: repo.root + '-nope' }, homes, now - 60000, now), []);
});
