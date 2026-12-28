// Offline contract tests. Use the SDK shipped with the DSH being tested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as plugin from '../lib/index.js';

if (process.env.DSH_INSTALL_DIR) {
  const parentURL = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  registerHooks({ resolve(name, context, next) {
    return next(name, name.startsWith('@deepseek-ai/') ? { ...context, parentURL } : context);
  } });
}
const { Context } = await import('@deepseek-ai/cordis');
const { default: Speech } = await import('@deepseek-ai/dsh-experimental-speech-to-text');
const { default: Tools } = await import('@deepseek-ai/dsh-tools');
const id = 'mimo-v2.5-asr';
const ref = 'XIAOMI_TOKEN_PLAN_CN_API_KEY';
const base = 'https://token-plan-cn.xiaomimimo.com/v1';
const signal = AbortSignal.timeout(15000);

function makeWav(seconds = 0.1) {
  const samples = Math.round(16000 * seconds)
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return new Uint8Array(buf)
}

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'mimo-contract-'));
  const env = { ...process.env, DSH_HOME: root };
  for (const k of Object.keys(env)) if (k.startsWith('XIAOMI_')) delete env[k];
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = process.env;
  process.env = env;
  t.after(() => { process.env = original; });
  const requests = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options.body && JSON.parse(String(options.body));
    requests.push({ url, options, body });
    const message = body?.audio ? { audio: { data: 'YWJj' } } : { content: 'Hello' };
    return Response.json({ choices: [{ message }] });
  });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const routes = new Map();
  let mode = 'danger-full-access';
  await ctx.plugin(scope => {
    scope.provide('systemPrompt', { tools() {}, section() { return () => {}; } });
    scope.provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot: root }) });
    scope.provide('webServer', { register({ path, handler }) {
      routes.set(path, handler); return () => routes.delete(path);
    } });
  });
  await ctx.plugin(Tools);
  const tools = name => ctx.tools.getRegistration('mimo_' + name);
  async function route(name, data, query = '') {
    const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
    req.method = data ? 'POST' : 'GET'; req.url = '/mimo-config/' + name + query;
    req.headers = { 'content-type': 'application/json' };
    let result;
    await routes.get('/mimo-config/' + name)(req, { writeHead() {}, end(text) { result = JSON.parse(text); } });
    return result;
  }
  return { ctx, root, requests, fetch, tools, route, setMode(m) { mode = m; } };
}

async function waitPhase(speech, phase) {
  for await (const snapshot of speech.follow(AbortSignal.timeout(2000))) {
    if (snapshot.providers.find(p => p.id === id)?.preparation.phase === phase) return;
  }
  assert.fail('missing phase ' + phase);
}

test('all tools can load before voice input; late credentials, rotation and disposal', async t => {
  const { ctx, requests, tools, route, root } = await setup(t);
  const fiber = await ctx.plugin(plugin);
  assert.ok(tools('tts') && tools('transcribe_audio') && tools('understand_audio'));
  await ctx.plugin(Speech, { defaultProvider: id, autoOrder: [id], language: 'auto' });
  const speech = ctx.speechToText;
  await waitPhase(speech, 'unavailable');
  let key = 'fake-1';
  await ctx.plugin(s => { s.provide('credentials', { resolve: async name => name === ref && key ? { value: key } : undefined }); });
  await waitPhase(speech, 'ready');
  const view = await route('status');
  assert.equal(view.baseUrl, base); assert.equal(view.credentialRef, ref);
  assert.ok(!JSON.stringify(view).includes(key));
  assert.equal(view.voiceInput, 'ready');
  assert.equal(view.visionModel, 'mimo-v2.6-flash');
  assert.equal((await route('models', null, '?base_url=https://example.org')).ok, false);
  assert.equal((await tools('list_models').execute({ base_url: 'https://example.org' }, { signal })).ok, false);
  assert.equal(requests.length, 0);
  const spec = speech.resolve({ audio: makeWav(), language: 'zh' });
  assert.equal((await speech.transcribe(spec, signal)).text, 'Hello');
  assert.equal(requests[0].url, base + '/chat/completions');
  assert.equal(requests[0].options.headers['api-key'], key);
  assert.equal(requests[0].body.model, id);
  assert.equal(requests[0].body.messages[0].content[0].type, 'input_audio');
  assert.equal(requests[0].body.asr_options.language, 'zh');
  key = 'fake-2';
  const result = await tools('transcribe_audio').execute({ audio: 'data:audio/wav;base64,YWJj' }, { signal });
  assert.equal(result.text, 'Hello'); assert.equal(requests[1].options.headers.Authorization, 'Bearer ' + key);
  key = ''; ctx.emit('credentials/reference-updated', ref);
  await waitPhase(speech, 'unavailable');
  assert.equal(existsSync(join(root, 'mimo-config.json')), false);
  await fiber.dispose();
  assert.deepEqual(speech.listProviders(), []); assert.equal(tools('tts'), undefined);
});

