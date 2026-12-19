import { useEffect, useState } from 'react';
import type { TerminalAdapter } from '../TerminalCanvas';
import { readCliPrompt } from './cli-prompt';
import './cli-prompt.css';

interface Props {
  adapter: TerminalAdapter;
  agent: string;
  onInput: (keys: string) => void;
}

/** Arrows only move the cursor. Enter always requires another explicit click,
 * after the CLI itself has redrawn the selected option. */
export function CliPromptGuide({ adapter, agent, onInput }: Props) {
  const [screen, setScreen] = useState('');
  // Never confirm an intermediate highlight (for example, 'Trust all' on the
  // way from the first option to the third).
  const [waitingFor, setWaitingFor] = useState<number | null>(null);
  useEffect(() => {
    if (!adapter.onScreen) return;
    const refresh = () => {
      const next = adapter.screen?.() ?? '';
      const menu = readCliPrompt(agent, next);
      setScreen(menu ? next : '');
      // A redraw can temporarily clear the whole buffer between two arrow keys.
      if (menu) setWaitingFor((target) => menu.selected === target ? null : target);
    };
    const stop = adapter.onScreen(refresh);
    refresh();
    return stop;
  }, [agent, adapter]);

  const prompt = readCliPrompt(agent, screen);
  if (!prompt) return null;
  const { selected, options } = prompt;
  const choose = (index: number) => {
    if (adapter.screen?.() !== screen || index === selected) return;
    setWaitingFor(index);
    onInput((index > selected ? '\x1b[B' : '\x1b[A').repeat(Math.abs(index - selected)));
  };
  const confirm = () => {
    if (waitingFor !== null || adapter.screen?.() !== screen) return;
    setScreen('');
    adapter.focus();
    onInput('\r');
  };
  return (
    <section className="cli-guide" data-testid="cli-guide" aria-label="터미널 선택 안내">
      <strong>{prompt.title}</strong>
      {prompt.path && <bdi dir="ltr">{prompt.path}</bdi>}
      <p>{prompt.detail}</p>
      <div className="cli-choices">
        {options.map((label, index) => (
          <button key={index} type="button" aria-pressed={selected === index}
            disabled={selected === index} onClick={() => choose(index)}>
            {selected === index && '✓ '}{label}
          </button>
        ))}
      </div>
      <div className="cli-confirm">
        <span>위 원문에서 선택을 확인하세요.</span>
        <button type="button" data-testid="cli-confirm" className={selected === prompt.trustIndex ? 'danger' : ''}
          disabled={waitingFor !== null} onClick={confirm}>
          {waitingFor === null ? options[selected] + ' 확정' : '선택 반영 중…'}
        </button>
      </div>
    </section>
  );
}
