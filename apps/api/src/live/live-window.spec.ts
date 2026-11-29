// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  composeMaster,
  composeWindow,
  fingerprintOf,
  parseWindowPlaylist,
  WindowKeeper,
  writeWindowPlaylist,
} from './live-window.js';

/** A playlist as FFmpeg writes it for one run. */
function run(init: string, first: number, count: number, sequence = first): string {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MAP:URI="${init}"`,
  ];
  for (let index = 0; index < count; index += 1) {
    lines.push(
      '#EXTINF:2.000000,',
      `#EXT-X-PROGRAM-DATE-TIME:2026-11-29T22:00:${String((first + index) % 60).padStart(2, '0')}.000+0100`,
      `seg-${first + index}.m4s`,
    );
  }
  return `${lines.join('\n')}\n`;
}

const parse = parseWindowPlaylist;
const names = (text: string) => parse(text).entries.map((entry) => entry.name);

describe('composeWindow', () => {
  it('starts with the first run as it is', () => {
    const composed = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    expect(composed.entries.map((entry) => entry.name)).toEqual([
      'seg-10.m4s',
      'seg-11.m4s',
      'seg-12.m4s',
    ]);
    expect(composed.mediaSequence).toBe(10);
    expect(composed.entries.some((entry) => entry.breakBefore)).toBe(false);
  });

  it('goes on with the same run as it grows, keeping what FFmpeg dropped', () => {
    const first = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    // FFmpeg lists only the last three; the window has more.
    const second = composeWindow(first, parse(run('init-a.mp4', 11, 3)), 100);
    expect(second.entries.map((entry) => entry.name)).toEqual([
      'seg-10.m4s',
      'seg-11.m4s',
      'seg-12.m4s',
      'seg-13.m4s',
    ]);
    expect(second.mediaSequence).toBe(10);
  });

  it('joins a new run after a discontinuity, each with its own header', () => {
    const before = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    const joined = composeWindow(before, parse(run('init-b.mp4', 40, 2)), 100);
    expect(joined.entries.map((entry) => [entry.name, entry.map, entry.breakBefore])).toEqual([
      ['seg-10.m4s', 'init-a.mp4', false],
      ['seg-11.m4s', 'init-a.mp4', false],
      ['seg-12.m4s', 'init-a.mp4', false],
      ['seg-40.m4s', 'init-b.mp4', true],
      ['seg-41.m4s', 'init-b.mp4', false],
    ]);
    const text = writeWindowPlaylist(joined);
    expect(text.split('\n').filter((line) => line.startsWith('#EXT-X-MAP'))).toEqual([
      '#EXT-X-MAP:URI="init-a.mp4"',
      '#EXT-X-MAP:URI="init-b.mp4"',
    ]);
    expect(text.indexOf('#EXT-X-DISCONTINUITY')).toBeLessThan(text.indexOf('init-b.mp4'));
    // And a player that reads it again sees the same.
    expect(parse(text).entries).toEqual(joined.entries);
  });

  it('keeps the discontinuity of the new run on the ticks that follow', () => {
    const a = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    const b = composeWindow(a, parse(run('init-b.mp4', 40, 1)), 100);
    const c = composeWindow(b, parse(run('init-b.mp4', 40, 2)), 100);
    const d = composeWindow(c, parse(run('init-b.mp4', 41, 3)), 100);
    expect(d.entries.filter((entry) => entry.breakBefore).map((entry) => entry.name)).toEqual([
      'seg-40.m4s',
    ]);
    expect(d.entries.map((entry) => entry.name)).toEqual([
      'seg-10.m4s',
      'seg-11.m4s',
      'seg-12.m4s',
      'seg-40.m4s',
      'seg-41.m4s',
      'seg-42.m4s',
      'seg-43.m4s',
    ]);
  });

  it('drops the oldest first, and counts the discontinuities that are passed', () => {
    let window = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 4);
    window = composeWindow(window, parse(run('init-b.mp4', 40, 2)), 4);
    // 10,11,12 | 40,41 -> the oldest is gone.
    expect(window.entries.map((entry) => entry.name)).toEqual([
      'seg-11.m4s',
      'seg-12.m4s',
      'seg-40.m4s',
      'seg-41.m4s',
    ]);
    expect(window.mediaSequence).toBe(11);
    expect(window.discontinuitySequence).toBe(0);

    // Two more: 11 and 12 go, and the discontinuity becomes the start of the list.
    window = composeWindow(window, parse(run('init-b.mp4', 40, 4)), 4);
    expect(window.entries.map((entry) => entry.name)).toEqual([
      'seg-40.m4s',
      'seg-41.m4s',
      'seg-42.m4s',
      'seg-43.m4s',
    ]);
    expect(window.mediaSequence).toBe(13);
    expect(window.discontinuitySequence).toBe(1);
    expect(window.entries[0]?.breakBefore).toBe(false);
  });

  it('replaces a segment of the same name that is not the same one', () => {
    const a = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    const b = composeWindow(a, parse(run('init-b.mp4', 12, 2)), 100);
    expect(b.entries.map((entry) => [entry.name, entry.map])).toEqual([
      ['seg-10.m4s', 'init-a.mp4'],
      ['seg-11.m4s', 'init-a.mp4'],
      ['seg-12.m4s', 'init-b.mp4'],
      ['seg-13.m4s', 'init-b.mp4'],
    ]);
  });

  it('leaves the window alone while the run has nothing yet', () => {
    const a = composeWindow(null, parse(run('init-a.mp4', 10, 3)), 100);
    expect(composeWindow(a, parse('#EXTM3U\n#EXT-X-TARGETDURATION:2\n'), 100)).toBe(a);
  });
});

