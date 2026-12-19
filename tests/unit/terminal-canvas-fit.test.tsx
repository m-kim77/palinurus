// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalCanvas, type TerminalAdapter } from '../../src/sidepanel/components/TerminalCanvas';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('TerminalCanvas fitting', () => {
  let host: HTMLDivElement;
  let root: Root;
  let box = { width: 0, height: 0 };
  let measured = { cols: 80, rows: 24 };
  let onResize: ReturnType<typeof vi.fn>;
  let onSizeReady: ReturnType<typeof vi.fn>;
  let visibility: DocumentVisibilityState;
  let resolveFonts: () => void;

  const adapter: TerminalAdapter = {
    get cols() {
      return measured.cols;
    },
    get rows() {
      return measured.rows;
    },
    open: () => {},
    write: () => {},
    reset: () => {},
    fit: () => {},
    focus: () => {},
    onData: () => ({ dispose: () => {} }),
    dispose: () => {},
  };

  const render = (sessionId: string | null) =>
    act(() =>
      root.render(
        <TerminalCanvas
          active={true}
          sessionId={sessionId}
          drawerOpen={false}
          subscribeOutput={subscribe}
          onInput={() => {}}
          onResize={onResize as never}
          onSizeReady={onSizeReady as never}
          terminalFactory={() => adapter}
        />,
      ),
    );
  const subscribe = () => () => {};

  beforeEach(() => {
    box = { width: 0, height: 0 };
    measured = { cols: 80, rows: 24 };
    visibility = 'hidden';
    onResize = vi.fn();
    onSizeReady = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => box.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => box.height);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const fonts = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: fonts } });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'fonts');
  });

  const becomeReal = (cols: number, rows: number) => {
    box = { width: 800, height: 600 };
    measured = { cols, rows };
  };

  it('sends nothing while the container is hidden or tiny, or the proposed size is implausible', () => {
    render('s1');
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    box = { width: 800, height: 600 };
    measured = { cols: 19, rows: 24 };
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    measured = { cols: 80, rows: 1 };
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(onResize).not.toHaveBeenCalled();
    expect(onSizeReady).not.toHaveBeenCalled();
  });

  it('sends the real size once when the panel becomes visible', () => {
    render('s1');
    becomeReal(120, 30);
    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(120, 30);
  });

  it('does not fit on visibilitychange while still hidden', () => {
    render('s1');
    becomeReal(120, 30);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(onResize).not.toHaveBeenCalled();
  });

  it('sends the real size once after the fonts are ready', async () => {
    render('s1');
    becomeReal(100, 28);
    await act(async () => {
      resolveFonts();
      await Promise.resolve();
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(100, 28);
  });

  it('sends the real size once on a window resize', () => {
    render('s1');
    becomeReal(90, 20);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(90, 20);
  });

  it('reports the current size when a session attaches, even if it matches the size measured at mount', () => {
    becomeReal(110, 26);
    render(null);
    expect(onSizeReady).toHaveBeenCalledWith({ cols: 110, rows: 26 });
    expect(onResize).not.toHaveBeenCalled();
    render('s1');
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(110, 26);
  });

  it('sends the size again to a reattached session that was already known at mount', () => {
    becomeReal(110, 26);
    render('s1');
    expect(onResize).toHaveBeenCalledWith(110, 26);
    render('s2');
    expect(onResize).toHaveBeenCalledTimes(2);
  });
});
