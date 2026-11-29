// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LIVE_PLAYLIST_NAME, RUN_PLAYLIST_NAME, variantPlaylistName } from './live-command.js';

/**
 * Keeping what a channel sent across restarts of its stream.
 *
 * FFmpeg writes the playlist of one run. When the run ends and another
 * begins, FFmpeg can only add to the old playlist with one header for all of
 * it, which is wrong for fragmented MP4: the segments of each run belong with
 * the initialization segment of that run. So FFmpeg writes a playlist of its
 * own for the current run, and the playlist players read is composed here: the
 * segments of the earlier runs, each with its own header, a discontinuity
 * where a run begins, and then the current run.
 */

/** Remembers what the window was made of, so a different stream does not join it. */
const WINDOW_FILE = 'window.json';
/** Segments that left the window are deleted after this long, for players that are behind. */
const DELETE_AFTER_MS = 30_000;

export interface WindowEntry {
  name: string;
  seconds: number;
  /** The time the segment was sent, as FFmpeg wrote it. */
  date: string | null;
  /** The initialization segment the segment is played with. */
  map: string | null;
  /** Whether the stream is a different one from the segment before. */
  breakBefore: boolean;
}

export interface WindowPlaylist {
  entries: WindowEntry[];
  mediaSequence: number;
  discontinuitySequence: number;
}

/** Reads a media playlist, with the header and the discontinuities each segment goes with. */
export function parseWindowPlaylist(text: string): WindowPlaylist {
  const entries: WindowEntry[] = [];
  let mediaSequence = 0;
  let discontinuitySequence = 0;
  let map: string | null = null;
  let seconds: number | null = null;
  let date: string | null = null;
  let breakBefore = false;

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      discontinuitySequence =
        Number.parseInt(line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length), 10) || 0;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      breakBefore = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      map = /URI="([^"]+)"/.exec(line)?.[1] ?? map;
    } else if (line.startsWith('#EXTINF:')) {
      const value = Number.parseFloat(line.slice('#EXTINF:'.length));
      seconds = Number.isFinite(value) && value > 0 ? value : null;
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      date = line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length);
    } else if (line.length > 0 && !line.startsWith('#')) {
      if (seconds !== null) {
        entries.push({ name: line, seconds, date, map, breakBefore });
      }
      seconds = null;
      date = null;
      breakBefore = false;
    }
  }
  return { entries, mediaSequence, discontinuitySequence };
}

/**
 * Joins the current run onto what was kept.
 *
 * What is in both is the current run, as FFmpeg lists it. What only the kept
 * playlist has came before: the earlier part of this run that FFmpeg has
 * since dropped, and the earlier runs. The first segment of a run that is new
 * follows a discontinuity. At most `maxSegments` are kept, the oldest go first.
 */
export function composeWindow(
  kept: WindowPlaylist | null,
  current: WindowPlaylist,
  maxSegments: number,
): WindowPlaylist {
  const first = current.entries[0];
  if (!first) {
    return kept ?? current;
  }
  let before: WindowEntry[] = [];
  let mediaSequence = current.mediaSequence;
  let discontinuitySequence = current.discontinuitySequence;
  let entries = current.entries.map((entry) => ({ ...entry }));

  if (kept && kept.entries.length > 0) {
    const same = kept.entries.findIndex(
      (entry) => entry.name === first.name && entry.map === first.map,
    );
    const names = new Set(current.entries.map((entry) => entry.name));
    if (same >= 0) {
      before = kept.entries.slice(0, same);
      // The discontinuity before the first segment of a run is not in FFmpeg's playlist.
      const own = kept.entries[same] as WindowEntry;
      entries[0] = { ...first, breakBefore: first.breakBefore || own.breakBefore };
    } else {
      // A segment of the same name that is not this one (a restart in the very
      // second of the last one) is replaced.
      before = kept.entries.filter((entry) => !names.has(entry.name));
      const last = before.at(-1);
      // The same run, when this tick is the first to see segments FFmpeg wrote
      // since the last one, belongs to the same stream.
      const sameRun = last !== undefined && last.map === first.map;
      entries[0] = { ...first, breakBefore: first.breakBefore || (last !== undefined && !sameRun) };
    }
    mediaSequence = kept.mediaSequence;
    discontinuitySequence = kept.discontinuitySequence;
  }

  entries = [...before.map((entry) => ({ ...entry })), ...entries];
  const surplus = Math.max(0, entries.length - Math.max(1, maxSegments));
  if (surplus > 0) {
    // A discontinuity that is passed leaves the playlist, and the count says so.
    for (const entry of entries.slice(1, surplus + 1)) {
      if (entry.breakBefore) {
        discontinuitySequence += 1;
      }
    }
    entries = entries.slice(surplus);
    mediaSequence += surplus;
  }
  const head = entries[0];
  if (head) {
    head.breakBefore = false;
  }
  return { entries, mediaSequence, discontinuitySequence };
}