test('settings save, bounded microphone failures, explicit key precedence and no retry', async t => {
  const { ctx, route, fetch } = await setup(t);
  await ctx.plugin(Speech, { defaultProvider: id, autoOrder: [id] });
  await ctx.plugin(plugin);
  const speech = ctx.speechToText; await waitPhase(speech, 'unavailable');
  const view = await route('save', { apiKey: 'saved-test-key', baseUrl: base, asrModel: 'custom-asr' });
  assert.equal(view.configured, true); await waitPhase(speech, 'ready');
  const spec = speech.resolve({ audio: makeWav() });
  await assert.rejects(spec.provider.transcribe({ audio: new Uint8Array() }, signal), { code: 'invalid-audio' });
  assert.equal(fetch.mock.callCount(), 0);
  for (const [status, body, code] of [[401, 'secret', 'api-key-invalid'], [429, 'quota', 'quota-exceeded'],
    [429, 'busy', 'rate-limited'], [200, 'x'.repeat(65537), 'service-error'], [200, '{}', 'service-error']]) {
    fetch.mock.mockImplementationOnce(async () => new Response(body, { status }));
    await assert.rejects(speech.transcribe(spec, signal), err => err.code === code && !err.message.includes('secret'));
  }
  assert.equal(fetch.mock.callCount(), 5);
  const req = fetch.mock.calls[0].arguments[1];
  assert.equal(req.headers['api-key'], 'saved-test-key'); assert.equal(JSON.parse(String(req.body)).model, 'custom-asr');
});

test('standalone provider coexists; TTS and local files use session policy', async t => {
  const { ctx, tools, root, setMode, requests } = await setup(t);
  process.env.XIAOMI_API_KEY = 'dummy-key';
  await ctx.plugin(Speech, { defaultProvider: id, autoOrder: [id] });
  const speech = ctx.speechToText;
  const remove = speech.register({ info: { id, name: 'Existing', location: 'cloud', languages: ['auto'] } });
  const fiber = await ctx.plugin(plugin);
  const run = (name, args) => tools(name).execute(args, { signal });
  setMode('read-only');
  assert.equal((await run('tts', { text: 'Hello' })).ok, false);
  assert.equal((await run('transcribe_audio', { audio: 'test.wav' })).ok, false);
  assert.equal(requests.length, 0); setMode('danger-full-access');
  writeFileSync(join(root, 'test.wav'), makeWav());
  assert.equal((await run('transcribe_audio', { audio: 'test.wav', chunked: false })).text, 'Hello');
  const { text } = await run('tts', { text: 'Hello', output_dir: 'out' });
  const file = /Wrote: (.*) [(]/.exec(text)?.[1];
  assert.ok(file?.startsWith(join(root, 'out'))); assert.equal(readFileSync(file, 'utf8'), 'abc');
  assert.equal(requests[1].body.model, 'mimo-v2.5-tts');
  assert.equal(speech.listProviders()[0].name, 'Existing');
  await remove(); await waitPhase(speech, 'ready');
  assert.equal(speech.listProviders()[0].name, 'MiMo ASR');
  await fiber.dispose(); assert.deepEqual(speech.listProviders(), []);
});

test('a custom endpoint cannot inherit managed credentials; host preferences are respected', async t => {
  const { ctx, route, tools, requests, root } = await setup(t);
  await ctx.plugin(s => { s.provide('credentials', { resolve: async name => name === ref ? { value: 'test-only' } : undefined }); });
  await ctx.plugin(plugin);
  const view = await route('save', { baseUrl: 'https://example.org/v1' });
  assert.equal(view.configured, false);
  assert.equal((await tools('list_models').execute({}, { signal })).ok, false);
  assert.equal(requests.length, 0);
  const restored = await route('save', { baseUrl: base, visionModel: 'my-vision' });
  assert.equal(restored.visionModel, 'my-vision');
  assert.equal(restored.credentialRef, ref);
  assert.ok(!readFileSync(join(root, 'mimo-config.json'), 'utf8').includes('test-only'));
  assert.equal(restored.voiceInput, 'inactive');
});
