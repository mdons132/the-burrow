/**
 * Adding an event at the wall (run ISA wall-kit F7, ISC-61,
 * ISC-62, ISC-64, ISC-68, ISC-117, ISC-119, ISC-141, ISC-146; approved mockup
 * beats-5-add-event): lane H's file. `AddEventButton` sits in THE DAY's bar;
 * it opens THE DAY's add page, which draws `WallAddEvent` and calls `onDone`
 * to go back to the page it came from.
 *
 * Who (a family PIN), What (the wall's keyboard), Day (its day picker), Time
 * (its time picker), then Save. The page reads a save's `state`, never its
 * HTTP status: saved draws the event with who added it, "not sure yet" draws
 * no event and keeps checking by the same key, and "not saved" says why and
 * keeps what was written so Try again sends the same key (one event, never
 * two). An event the wall added can be changed or removed from the same page,
 * behind the PIN of the person who added it or a parent's.
 *
 * Each person on Who is drawn by the person mark (people/PersonMark.tsx): the
 * face a parent chose for them, from the panel the shell hands the faces
 * provider, or their letter when none is chosen or it would not load.
 *
 * While the page is open it holds the wall (`useWallHold`), so the wall never
 * reloads itself under someone typing. The PIN's session lives in memory only
 * and is closed when the page goes.
 */
import { useEffect, useRef, useState } from 'react';
import type { WallPanel } from '../../contract.ts';
import { useWallHold } from '../../hold.ts';
import { DayPicker } from '../../kit/DayPicker.tsx';
import { Keyboard } from '../../kit/Keyboard.tsx';
import { NumberPad } from '../../kit/NumberPad.tsx';
import { dayAfter } from '../../kit/pickers.ts';
import { TimePicker } from '../../kit/TimePicker.tsx';
import { EventPeople } from '../../people/EventPeople.tsx';
import { PersonMark } from '../../people/PersonMark.tsx';
import { wallToday } from '../month.ts';
import { wallCalls, type WallPerson } from './calls.ts';
import { FaceChips } from './FaceChips.tsx';
import {
  blocked, draftOf, EMPTY_DRAFT, eventBody, eventWhen, failureOf, HEADLINES, LOST_WORDS, newSheetKey, outcomeOf, STEP_NAMES, STEPS,
  stepState, TITLE_MAX, UNDO_SECONDS, whenWords, DAYS_AHEAD, type Answer, type Draft, type Step, type WallEvent,
} from './flow.ts';
import './wall-add-event.css';

export const READY: boolean = true;

export type WallAddEventProps = { panel: WallPanel; onDone: () => void };

type Session = { token: string; parent: boolean };
type Did = 'add' | 'change' | 'remove';
type Phase =
  | { kind: 'step'; step: Step }
  | { kind: 'list' }
  | { kind: 'choose' }
  | { kind: 'confirm' }
  | { kind: 'busy'; words: string }
  /** `id` is the event a change or a removal was for, so Try again aims at it (an Undo's target is the add, never `target`). */
  | { kind: 'result'; answer: Answer; did: Did; id?: string };

/** How often an open PIN session is kept alive while someone is using the page. */
const TOUCH_EVERY_MS = 20_000;

