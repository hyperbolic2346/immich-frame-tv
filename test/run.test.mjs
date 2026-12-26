import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { months } from '../src/themes.mjs';
import { fakeImmich, fakeTv } from './fakes.mjs';

const main = path.resolve(import.meta.dirname, '../src/main.mjs');
const SCREENS = 5;
let immich, tv, state;

// A soft random pattern: bright and varied enough to pass for a photo.
const picture = async (width, height, mean = 130, sigma = 60) => {
  const small = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#000', noise: { type: 'gaussian', mean, sigma } } }).png().toBuffer();
  return sharp(small).resize(width, height, { fit: 'fill' }).jpeg().toBuffer();
};
const at = (n) => new Date(Date.UTC(2020, 0, 1 + n)).toISOString();

before(async () => {
  const [wide, tall, dark, small] = await Promise.all([picture(2400, 1800), picture(1800, 2400), picture(2400, 1800, 10, 5), picture(1000, 800)]);
  const photos = [];
  for (let i = 0; i < 24; i++) photos.push({ id: `good-${i}`, body: i % 3 ? wide : tall, time: at(i), make: 'Camera' });
  photos.push({ id: 'dark', body: dark, time: at(50), make: 'Camera' }, { id: 'small', body: small, time: at(51), make: 'Camera' },
    { id: 'screenshot', body: wide, time: at(52) }, { id: 'broken', body: Buffer.from('nope'), time: at(53), make: 'Camera' });
  immich = await fakeImmich(photos);
});
beforeEach(async () => { tv?.close(); tv = await fakeTv(); immich.calls.length = 0; state = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-state-')); });
after(() => { immich.close(); tv.close(); });

const run = (extra = {}, args = ['run']) => new Promise((resolve) => {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TZ: 'UTC', IMMICH_URL: immich.url, IMMICH_API_KEY: 'key-1', TVS: 'den=127.0.0.1', STATE_DIR: state, SCREENS: String(SCREENS), KEEP: String(SCREENS), PAUSE_SECONDS: '0', ...extra };
  for (const k in env) if (env[k] === undefined) delete env[k];
  const child = spawn(process.execPath, [main, ...args], { env });
  let output = '';
  child.stdout.on('data', (d) => { output += d; }); child.stderr.on('data', (d) => { output += d; });
  child.on('close', (code) => resolve({ code, output }));
});
const read = (name) => JSON.parse(fs.readFileSync(path.join(state, name)));
const write = (name, data) => fs.writeFileSync(path.join(state, name), JSON.stringify(data));
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

test('a night, a second run, and the next night', async () => {
  const first = await run();
  assert.equal(first.code, 0, first.output);
  assert.equal(tv.photos.size, SCREENS + 1);
  assert.deepEqual(tv.slideshow, { value: '15', category_id: 'MY-C0002', type: 'shuffleslideshow' });
  for (const [id, photo] of tv.photos) {
    if (id === 'MY_F0001') continue;
    const { width, height, format } = await sharp(photo.jpeg).metadata();
    assert.deepEqual({ width, height, format }, { width: 3840, height: 2160, format: 'jpeg' });
  }
  const used = read('next/manifest.json').screens.flatMap((s) => s.ids);
  assert.ok(used.every((id) => id.startsWith('good-')), used.join());
  for (const c of immich.calls.filter((c) => c.url.includes('/search/'))) assert.deepEqual(c.body.filter.albumIds, { none: ['veto'] });

  const again = await run();
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /already done today/);
  assert.equal(tv.connections, 1);

  // Pretend all of that happened yesterday.
  const old = [...tv.photos.keys()].filter((id) => id !== 'MY_F0001'), tvState = read('tv-den.json'), manifest = read('next/manifest.json');
  tvState.day = tvState.triesDay = '2020-01-01'; for (const u of tvState.uploaded) u.batch = '2020-01-01';
  write('tv-den.json', tvState); write('next/manifest.json', { ...manifest, day: '2020-01-01' });
  const next = await run();
  assert.equal(next.code, 0, next.output);
  assert.ok(tv.photos.has('MY_F0001'), 'a photo the job did not add must stay');
  assert.ok(old.every((id) => !tv.photos.has(id)), 'yesterday\'s photos must go');
  assert.equal(tv.photos.size, SCREENS + 1);
  const repeated = read('next/manifest.json').screens.flatMap((s) => s.ids).filter((id) => used.includes(id));
  assert.deepEqual(repeated, [], 'recently shown photos must not come back');
});

test('an interrupted run resumes where it stopped', async () => {
  tv.failUpload = 3;
  const broken = await run();
  assert.equal(broken.code, 1, broken.output);
  assert.equal(tv.photos.size, 3);
  const resumed = await run();
  assert.equal(resumed.code, 0, resumed.output);
  assert.equal(tv.photos.size, SCREENS + 1);
  assert.equal(tv.uploads, SCREENS + 1); // one failed
});

