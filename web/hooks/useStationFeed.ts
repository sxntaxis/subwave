'use client';

import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { createStationClock, type StationClock } from '@/lib/stationClock';
import { pollAsyncWhileVisible } from '@/lib/poll';
import { MAX_LEAD_SECONDS, splitAudibleTurns } from '@/lib/sessionFeed';
import { useStationClient } from '@/lib/stationClient';
import type {
  ActiveShow,
  DjState,
  ListenerCount,
  NowPlayingTrack,
  SessionPayload,
  StationContext,
  StationState,
  StationLocale,
  StreamInfo,
} from '@/lib/types';

export interface StationFeed {
  nowPlaying: NowPlayingTrack | null;
  context: StationContext | null;
  dj: DjState | null;
  activeShow: ActiveShow | null;
  listeners: ListenerCount | number | null;
  /** null until the first poll resolves — distinguishes "not yet known" from "offline". */
  streamOnline: boolean | null;
  /** Public stream descriptor; mount/format/bitrate describe the MP3 floor,
   *  while optional mount settings (including Opus bitrate) let a skin report
   *  the codec this browser is actually hearing. */
  stream: StreamInfo | null;
  /** Cumulative since-boot LLM token total, or null before the first poll. */
  llmTokens: number | null;
  state: StationState;
  session: SessionPayload;
  /** Effective progress origin for the current audible track, excluding idle
   *  pauses; not the original airing identity. Epoch ms, null
   *  before the first poll. Listener-time, not live-edge: it carries the
   *  `stream.bufferSeconds` offset already added and can briefly sit in the
   *  future, so useElapsed clamps at 0 (issue #1114). */
  trackStartedAt: number | null;
  /** Listener-time boundary at which progress freezes during station standby. */
  trackPausedAt: number | null;
  /** Whether the station is configured to serve `/stream.opus`, null before the
   *  first poll. The SETTING, not a live mount probe: it needs a mixer restart,
   *  so it can read true while the mount still 404s (issue #1300). */
  opusEnabled: boolean | null;
  /** Station IANA timezone, or null before the first poll. Render on-air
   *  timestamps in this zone so they match what the DJ speaks (issue #418). */
  timezone: string | null;
  locale: StationLocale;
  /** How far this listener sits behind the live edge, in ms: `bufferMs`, less
   *  whatever the player skipped of a woken station's stale silence (#2072). */
  leadMs: number;
  /** How far a fresh connection sits behind the live edge, in ms: the
   *  station's stream.bufferSeconds clamped to 0–60s, 0 before the first
   *  payload. */
  bufferMs: number;
  /** The controller's epoch, anchored from /now-playing's serverTimeMs. Listener
   *  surfaces read elapsed time from it, never from the browser's Date.now(). */
  stationClock: StationClock;
}

export interface StationFeedOptions {
  /** Ms of the buffer the player skipped on its current connection (#2072):
   *  that listener sits this much nearer the live edge than `bufferMs`. */
  leadTrimMs?: number;
}

const EMPTY_STATE: StationState = { upcoming: [], history: [] };
const EMPTY_SESSION: SessionPayload = { session: null, messages: [] };
const OFFLINE_CONFIRM_POLLS = 4;
const SESSION_TIMEOUT_MS = 15_000;

