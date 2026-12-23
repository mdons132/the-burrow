/**
 * The parents' wall settings, whether the wall may add events (run ISA
 * wall-kit, ISC-144): lane H's file, one section of
 * /wall-settings (WallSettings.tsx). A parent signed in on a phone sees
 * whether the wall's own calendar account is ready, turns "the wall may add
 * events" on or off, and asks for the account to be checked now. Nothing in it
 * is reachable from the wall; the routes it calls answer a parent alone.
 */
import { useEffect, useState } from 'react';
import { call, type CalendarWallState } from '../../api.ts';
import type { WallSettingsSectionProps } from './sections.ts';

export const READY: boolean = true;

/** The wall account's state in words, as a parent reads it. */
export const WRITER_WORDS: Readonly<Record<CalendarWallState['writer']['state'], string>> = {
  not_set_up: 'Not set up. The wall cannot add events.',
  unchecked: 'Set up, not checked yet. Tap Check now.',
  ready: 'Ready.',
  refused: 'Refused. The wall cannot add events.',
  busy: 'The calendar service was busy at the last check. Try Check now in a minute.',
};

const BASE = '/api/m/calendar/wall';

export function CalendarSection(_props: WallSettingsSectionProps) {
  const [view, setView] = useState<CalendarWallState | null>(null);
  const [busy, setBusy] = useState(false);
  const [words, setWords] = useState('');
  useEffect(() => {
    call<CalendarWallState>(BASE).then(setView, () => setWords('The Burrow could not be reached. Try again.'));
  }, []);
  const run = async (work: () => Promise<CalendarWallState>) => {
    setBusy(true);
    setWords('');
    try {
      setView(await work());
    } catch {
      setWords('That did not go through. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card wall-settings-calendar" aria-label="Adding events at the wall">
      <h1 className="page-title">Adding events at the wall</h1>
      <p>Anyone with a family PIN can add an event to the family calendar from the kitchen wall. It never writes to the work calendar.</p>
      {view ? (
        <>
          <h2>The wall's calendar account</h2>
          <p role="status"><b>{WRITER_WORDS[view.writer.state]}</b>{view.writer.reason ? ` ${view.writer.reason}` : ''}</p>
          <button type="button" className="btn btn-quiet" disabled={busy}
            onClick={() => void run(() => call<CalendarWallState>(`${BASE}/check`, { method: 'POST', body: '{}' }))}>Check now</button>
          <h2>The wall may add events</h2>
          <p>
            {view.switch_on ? 'On.' : 'Off.'}{' '}
            {view.allowed ? `It can add ${view.left_this_hour} more this hour.` : view.switch_on ? view.why_not ?? '' : ''}
          </p>
          {view.not_sure > 0 ? <p>{view.not_sure === 1 ? 'One add is' : `${view.not_sure} adds are`} still being checked.</p> : null}
          <button type="button" className="btn" aria-pressed={view.switch_on} disabled={busy}
            onClick={() => void run(() => call<CalendarWallState>(`${BASE}/switch`, { method: 'POST', body: JSON.stringify({ on: !view.switch_on }) }))}>
            {view.switch_on ? 'Turn it off' : 'Turn it on'}
          </button>
        </>
      ) : null}
      {words ? <p role="alert">{words}</p> : null}
    </section>
  );
}