export function WallAddEvent({ onDone }: WallAddEventProps) {
  useWallHold(true, 'adding an event');
  const today = wallToday(Date.now());
  const [people, setPeople] = useState<WallPerson[] | null>(null);
  const [person, setPerson] = useState<WallPerson | null>(null);
  const [pin, setPin] = useState('');
  const [pinWords, setPinWords] = useState('');
  const [waitUntil, setWaitUntil] = useState(0);
  const [session, setSession] = useState<Session | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [key, setKey] = useState(() => newSheetKey());
  const [target, setTarget] = useState<WallEvent | null>(null);
  const [added, setAdded] = useState<WallEvent[] | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'step', step: 'who' });
  const [note, setNote] = useState('');
  const [clock, setClock] = useState(() => Date.now());
  const touched = useRef(0);
  const open = useRef<Session | null>(null);
  open.current = session;
  const personIdRef = useRef<string | null>(null);
  personIdRef.current = person?.id ?? null;
  const pinSeq = useRef(0);
  const pendingRetry = useRef<{ did: Did; id?: string } | null>(null);

  useEffect(() => {
    let live = true;
    wallCalls.people().then((answer) => { if (live) setPeople(answer.people); }, () => { if (live) setNote('The wall could not read the family. Try again in a minute.'); });
    return () => { live = false; };
  }, []);
  // The PIN's session goes with the page. Closing it is a courtesy: it ends by itself a minute after its last use.
  useEffect(() => () => { const s = open.current; if (s) wallCalls.close(s.token).catch(() => undefined); }, []);
  // Undo stands for ten seconds from when a saved add is shown (the mockup's bar).
  const savedId = phase.kind === 'result' && phase.did === 'add' && phase.answer.state === 'saved' ? phase.answer.id : null;
  const [undoEnds, setUndoEnds] = useState(0);
  useEffect(() => { if (savedId) setUndoEnds(Date.now() + UNDO_SECONDS * 1000); }, [savedId]);
  // One clock for the PIN's wait and the Undo countdown, ticking only while either still runs.
  useEffect(() => {
    const until = Math.max(waitUntil, undoEnds);
    if (until <= Date.now()) return;
    const timer = window.setInterval(() => {
      setClock(Date.now());
      if (Date.now() >= until) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [waitUntil, undoEnds]);

  /** Keeps the PIN's session open while someone works the page. */
  const used = () => {
    const s = open.current;
    if (!s || Date.now() - touched.current < TOUCH_EVERY_MS) return;
    touched.current = Date.now();
    // A session that has already ended is found at Save, which asks for the PIN again.
    wallCalls.touch(s.token).catch(() => undefined);
  };
  const edit = (next: Draft) => { used(); setDraft(next); };

  const pinOf = async (value: string) => {
    if (!person) return;
    const requestedFor = person.id;
    const seq = ++pinSeq.current;
    const stale = () => seq !== pinSeq.current || personIdRef.current !== requestedFor;
    setPinWords('Checking…');
    try {
      const answer = await wallCalls.openPin(requestedFor, value);
      if (stale()) return;
      setPin('');
      if (answer.state !== 'open') {
        setWaitUntil(Date.now() + answer.wait_seconds * 1000);
        setPinWords(answer.state === 'wait' ? `Take a breath. Try again in ${answer.wait_seconds} seconds.` : 'That PIN did not match. Try again.');
        return;
      }
      touched.current = Date.now();
      const nextSession = { token: answer.wall_session, parent: answer.parent };
      open.current = nextSession;
      setSession(nextSession);
      setPinWords('');
      const pending = pendingRetry.current;
      if (pending) {
        pendingRetry.current = null;
        void send(pending.did, pending.id, nextSession);
        return;
      }
      setPhase(target ? { kind: 'choose' } : { kind: 'step', step: 'what' });
    } catch {
      if (stale()) return;
      setPin('');
      setPinWords('The wall could not reach the Burrow. Try again.');
    }
  };

  const send = async (did: Did, id = target?.id, sessionOverride?: Session) => {
    const s = sessionOverride ?? open.current;
    if (!s) return;
    setPhase({ kind: 'busy', words: did === 'remove' ? 'Removing…' : 'Saving…' });
    try {
      const answer = did === 'add' ? await wallCalls.add(s.token, { key, ...eventBody(draft) })
        : did === 'change' ? await wallCalls.change(s.token, id!, eventBody(draft))
          : await wallCalls.remove(s.token, id!);
      pendingRetry.current = null;
      setPhase({ kind: 'result', answer, did, id });
    } catch (error) {
      const failed = failureOf(error);
      if ('state' in failed) setPhase({ kind: 'result', answer: failed, did, id });
      else if ('pin' in failed) {
        open.current = null;
        setSession(null);
        pendingRetry.current = { did, id };
        setPinWords(failed.pin);
        setPhase({ kind: 'step', step: 'who' });
      } else if ('lost' in failed) setPhase({ kind: 'result', answer: { state: 'not_sure', id: id ?? '', words: LOST_WORDS[did] }, did, id });
      else setPhase({ kind: 'result', answer: { state: did === 'add' ? 'not_saved' : did === 'change' ? 'not_changed' : 'not_removed', id: id ?? '', words: failed.words }, did, id });
    }
  };

  const undo = (answer: Answer) => send('remove', answer.id);

  const another = () => {
    pendingRetry.current = null;
    setDraft(EMPTY_DRAFT);
    setKey(newSheetKey());
    setTarget(null);
    setPhase({ kind: 'step', step: session ? 'what' : 'who' });
  };
  const showList = () => {
    pinSeq.current += 1;
    pendingRetry.current = null;
    setPhase({ kind: 'list' });
    setAdded(null);
    wallCalls.added().then((answer) => setAdded(answer.events), () => setNote('The wall could not read its events. Try again in a minute.'));
  };
  const pick = (event: WallEvent) => {
    pinSeq.current += 1;
    pendingRetry.current = null;
    setTarget(event);
    setDraft(draftOf(event));
    setPhase(session ? { kind: 'choose' } : { kind: 'step', step: 'who' });
  };

  const step = phase.kind === 'step' ? phase.step : null;
  const stop = step ? blocked(step, draft, today) : null;
  const next = () => {
    if (!step || stop) return;
    used();
    if (step === 'time') { void send(target ? 'change' : 'add'); return; }
    setPhase({ kind: 'step', step: STEPS[STEPS.indexOf(step) + 1]! });
  };
  const back = () => {
    if (!step || step === 'who' || step === 'what') return setPhase(target && step === 'what' ? { kind: 'choose' } : { kind: 'step', step: 'who' });
    setPhase({ kind: 'step', step: STEPS[STEPS.indexOf(step) - 1]! });
  };

  if (phase.kind === 'result') return <WallAddResult phase={phase} draft={draft} undoLeft={Math.max(0, Math.ceil((undoEnds - clock) / 1000))} onDone={onDone} onAgain={() => void send(phase.did, phase.id)} onUndo={() => void undo(phase.answer)} onAnother={another} onList={showList} />;
  if (phase.kind === 'busy') return <section className="wall-add" aria-busy="true"><p className="wall-add-busy" role="status">{phase.words}</p></section>;

  const adder = person?.name ?? null;
  return (
    <section className="wall-add" aria-label={target ? 'Change or remove an event' : 'Add an event'}>
      <header className="wall-add-card">
        {/* Whose event it is, read from the title as the whole wall reads it: the faces it names, or the family's mark. */}
        <span className="wall-add-ring" data-faces=""><EventPeople title={draft.title} past={false} /></span>
        <div className="wall-add-what">
          <small>{target ? 'Changing an event' : 'The new event'}{step ? ` · step ${STEPS.indexOf(step) + 1} of 4, ${STEP_NAMES[step]}` : ''}</small>
          <strong className={draft.title ? '' : 'is-empty'}>{draft.title || 'What is it? · not yet'}</strong>
          <span>{phase.kind === 'list' ? 'Pick one the wall added' : whenWords(draft, step ?? 'time')}</span>
        </div>
        <div className="wall-add-by">
          <small>Added by</small>
          <span>{target?.added_by?.name ?? adder ?? 'PIN first'}</span>
        </div>
        <div className="wall-add-actions">
          {step && step !== 'who' ? <button type="button" className="wall-add-btn" onClick={back}>Back</button> : null}
          <button type="button" className="wall-add-btn" onClick={onDone}>Cancel</button>
          {step && step !== 'who' ? (
            <button type="button" className="wall-add-btn is-go" disabled={!!stop} onClick={next}>{step === 'time' ? 'Save' : 'Next'}</button>
          ) : null}
        </div>
      </header>
      {step ? (
        <ol className="wall-add-steps" aria-label="Steps">
          {STEPS.map((each) => <li key={each} data-state={stepState(each, step)}><b>{STEP_NAMES[each]}</b> {stepState(each, step)}</li>)}
          {stop ? <li className="wall-add-stop" role="status">{stop}</li> : null}
        </ol>
      ) : null}
      <div className="wall-add-body">
        {phase.kind === 'list' ? <AddedList events={added} note={note} onPick={pick} onBack={() => setPhase({ kind: 'step', step: 'who' })} />
          : phase.kind === 'choose' ? <Choose title={target?.title ?? ''} onChange={() => setPhase({ kind: 'step', step: 'what' })} onRemove={() => setPhase({ kind: 'confirm' })} />
            : phase.kind === 'confirm' ? <Confirm title={target?.title ?? ''} onRemove={() => void send('remove')} onKeep={() => setPhase({ kind: 'choose' })} />
              : step === 'who' ? (
                <div className="wall-add-who">
                  <div className="wall-add-people" role="group" aria-label="Who is adding it?">
                    <span className="wall-kit-ask">{target ? 'Who added it, or a parent?' : 'Who is adding it?'}</span>
                    <div className="wall-add-faces">
                      {(people ?? []).map((one) => (
                        <button type="button" key={one.id} className={`wall-add-face${person?.id === one.id ? ' is-on' : ''}`} aria-pressed={person?.id === one.id}
                          onClick={() => { pinSeq.current += 1; setPerson(one); setPin(''); setPinWords(''); }}>
                          <WhoMark person={one} />
                          <span>{one.name}{person?.id === one.id ? ' · picked' : ''}</span>
                        </button>
                      ))}
                    </div>
                    {people === null ? <p className="wall-add-note">{note || 'Reading the family…'}</p> : null}
                    {!target ? <button type="button" className="wall-add-btn is-wide" onClick={showList}>Change or remove one added here</button> : null}
                    <p className="wall-add-note">Your PIN puts your name on the event, so everyone knows who added it.</p>
                  </div>
                  {person ? (
                    <NumberPad value={pin} onChange={(value) => { setPin(value); setPinWords(''); }} onComplete={(value) => void pinOf(value)}
                      heading={`${person.name}, your PIN`} disabled={clock < waitUntil}
                      note={pinWords || 'After 3 wrong PINs the pad rests for 10 seconds.'} />
                  ) : <p className="wall-add-pick">Tap your name for your PIN.</p>}
                </div>
              )
                : step === 'what' ? (
                  <div className="wall-add-type">
                    <FaceChips title={draft.title} family={people ?? []} max={TITLE_MAX} onChange={(title) => edit({ ...draft, title })} />
                    <Keyboard value={draft.title} onChange={(title) => edit({ ...draft, title })} max={TITLE_MAX} label="Keyboard for the event's title" />
                  </div>
                )
                  : step === 'day' ? <DayPicker today={today} value={draft.day} last={dayAfter(today, DAYS_AHEAD)} onChange={(day) => edit({ ...draft, day })} />
                    : <TimePicker value={draft.time} onChange={(time) => edit({ ...draft, time })} />}
      </div>
    </section>
  );
}

/** Rows on one page of the list: four and the foot fit the body (668 px; five and the foot measured 691). */
const LIST_PAGE = 4;

function AddedList({ events, note, onPick, onBack }: { events: WallEvent[] | null; note: string; onPick: (event: WallEvent) => void; onBack: () => void }) {
  const [from, setFrom] = useState(0);
  const all = events ?? [];
  const shown = all.slice(from, from + LIST_PAGE);
  return (
    <div className="wall-add-list" role="group" aria-label="Events added at the wall">
      <span className="wall-kit-ask">Added here, from today on</span>
      {events === null ? <p className="wall-add-note">{note || 'Reading…'}</p> : events.length === 0 ? <p className="wall-add-note">Nothing added at the wall is coming up.</p> : null}
      {shown.map((event) => (
        <button type="button" key={event.id} className="wall-add-row" onClick={() => onPick(event)}>
          <strong>{event.title}</strong><span>{eventWhen(event)}{event.added_by ? ` · added by ${event.added_by.name}` : ''}</span>
        </button>
      ))}
      <div className="wall-add-list-foot">
        <button type="button" className="wall-add-btn" onClick={onBack}>Back to adding</button>
        {all.length > LIST_PAGE ? <p className="wall-add-note">{from + 1} to {from + shown.length} of {all.length}</p> : null}
        {from > 0 ? <button type="button" className="wall-add-btn" onClick={() => setFrom(from - LIST_PAGE)}>Earlier ones</button> : null}
        {from + LIST_PAGE < all.length ? <button type="button" className="wall-add-btn" onClick={() => setFrom(from + LIST_PAGE)}>Later ones</button> : null}
      </div>
    </div>
  );
}

function Choose({ title, onChange, onRemove }: { title: string; onChange: () => void; onRemove: () => void }) {
  return (
    <div className="wall-add-choose" role="group" aria-label={`Change or remove ${title}`}>
      <button type="button" className="wall-add-btn is-big" onClick={onChange}>Change it</button>
      <button type="button" className="wall-add-btn is-big" onClick={onRemove}>Remove it</button>
    </div>
  );
}

function Confirm({ title, onRemove, onKeep }: { title: string; onRemove: () => void; onKeep: () => void }) {
  return (
    <div className="wall-add-choose" role="group" aria-label="Remove it?">
      <p className="wall-add-ask">Remove “{title}” from the family calendar?</p>
      <button type="button" className="wall-add-btn is-big" onClick={onKeep}>Keep it</button>
      <button type="button" className="wall-add-btn is-big is-go" onClick={onRemove}>Remove it</button>
    </div>
  );
}

/** The screen a save, a change or a removal ends on, from its answer's state. */
export function WallAddResult({ phase, draft, undoLeft, onDone, onAgain, onUndo, onAnother, onList }: {
  phase: Extract<Phase, { kind: 'result' }>; draft: Draft; undoLeft: number;
  onDone: () => void; onAgain: () => void; onUndo: () => void; onAnother: () => void; onList: () => void;
}) {
  const { answer, did } = phase;
  const kind = outcomeOf(answer.state);
  const event = answer.event;
  const title = event?.title ?? draft.title;
  const when = event ? eventWhen(event) : whenWords(draft, 'time');
  return (
    <section className="wall-add wall-add-result" data-outcome={kind} aria-live="polite">
      <div className="wall-add-sheet">
        <small>{kind === 'good' ? 'On the family calendar' : kind === 'unsure' ? 'Checking the calendar' : 'Nothing changed on the calendar'}</small>
        <h2>{HEADLINES[answer.state]}</h2>
        <p className="wall-add-words">{answer.words}</p>
        {answer.state !== 'removed' && answer.state !== 'gone' ? (
          <div className="wall-add-kept">
            <small>{kind === 'good' ? 'The event' : 'What you wrote · kept here'}</small>
            <strong>{title}</strong>
            <span>{when}</span>
            {event?.added_by ? <span>Added by {event.added_by.name}</span> : null}
          </div>
        ) : null}
        <div className="wall-add-actions">
          <button type="button" className="wall-add-btn" onClick={onDone}>{kind === 'refused' ? 'Cancel' : 'Home'}</button>
          {kind === 'refused' || kind === 'unsure' ? <button type="button" className="wall-add-btn is-go" onClick={onAgain}>{kind === 'unsure' ? 'Check again' : 'Try again'}</button> : null}
          {answer.state === 'saved' && did === 'add' && undoLeft > 0 ? <button type="button" className="wall-add-btn" onClick={onUndo}>Undo · {undoLeft} more seconds</button> : null}
          {kind === 'good' && did === 'add' ? <button type="button" className="wall-add-btn" onClick={onAnother}>Add another</button> : null}
          {kind === 'good' && did !== 'add' ? <button type="button" className="wall-add-btn" onClick={onList}>Change another</button> : null}
        </div>
      </div>
    </section>
  );
}

/** THE DAY's bar control that opens the Add page. */
/** One person on Who, in a gold ring: the person mark draws her chosen face, or her letter when none is chosen. */
export function WhoMark({ person }: { person: Pick<WallPerson, 'id' | 'initial'> }) {
  return <b className="wall-add-mark" aria-hidden="true"><PersonMark shape="ring" id={person.id} initial={person.initial} /></b>;
}

export function AddEventButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="wall-page-btn wall-add-open" onClick={onOpen}>
      <svg className="wall-add-icon" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <rect x="7" y="10" width="34" height="31" rx="4" /><path d="M7 19h34M16 6v8M32 6v8M24 24v12M18 30h12" />
      </svg>
      <span>Add event</span>
    </button>
  );
}