/** The playlist as text. The header of each run is written where the run begins. */
export function writeWindowPlaylist(playlist: WindowPlaylist): string {
  const target = Math.max(1, ...playlist.entries.map((entry) => Math.ceil(entry.seconds)));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${playlist.mediaSequence}`,
  ];
  if (playlist.discontinuitySequence > 0) {
    lines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${playlist.discontinuitySequence}`);
  }
  lines.push('#EXT-X-INDEPENDENT-SEGMENTS');
  let map: string | null | undefined;
  for (const entry of playlist.entries) {
    if (entry.breakBefore) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    if (entry.map !== map) {
      map = entry.map;
      if (map !== null) {
        lines.push(`#EXT-X-MAP:URI="${map}"`);
      }
    }
    lines.push(`#EXTINF:${entry.seconds.toFixed(6)},`);
    if (entry.date) {
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${entry.date}`);
    }
    lines.push(entry.name);
  }
  return `${lines.join('\n')}\n`;
}

/** The master playlist FFmpeg wrote, with the names of the playlists players are given. */
export function composeMaster(runMaster: string): string {
  return runMaster.replace(/^run-(.+)\.work$/gm, (_, rendition: string) =>
    variantPlaylistName(rendition),
  );
}

/** A name for what a stream is made of, so a window is only kept for one that matches. */
export function fingerprintOf(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

interface WindowMeta {
  fingerprint: string;
  maxSegments: number;
}

export interface WindowOptions {
  /** Segments the window keeps. */
  maxSegments: number;
  /** How long after the last segment a window is still taken up again. */
  maxAgeMs: number;
}

/**
 * Looks after the window of one channel: starts it fresh or takes up the one
 * that was kept, and composes the playlists players read while FFmpeg runs.
 */
export class WindowKeeper {
  /** Work one after the other, so a late compose cannot overwrite a newer one. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Files that left the window, with the time they may be deleted. */
  private readonly leaving = new Map<string, number>();
  /** What each playlist of FFmpeg looked like when it was last composed. */
  private readonly seen = new Map<string, string>();
  /** The playlist of the run, read again only when it changed: a long window has a large one. */
  private run: { signature: string; master: string | null; variants: string[] } | null = null;

  constructor(
    private readonly directory: string,
    private readonly options: WindowOptions,
  ) {}

  /**
   * Called when a run is about to start, with a name for what it will make.
   * The kept window is taken up when it was made of the same, and not too long
   * ago. Otherwise the folder is emptied.
   *
   * @returns Whether an earlier window is kept.
   */
  begin(fingerprint: string, now = Date.now()): Promise<boolean> {
    return this.queue(async () => {
      this.seen.clear();
      this.run = null;
      const meta = await readMeta(this.directory);
      const modified = await stat(path.join(this.directory, LIVE_PLAYLIST_NAME)).then(
        (info) => info.mtimeMs,
        () => null,
      );
      const keep =
        meta?.fingerprint === fingerprint &&
        meta.maxSegments === this.options.maxSegments &&
        modified !== null &&
        now - modified <= this.options.maxAgeMs;
      if (!keep) {
        await rm(this.directory, { recursive: true, force: true });
        await mkdir(this.directory, { recursive: true });
        await writeFile(
          path.join(this.directory, WINDOW_FILE),
          JSON.stringify({ fingerprint, maxSegments: this.options.maxSegments }),
        );
        return false;
      }
      // What FFmpeg left of the last run, and what it was in the middle of.
      for (const name of await readdir(this.directory)) {
        if (name.endsWith('.work') || name.endsWith('.tmp')) {
          await rm(path.join(this.directory, name), { force: true });
        }
      }
      return true;
    });
  }

  /** Composes the playlists from what FFmpeg has written. Call it every second or so. */
  tick(now = Date.now()): Promise<void> {
    return this.queue(() => this.compose(now));
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async compose(now: number): Promise<void> {
    const signature = await this.signature(RUN_PLAYLIST_NAME);
    if (signature === null) {
      await this.deleteDue(now);
      return;
    }
    if (this.run?.signature !== signature) {
      const text = (await this.read(RUN_PLAYLIST_NAME)) ?? '';
      const master = text.includes('#EXT-X-STREAM-INF');
      this.run = {
        signature,
        master: master ? text : null,
        variants: master
          ? text
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => /^run-.+\.work$/.test(line))
          : [],
      };
    }
    const { master, variants } = this.run;
    if (master !== null) {
      let ready = true;
      for (const variant of variants) {
        const target = variant.replace(/^run-(.+)\.work$/, (_, name: string) =>
          variantPlaylistName(name),
        );
        ready = (await this.composePlaylist(variant, target, now)) && ready;
      }
      const composed = composeMaster(master);
      if (ready && (await this.read(LIVE_PLAYLIST_NAME)) !== composed) {
        await this.replace(LIVE_PLAYLIST_NAME, composed);
      }
    } else {
      await this.composePlaylist(RUN_PLAYLIST_NAME, LIVE_PLAYLIST_NAME, now);
    }
    await this.deleteDue(now);
  }

  /** What a file looks like from the outside, to tell whether it changed. Null when missing. */
  private signature(name: string): Promise<string | null> {
    return stat(path.join(this.directory, name)).then(
      (info) => `${info.mtimeMs}:${info.size}`,
      () => null,
    );
  }

  /** Whether the playlist exists afterwards. */
  private async composePlaylist(from: string, to: string, now: number): Promise<boolean> {
    const signature = await this.signature(from);
    if (signature === null) {
      return (await this.read(to)) !== null;
    }
    if (this.seen.get(from) === signature) {
      return true;
    }
    const text = await this.read(from);
    if (text === null) {
      return (await this.read(to)) !== null;
    }
    const current = parseWindowPlaylist(text);
    const keptText = await this.read(to);
    const kept = keptText === null ? null : parseWindowPlaylist(keptText);
    const composed = composeWindow(kept, current, this.options.maxSegments);
    if (composed.entries.length === 0) {
      return keptText !== null;
    }
    await this.replace(to, writeWindowPlaylist(composed));
    this.seen.set(from, signature);

    // What left the window is deleted after a while, unless FFmpeg still lists it.
    const listed = new Set([
      ...composed.entries.map((entry) => entry.name),
      ...composed.entries.flatMap((entry) => (entry.map ? [entry.map] : [])),
      ...current.entries.map((entry) => entry.name),
      ...current.entries.flatMap((entry) => (entry.map ? [entry.map] : [])),
    ]);
    for (const entry of kept?.entries ?? []) {
      for (const name of [entry.name, entry.map]) {
        if (name && !listed.has(name) && !this.leaving.has(name)) {
          this.leaving.set(name, now + DELETE_AFTER_MS);
        }
      }
    }
    for (const name of listed) {
      this.leaving.delete(name);
    }
    return true;
  }

  private async deleteDue(now: number): Promise<void> {
    for (const [name, due] of this.leaving) {
      if (due <= now) {
        this.leaving.delete(name);
        // Names come from playlists this process wrote. Only plain file names are touched all the same.
        if (path.basename(name) === name) {
          await rm(path.join(this.directory, name), { force: true });
        }
      }
    }
  }

  private read(name: string): Promise<string | null> {
    return readFile(path.join(this.directory, name), 'utf8').then(
      (text) => text,
      () => null,
    );
  }

  /** Writes a file so that nobody ever reads half of it. */
  private async replace(name: string, text: string): Promise<void> {
    const target = path.join(this.directory, name);
    await writeFile(`${target}.tmp`, text);
    await rename(`${target}.tmp`, target);
  }
}

async function readMeta(directory: string): Promise<WindowMeta | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path.join(directory, WINDOW_FILE), 'utf8'));
    const meta = value as Partial<WindowMeta>;
    return typeof meta.fingerprint === 'string' && typeof meta.maxSegments === 'number'
      ? { fingerprint: meta.fingerprint, maxSegments: meta.maxSegments }
      : null;
  } catch {
    return null;
  }
}
