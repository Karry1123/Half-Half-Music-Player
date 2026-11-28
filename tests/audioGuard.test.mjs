import test from 'node:test';
import assert from 'node:assert/strict';
import { installNativePlayback } from '../public/nativePlayback.js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createAudioGuardState, installAudioGuard, outputDevices, outputDisappeared } from '../public/audioGuard.js';

test('transient resumes once within five minutes; repeated loss does not extend deadline', () => {
  let now = 0;
  const s = createAudioGuardState({ clock: () => now });
  assert.equal(s.decide('lossTransient', true), 'pause');
  assert.equal(s.blocked, true);
  now = 200000;
  s.decide('lossTransient', false);
  assert.equal(s.decide('gain', false), 'resume');
  assert.equal(s.blocked, false);
  assert.equal(s.decide('gain', false), 'restore');
  s.decide('lossTransient', true);
  now += 300000;
  assert.equal(s.waiting, false);
  assert.equal(s.decide('gain', false), 'restore');
  assert.equal(s.blocked, true);
});

test('user actions, disabled setting, permanent loss and disconnect cancel resume', () => {
  for (const cancel of ['interact', 'loss', 'becomingNoisy', 'browserPause']) {
    const s = createAudioGuardState();
    s.decide('lossTransient', true);
    if (cancel === 'interact') s.interact(); else s.decide(cancel, false);
    assert.equal(s.decide('gain', false), 'restore', cancel);
  }
  let enabled = false;
  const s = createAudioGuardState({ autoResume: () => enabled });
  s.decide('lossTransient', true);
  assert.equal(s.decide('gain', false), 'restore');
  enabled = true; s.interact(); s.decide('lossTransient', true); enabled = false;
  assert.equal(s.decide('gain', false), 'restore');
  assert.equal(createAudioGuardState().decide('lossTransient', false), 'none');
});

test('duck is idempotent, never pauses, and restores on gain/loss/interaction', () => {
  const s = createAudioGuardState();
  assert.equal(s.decide('lossTransientCanDuck', true), 'duck');
  assert.equal(s.ducked, true);
  s.decide('lossTransientCanDuck', true);
  assert.equal(s.decide('gain', true), 'restore');
  assert.equal(s.ducked, false);
  s.decide('lossTransientCanDuck', true); s.interact();
  assert.equal(s.ducked, false);
  s.decide('lossTransientCanDuck', true); s.decide('loss', true);
  assert.equal(s.ducked, false);
});

