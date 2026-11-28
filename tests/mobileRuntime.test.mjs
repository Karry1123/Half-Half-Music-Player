import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackHandler, pushBackLayer } from '../public/mobileRuntime.js';

test('back closes layers last-in-first-out before navigation and double exit', () => {
  const calls = [];
  let time = 100, secondary = true;
  const back = createBackHandler({ keyboard: () => false,
    navigate: () => { if (!secondary) return false; secondary = false; calls.push('navigate'); return true; },
    notify: () => calls.push('hint'), exit: () => calls.push('exit'), now: () => time });
  const a = pushBackLayer(() => { calls.push('a'); a(); });
  const b = pushBackLayer(() => { calls.push('b'); b(); });
  back(); back(); back(); back(); time += 1999; back();
  assert.deepEqual(calls, ['b', 'a', 'navigate', 'hint', 'exit']);
});

test('keyboard or navigation invalidates pending exit; timed-out press only hints', () => {
  let time = 0, keyboard = false, hints = 0, exits = 0;
  const back = createBackHandler({ keyboard: () => keyboard, navigate: () => false,
    notify: () => hints++, exit: () => exits++, now: () => time });
  back(); time = 2001; back(); keyboard = true; back(); keyboard = false; back();
  assert.equal(hints, 3); assert.equal(exits, 0);
});

test('root back while playing or in a room minimizes instead of exiting, with its own hint', () => {
  let time = 0, stay = '再按一次返回桌面，音乐继续播放';
  const calls = [];
  const back = createBackHandler({ keyboard: () => false, navigate: () => false, notify: text => calls.push(text),
    exit: () => calls.push('exit'), minimize: () => calls.push('minimize'), background: () => stay, now: () => time });
  back(); time = 500; back();
  assert.deepEqual(calls, ['再按一次返回桌面，音乐继续播放', 'minimize']);
  // Back in the app later: the pair starts over, and an idle app really exits.
  time = 10000; back(); stay = ''; time = 10500; back();
  assert.deepEqual(calls.slice(2), ['再按一次返回桌面，音乐继续播放', 'exit'], 'the state at the second press decides');
  time = 20000; back(); time = 20100; back();
  assert.deepEqual(calls.slice(4), ['再按一次退出应用', 'exit']);
});

test('back never leaves a room, and every modal overlay registers a back layer', async () => {
  const { readFileSync } = await import('node:fs');
  const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  const dashboard = read('dashboard.html');
  const start = dashboard.search(/^installAndroidBack\(\{/m), handler = dashboard.slice(start, dashboard.indexOf('createRoot(', start));
  assert.ok(start > dashboard.indexOf('function AppShell'), 'installed at module level, outside the account gate');
  assert.match(dashboard, /<\/\/><\$\{Toasts\} \/><\/\/>`\);/, 'hints render outside the gate too');
  assert.match(handler, /if \(s\.role && !\['open', 'reconnecting'\]\.includes\(s\.conn\)\) \{ session\.leave\(\)/, 'only an unconnected room is cancelled by back');
  assert.match(handler, /background: \(\) =>/);
  for (const name of ['dailyGreeting.js', 'discoveryUI.js', 'accountUI.js']) {
    const source = read(name);
    assert.match(source, /pushBackLayer\(/, name);
  }
  assert.match(dashboard, /useBackLayer\(!!editing, \(\) => setEditing\(null\)\)/);
});
