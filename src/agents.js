'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { fileURLToPath } = require('node:url');
const { repoForPath } = require('./repositories');

async function logFiles(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const files = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await logFiles(file));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(file);
  }
  return files;
}
async function antigravityLogFiles(dir) {
  const brain = path.join(dir, 'brain');
  let entries;
  try { entries = await fsp.readdir(brain, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try { const stat = await fsp.stat(file); if (stat.isFile()) files.push({ id: entry.name, file, stat }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return files;
}
function readVarint(buf, pos) {
  let value = 0n, shift = 0n;
  for (let i = 0; i < 10 && pos < buf.length; i++) {
    const byte = BigInt(buf[pos++]);
    value |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) return [Number(value), pos];
    shift += 7n;
  }
  return null;
}
function parseProtoFields(buf) {
  let pos = 0;
  const fields = [];
  while (pos < buf.length) {
    const header = readVarint(buf, pos);
    if (!header) break;
    const [tag, next] = header;
    pos = next;
    const field = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) {
      const val = readVarint(buf, pos);
      if (!val) break;
      fields.push({ field, wire, value: val[0] });
      pos = val[1];
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || len[0] < 0 || len[1] + len[0] > buf.length) break;
      fields.push({ field, wire, buf: buf.subarray(len[1], len[1] + len[0]) });
      pos = len[1] + len[0];
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else break;
  }
  return fields;
}
function collectFileUris(buf, depth = 0) {
  if (depth > 3) return [];
  const uris = [];
  for (const f of parseProtoFields(buf)) {
    if (f.wire !== 2) continue;
    const text = f.buf.toString('utf8');
    if (text.startsWith('file://')) uris.push(text);
    else if (f.buf.length > 2) uris.push(...collectFileUris(f.buf, depth + 1));
  }
  return uris;
}
function uriToPath(uri) {
  try { return fileURLToPath(uri); } catch { /* Fall back for cross-platform URIs. */ }
  if (!uri.startsWith('file://')) return '';
  try { return decodeURIComponent(uri.slice('file://'.length)); } catch { return uri.slice('file://'.length); }
}
function parseAntigravitySummaries(buf) {
  const map = new Map();
  for (const entry of parseProtoFields(buf)) {
    if (entry.field !== 1 || entry.wire !== 2) continue;
    const kv = parseProtoFields(entry.buf);
    const id = kv.find(f => f.field === 1 && f.wire === 2)?.buf.toString('utf8');
    const summaryBuf = kv.find(f => f.field === 2 && f.wire === 2)?.buf;
    if (!id || !summaryBuf) continue;
    const fields = parseProtoFields(summaryBuf);
    const status = fields.find(f => f.field === 5 && f.wire === 0)?.value;
    const workspaceFields = fields.filter(f => f.field === 9 && f.wire === 2);
    const uris = workspaceFields.length
      ? workspaceFields.flatMap(f => collectFileUris(f.buf))
      : collectFileUris(summaryBuf);
    const workspaces = [...new Set(uris.map(uriToPath).filter(Boolean))];
    map.set(id, { status, workspaces });
  }
  return map;
}
async function readAntigravitySummaries(dir, cache) {
  if (!dir) return { mtimeMs: 0, map: new Map() };
  const file = path.join(dir, 'agyhub_summaries_proto.pb');
  let stat;
  try { stat = await fsp.stat(file); }
  catch (e) { if (e.code === 'ENOENT') return { mtimeMs: 0, map: new Map() }; throw e; }
  if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.result;
  const buf = await fsp.readFile(file);
  const result = { mtimeMs: stat.mtimeMs, map: parseAntigravitySummaries(buf) };
  if (cache) { cache.file = file; cache.mtimeMs = stat.mtimeMs; cache.size = stat.size; cache.result = result; }
  return result;
}
function antigravityCwdFromRow(row) {
  if (typeof row.cwd === 'string' && row.cwd) return row.cwd;
  if (typeof row.workspace === 'string' && row.workspace) return row.workspace;
  if ((row.type === 'USER_INPUT' || row.type === 'SYSTEM_MESSAGE') && typeof row.content === 'string') {
    const m = row.content.match(/Command Working Directory:\s*([^\r\n]+)/) || row.content.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
    if (m && m[1]) return m[1].trim();
  }
  if (Array.isArray(row.tool_calls)) {
    for (const call of row.tool_calls) {
      const args = call && typeof call.args === 'object' ? call.args : null;
      if (!args) continue;
      for (const key of ['Cwd', 'Path', 'TargetFile', 'DirectoryPath', 'SearchPath', 'cwd', 'path']) {
        let val = args[key];
        if (typeof val !== 'string' || !val) continue;
        if (val.startsWith('"') && val.endsWith('"')) { try { val = JSON.parse(val); } catch { /* keep raw */ } }
        if (typeof val === 'string' && path.isAbsolute(val) && !val.includes(`${path.sep}.gemini${path.sep}`)) return val;
      }
    }
  }
  return '';
}
function newState() { return { active: false, last: 0, cwd: '', id: '', openedAt: null, openedCwd: '' }; }

function transition(kind, row) {
  if (kind === 'Codex') {
    if (row.type !== 'event_msg') return undefined;
    const p = row.payload || {};
    if (['task_started', 'user_message'].includes(p.type)) return 'start';
    if (['task_complete', 'turn_aborted'].includes(p.type) || (p.type === 'agent_message' && p.phase === 'final')) return 'stop';
  } else if (kind === 'Antigravity') {
    if (row.type === 'USER_INPUT') return 'start';
    if (row.type === 'SYSTEM_MESSAGE') return typeof row.content === 'string' && row.content.trim() ? 'start' : undefined;
    if (row.type === 'PLANNER_RESPONSE') {
      const tools = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      if (tools.some(t => t && t.name === 'ask_question')) return 'stop';
      if (tools.length > 0) return 'start';
      if (!row.status || row.status === 'DONE') return 'stop';
      return 'progress';
    }
    if (row.type === 'GENERIC') return row.status === 'CANCELLED' ? 'stop' : 'progress';
    if (row.type === 'CHECKPOINT') return 'progress';
  } else {
    if (row.type === 'user') {
      const content = row.message?.content;
      if (typeof content === 'string' && content.startsWith('[Request interrupted by user')) return 'stop';
      // Tool results are not fresh user turns (including late results after cancellation).
      if (!row.toolUseResult && !(Array.isArray(content) && content.some(c => c.type === 'tool_result'))) return 'start';
    }
    if (row.type === 'assistant') {
      if (['end_turn', 'stop_sequence'].includes(row.message?.stop_reason)) return 'stop';
      return 'progress';
    }
    if (row.type === 'system' && row.subtype === 'stop_hook_summary' && !row.preventedContinuation) return 'stop';
  }
  return undefined;
}

function consume(state, kind, row, emit = () => {}) {
  const meta = row.type === 'session_meta' ? row.payload : row;
  if (kind === 'Antigravity') {
    state.cwd = state.cwd || antigravityCwdFromRow(row);
  } else {
    state.cwd = meta?.cwd || row.payload?.cwd || state.cwd;
  }
  state.id = meta?.session_id || meta?.sessionId || (row.type === 'session_meta' ? meta?.id : '') || state.id;
  const t = Date.parse(row.timestamp || row.created_at);
  if (!Number.isFinite(t)) return;
  // A resumed transcript can have an abandoned turn before a long gap.
  // Historical imports must not turn that gap into hours of invented runtime.
  if (state.active && state.last && t - state.last > 30 * 60000) {
    if (state.last > state.openedAt) emit({ start: state.openedAt, end: state.last, cwd: state.openedCwd, sources: [kind] });
    state.active = false;
    state.openedAt = null;
  }
  const event = transition(kind, row);
  if (event === 'start' && !state.active) {
    state.active = true;
    state.openedAt = t;
    state.openedCwd = state.cwd;
  }
  if (event === 'stop') {
    if (state.active && t > state.openedAt) emit({ start: state.openedAt, end: t, cwd: state.openedCwd, sources: [kind] });
    state.active = false;
    state.openedAt = null;
  }
  state.last = Math.max(state.last, t);
}

class LogReader {
  constructor() { this.offset = 0; this.rest = ''; this.decoder = new StringDecoder('utf8'); this.state = newState(); }
  async read(file, size, kind, emit) {
    if (size < this.offset) { this.offset = 0; this.rest = ''; this.decoder = new StringDecoder('utf8'); this.state = newState(); }
    if (size === this.offset) return;
    const stream = fs.createReadStream(file, { start: this.offset, end: size - 1 });
    for await (const chunk of stream) {
      this.rest += this.decoder.write(chunk);
      const lines = this.rest.split('\n');
      this.rest = lines.pop();
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row && typeof row === 'object') consume(this.state, kind, row, emit);
      }
      this.offset += chunk.length;
    }
  }
}