test('a TV that is off is skipped, and gets its photos once it is back', async () => {
  assert.equal((await run()).code, 0);
  // Pretend that was yesterday, and that the TV is off tonight.
  const tvState = read('tv-den.json'), manifest = read('next/manifest.json');
  tvState.day = tvState.triesDay = tvState.seen = daysAgo(1); for (const u of tvState.uploaded) u.batch = daysAgo(1);
  write('tv-den.json', tvState); write('next/manifest.json', { ...manifest, day: daysAgo(1) });
  await tv.off();
  const off = await run();
  assert.equal(off.code, 0, off.output);
  assert.match(off.output, /den: the TV is not reachable .*; skipped as off, last reached \d{4}-\d\d-\d\d/);
  assert.deepEqual(read('tv-den.json'), tvState, 'a skipped TV must not use up a try or count as done');
  await tv.on();
  const back = await run();
  assert.equal(back.code, 0, back.output);
  assert.equal(tv.photos.size, SCREENS + 1);
  assert.equal(read('tv-den.json').day, daysAgo(0));
});

test('one TV being off does not fail the run for the others', async () => {
  write('tv-attic.json', { day: daysAgo(1), tries: 1, triesDay: daysAgo(1), uploaded: [] });
  const { code, output } = await run({ TVS: 'den=127.0.0.1,attic=127.0.0.2' }); // the pretend TV only listens on 127.0.0.1
  assert.equal(code, 0, output);
  assert.match(output, /attic: the TV is not reachable .*; skipped as off/);
  assert.equal(tv.photos.size, SCREENS + 1);
  assert.equal(read('tv-den.json').day, daysAgo(0));
});

test('a TV that was never reached, or has been away too long, is still an error', async () => {
  await tv.off();
  const never = await run();
  assert.equal(never.code, 1, never.output);
  assert.match(never.output, /den: the TV is not reachable .* and never has been/);
  write('tv-den.json', { day: daysAgo(8), tries: 1, triesDay: daysAgo(8), uploaded: [] });
  const long = await run();
  assert.equal(long.code, 1, long.output);
  assert.match(long.output, /den: the TV is not reachable .*; last reached \d{4}-\d\d-\d\d, more than 7 days ago/);
  assert.equal((await run({ OFFLINE_DAYS: '8' })).code, 0);
});

test('other art that someone put on rotation is left alone', async () => {
  tv.slideshow = { value: '60', category_id: 'MY-C0004' };
  const { code, output } = await run();
  assert.equal(code, 0, output);
  assert.deepEqual(tv.slideshow, { value: '60', category_id: 'MY-C0004' });
});

test('every IMMICH_API_KEY_* is searched, and keys are never printed', async () => {
  const { code, output } = await run({ IMMICH_API_KEY: undefined, IMMICH_API_KEY_ONE: 'secret-1', IMMICH_API_KEY_TWO: 'secret-2' }, ['prepare']);
  assert.equal(code, 0, output);
  assert.deepEqual(new Set(immich.calls.map((c) => c.key)), new Set(['secret-1', 'secret-2']));
  assert.doesNotMatch(output, /secret-/);
});

test('reads iPhone style HEIC photos', { skip: !process.env.TEST_HEIC && 'needs the container image' }, async () => {
  const { data, info } = await sharp(path.join(import.meta.dirname, 'photo.heic')).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [2400, 1800]);
  assert.ok(new Set(data.subarray(0, 100_000)).size > 20);
});

test('THEMES_FILE replaces the searches', async () => {
  const file = path.join(state, 'themes.json'), theme = { from: '01-01', to: '12-31', people: ['custom people'], scenery: ['custom scenery'] };
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, theme]))));
  const { code, output } = await run({ THEMES_FILE: file }, ['prepare']);
  assert.equal(code, 0, output);
  assert.deepEqual(immich.calls.filter((c) => c.url.endsWith('/smart')).map((c) => c.body.query), ['custom people', 'custom scenery']);
});

test('wrong settings are explained', async () => {
  for (const [extra, message] of [[{ IMMICH_URL: undefined }, /IMMICH_URL is not set/], [{ TVS: '' }, /TVS is not set/], [{ TVS: '192.168.1.50' }, /TVS must look like/], [{ IMMICH_API_KEY: undefined }, /no IMMICH_API_KEY/], [{ THEMES_FILE: '/nope.json' }, /does not exist/]]) {
    const { code, output } = await run(extra);
    assert.equal(code, 1, output); assert.match(output, message);
  }
  assert.match((await run({}, ['dance'])).output, /unknown command/);
});

test('the built-in themes cover the year', () => {
  for (let m = 1; m <= 12; m++) {
    const t = months[m];
    for (const day of [t.from, t.to, t.sceneryFrom ?? t.from, t.sceneryTo ?? t.to]) assert.match(day, /^\d\d-\d\d$/);
    assert.ok(t.people.length && t.scenery.length);
  }
});