describe('composeMaster', () => {
  it('names the playlists of the qualities as players are given them', () => {
    const master =
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nrun-720p.work\n#EXT-X-STREAM-INF:BANDWIDTH=2\nrun-480p.work\n';
    expect(composeMaster(master)).toBe(
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nq-720p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nq-480p.m3u8\n',
    );
  });
});

describe('WindowKeeper', () => {
  let directory: string;
  const keeper = (maxSegments = 100, maxAgeMs = 60_000) =>
    new WindowKeeper(directory, { maxSegments, maxAgeMs });
  const write = (name: string, text = 'x') => writeFile(path.join(directory, name), text);
  const served = (name = 'index.m3u8') => readFile(path.join(directory, name), 'utf8');

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'onyx-window-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('serves the run once it has a segment, under the name players ask for', async () => {
    const window = keeper();
    expect(await window.begin('one')).toBe(false);
    await window.tick();
    await expect(served()).rejects.toThrow();

    await write('run.work', run('init-a.mp4', 10, 2));
    await window.tick();
    expect(names(await served())).toEqual(['seg-10.m4s', 'seg-11.m4s']);
  });

  it('takes up what the last run sent when the next one makes the same', async () => {
    const first = keeper();
    await first.begin('one');
    await write('run.work', run('init-a.mp4', 10, 3));
    await write('seg-10.m4s');
    await first.tick();

    const second = keeper();
    expect(await second.begin('one')).toBe(true);
    // Its own playlist from the run before is gone, the window is not.
    expect(await readdir(directory)).not.toContain('run.work');
    expect(await readdir(directory)).toContain('seg-10.m4s');
    await write('run.work', run('init-b.mp4', 40, 1));
    await second.tick();
    const text = await served();
    expect(names(text)).toEqual(['seg-10.m4s', 'seg-11.m4s', 'seg-12.m4s', 'seg-40.m4s']);
    expect(text).toContain('#EXT-X-DISCONTINUITY');
  });

  it('starts fresh for a stream that is made differently', async () => {
    const first = keeper();
    await first.begin('one');
    await write('run.work', run('init-a.mp4', 10, 3));
    await write('seg-10.m4s');
    await first.tick();

    expect(await keeper().begin('two')).toBe(false);
    expect(await readdir(directory)).toEqual(['window.json']);
  });

  it('starts fresh when the window has another length, or the last run is long ago', async () => {
    const first = keeper(100);
    await first.begin('one');
    await write('run.work', run('init-a.mp4', 10, 3));
    await first.tick();
    expect(await keeper(200).begin('one')).toBe(false);

    const again = keeper(100, 60_000);
    await again.begin('one');
    await write('run.work', run('init-a.mp4', 10, 3));
    await again.tick();
    const old = new Date(Date.now() - 120_000);
    await utimes(path.join(directory, 'index.m3u8'), old, old);
    expect(await keeper(100, 60_000).begin('one')).toBe(false);
  });

  it('deletes what left the window, but not at once', async () => {
    const window = keeper(2);
    await window.begin('one');
    await write('seg-10.m4s');
    await write('seg-11.m4s');
    await write('seg-12.m4s');
    await write('init-a.mp4');
    await write('run.work', run('init-a.mp4', 10, 2));
    await window.tick();
    // FFmpeg dropped 10 from its list; the window of two does not keep it either.
    await write('run.work', run('init-a.mp4', 11, 2));
    await window.tick(Date.now());
    expect(await readdir(directory)).toContain('seg-10.m4s');
    await window.tick(Date.now() + 31_000);
    expect(await readdir(directory)).not.toContain('seg-10.m4s');
    expect(await readdir(directory)).toContain('seg-11.m4s');
    expect(await readdir(directory)).toContain('init-a.mp4');
  });

  it('composes the playlists of the qualities and then the master', async () => {
    const window = keeper();
    await window.begin('one');
    await write(
      'run.work',
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nrun-720p.work\n#EXT-X-STREAM-INF:BANDWIDTH=2\nrun-480p.work\n',
    );
    await write('run-720p.work', run('init-a-720p.mp4', 10, 2));
    await window.tick();
    // The master waits until every quality has something to play.
    await expect(served()).rejects.toThrow();
    await write('run-480p.work', run('init-a-480p.mp4', 10, 2));
    await window.tick();
    expect(await served()).toContain('q-720p.m3u8');
    expect(names(await served('q-480p.m3u8'))).toEqual(['seg-10.m4s', 'seg-11.m4s']);
    expect((await stat(path.join(directory, 'index.m3u8'))).isFile()).toBe(true);
  });
});

describe('fingerprintOf', () => {
  it('is the same for the same, and not for another', () => {
    expect(fingerprintOf({ a: 1 })).toBe(fingerprintOf({ a: 1 }));
    expect(fingerprintOf({ a: 1 })).not.toBe(fingerprintOf({ a: 2 }));
  });
});