function canonicalReaders(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const id = `${entry.kind}:${entry.reader.state.id || entry.file}`;
    const previous = groups.get(id);
    const isCanonical = entry.reader.state.id && path.basename(entry.file).includes(entry.reader.state.id);
    const previousCanonical = previous?.reader.state.id && path.basename(previous.file).includes(previous.reader.state.id);
    if (!previous || (isCanonical && !previousCanonical) || (isCanonical === previousCanonical && entry.reader.state.last > previous.reader.state.last)) groups.set(id, entry);
  }
  return [...groups.values()];
}

class AgentScanner {
  constructor() { this.readers = new Map(); this.summaryCache = {}; }
  async sample(repos, homes, alive, staleMs, now = Date.now()) {
    const entries = [];
    for (const [kind, dir] of [['Codex', path.join(homes.codex, 'sessions')], ['Claude', path.join(homes.claude, 'projects')]]) {
      if (!alive.has(kind)) continue;
      for (const file of await logFiles(dir)) {
        let stat;
        try { stat = await fsp.stat(file); } catch { continue; }
        if (now - stat.mtimeMs > staleMs) continue;
        const reader = this.readers.get(file) || new LogReader();
        await reader.read(file, stat.size, kind);
        this.readers.set(file, reader);
        entries.push({ kind, file, reader });
      }
    }
    const result = new Map(repos.map(r => [r.id, new Set()]));
    for (const { kind, reader } of canonicalReaders(entries)) {
      const state = reader.state;
      const repo = repoForPath(state.cwd, repos);
      if (repo && state.active && state.last <= now + 1000 && now - state.last <= staleMs) result.get(repo.id).add(kind);
    }
    if (homes.antigravity && alive.has('Antigravity')) {
      const summaries = await readAntigravitySummaries(homes.antigravity, this.summaryCache);
      for (const { id, file, stat } of await antigravityLogFiles(homes.antigravity)) {
        if (now - stat.mtimeMs > staleMs) continue;
        const reader = this.readers.get(file) || new LogReader();
        reader.state.id = id;
        await reader.read(file, stat.size, 'Antigravity');
        this.readers.set(file, reader);
        const state = reader.state;
        const summary = summaries.map.get(id);
        const stoppedBySummary = summary && summary.status === 1 && summaries.mtimeMs > stat.mtimeMs + 2000;
        if (!state.active || stoppedBySummary || state.last > now + 1000 || now - state.last > staleMs) continue;
        const candidates = summary?.workspaces?.length ? summary.workspaces : (state.cwd ? [state.cwd] : []);
        for (const cwd of candidates) {
          const repo = repoForPath(cwd, repos);
          if (repo) result.get(repo.id).add('Antigravity');
        }
      }
    }
    return result;
  }
}

