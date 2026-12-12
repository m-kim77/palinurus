// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startBriefWatch, stopBriefWatch } from '../../src/lib/read/injected-brief';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Checkable = Element & { checkVisibility?: (o?: object) => boolean };

beforeEach(() => {
  document.body.innerHTML = '<main><p>Page</p></main>';
  // happy-dom lays nothing out: an element counts as shown unless it or an ancestor is marked hidden.
  (Element.prototype as Checkable).checkVisibility = function (this: Element) {
    return !this.closest('[data-off]');
  };
});
afterEach(() => {
  stopBriefWatch();
  Reflect.deleteProperty(Element.prototype, 'checkVisibility');
});

describe('watching for text that comes and goes during an action', () => {
  it('notes a toast once, even when text is added inside it after it appeared', async () => {
    startBriefWatch(10_000);
    const toast = document.createElement('div');
    toast.textContent = 'Saved';
    document.body.append(toast);
    await sleep(120);
    toast.append(document.createTextNode(' your settings'));
    await sleep(120);
    toast.remove();
    await sleep(120);
    const seen = stopBriefWatch() ?? [];
    expect(seen.map((s) => s.text)).toEqual(['Saved your settings']);
  });

  it('notes a toast that was added hidden and shown later without any change the page reports', async () => {
    startBriefWatch(10_000);
    const toast = document.createElement('div');
    toast.textContent = 'Fading in';
    toast.setAttribute('data-off', '');
    document.body.append(toast);
    await sleep(60);
    // As a CSS animation would: no attribute the observer watches changes.
    (Element.prototype as Checkable).checkVisibility = () => true;
    await sleep(250);
    toast.remove();
    await sleep(60);
    expect((stopBriefWatch() ?? []).map((s) => s.text)).toEqual(['Fading in']);
  });

  it('leaves out text still on the page, however its whitespace is laid out', async () => {
    startBriefWatch(10_000);
    const box = document.createElement('div');
    box.innerHTML = '<div>Saved</div><div>Undo</div>';
    document.body.append(box);
    await sleep(120);
    const copy = box.cloneNode(true);
    box.remove();
    document.body.append(copy);
    await sleep(120);
    expect(stopBriefWatch()).toEqual([]);
  });

  it('never reports text that was never shown', async () => {
    startBriefWatch(10_000);
    const hidden = document.createElement('div');
    hidden.setAttribute('data-off', '');
    hidden.textContent = 'Never seen';
    document.body.append(hidden);
    await sleep(120);
    hidden.remove();
    await sleep(60);
    expect(stopBriefWatch()).toEqual([]);
  });
});
