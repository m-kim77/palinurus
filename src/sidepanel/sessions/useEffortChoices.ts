// The thinking depth remembered per CLI and account (lib/native/effort-choice.ts), read once and kept as state.
import { useCallback, useEffect, useRef, useState } from 'react';
import { effortChoiceOf, loadEffortChoices, saveEffortChoices, withEffortChoice, type EffortChoices } from '../../lib/native/effort-choice';

export interface EffortChoiceControls {
  /** The depth chosen for the account of a CLI; '' is the CLI's own default. */
  get: (agent: string, accountId: string) => string;
  set: (agent: string, accountId: string, level: string) => void;
}

export function useEffortChoices(): EffortChoiceControls {
  const [choices, setChoices] = useState<EffortChoices>({});
  const latest = useRef(choices);
  latest.current = choices;

  useEffect(() => {
    let live = true;
    loadEffortChoices().then(
      // A choice made before the stored ones were back wins over them.
      (stored) => live && setChoices((now) => ({ ...stored, ...now })),
      (e) => console.warn('[palinurus] the remembered thinking depths could not be read:', e instanceof Error ? e.name : typeof e),
    );
    return () => {
      live = false;
    };
  }, []);

  const get = useCallback((agent: string, accountId: string) => effortChoiceOf(choices, agent, accountId), [choices]);
  const set = useCallback((agent: string, accountId: string, level: string) => {
    const next = withEffortChoice(latest.current, agent, accountId, level);
    latest.current = next;
    setChoices(next);
    saveEffortChoices(next).catch((e) => console.warn('[palinurus] the thinking depth could not be kept:', e instanceof Error ? e.name : typeof e));
  }, []);
  return { get, set };
}
