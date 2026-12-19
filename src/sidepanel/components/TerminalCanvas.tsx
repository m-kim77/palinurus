import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { getLang } from '../../lib/i18n';
import { CliPromptGuide } from './terminal-tab/CliPromptGuide';
import { copiesOnCtrlC } from '../terminal-keys';
import type { OutputListener } from '../terminal';

export interface TerminalAdapter {
  readonly cols: number;
  readonly rows: number;
  open: (container: HTMLElement) => void;
  write: (data: string | Uint8Array) => void;
  /** Clears the screen and the scrollback, in order with what was written before. */
  reset: () => void;
  fit: () => void;
  focus: () => void;
  screen?: () => string;
  onScreen?: (notify: () => void) => () => void;
  setReadOnly?: (value: boolean) => void;
  onData: (listener: (data: string) => void) => { dispose: () => void };
  dispose: () => void;
}

export function createXtermAdapter(): TerminalAdapter {
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 12,
    lineHeight: 1.25,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
    scrollback: 5000,
    theme: {
      background: '#0f181c',
      foreground: '#e4eaeb',
      cursor: '#6fd3d0',
      selectionBackground: 'rgba(111, 211, 208, 0.28)',
    },
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // Ctrl+C copies a selection; without one it reaches the CLI, once, through onData.
  term.attachCustomKeyEventHandler((e) => {
    if (!copiesOnCtrlC(e, term.hasSelection())) return true;
    try {
      void Promise.resolve(navigator.clipboard?.writeText(term.getSelection())).catch(() => {});
    } catch {
      // No clipboard here: the selection is still cleared and nothing is sent.
    }
    term.clearSelection();
    return false;
  });

  let pending = 0;
  const write = (data: string | Uint8Array) => {
    pending++;
    term.write(data, () => { pending--; });
  };

  return {
    screen() {
      const buffer = term.buffer.active;
      if (pending || buffer.viewportY !== buffer.baseY) return '';
      let result = '';
      for (let i = 0; i < term.rows; i++) {
        const line = buffer.getLine(buffer.baseY + i);
        if (line) result += (line.isWrapped ? '' : '\n') + line.translateToString(!buffer.getLine(buffer.baseY + i + 1)?.isWrapped);
      }
      return result.trim();
    },
    onScreen(notify) {
      const listeners = [term.onWriteParsed(notify), term.onScroll(notify), term.onResize(notify)];
      return () => listeners.forEach((listener) => listener.dispose());
    },
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    open(container: HTMLElement) {
      term.open(container);
    },
    write,
    reset() {
      // Through the write queue: a direct reset() would run before output still waiting in it.
      write('\x1bc');
    },
    fit() {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit attempts while container has zero dimensions (e.g. hidden tab)
      }
    },
    setReadOnly(value) { term.options.disableStdin = value; },
    focus() {
      term.focus();
    },
    onData(listener: (data: string) => void) {
      return term.onData(listener);
    },
    dispose() {
      fitAddon.dispose();
      term.dispose();
    },
  };
}

/** Below these a measurement was taken while the panel is opening or hidden; it is never sent to the PTY. */
export const MIN_CONTAINER_PX = 100;
export const MIN_TERMINAL_COLS = 30;
export const MIN_TERMINAL_ROWS = 3;

export interface TerminalCanvasProps {
  active: boolean;
  autoFocus?: boolean;
  promptAgent?: string;
  sessionId: string | null;
  drawerOpen: boolean;
  subscribeOutput: (fn: OutputListener) => () => void;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onSizeReady?: (size: { cols: number; rows: number }) => void;
  /** Optional factory override for unit tests. */
  terminalFactory?: () => TerminalAdapter;
}

export function TerminalCanvas({
  active,
  autoFocus = true,
  promptAgent,
  sessionId,
  drawerOpen,
  subscribeOutput,
  onInput,
  onResize,
  onSizeReady,
  terminalFactory,
}: TerminalCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [liveAdapter, setLiveAdapter] = useState<TerminalAdapter | null>(null);
  const adapterRef = useRef<TerminalAdapter | null>(null);
  const lastSentRef = useRef<{ sessionId: string; cols: number; rows: number } | null>(null);

  const factoryRef = useRef(terminalFactory);
  factoryRef.current = terminalFactory;

  const callbacksRef = useRef({ onInput, onResize, onSizeReady, active, sessionId });
  callbacksRef.current = { onInput, onResize, onSizeReady, active, sessionId };

  /** Fits and returns the size, or null while the container is hidden or too small to be a real measurement. */
  const measure = (): { cols: number; rows: number } | null => {
    const adapter = adapterRef.current;
    const container = containerRef.current;
    if (!adapter || !container) return null;
    if (container.clientWidth < MIN_CONTAINER_PX || container.clientHeight < MIN_CONTAINER_PX) return null;
    adapter.fit();
    const cols = Math.round(adapter.cols);
    const rows = Math.round(adapter.rows);
    if (cols < MIN_TERMINAL_COLS || rows < MIN_TERMINAL_ROWS) return null;
    return { cols, rows };
  };

  const fitAndReport = () => {
    if (!callbacksRef.current.active) return;
    const size = measure();
    if (!size) return;
    callbacksRef.current.onSizeReady?.(size);
    const sid = callbacksRef.current.sessionId;
    if (!sid) return;
    const prev = lastSentRef.current;
    if (prev && prev.sessionId === sid && prev.cols === size.cols && prev.rows === size.rows) return;
    lastSentRef.current = { sessionId: sid, ...size };
    callbacksRef.current.onResize(size.cols, size.rows);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const adapter = (factoryRef.current ?? createXtermAdapter)();
    adapterRef.current = adapter;
    adapter.open(container);
    setLiveAdapter(adapter);
    // The PTY's size is unknown here (a reattached session keeps its old one), so nothing is
    // recorded as sent: the first real measurement always goes out.
    fitAndReport();

    const inputDisp = adapter.onData((data) => {
      callbacksRef.current.onInput(data);
    });
    const unsubOutput = subscribeOutput((bytes, source) => {
      if (source === 'reset') adapter.reset();
      if (bytes.length > 0) adapter.write(bytes);
    });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        fitAndReport();
      });
      observer.observe(container);
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') fitAndReport();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('resize', fitAndReport);
    let disposed = false;
    void document.fonts?.ready.then(() => {
      if (!disposed) fitAndReport();
    });

    return () => {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('resize', fitAndReport);
      unsubOutput();
      inputDisp.dispose();
      adapter.dispose();
      adapterRef.current = null;
      lastSentRef.current = null;
    };
  }, [subscribeOutput]);

  // Re-fit when the top drawer opens/closes, when the tab becomes visible, or when a session attaches.
  useEffect(() => {
    if (!active) return;
    fitAndReport();
    const raf = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(() => fitAndReport()) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(raf);
    };
  }, [drawerOpen, active, sessionId]);

  useEffect(() => {
    adapterRef.current?.setReadOnly?.(!sessionId);
    if (autoFocus && active && sessionId && !drawerOpen) adapterRef.current?.focus();
  }, [active, sessionId, drawerOpen, autoFocus]);

  return (
    <>
      <div className="terminal-canvas" data-testid="terminal-canvas" ref={containerRef} />
      {active && sessionId && !drawerOpen && liveAdapter && getLang() === 'ko' && (promptAgent === 'codex' || promptAgent === 'claude') && (
        <CliPromptGuide key={sessionId} adapter={liveAdapter} agent={promptAgent} onInput={onInput} />
      )}
    </>
  );
}
