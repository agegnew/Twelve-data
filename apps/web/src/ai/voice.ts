// Voice mode for Ask Trace: speak a question, hear the answer, then Trace listens again (hands-free).
// Listening uses the browser's speech recognition (instant, streamed, no upload). Answers are spoken by Fish Audio
// through /api/v1/voice/speech, sentence by sentence so the first words play while the rest is generated; any chunk
// the server cannot voice falls back to the browser's own voice.
// The microphone is open only while Trace is listening, never while it speaks (so it cannot hear itself). To cut an
// answer short, the person taps the button (or presses Space): Trace stops at once and listens.
import { create } from 'zustand';
import { useWorkspace, warmAgentSnapshot } from '../state/workspace.ts';
import { ask, stopAsking, useAsk } from './askStore.ts';

export type VoicePhase = 'off' | 'idle' | 'listening' | 'thinking' | 'speaking';

interface VoiceState {
  phase: VoicePhase;
  /** Live transcript while listening; the question while thinking. */
  transcript: string;
  note: string | null;
  tts: 'fish_audio' | 'browser' | null;
}

export const useVoice = create<VoiceState>(() => ({ phase: 'off', transcript: '', note: null, tts: null }));
const set = (p: Partial<VoiceState>) => useVoice.setState(p);
const phase = () => useVoice.getState().phase;

// ------------------------------------------------------------------------------------------------ text to speech

/** Markdown answer → text that reads well aloud. Decimals are kept intact. */
export function speakable(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(\S(?:[^\n]*?\S)?)\1/g, '$2')
    .replace(/\b([A-Z]{2,5})\/([A-Z]{2,5})\b/g, '$1 $2')
    .replace(/\s*\|\s*/g, ', ')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\.(\s*\.)+/g, '.')
    .replace(/([:;,])\./g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const FIRST_CHUNK = 160;
const CHUNK = 320;
const MAX_SPOKEN = 1600;

/** Sentence chunks: a short first one (fast start), then larger ones. Splits only at punctuation + space. */
export function speechChunks(text: string): string[] {
  let rest = text.slice(0, MAX_SPOKEN);
  if (text.length > MAX_SPOKEN) rest = rest.slice(0, Math.max(rest.lastIndexOf('. ') + 1, rest.lastIndexOf(' ')));
  const sentences = rest.split(/(?<=[.!?])\s+/).flatMap((s) => hardSplit(s.trim(), CHUNK)).filter(Boolean);
  const out: string[] = [];
  for (const s of sentences) {
    const last = out.at(-1);
    // The first chunk stays one sentence (only a very short one takes a companion), so the first words come quickly.
    const fits = last !== undefined && (out.length === 1 ? last.length < 40 && last.length + 1 + s.length <= FIRST_CHUNK : last.length + 1 + s.length <= CHUNK);
    if (fits) out[out.length - 1] = `${last} ${s}`;
    else out.push(s);
  }
  return out;
}

function hardSplit(s: string, max: number): string[] {
  const parts: string[] = [];
  while (s.length > max) {
    const cut = s.lastIndexOf(' ', max);
    const at = cut > max / 2 ? cut : max;
    parts.push(s.slice(0, at).trim());
    s = s.slice(at).trim();
  }
  if (s) parts.push(s);
  return parts;
}

let token = 0;
let current: HTMLAudioElement | null = null;
let interrupt: (() => void) | null = null;
/** The reply being spoken and the chunk it is on. */
let progress: { chunks: string[]; i: number } | null = null;

const speechUrl = (t: string) => `/api/v1/voice/speech?text=${encodeURIComponent(t)}`;

function serverAudio(t: string): HTMLAudioElement | null {
  if (useVoice.getState().tts !== 'fish_audio') return null;
  const a = new Audio();
  a.preload = 'auto';
  a.src = speechUrl(t);
  return a;
}

function playAudio(a: HTMLAudioElement): Promise<void> {
  return new Promise((resolve, reject) => {
    current = a;
    interrupt = resolve;
    a.onended = () => resolve();
    a.onerror = () => reject(new Error('audio'));
    a.play().catch(reject);
  });
}

function browserSay(t: string): Promise<void> {
  return new Promise((resolve) => {
    if (typeof speechSynthesis === 'undefined') return resolve();
    const u = new SpeechSynthesisUtterance(t);
    u.rate = 1.05;
    u.onend = () => resolve();
    u.onerror = () => resolve();
    interrupt = resolve;
    speechSynthesis.speak(u);
  });
}

/**
 * Speaks text in sentence chunks. The first chunk starts generating at once; playback waits for `after` (a filler
 * phrase still playing), so the two overlap instead of queueing.
 */
export function speak(text: string, after?: Promise<void>): Promise<void> {
  return speakChunks(speechChunks(speakable(text)), after);
}

async function speakChunks(chunks: string[], after?: Promise<void>): Promise<void> {
  const my = ++token;
  const state = { chunks, i: 0 };
  progress = state;
  let next = chunks[0] ? serverAudio(chunks[0]) : null;
  if (after) await after;
  for (let i = 0; i < chunks.length && my === token; i++) {
    state.i = i;
    const audio = next;
    next = chunks[i + 1] ? serverAudio(chunks[i + 1]!) : null; // generate the next chunk while this one plays
    if (audio) {
      try {
        await playAudio(audio);
        continue;
      } catch {
        if (my !== token) break;
      }
    }
    await browserSay(chunks[i]!);
  }
  if (next) next.src = '';
  if (progress === state) progress = null;
}

/** Stops the voice. Returns what was left to say (the cut sentence included), if anything. */
export function stopSpeaking(): string[] | null {
  token++;
  const left = progress && progress.i < progress.chunks.length ? progress.chunks.slice(progress.i) : null;
  progress = null;
  if (current) {
    current.pause();
    current.src = '';
    current = null;
  }
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  interrupt?.();
  interrupt = null;
  return left;
}

// ------------------------------------------------------------------------------------------------ listening

/* eslint-disable @typescript-eslint/no-explicit-any */
type Recognizer = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; abort(): void; onresult: any; onerror: any; onend: any };
const Recognition: (new () => Recognizer) | undefined =
  typeof window === 'undefined' ? undefined : ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition);

