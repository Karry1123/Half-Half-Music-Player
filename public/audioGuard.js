// Pure decisions, independent of the DOM/native bridge. Time is injectable for tests.
// Two kinds of interruption can auto-resume: a transient focus loss (within `timeout`), and a phone
// call ("call mode"), which waits for the native callEnded event however long the call takes
// (`callTimeout` is only a safety net).
export function createAudioGuardState({ clock = Date.now, autoResume = () => true, timeout = 300000, callTimeout = 7200000 } = {}) {
  let transientAt = null, callAt = null, blocked = false, ducked = false;
  return {
    get blocked() { return blocked; },
    get ducked() { return ducked; },
    get inCall() { return callAt !== null; },
    get remaining() {
      if (callAt !== null) return Math.max(0, callTimeout - (clock() - callAt));
      return transientAt === null ? 0 : Math.max(0, timeout - (clock() - transientAt));
    },
    get waiting() {
      if (callAt !== null) return clock() - callAt < callTimeout && autoResume();
      return transientAt !== null && clock() - transientAt < timeout && autoResume();
    },
    cancelResume() { transientAt = null; callAt = null; },
    interact() { transientAt = null; callAt = null; blocked = false; ducked = false; },
    decide(event, playing) {
      if (event === 'callEnded') {
        const resume = this.waiting && callAt !== null;
        callAt = null; transientAt = null; ducked = false;
        if (resume) blocked = false;
        return resume ? 'resume' : 'restore';
      }
      if (event === 'gain') {
        if (callAt !== null) return 'none'; // still on the phone: callEnded decides
        const resume = this.waiting;
        transientAt = null; ducked = false;
        if (resume) blocked = false;
        return resume ? 'resume' : 'restore';
      }
      if (event === 'lossTransientCanDuck') {
        if (playing && !blocked) { ducked = true; return 'duck'; }
        return 'none';
      }
      if (event === 'callStart') {
        ducked = false;
        // Already paused by the focus loss that preceded the call: upgrade that wait to call mode.
        if (!playing) { if (transientAt !== null && autoResume()) { callAt = clock(); transientAt = null; } return 'none'; }
        blocked = true;
        if (callAt === null && autoResume()) callAt = clock();
        transientAt = null;
        return 'pause';
      }
      if (!['loss', 'lossTransient', 'becomingNoisy', 'browserPause'].includes(event)) return 'none';
      ducked = false;
      if (event !== 'lossTransient') { transientAt = null; callAt = null; }
      if (!playing) return 'none';
      blocked = true;
      if (event === 'lossTransient' && transientAt === null && callAt === null && autoResume()) transientAt = clock();
      return 'pause';
    },
  };
}

export function outputDevices(devices) {
  return new Set(devices.filter(d => d.kind === 'audiooutput' && /headphones?|headset|earbuds?|bluetooth|耳机|蓝牙/i.test(d.label || '') && d.deviceId && !['default', 'communications'].includes(d.deviceId)).map(d => d.deviceId));
}
export function outputDisappeared(before, after) {
  return !!before && [...before].some(id => !after.has(id));
}