async function historicalIntervals(repo, homes, start, end) {
  const entries = [];
  for (const [kind, dir] of [['Codex', path.join(homes.codex, 'sessions')], ['Codex', path.join(homes.codex, 'archived_sessions')], ['Claude', path.join(homes.claude, 'projects')]]) {
    for (const file of await logFiles(dir)) {
      const stat = await fsp.stat(file);
      if (stat.mtimeMs < start) continue;
      const intervals = [];
      const reader = new LogReader();
      await reader.read(file, stat.size, kind, interval => intervals.push(interval));
      // Missing completion is counted only up to the last recorded event.
      const state = reader.state;
      if (state.active && state.last > state.openedAt) intervals.push({ start: state.openedAt, end: state.last, cwd: state.openedCwd, sources: [kind] });
      entries.push({ file, kind, reader, intervals });
    }
  }
  const results = canonicalReaders(entries).flatMap(entry => entry.intervals)
    .filter(r => repoForPath(r.cwd, [repo]));
  if (homes.antigravity) {
    const summaries = await readAntigravitySummaries(homes.antigravity);
    for (const { id, file, stat } of await antigravityLogFiles(homes.antigravity)) {
      if (stat.mtimeMs < start) continue;
      const summary = summaries.map.get(id);
      const summaryMatches = summary?.workspaces?.some(ws => repoForPath(ws, [repo]));
      if (summary?.workspaces?.length && !summaryMatches) continue;
      const intervals = [];
      const reader = new LogReader();
      reader.state.id = id;
      await reader.read(file, stat.size, 'Antigravity', interval => intervals.push(interval));
      const state = reader.state;
      if (state.active && state.last > state.openedAt) intervals.push({ start: state.openedAt, end: state.last, cwd: state.openedCwd, sources: ['Antigravity'] });
      if (summaryMatches || repoForPath(state.cwd, [repo])) results.push(...intervals);
      else results.push(...intervals.filter(r => repoForPath(r.cwd, [repo])));
    }
  }
  return results
    .map(r => ({ start: Math.max(start, r.start), end: Math.min(end, r.end), sources: r.sources }))
    .filter(r => r.end > r.start);
}
module.exports = {
  logFiles, antigravityLogFiles, parseAntigravitySummaries, readAntigravitySummaries,
  newState, transition, consume, LogReader, canonicalReaders, AgentScanner, historicalIntervals
};
