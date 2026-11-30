// Translation content script, injected on demand into every frame of a tab
// (chrome.scripting, never declared in the manifest). Takes commands from the
// side panel, the right-click menu and the shortcut; reports progress back.
import { getLang, setLang } from '../lib/i18n';
import { defaultTarget } from '../lib/translate/languages';
import { CMD, STATUS, type CommandMessage, type StatusMessage, type TranslateStatus } from '../lib/translate/protocol';
import { loadSettings, normalizeSettings, SETTINGS_KEY, type Settings } from '../lib/settings-store';
import { Bridge } from './bridge';
import { ImageTranslator } from './images';
import { SelectionPopup } from './popup';
import { TextTranslator, TR_TAG } from './text';

const KEY = '__browserPilotTranslate';

interface Instance {
  alive(): boolean;
  destroy(): void;
}

const TEXT_CSS = `
${TR_TAG} { display: block; margin: 0.25em 0 0.15em; font-style: normal; }
${TR_TAG}.bp-i { display: inline; margin: 0 0 0 0.4em; }
html[data-bp-tr-style="dim"] ${TR_TAG} { opacity: 0.7; }
html[data-bp-tr-style="underline"] ${TR_TAG} { text-decoration: underline dashed rgba(127, 127, 127, 0.7); text-underline-offset: 0.22em; }
html[data-bp-tr-style="highlight"] ${TR_TAG} { background: rgba(255, 210, 90, 0.3); border-radius: 3px; padding: 0 0.15em; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
`;

function installTextCss(): () => void {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(TEXT_CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => (document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet));
  } catch {
    const s = document.createElement('style');
    s.textContent = TEXT_CSS;
    (document.head ?? document.documentElement).appendChild(s);
    return () => s.remove();
  }
}

function init(): Instance {
  const bridge = new Bridge();
  let settings: Settings | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let removeCss: (() => void) | undefined;
  const isTop = window === window.top;

  const target = () => settings?.translate?.target || defaultTarget(getLang(), navigator.language);
  const textOpts = () => ({ target: target(), mode: settings?.translate?.mode ?? 'dual', engine: settings?.translate?.engine ?? 'llm' });
  const imageOpts = () => ({ target: target(), minSize: settings?.translate?.imageMinSize ?? 150, maxSide: settings?.translate?.imageMaxSide ?? 1280 });

  const status = (): TranslateStatus => ({
    target: target(),
    text: text.stats(),
    images: images.stats(),
    error: text.error ?? images.error,
    engine: textOpts().engine,
  });

  let lastOn = '';
  const send = () => {
    if (!bridge.alive()) return destroy();
    const s = status();
    lastOn = `${s.text.on}${s.images.on}`;
    chrome.runtime.sendMessage({ type: STATUS, status: s } satisfies StatusMessage).catch(() => {});
  };
  const changed = () => {
    // Turning something on or off is reported at once: the service worker keeps it on for the
    // next page of the site, and the user may click a link right away.
    if (`${text.on}${images.on}` !== lastOn) {
      clearTimeout(statusTimer);
      statusTimer = undefined;
      return send();
    }
    if (statusTimer) return;
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      send();
    }, 250);
  };

  const gone = () => destroy();
  const text = new TextTranslator(bridge, changed, gone);
  const images = new ImageTranslator(bridge, changed, gone);
  const popup = new SelectionPopup(bridge);

  const applyStyle = () => {
    document.documentElement.setAttribute('data-bp-tr-style', settings?.translate?.style ?? 'plain');
  };

  const textOn = () => {
    removeCss ??= installTextCss();
    applyStyle();
    text.start(textOpts());
  };

  const ready = loadSettings().then((s) => {
    settings = s;
    setLang(s.language);
  });

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
    setLang(settings?.language);
    applyStyle();
    // A new target language or display mode redoes what is on.
    if (text.on) text.start(textOpts());
    const io = imageOpts();
    if (images.on && (io.target !== images.options.target || io.minSize !== images.options.minSize)) images.start(io);
    changed();
  };
  chrome.storage.onChanged.addListener(onStorage);

  // Tiny frames (ads, widgets) are not worth translating.
  const worthIt = () => isTop || (innerWidth >= 300 && innerHeight >= 200);

  const onMessage = (msg: CommandMessage, _sender: chrome.runtime.MessageSender, reply: (r: unknown) => void) => {
    if (msg?.type !== CMD) return;
    if (msg.cmd === 'ping') {
      reply('pong');
      return;
    }
    if (msg.cmd === 'status') {
      if (isTop) reply(status());
      return;
    }
    ready.then(() => {
      switch (msg.cmd) {
        case 'text-on':
          if (worthIt()) textOn();
          break;
        case 'text-off':
          text.stop();
          break;
        case 'text-toggle':
          if (text.on) text.stop();
          else if (worthIt()) textOn();
          break;
        case 'images-on':
          if (worthIt()) images.start(imageOpts());
          break;
        case 'images-off':
          images.stop();
          break;
        case 'images-toggle':
          if (images.on) images.stop();
          else if (worthIt()) images.start(imageOpts());
          break;
        case 'off':
          text.stop();
          images.stop();
          popup.close();
          break;
        case 'retry':
          text.retry();
          images.retry();
          break;
        case 'image':
          images.translateOne(msg.srcUrl, imageOpts());
          break;
        case 'selection':
          if (msg.text) popup.show(msg.text, target());
          break;
      }
      changed();
      if (isTop) reply(status());
    });
    return isTop; // the top frame answers asynchronously
  };
  chrome.runtime.onMessage.addListener(onMessage);

  let destroyed = false;
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      text.stop();
      images.stop();
      popup.close();
    } catch {
      /* page already gone */
    }
    removeCss?.();
    document.documentElement.removeAttribute('data-bp-tr-style');
    try {
      chrome.storage.onChanged.removeListener(onStorage);
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      /* orphaned */
    }
    bridge.close();
    if ((window as unknown as Record<string, unknown>)[KEY] === instance) delete (window as unknown as Record<string, unknown>)[KEY];
  }

  const instance: Instance = { alive: () => !destroyed && bridge.alive(), destroy };
  return instance;
}

const w = window as unknown as Record<string, Instance | undefined>;
const prev = w[KEY];
if (!prev?.alive()) {
  // An older copy from before an extension reload can't talk to us any more; clear its leftovers.
  prev?.destroy();
  document.querySelectorAll(`${TR_TAG}, bp-root, bp-pop`).forEach((n) => n.remove());
  w[KEY] = init();
}