export const canListen = Recognition !== undefined;
/** Silence after the last recognised words that ends the question. */
const END_OF_SPEECH_MS = 800;
/** Listening with nothing said for this long goes back to "Tap to talk" (and frees the microphone). */
const IDLE_MS = 30_000;

let rec: Recognizer | null = null;
let texts: string[] = [];
/** Where this recognizer session's result 0 sits in `texts` (a new session restarts its own numbering). */
let offset = 0;
let quiet: ReturnType<typeof setTimeout> | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
let restarts = 0;

const listening = () => phase() === 'listening';

function openMic(): void {
  if (rec || !Recognition) return;
  // A new session numbers its results from 0 again: keep what was already heard of this question.
  offset = texts.length;
  const born = performance.now();
  const r = new Recognition();
  r.lang = navigator.language || 'en-US';
  r.interimResults = true;
  r.continuous = true;
  r.onresult = (e: any) => {
    if (rec !== r || !listening()) return;
    restarts = 0;
    for (let i = e.resultIndex; i < e.results.length; i++) texts[offset + i] = e.results[i][0].transcript;
    texts.length = offset + e.results.length;
    onWords(Boolean(e.results[e.results.length - 1]?.isFinal));
  };
  r.onerror = (e: any) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      set({ phase: 'idle', note: 'Microphone access is blocked. Allow it for this site, then tap the microphone again.' });
    } else if (e.error === 'network') set({ note: 'Speech recognition needs a connection. Type your question instead.' });
  };
  r.onend = () => {
    if (rec !== r) return;
    rec = null;
    // Browsers end a session after a pause; reopen at once while still listening. Only sessions that die
    // instantly count as failures.
    if (performance.now() - born > 2000) restarts = 0;
    if (listening() && restarts++ < 5) setTimeout(() => listening() && openMic(), restarts > 1 ? 400 : 0);
  };
  rec = r;
  try {
    r.start();
  } catch {
    rec = null;
  }
}

/** Closes the microphone (Trace is about to think or speak, or voice is off). */
function closeMic(): void {
  if (quiet) clearTimeout(quiet);
  if (idle) clearTimeout(idle);
  quiet = idle = null;
  const r = rec;
  rec = null;
  r?.abort();
}

const heardText = () => texts.join(' ').replace(/\s+/g, ' ').trim();

function onWords(final: boolean): void {
  if (idle) clearTimeout(idle);
  if (quiet) clearTimeout(quiet);
  set({ transcript: heardText() });
  quiet = setTimeout(finishListening, final ? END_OF_SPEECH_MS : END_OF_SPEECH_MS + 300);
}