// Returning `prev` skips the re-render, so a quiet poll tick costs nothing.
// Server JSON keeps stable key order, so the stringify compare is reliable.
function setIfChanged<T>(setter: Dispatch<SetStateAction<T>>, next: T): void {
  setter(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
}

/** The feed's copy of a /state payload. `streamIdleWindow` is published as
 *  ages, so it differs on every poll once the controller has paused: kept, it
 *  would defeat setIfChanged and re-render every feed consumer every 5s.
 *  Nothing renders it, and the player's skip reads /state fresh (#2072). */
export function feedState(st: StationState): StationState {
  if (!st || typeof st !== 'object') return st;
  const { streamIdleWindow: _ages, ...rest } = st;
  return rest;
}

/** How far ahead of now a `heardAt` is believed: a jingle's length plus the
 *  outgoing tail, with room to spare. The controller drops anything past 180 s. */
export const HEARD_MAX_AHEAD_MS = 180_000;

/** The on-air track's start on the live edge, from /state, as epoch ms, or NaN
 *  when /state can't say (another track, no stamp, a server clock skewed into
 *  the future). Prefers `heardAt`, when the track was first heard after a
 *  between-tracks jingle (#2519): the stamp is taken as the outgoing track's
 *  tail is fed, a tail and a jingle before the track is heard, so counting
 *  from it runs elapsed time and progress ahead and flips the title early.
 *  `heardAt` may sit in the future while the jingle plays; `startedAt` (capped
 *  at the server's now) still carries the skew check. */
export function serverTrackStartMs(
  npTitle: string | null | undefined,
  cur: { title?: string; startedAt?: string; heardAt?: string } | null | undefined,
  nowMs: number,
  outputStartedAt?: number,
): number {
  if (!npTitle || !cur || cur.title !== npTitle || !cur.startedAt) return NaN;
  const started = Date.parse(cur.startedAt);
  if (!Number.isFinite(started) || started > nowMs) return NaN;
  if (typeof outputStartedAt === 'number' && outputStartedAt > 0 && outputStartedAt <= nowMs) return outputStartedAt;
  if (cur.heardAt) {
    const heard = Date.parse(cur.heardAt);
    if (Number.isFinite(heard) && heard >= started && heard <= nowMs + HEARD_MAX_AHEAD_MS) return heard;
  }
  return started;
}

/** The station-standby share of the on-air clock, from /state `playbackTiming`:
 *  how long the idle gate has already held this airing, and where it is held
 *  now. `playbackTiming.startedAt` is `current.startedAt` plus the pauses, so
 *  only the difference is taken; the start itself stays serverTrackStartMs's
 *  (heard / measured output). Nothing to add on an older controller. */
export function idlePauseShift(
  startedAt: string | undefined,
  timing: StationState['playbackTiming'],
): { pausedForMs: number; pausedAt: number | null } {
  const stamped = startedAt ? Date.parse(startedAt) : NaN;
  if (!timing || !Number.isFinite(timing.startedAt) || !Number.isFinite(stamped)) return { pausedForMs: 0, pausedAt: null };
  return {
    pausedForMs: Math.max(0, timing.startedAt - stamped),
    pausedAt: timing.pausedAt != null && Number.isFinite(timing.pausedAt) ? timing.pausedAt : null,
  };
}

// 5s polling of /now-playing + /state + /session, paused while the tab is
// hidden (with an immediate refetch on return).
//
// The listener offset is the advertised stream.bufferSeconds, less what the
// player reports it skipped (leadTrimMs). Never measure it as
// `buffered.end − currentTime`: that reports only the demuxed window (2.25s
// against a true 22.5s offset), which flips every title ~20s early.
export function useStationFeed({ leadTrimMs = 0 }: StationFeedOptions = {}): StationFeed {
  const client = useStationClient();
  const stationClock = useMemo(() => createStationClock(), []);
  // The controller's epoch once a trustworthy sample landed, else the browser's.
  const stationNow = () => stationClock.nowMs() ?? Date.now();
  const [nowPlaying, setNowPlaying] = useState<NowPlayingTrack | null>(null);
  const [context, setContext] = useState<StationContext | null>(null);
  const [dj, setDj] = useState<DjState | null>(null);
  const [activeShow, setActiveShow] = useState<ActiveShow | null>(null);
  const [listeners, setListeners] = useState<ListenerCount | number | null>(null);
  const [streamOnline, setStreamOnline] = useState<boolean | null>(null);
  const [stream, setStream] = useState<StreamInfo | null>(null);
  const [llmTokens, setLlmTokens] = useState<number | null>(null);
  const [state, setState] = useState<StationState>(EMPTY_STATE);
  const [session, setSession] = useState<SessionPayload>(EMPTY_SESSION);
  const [trackStartedAt, setTrackStartedAt] = useState<number | null>(null);
  const [trackPausedAt, setTrackPausedAt] = useState<number | null>(null);
  const [opusEnabled, setOpusEnabled] = useState<boolean | null>(null);
  const [timezone, setTimezone] = useState<string | null>(null);
  const [locale, setLocale] = useState<StationLocale>('en-GB');
  const lastTrackKeyRef = useRef<string | null>(null);
  const offlinePollsRef = useRef(0);
  // Listener buffer depth in ms: the advertised buffer less the player's trim.
  // The polling effect and hold timers read the refs, so they never
  // re-subscribe when the buffer arrives; the state mirrors are for consumers.
  // 0 until the first payload lands, degrading to live-edge behaviour rather
  // than guessing an offset.
  const bufferMsRef = useRef(0);
  const [bufferMs, setBufferMs] = useState(0);
  const trimMsRef = useRef(0);
  const leadMsRef = useRef(0);
  const [leadMs, setLeadMs] = useState(0);
  // Holds a track whose metadata has arrived but whose audio hasn't reached
  // this listener yet, until it's audible.
  const promoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Same for the DJ's spoken lines (#1382), stamped with the live-edge air
  // time. Raw payload in a ref, filtered copy in state.
  const rawSessionRef = useRef<SessionPayload>(EMPTY_SESSION);
  const voiceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // /session outlives its tick (it is fetched after the critical feed lands),
    // so it needs its own abort: the tick's signal is aborted when it settles.
    let sessionRequest: AbortController | null = null;
    let stopped = false;
    // A trim moves this listener nearer the live edge (#2072). The track clock
    // shifts with it now, and the poll restarts below, so a held track switch
    // and held lines are re-derived at once rather than on the next 5s tick.
    const trimMs = Math.max(0, leadTrimMs);
    const trimmed = trimMs !== trimMsRef.current;
    // Re-derive the visible feed and re-arm for the next line to become
    // audible. Runs on every poll and on its own timer, so a held line lands on
    // time rather than on the 5s poll grid.
    const applySession = () => {
      const raw = rawSessionRef.current;
      const now = stationNow();
      const { visible, nextChangeMs } = splitAudibleTurns(raw.messages, leadMsRef.current, now);
      setIfChanged(setSession, { session: raw.session, messages: visible });
      if (voiceTimerRef.current) clearTimeout(voiceTimerRef.current);
      voiceTimerRef.current = nextChangeMs == null
        ? null
        : setTimeout(applySession, Math.max(0, nextChangeMs - now));
    };
    if (trimmed) {
      trimMsRef.current = trimMs;
      const next = Math.max(0, bufferMsRef.current - trimMs);
      const delta = next - leadMsRef.current;
      leadMsRef.current = next;
      setLeadMs(next);
      setTrackStartedAt(prev => (prev == null ? prev : prev + delta));
      setTrackPausedAt(prev => (prev == null ? prev : prev + delta));
      applySession();
    }
    const tick = async (signal: AbortSignal) => {
      try {
        // The hero only needs now-playing + state. AIR/session history is
        // deliberately fetched after those critical responses land so a slow
        // session endpoint cannot delay the first visible track by becoming the
        // slowest member of one Promise.all().
        const stateStartedAt = performance.now();
        const [npRes, stRes] = await Promise.all([
          client.nowPlaying({ signal }),
          client.state({ signal }),
        ]);
        if (signal.aborted) return;
        const receivedMono = performance.now();
        stationClock.sample(npRes.serverTimeMs, stateStartedAt, receivedMono);
        const now = stationNow();
        const np = npRes.nowPlaying;
        // Clamped to 0–60s: a bad value parks the clock in the far future or
        // winds it back past the track start.
        const bufSec = npRes.stream?.bufferSeconds;
        if (typeof bufSec === 'number' && Number.isFinite(bufSec)) {
          bufferMsRef.current = Math.min(Math.max(bufSec, 0), MAX_LEAD_SECONDS) * 1000;
          setBufferMs(bufferMsRef.current);
          leadMsRef.current = Math.max(0, bufferMsRef.current - trimMsRef.current);
          setLeadMs(leadMsRef.current);
        }
        const trackKey = np ? `${np.title}\u0000${np.artist}` : null;
        // Prefer the queue's start time over "first seen by this client": a tab
        // hidden at the transition would stamp Date.now() mid-track. Guarded to
        // the matching track and to plausible values; a server clock skewed into
        // the future falls back to first-seen.
        const cur = (stRes as StationState & { current?: { title?: string; startedAt?: string; heardAt?: string } }).current;
        const liveStart = serverTrackStartMs(np?.title, cur, now, np?.outputStartedAt);
        // Progress excludes station standby: an idle pause moves the origin on
        // by its length and freezes the clock at the pause boundary.
        const { pausedForMs, pausedAt: serverPause } = Number.isFinite(liveStart)
          ? idlePauseShift(cur?.startedAt, stRes.playbackTiming)
          : { pausedForMs: 0, pausedAt: null };
        const serverStart = liveStart + pausedForMs;
        // Shift into listener-time: serverStart is the live edge, and the audio
        // reaches this listener leadMs later (issue #1114).
        const leadMs = leadMsRef.current;
        const audibleAt = Number.isFinite(serverStart) ? serverStart + leadMs : now;

        if (trackKey !== lastTrackKeyRef.current) {
          const commit = () => {
            promoteTimerRef.current = null;
            lastTrackKeyRef.current = trackKey;
            setTrackStartedAt(trackKey != null ? audibleAt : null);
            setTrackPausedAt(trackKey != null && serverPause != null ? serverPause + leadMs : null);
            setIfChanged(setNowPlaying, np);
          };
          const wait = audibleAt - now;
          // Promote immediately when the audio is already out (wait <= 0), when
          // the stream drops, or on the first payload (a cold load has no
          // earlier track to keep showing).
          if (wait <= 0 || trackKey == null || lastTrackKeyRef.current == null) {
            if (promoteTimerRef.current) clearTimeout(promoteTimerRef.current);
            commit();
          } else {
            // Re-armed on every poll while the switch is pending, so the wait
            // is recomputed against the freshest server stamp.
            if (promoteTimerRef.current) clearTimeout(promoteTimerRef.current);
            promoteTimerRef.current = setTimeout(commit, wait);
          }
        } else {
          setTrackPausedAt(serverPause != null ? serverPause + leadMs : null);
          if (Number.isFinite(serverStart)) {
            // Accept measured corrections even inside the queue estimate tolerance.
            const measured = liveStart === np?.outputStartedAt;
            setTrackStartedAt(prev =>
              !measured && prev != null && Math.abs(audibleAt - prev) <= 2500 ? prev : audibleAt,
            );
          }
          // Metadata enrichment (genres, bpm, cover) lands on later polls for a
          // track already on air, so keep taking it.
          setIfChanged(setNowPlaying, np);
        }
        setIfChanged(setContext, npRes.context);
        if (npRes.dj) setIfChanged<DjState | null>(setDj, npRes.dj);
        setIfChanged(setActiveShow, npRes.activeShow ?? npRes.context?.activeShow ?? null);
        if (npRes.listeners != null) setIfChanged<ListenerCount | number | null>(setListeners, npRes.listeners);
        if (typeof npRes.streamOnline === 'boolean') {
          if (npRes.streamOnline) {
            offlinePollsRef.current = 0;
            setStreamOnline(true);
          } else {
            offlinePollsRef.current += 1;
            if (offlinePollsRef.current >= OFFLINE_CONFIRM_POLLS) setStreamOnline(false);
          }
        }
        // Only an explicit boolean counts: an older controller omits the key,
        // and "unknown" must not read as "on".
        if (npRes.stream) setIfChanged<StreamInfo | null>(setStream, npRes.stream);
        if (typeof npRes.stream?.opusEnabled === 'boolean') {
          setIfChanged<boolean | null>(setOpusEnabled, npRes.stream.opusEnabled);
        }
        if (typeof npRes.llmTokens === 'number') setIfChanged<number | null>(setLlmTokens, npRes.llmTokens);
        if (typeof npRes.timezone === 'string' && npRes.timezone) setTimezone(npRes.timezone);
        if (npRes.locale === 'en-US' || npRes.locale === 'en-GB') setLocale(npRes.locale);
        setIfChanged(setState, feedState(stRes));

        // Session/AIR is below the fold and not part of first-paint identity.
        // Fetch it only after the critical feed has committed; failures remain
        // isolated so they cannot discard a successful now-playing update.
        if (!sessionRequest) {
          const request = new AbortController();
          sessionRequest = request;
          const timeout = setTimeout(() => request.abort(), SESSION_TIMEOUT_MS);
          void client.session({ signal: request.signal }).then(seRes => {
            if (!stopped && seRes && Array.isArray(seRes.messages)) {
              rawSessionRef.current = seRes;
              applySession();
            }
          }).catch(() => {}).finally(() => {
            clearTimeout(timeout);
            sessionRequest = null;
          });
        }
      } catch {
        // Keep the last known song through transient failures. HTTP errors are
        // not empty broadcast metadata, and a failed request must never erase it.
      }
    };
    const stopPolling = pollAsyncWhileVisible(tick, 5000);
    return () => {
      stopped = true;
      sessionRequest?.abort();
      stopPolling();
      // A held track switch (or a held spoken line) must not land after teardown.
      if (promoteTimerRef.current) {
        clearTimeout(promoteTimerRef.current);
        promoteTimerRef.current = null;
      }
      if (voiceTimerRef.current) {
        clearTimeout(voiceTimerRef.current);
        voiceTimerRef.current = null;
      }
    };
  }, [client, leadTrimMs]);

  return { nowPlaying, context, dj, activeShow, listeners, streamOnline, stream, llmTokens, state, session, trackStartedAt, trackPausedAt, opusEnabled, timezone, locale, leadMs, bufferMs, stationClock };
}
