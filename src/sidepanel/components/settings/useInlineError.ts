import { useCallback, useState } from 'react';
import { describeProjectError } from './projectErrors';

/** Runs a user action and keeps its error for display next to the control. A cancelled picker is not an error. */
export function useInlineError(): [string, (job: () => Promise<void>) => Promise<void>, (message: string) => void] {
  const [error, setError] = useState('');
  const run = useCallback(async (job: () => Promise<void>) => {
    setError('');
    try {
      await job();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError(describeProjectError(e));
    }
  }, []);
  return [error, run, setError];
}
