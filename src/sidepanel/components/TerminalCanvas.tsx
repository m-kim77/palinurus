import { useEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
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

  return {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    open(container: HTMLElement) {
      term.open(container);
    },
    write(data: string | Uint8Array) {
      term.write(data);
    },
    reset() {
      // Through the write queue: a direct reset() would run before output still waiting in it.
      term.write('\x1bc');
    },
    fit() {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit attempts while container has zero dimensions (e.g. hidden tab)
      }
    },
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

export interface TerminalCanvasProps {
  active: boolean;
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
  sessionId,
  drawerOpen,
  subscribeOutput,
  onInput,
  onResize,
  onSizeReady,
  terminalFactory,
}: TerminalCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<TerminalAdapter | null>(null);
  const lastSentRef = useRef<{ sessionId: string; cols: number; rows: number } | null>(null);

  const factoryRef = useRef(terminalFactory);
  factoryRef.current = terminalFactory;

  const callbacksRef = useRef({ onInput, onResize, onSizeReady, active, sessionId });
  callbacksRef.current = { onInput, onResize, onSizeReady, active, sessionId };

  const fitAndReport = (forceNotifyResize = true) => {
    const adapter = adapterRef.current;
    if (!adapter || !callbacksRef.current.active) return;
    adapter.fit();
    const cols = Math.max(1, Math.round(adapter.cols));
    const rows = Math.max(1, Math.round(adapter.rows));
    callbacksRef.current.onSizeReady?.({ cols, rows });
    const sid = callbacksRef.current.sessionId;
    if (!sid || !forceNotifyResize) return;
    const prev = lastSentRef.current;
    if (prev && prev.sessionId === sid && prev.cols === cols && prev.rows === rows) return;
    lastSentRef.current = { sessionId: sid, cols, rows };
    callbacksRef.current.onResize(cols, rows);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const adapter = (factoryRef.current ?? createXtermAdapter)();
    adapterRef.current = adapter;
    adapter.open(container);
    // Initial measure: record size for `start` and seed baseline dimensions for active session.
    adapter.fit();
    const initCols = Math.max(1, Math.round(adapter.cols));
    const initRows = Math.max(1, Math.round(adapter.rows));
    callbacksRef.current.onSizeReady?.({ cols: initCols, rows: initRows });
    if (callbacksRef.current.sessionId) {
      lastSentRef.current = { sessionId: callbacksRef.current.sessionId, cols: initCols, rows: initRows };
    }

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
        fitAndReport(true);
      });
      observer.observe(container);
    }

    return () => {
      observer?.disconnect();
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
    fitAndReport(true);
    const raf = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(() => fitAndReport(true)) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(raf);
    };
  }, [drawerOpen, active, sessionId]);

  useEffect(() => {
    if (active && sessionId && !drawerOpen) adapterRef.current?.focus();
  }, [active, sessionId, drawerOpen]);

  return <div className="terminal-canvas" data-testid="terminal-canvas" ref={containerRef} />;
}