test('only identifiable audio outputs count; disappearance versus addition', () => {
  const device = (deviceId, label = '耳机', kind = 'audiooutput') => ({ deviceId, label, kind });
  const before = outputDevices([device('headphones'), device('default'), device('hidden', ''), device('mic', 'mic', 'audioinput')]);
  assert.deepEqual([...before], ['headphones']);
  assert.equal(outputDisappeared(undefined, before), false);
  assert.equal(outputDisappeared(before, outputDevices([device('headphones'), device('speaker')])), false);
  assert.equal(outputDisappeared(before, new Set()), true);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
function nativeHarness(extra = {}, reply = async () => ({})) {
  const listeners = {}, calls = [];
  const h = harness({ capacitor: { isNativePlatform: () => true }, nativePlugin: () => ({
    addListener: async (name, fn) => { listeners[name] = fn; return { remove() {} }; },
    requestFocus: async () => { calls.push('request'); return { granted: true }; },
    abandonFocus: async () => { calls.push('abandon'); }, getInterruption: reply,
  }), ...extra });
  return Object.assign(h, { listeners, calls });
}

test('native: a speech prompt while audible is a system duck, bookkeeping only, restored when it ends', async () => {
  const h = nativeHarness();
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.listeners.players({ media: 1, speech: 1 }); // our own track plus a navigation prompt
  assert.equal(h.guard.ducked, true);
  assert.equal(h.volume, 1, 'Android ducks the WebView itself; the page must not duck twice');
  h.listeners.players({ media: 1, speech: 0 });
  assert.equal(h.guard.ducked, false);
  assert.deepEqual(h.pauses, []);
  h.guard.dispose();
});

test('web ducks the element itself', () => {
  const h = harness();
  h.guard.event('lossTransientCanDuck');
  assert.equal(h.volume, 0.3);
  h.guard.event('gain');
  assert.equal(h.volume, 1);
  h.guard.dispose();
});

test('native: external pause during a speech prompt waits, then resumes when no foreign player is left', async () => {
  const h = nativeHarness({ pauseDelay: 0, gainDelay: 20 }, async () => ({ media: 0, speech: 1 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.deepEqual(h.pauses, ['lossTransient']);
  assert.equal(h.guard.waiting, true);
  h.listeners.players({ media: 0, speech: 1 });
  assert.equal(h.resumes, 0, 'the prompt is still playing');
  h.listeners.players({ media: 0, speech: 0 });
  h.listeners.players({ media: 0, speech: 1 }); // a second sentence within the debounce
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.resumes, 0, 'a short gap between prompts is not the end');
  h.listeners.players({ media: 0, speech: 0 });
  assert.equal(h.resumes, 0, 'debounced');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(h.resumes, 1);
  assert.equal(h.guard.waiting, false);
  assert.equal(h.calls.includes('abandon'), false);
  h.guard.dispose();
});

test('native: foreign media is a voice message until mediaTimeout, then another music app', async () => {
  const h = nativeHarness({ pauseDelay: 0, mediaTimeout: 30 }, async () => ({ media: 1, speech: 0 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.deepEqual(h.pauses, ['lossTransient']);
  assert.equal(h.guard.waiting, true);
  h.listeners.players({ media: 1, speech: 0 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(h.guard.waiting, false, 'still playing after the grace period: permanent loss');
  assert.equal(h.guard.blocked, true);
  assert.equal(h.calls.includes('abandon'), true);
  h.listeners.players({ media: 0, speech: 0 });
  assert.equal(h.resumes, 0);
  h.guard.dispose();

  const short = nativeHarness({ pauseDelay: 0, mediaTimeout: 30 }, async () => ({ media: 1, speech: 0 }));
  short.audio.dispatchEvent(new Event('play')); await flush();
  short.audio.paused = true; short.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  short.listeners.players({ media: 0, speech: 0 }); // a gap in the other app's playback proves nothing
  await settlePause();
  assert.equal(short.resumes, 0, 'foreign media: only Chromium regaining focus ends the wait');
  short.audio.paused = false; short.audio.dispatchEvent(new Event('play')); // the voice message ended, Chromium resumed
  assert.equal(short.resumes, 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(short.guard.blocked, false, 'the grace timer is disarmed by the resume');
  short.guard.dispose();
});

test('native: Chromium resuming the element after a transient loss aligns the page state', async () => {
  const h = nativeHarness({ pauseDelay: 0 }, async () => ({ media: 0, speech: 1 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.equal(h.guard.waiting, true);
  h.audio.paused = false; h.audio.dispatchEvent(new Event('play'));
  assert.equal(h.resumes, 1);
  assert.equal(h.guard.waiting, false);
  assert.equal(h.guard.blocked, false);
  h.guard.dispose();
});

test('web ignores speaker disappearance and output changes for three seconds after play', async () => {
  let now = 0, list = [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speakers' }];
  const devices = Object.assign(new EventTarget(), { enumerateDevices: async () => list });
  const h = harness({ navigator: { mediaDevices: devices }, clock: () => now });
  await flush();
  list = []; devices.dispatchEvent(new Event('devicechange')); await flush();
  assert.deepEqual(h.pauses, []);
  list = [{ kind: 'audiooutput', deviceId: 'bt', label: 'Bluetooth headphones' }];
  devices.dispatchEvent(new Event('devicechange')); await flush();
  h.audio.dispatchEvent(new Event('play'));
  now = 2999; list = []; devices.dispatchEvent(new Event('devicechange')); await flush();
  assert.deepEqual(h.pauses, []);
  h.guard.dispose();
});
function harness(extra = {}) {
  const audio = Object.assign(new EventTarget(), { paused: false, ended: false });
  let playing = true, pauses = [], resumes = 0, volume;
  const guard = installAudioGuard({ audio, isPlaying: () => playing,
    pause: reason => { pauses.push(reason); playing = false; audio.paused = true; audio.dispatchEvent(new Event('pause')); },
    resume: () => { resumes++; playing = true; audio.paused = false; audio.dispatchEvent(new Event('play')); },
    setDucking: factor => { volume = factor; }, publish() {}, capacitor: null, navigator: null, ...extra });
  return { audio, guard, pauses, get resumes() { return resumes; }, get volume() { return volume; } };
}

const settlePause = () => new Promise(resolve => setTimeout(resolve, 15));
test('bridge handles absent APIs and browser OS pauses without recursive pauses', async () => {
  const h = harness({ pauseDelay: 0 });
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.deepEqual(h.pauses, ['browserPause']);
  assert.equal(h.guard.blocked, true);
  h.guard.event('gain'); assert.equal(h.resumes, 0);
  h.guard.dispose();
});

test('native listeners precede monitoring; transient retains monitoring; user pause abandons', async () => {
  const listeners = {}, calls = [];
  const h = harness({ capacitor: { isNativePlatform: () => true }, nativePlugin: name => {
    assert.equal(name, 'AudioGuard');
    return { addListener: async (event, fn) => { listeners[event] = fn; calls.push(event); return { remove() {} }; },
      requestFocus: async () => { calls.push('request'); return { granted: true }; },
      abandonFocus: async () => { calls.push('abandon'); } };
  } });
  h.audio.dispatchEvent(new Event('play')); await flush();
  assert.deepEqual(calls, ['becomingNoisy', 'interruption', 'players', 'request']);
  listeners.interruption({ state: 'lossTransientCanDuck' }); assert.equal(h.guard.ducked, true); assert.equal(h.volume, 1);
  listeners.interruption({ state: 'gain' }); assert.equal(h.guard.ducked, false);
  listeners.interruption({ state: 'lossTransient' }); await flush();
  assert.deepEqual(h.pauses, ['lossTransient']); assert.equal(h.guard.waiting, true);
  assert.equal(calls.includes('abandon'), false);
  listeners.interruption({ state: 'gain' }); await flush();
  assert.equal(h.resumes, 1);
  listeners.interruption({ state: 'lossTransient' }); h.guard.interact(); await flush();
  assert.equal(calls.includes('abandon'), true);
  listeners.interruption({ state: 'gain' }); assert.equal(h.resumes, 1);
  h.guard.dispose();
});

test('call mode: pauses on callStart, resumes on callEnded however long the call, then ends', () => {
  let now = 0;
  const s = createAudioGuardState({ clock: () => now });
  assert.equal(s.decide('callStart', true), 'pause');
  assert.equal(s.inCall, true);
  assert.equal(s.waiting, true);
  now = 25 * 60000; // far past the five-minute transient window
  assert.equal(s.decide('gain', false), 'none', 'focus gain during the call does not resume');
  assert.equal(s.waiting, true);
  assert.equal(s.decide('callEnded', false), 'resume');
  assert.equal(s.inCall, false);
  assert.equal(s.blocked, false);
  assert.equal(s.decide('callEnded', false), 'restore', 'listening ended: a second event is inert');
  // Focus loss arrived first (WebView paused), then the call was identified: the wait becomes call mode.
  const t = createAudioGuardState({ clock: () => now });
  assert.equal(t.decide('lossTransient', true), 'pause');
  assert.equal(t.decide('callStart', false), 'none');
  assert.equal(t.inCall, true);
  now += 40 * 60000;
  assert.equal(t.decide('callEnded', false), 'resume');
});

test('call mode respects the setting, user actions and the safety cap', () => {
  let enabled = false, now = 0;
  const off = createAudioGuardState({ autoResume: () => enabled, clock: () => now });
  assert.equal(off.decide('callStart', true), 'pause');
  assert.equal(off.decide('callEnded', false), 'restore');
  const cancelled = createAudioGuardState({ clock: () => now });
  cancelled.decide('callStart', true); cancelled.interact();
  assert.equal(cancelled.decide('callEnded', false), 'restore');
  const capped = createAudioGuardState({ clock: () => now, callTimeout: 1000 });
  capped.decide('callStart', true);
  now = 1001;
  assert.equal(capped.waiting, false);
  assert.equal(capped.decide('callEnded', false), 'restore');
  assert.equal(createAudioGuardState().decide('callStart', false), 'none');
});

test('native call events: pause keeps monitoring, callEnded resumes once', async () => {
  const listeners = {}, calls = [];
  const h = harness({ capacitor: { isNativePlatform: () => true }, nativePlugin: () => ({
    addListener: async (event, fn) => { listeners[event] = fn; return { remove() {} }; },
    requestFocus: async () => { calls.push('request'); return { granted: true }; },
    abandonFocus: async () => { calls.push('abandon'); },
  }) });
  h.audio.dispatchEvent(new Event('play')); await flush();
  listeners.interruption({ state: 'callStart' }); await flush();
  assert.deepEqual(h.pauses, ['callStart']);
  assert.equal(h.guard.inCall, true);
  assert.equal(h.guard.waiting, true);
  assert.equal(calls.includes('abandon'), false, 'the native call watch must stay alive');
  listeners.interruption({ state: 'gain' }); await flush();
  assert.equal(h.resumes, 0);
  listeners.interruption({ state: 'callEnded' }); await flush();
  assert.equal(h.resumes, 1);
  assert.equal(h.guard.inCall, false);
  listeners.interruption({ state: 'callEnded' }); await flush();
  assert.equal(h.resumes, 1);
  h.guard.dispose();
});

test('native external pause requires corroboration; foreign players and calls pause', async () => {
  for (const [reply, expected, waiting] of [[undefined, [], false], [{}, [], false], [{ media: 0, speech: 0 }, [], false],
    [{ media: 1, speech: 0 }, ['lossTransient'], true], [{ media: 0, speech: 1 }, ['lossTransient'], true], [{ state: 'callStart' }, ['callStart'], true]]) {
    const h = nativeHarness({ pauseDelay: 0 }, async () => reply);
    h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
    await settlePause();
    assert.deepEqual(h.pauses, expected, JSON.stringify(reply));
    assert.equal(h.guard.waiting, waiting, JSON.stringify(reply));
    h.guard.dispose();
  }
});

test('external pause ignores app pauses, seek, ended, buffering, preview and changed sources', async () => {
  for (const reason of ['app', 'seek', 'ended', 'buffer', 'preview', 'source', 'restart']) {
    const h = harness({ pauseDelay: 0, consumeAppPause: () => reason === 'app', ignorePause: () => reason === 'preview' });
    h.audio.src = 'first'; h.audio.readyState = reason === 'buffer' ? 2 : 4;
    h.audio.seeking = reason === 'seek'; h.audio.ended = reason === 'ended';
    h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
    if (reason === 'source') h.audio.src = 'second';
    if (reason === 'restart') { h.audio.paused = false; h.audio.dispatchEvent(new Event('play')); }
    await settlePause();
    assert.deepEqual(h.pauses, [], reason);
    h.guard.dispose();
  }
});

test('native never enumerates web devices even without a plugin', async () => {
  let enumerated = 0;
  const devices = Object.assign(new EventTarget(), { enumerateDevices: async () => { enumerated++; return []; } });
  const h = harness({ capacitor: { isNativePlatform: () => true }, navigator: { mediaDevices: devices } });
  devices.dispatchEvent(new Event('devicechange')); await flush();
  assert.equal(enumerated, 0);
  h.guard.dispose();
});

test('web devicechange pauses on removed output, tolerates denied enumeration', async () => {
  let list = [{ kind: 'audiooutput', label: '蓝牙耳机', deviceId: 'bt' }];
  const devices = Object.assign(new EventTarget(), { enumerateDevices: async () => list });
  const h = harness({ navigator: { mediaDevices: devices } });
  await flush();
  list = [{ kind: 'audiooutput', label: '', deviceId: '' }];
  devices.dispatchEvent(new Event('devicechange')); await flush();
  assert.equal(h.pauses.length, 0);
  list = [{ kind: 'audiooutput', label: '蓝牙耳机', deviceId: 'bt' }];
  devices.dispatchEvent(new Event('devicechange')); await flush();
  list = []; devices.dispatchEvent(new Event('devicechange')); await flush();
  assert.deepEqual(h.pauses, ['becomingNoisy']);
  devices.enumerateDevices = async () => { throw Error('denied'); };
  devices.dispatchEvent(new Event('devicechange')); await flush();
  h.guard.dispose();
});

const dashboard = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
function sessionHarness(guest) {
  const audio = Object.assign(new EventTarget(), { paused: false, currentTime: 40, duration: 120, readyState: 4, src: 'blob:track' });
  const state = { playing: true, volume: 0.8, duration: 120, loaded: true, role: guest ? 'guest' : 'host', library: [{ id: 'track' }], currentId: 'track' };
  const messages = [], toasts = [];
  const out = { audio, intent: true, appPauses: 0, pausedAt: 0, unlock() {}, setVolume() {}, position: () => audio.currentTime,
    stopAt(at, pos) { this.intent = false; this.pausedAt = pos; audio.currentTime = pos;
      if (!audio.paused) { this.appPauses++; audio.paused = true; audio.dispatchEvent(new Event('pause')); } },
    playAt(at, pos) { this.intent = true; audio.currentTime = pos; audio.paused = false; audio.dispatchEvent(new Event('play')); } };
  const context = vm.createContext({ audioGuard: null, audioDuck: 1, installAudioGuard, window: {},
    nativePlugin() { assert.fail('web must not use native APIs'); }, stored: () => '',
    get: () => state, set: patch => Object.assign(state, patch), toast: text => toasts.push(text),
    now: () => 1000, queueMicrotask: fn => fn(), updateMediaPosition() {}, console });
  const start = dashboard.indexOf('class Session {');
  const end = dashboard.indexOf('const session = new Session();', start);
  const Session = vm.runInContext(`${dashboard.slice(start, end)}; Session`, context);
  const session = Object.assign(Object.create(Session.prototype), { out, loadedId: 'track', anchor: { trackId: 'track', playing: true, position: 40, at: 1000 },
    conn: { open: true }, peerRtt: 20, forceResync: false, clock: { toLocal: x => x, toHost: x => x, ready: true }, drift: { reset() {} },
    send: m => messages.push(m), notifySynced() {}, noteAction() {} });
  context.session = session;
  const bridgeStart = dashboard.indexOf('audioGuard = installAudioGuard({');
  vm.runInContext(dashboard.slice(bridgeStart, dashboard.indexOf('\nobserveAudio', bridgeStart)), context);
  return { session, state, messages, toasts, guard: context.audioGuard };
}

test('guest disconnect pauses locally, host broadcasts aligned pause, manual replay uses existing anchors', async () => {
  const host = sessionHarness(false), guest = sessionHarness(true);
  guest.guard.event('becomingNoisy');
  assert.equal(guest.session.out.intent, false);
  assert.equal(guest.state.playing, false);
  assert.equal(guest.toasts[0], '耳机已断开，已暂停播放');
  assert.equal(guest.messages[0].type, 'audio-guard-pause');
  host.session.onMessage(guest.messages.shift());
  assert.equal(host.toasts[0], '对方耳机已断开，已自动暂停');
  const pause = host.messages.shift();
  assert.equal(pause.type, 'pause');
  guest.session.onMessage(pause);
  assert.equal(host.session.out.intent, false);
  assert.equal(guest.session.out.pausedAt, host.session.out.pausedAt);
  // Stale playing heartbeats cannot restart the disconnected guest.
  guest.session.onState({ ...pause, playing: true });
  assert.equal(guest.session.out.intent, false);
  guest.session.act('play');
  host.session.onMessage(guest.messages.shift());
  const play = host.messages.shift();
  guest.session.onMessage(play);
  assert.equal(host.session.out.intent, true);
  assert.equal(guest.session.out.intent, true);
  assert.equal(host.session.out.audio.currentTime, guest.session.out.audio.currentTime);
  host.guard.dispose(); guest.guard.dispose(); await flush();
});

test('host transient pause broadcasts normally; gain resumes both; peer manual pause cancels guest resume', async () => {
  const host = sessionHarness(false), guest = sessionHarness(true);
  host.guard.event('lossTransient');
  assert.equal(host.state.audioFocusTransient, true);
  guest.session.onMessage(host.messages.shift());
  assert.equal(guest.session.out.intent, false);
  host.guard.event('gain');
  guest.session.onMessage(host.messages.shift());
  assert.equal(guest.session.out.intent, true);
  assert.equal(host.session.out.audio.currentTime, guest.session.out.audio.currentTime);
  guest.guard.event('lossTransient');
  host.session.onMessage(guest.messages.shift());
  guest.session.onMessage(host.messages.shift());
  assert.equal(guest.guard.waiting, true);
  guest.session.onMessage({ type: 'pause', by: 'host', trackId: 'track', playing: false, position: 41, at: 1000 });
  assert.equal(guest.guard.waiting, false);
  guest.guard.event('gain');
  assert.equal(guest.messages.length, 0);
  assert.equal(host.toasts.at(-1), '对方正在处理其他音频，已自动暂停');
  host.guard.dispose(); guest.guard.dispose(); await flush();
});

test('transient focus pause keeps the native service held until canceled', async () => {
  const updates = [], listeners = [];
  const state = { playing: true, library: [{ id: 'track', title: 't' }], currentId: 'track' };
  const session = { out: { intent: true }, position: () => 0, act() {} };
  const plugin = { update: async s => updates.push(s), setArtwork: async () => {}, requestNotifications: async () => ({ granted: true }), addListener: async () => {} };
  installNativePlayback({ plugin, store: { subscribe: fn => listeners.push(fn) }, get: () => state, session, fetchCover: async () => null, fallbackArtwork: () => 'data:image/png;base64,AA==', doc: { hidden: true, addEventListener() {} } });
  const publish = patch => { Object.assign(state, patch); listeners.forEach(fn => fn()); };
  publish({}); await flush();
  session.out.intent = false; publish({ playing: false, audioFocusTransient: true }); await flush();
  assert.equal(updates.at(-1).hold, true);
  session.out.intent = true; publish({ playing: true, audioFocusTransient: false }); await flush();
  assert.equal(updates.at(-1).playing, true);
  session.out.intent = false; publish({ playing: false }); await flush();
  assert.equal(updates.at(-1).hold, false);
  assert.equal(updates.at(-1).active, true);
});
test('native: a guest whose element Chromium resumes is held until the host answers', async () => {
  const listeners = {};
  const audio = Object.assign(new EventTarget(), { paused: false, ended: false, pause() { this.paused = true; this.dispatchEvent(new Event('pause')); } });
  let intent = true, requests = 0;
  const guard = installAudioGuard({ audio, isPlaying: () => intent, pauseDelay: 0,
    pause: () => { intent = false; }, resume: () => { requests++; }, // a guest only sends a request
    setDucking() {}, publish() {}, navigator: null, capacitor: { isNativePlatform: () => true }, nativePlugin: () => ({
      addListener: async (name, fn) => { listeners[name] = fn; return { remove() {} }; },
      requestFocus: async () => ({ granted: true }), abandonFocus: async () => {}, getInterruption: async () => ({ media: 0, speech: 1 }) }) });
  audio.dispatchEvent(new Event('play')); await flush();
  audio.paused = true; audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.equal(guard.waiting, true);
  audio.paused = false; audio.dispatchEvent(new Event('play')); // Chromium resumed on its own
  assert.equal(requests, 1);
  assert.equal(audio.paused, true, 'no local playback while the page state says paused');
  guard.dispose();
});

test('native: a foreign player that starts after the pause probe is still classified (issue 1)', async () => {
  const h = nativeHarness({ pauseDelay: 0, mediaTimeout: 30 }, async () => ({ media: 0, speech: 0 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.deepEqual(h.pauses, [], 'nobody is playing yet: no verdict');
  h.listeners.players({ media: 1, speech: 0 }); // the other app's video finally starts
  assert.deepEqual(h.pauses, ['lossTransient']);
  assert.equal(h.guard.waiting, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(h.guard.waiting, false, 'and it gets the same permanent-loss limit');
  assert.equal(h.guard.blocked, true);
  h.guard.dispose();

  // Our own restart, or a user action, ends the unexplained pause: later players mean nothing.
  for (const end of ['play', 'interact']) {
    const g = nativeHarness({ pauseDelay: 0 }, async () => ({ media: 0, speech: 0 }));
    g.audio.dispatchEvent(new Event('play')); await flush();
    g.audio.paused = true; g.audio.dispatchEvent(new Event('pause'));
    await settlePause();
    if (end === 'play') { g.audio.paused = false; g.audio.dispatchEvent(new Event('play')); } else g.guard.interact();
    g.listeners.players({ media: 2, speech: 0 });
    assert.deepEqual(g.pauses, [], end);
    g.guard.dispose();
  }
});

test('native: a speech-started wait that turns into media only gets the 60 s limit (issue 2)', async () => {
  const h = nativeHarness({ pauseDelay: 0, mediaTimeout: 30, gainDelay: 500 }, async () => ({ media: 0, speech: 1 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  assert.equal(h.guard.waiting, true);
  h.listeners.players({ media: 1, speech: 0 }); // the assistant started a music app
  h.listeners.players({ media: 1, speech: 0 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(h.guard.waiting, false);
  assert.equal(h.guard.blocked, true);
  assert.equal(h.resumes, 0);
  h.guard.dispose();

  // Our own lingering track right after the prompt must not turn the wait into a loss.
  const own = nativeHarness({ pauseDelay: 0, mediaTimeout: 30, gainDelay: 500 }, async () => ({ media: 1, speech: 1 }));
  own.audio.dispatchEvent(new Event('play')); await flush();
  own.audio.paused = true; own.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  own.listeners.players({ media: 1, speech: 0 }); // prompt over, our track still counted
  own.listeners.players({ media: 0, speech: 0 }); // then released
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(own.guard.waiting, true, 'no media at the deadline: still waiting');
  own.guard.dispose();
});

test('native: the duck state clears when the prompt ends while our element is paused (issue 2)', async () => {
  let playing = true;
  const h = nativeHarness({ isPlaying: () => playing });
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.listeners.players({ media: 1, speech: 1 });
  assert.equal(h.guard.ducked, true);
  h.audio.paused = true; // a track change or buffering gap, not an interruption
  h.listeners.players({ media: 0, speech: 0 });
  assert.equal(h.guard.ducked, false);
  assert.deepEqual(h.pauses, []);
  assert.equal(h.resumes, 0);
  h.guard.dispose();
});

test('native: an unexplained pause older than the transient window is a loss, never an auto-resume', async () => {
  let now = 1000;
  const h = nativeHarness({ pauseDelay: 0, gainDelay: 10, clock: () => now }, async () => ({ media: 0, speech: 0 }));
  h.audio.dispatchEvent(new Event('play')); await flush();
  h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
  await settlePause();
  now += 300000; // silent for the whole transient window
  h.listeners.players({ media: 0, speech: 1 }); // a navigation prompt, hours later
  assert.deepEqual(h.pauses, ['loss']);
  assert.equal(h.guard.waiting, false);
  h.listeners.players({ media: 0, speech: 0 });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.resumes, 0);
  h.guard.dispose();
});

test('native: a verdict or a cancelled resume drops the unexplained pause', async () => {
  for (const end of ['callStart', 'cancelResume']) {
    let playing = true;
    const pauses = [];
    const h = nativeHarness({ pauseDelay: 0, isPlaying: () => playing, pause: reason => { pauses.push(reason); playing = false; } },
      async () => ({ media: 0, speech: 0 }));
    h.audio.dispatchEvent(new Event('play')); await flush();
    h.audio.paused = true; h.audio.dispatchEvent(new Event('pause'));
    await settlePause();
    if (end === 'callStart') h.listeners.interruption({ state: 'callStart' });
    else { playing = false; h.guard.cancelResume(); }
    const before = pauses.length;
    playing = true; // intent is back (a scheduled start) while the element is still paused
    h.listeners.players({ media: 1, speech: 0 });
    assert.equal(pauses.length, before, end);
    h.guard.dispose();
  }
});