/** Starts taking a question (hands-free: also called after each answer, and when the person cuts Trace short). */
export function listen(): void {
  if (!Recognition) {
    set({ note: 'This browser cannot listen. Use Chrome, Edge or Safari, or type your question.' });
    return;
  }
  stopSpeaking();
  if (phase() === 'thinking') stopAsking();
  texts = [];
  offset = 0;
  set({ phase: 'listening', transcript: '', note: null });
  restarts = 0;
  openMic();
  warmAgentSnapshot(); // capture the chart while the person talks
  if (idle) clearTimeout(idle);
  idle = setTimeout(() => {
    if (listening() && !heardText()) goIdle();
  }, IDLE_MS);
}

function goIdle(): void {
  closeMic();
  set({ phase: 'idle', transcript: '' });
}

/** Ends listening now; what was heard so far is sent. */
export function finishListening(): void {
  if (!listening()) return;
  const said = heardText();
  closeMic();
  texts = [];
  if (!said) return goIdle();
  void converse(said);
}

// Short acknowledgements, generated once per page in the same voice and kept as blobs: one plays the moment a
// question is sent, so the reply's own latency hides behind it.
const FILLERS = ['Let me look.', 'One sec.', 'Okay, checking.', 'Sure, looking now.'];
let fillers: string[] | null = null;
let fillerTurn = 0;

async function loadFillers(): Promise<void> {
  if (fillers || useVoice.getState().tts !== 'fish_audio') return;
  fillers = [];
  for (const f of FILLERS) {
    try {
      const r = await fetch(speechUrl(f), { credentials: 'same-origin' });
      if (r.ok) fillers.push(URL.createObjectURL(await r.blob()));
    } catch {
      /* a missing filler only costs the trick, never the answer */
    }
  }
}

function playFiller(): Promise<void> {
  const list = fillers ?? [];
  if (!list.length) return Promise.resolve();
  const a = new Audio(list[fillerTurn++ % list.length]);
  current = a;
  return new Promise((resolve) => {
    interrupt = resolve;
    a.onended = a.onerror = () => resolve();
    a.play().catch(() => resolve());
  });
}

/** Speaks a reply with the microphone closed; the person cuts it short with the button. */
async function sayReply(chunks: string[], after?: Promise<void>): Promise<void> {
  closeMic();
  set({ phase: 'speaking', transcript: '' });
  await speakChunks(chunks, after);
}

function afterSpeaking(): void {
  listen(); // hands-free: listen for the follow-up
}

async function converse(question: string): Promise<void> {
  set({ phase: 'thinking', transcript: question });
  let filler: Promise<void> | undefined;
  const early = setTimeout(() => {
    if (phase() === 'thinking') filler = playFiller();
  }, 250);
  await ask(question, { fast: true });
  clearTimeout(early);
  if (phase() !== 'thinking') return; // stopped meanwhile
  const id = useWorkspace.getState().investigation?.id;
  const last = id ? useAsk.getState().threads[id]?.at(-1) : undefined;
  const reply = last?.kind === 'answer' ? last.response.answer : last?.kind === 'problem' ? last.text : '';
  if (reply.trim()) await sayReply(speechChunks(speakable(reply)), filler);
  if (phase() === 'speaking') afterSpeaking();
}

// ------------------------------------------------------------------------------------------------ mode

async function loadStatus(): Promise<void> {
  if (useVoice.getState().tts) return;
  try {
    const r = await fetch('/api/v1/voice/status', { credentials: 'same-origin' });
    set({ tts: r.ok && (await r.json()).tts === 'fish_audio' ? 'fish_audio' : 'browser' });
  } catch {
    set({ tts: 'browser' });
  }
}

/** Stops whatever is happening (listening, thinking, speaking) and waits for a tap. */
export function stopVoice(): void {
  const was = phase();
  stopSpeaking();
  if (was === 'thinking') stopAsking();
  if (was !== 'off') goIdle();
}

/** Cuts Trace short (or skips the wait) and listens for the next question at once. */
export function interruptAndListen(): void {
  if (phase() === 'off') return;
  listen();
}

export function setVoiceMode(on: boolean): void {
  if (on) {
    void loadStatus().then(loadFillers);
    set({ phase: 'idle', note: null, transcript: '' });
    listen();
  } else {
    stopVoice();
    set({ phase: 'off', transcript: '', note: null });
  }
}