// Android: the WebView owns audio focus and already pauses / ducks / resumes on its own; the native
// plugin only reports which kinds of foreign players are active ("players": media / speech counts).
// Speech (navigation, assistant, voice chat) means a transient interruption; foreign media that is
// still playing after `mediaTimeout` is another music app, a permanent loss. After a transient loss
// Chromium resumes the element itself (its `play` event ends the wait); after a permanent loss it
// never does, so a gap in another media app's playback must not be taken for the end of it. Only a
// wait that began with a speech prompt also ends when no player has been active for `gainDelay`. When the system ducks for
// us (`systemDucks`, the Android default) the duck state is bookkeeping only and the volume is untouched.
export function installAudioGuard({ audio, isPlaying, pause, resume, setDucking, publish,
  nativePlugin, capacitor = globalThis.Capacitor, navigator = globalThis.navigator,
  autoResume, clock = Date.now, timeout = 300000, callTimeout = 7200000, mediaTimeout = 60000, gainDelay = 1500, consumeAppPause = () => false,
  ignorePause = () => false, pauseDelay = 500, systemDucks }) {
  const state = createAudioGuardState({ clock, autoResume, timeout, callTimeout });
  const native = !!capacitor?.isNativePlatform?.();
  systemDucks ??= native;
  let lastPlay = -Infinity, pauseTimer, generation = 0;
  let plugin, ready = Promise.resolve(), queue = Promise.resolve(), timer, mediaTimer, mediaArmed = false, gainTimer, speechWait = false, unexplained = null, unexplainedAt = 0, focused = false, disposed = false;
  let players = { media: 0, speech: 0 };
  const handles = [];
  const serial = fn => { queue = queue.then(() => ready).then(fn).catch(console.warn); };
  const abandon = () => { focused = false; serial(async () => { await plugin?.abandonFocus(); focused = false; }); };
  const changed = () => { setDucking(state.ducked && !systemDucks ? 0.3 : 1); publish(); };
  const event = kind => {
    if (disposed) return;
    const decision = state.decide(kind, isPlaying());
    clearTimeout(timer);
    if (state.waiting) timer = setTimeout(() => { state.decide('loss', false); abandon(); changed(); }, state.remaining);
    else { disarmMedia(); clearTimeout(gainTimer); }
    // Any verdict supersedes a pause nobody had explained yet.
    if (decision === 'pause' || decision === 'resume') unexplained = null;
    if (decision === 'pause') pause(kind);
    if (decision === 'resume') resume();
    if (state.blocked && !state.waiting) abandon();
    changed();
  };
  const disarmMedia = () => { clearTimeout(mediaTimer); mediaArmed = false; };
  const armMedia = () => {
    if (mediaArmed) return;
    mediaArmed = true;
    mediaTimer = setTimeout(() => { mediaArmed = false; if (state.waiting && !state.inCall && players.media > 0 && !players.speech) event('loss'); }, mediaTimeout);
  };
  const foreign = counts => { players = { media: counts?.media | 0, speech: counts?.speech | 0 }; return players.media > 0 || players.speech > 0; };
  // Our elements are paused, so every active media player is foreign. A voice message and another
  // music app look alike at first; only the latter is still playing after `mediaTimeout`.
  const classify = counts => {
    if (!foreign(counts)) return false;
    unexplained = null;
    event('lossTransient');
    disarmMedia(); clearTimeout(gainTimer);
    speechWait = players.speech > 0;
    if (state.waiting && !players.speech) armMedia();
    return true;
  };
  const onPlayers = counts => {
    if (disposed) return;
    const any = foreign(counts);
    // The prompt we ducked for is over, whatever our element is doing right now.
    if (state.ducked && !players.speech) event('gain');
    // Paused from outside with nobody playing yet: the interrupting app's player started late.
    if (unexplained) {
      if (!unexplained()) unexplained = null;
      // Silent for longer than a transient wait may last: whoever plays now, nothing resumes on its own.
      else if (any && clock() - unexplainedAt >= timeout) { unexplained = null; event('loss'); return; }
      else if (any) { classify(counts); return; }
    }
    if (isPlaying() && !audio.paused) {
      // Audible while a prompt plays: the system is ducking us (Android 8+ ducks automatically).
      if (players.speech > 0) event('lossTransientCanDuck');
    } else if (state.waiting && !state.inCall) {
      clearTimeout(gainTimer);
      // A wait that began with a prompt and now faces media only gets the same 60 s limit. Our own
      // track can linger as "active" for a few seconds after the pause; it is long gone when this fires.
      if (players.media > 0 && !players.speech) armMedia();
      // Fallback for a prompt whose end Chromium did not resume from; never for foreign media.
      if (!any && speechWait) gainTimer = setTimeout(() => { if (state.waiting && !state.inCall && !players.media && !players.speech) event('gain'); }, gainDelay);
    }
  };
  const started = () => {
    lastPlay = clock(); generation++; clearTimeout(pauseTimer); unexplained = null;
    // Chromium regained focus after a transient loss and resumed the element itself: align our state.
    if (state.waiting && !state.inCall) {
      event('gain');
      // A guest only asks the host to play: hold the element until the host's anchor starts both sides.
      if (!isPlaying()) { audio.pause?.(); return; }
    }
    if (state.blocked) { pause('loss'); return; }
    serial(async () => {
      if (disposed || !isPlaying() || focused || !plugin) return;
      try {
        const result = await plugin.requestFocus();
        focused = result?.granted !== false;
        if (!focused && isPlaying()) event('loss');
      } catch (e) { console.warn(e); }
    });
  };
  const paused = () => {
    if (consumeAppPause()) { if (!isPlaying() && !state.waiting) abandon(); return; }
    if (!isPlaying()) { if (!state.waiting) abandon(); return; }
    const source = audio.currentSrc || audio.src, token = ++generation;
    clearTimeout(pauseTimer);
    // load()/seek/buffering and preview playback are not external interruptions.
    const valid = () => !disposed && token === generation && audio.paused && !audio.ended &&
      !audio.seeking && !(audio.readyState < 3) && !ignorePause() &&
      source === (audio.currentSrc || audio.src) && isPlaying();
    if (!valid()) return;
    pauseTimer = setTimeout(async () => {
      if (!valid()) return;
      if (!native) { event('browserPause'); return; }
      try {
        // With our elements stopped, active media belongs to another player.
        const result = await plugin?.getInterruption();
        if (!valid() || !result) return;
        if (result.state) event(result.state); else if (!classify(result)) { unexplained = valid; unexplainedAt = clock(); }
      } catch (e) { console.warn(e); }
    }, pauseDelay);
  };
  const ended = () => { if (!isPlaying()) abandon(); };
  if (native && nativePlugin) {
    try {
      plugin = nativePlugin('AudioGuard'); // nativeBridge uses registerPlugin('AudioGuard').
      ready = Promise.all([
        plugin.addListener('becomingNoisy', () => event('becomingNoisy')),
        plugin.addListener('interruption', ({ state }) => event(state)),
        plugin.addListener('players', onPlayers),
      ]).then(list => { handles.push(...list); if (disposed) list.forEach(h => h.remove()); }).catch(console.warn);
    } catch (e) { console.warn(e); }
  }
  let outputs;
  let devicesQueue = Promise.resolve();
  const devices = navigator?.mediaDevices;
  const devicechange = () => {
    devicesQueue = devicesQueue.then(async () => {
      const list = await devices.enumerateDevices();
      const next = outputDevices(list);
      if (disposed) return;
      // Permission/visibility redaction is not evidence of a disconnected device.
      if (!next.size && list.some(d => d.kind === 'audiooutput' && (!d.label || !d.deviceId))) {
        outputs = undefined; return;
      }
      if (isPlaying() && clock() - lastPlay >= 3000 && outputDisappeared(outputs, next)) event('becomingNoisy');
      outputs = next;
    }).catch(() => {});
    return devicesQueue;
  };
  if (!native && devices?.addEventListener && devices?.enumerateDevices) {
    devices.addEventListener('devicechange', devicechange); devicechange();
  }
  audio.addEventListener('play', started);
  audio.addEventListener('pause', paused);
  audio.addEventListener('ended', ended);
  return {
    get blocked() { return state.blocked; },
    get waiting() { return state.waiting; },
    get inCall() { return state.inCall; },
    get ducked() { return state.ducked; },
    event,
    players: onPlayers,
    cancelResume() { clearTimeout(timer); disarmMedia(); clearTimeout(gainTimer); unexplained = null; state.cancelResume(); changed(); if (!isPlaying()) abandon(); },
    interact() { clearTimeout(timer); disarmMedia(); clearTimeout(gainTimer); unexplained = null; state.interact(); changed(); if (!isPlaying()) abandon(); },
    dispose() { disposed = true; generation++; clearTimeout(pauseTimer); clearTimeout(timer); disarmMedia(); clearTimeout(gainTimer); unexplained = null; abandon(); handles.forEach(h => h.remove());
      audio.removeEventListener('play', started); audio.removeEventListener('pause', paused); audio.removeEventListener('ended', ended);
      devices?.removeEventListener?.('devicechange', devicechange); },
  };
}
