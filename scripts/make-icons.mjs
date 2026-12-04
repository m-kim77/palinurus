// Renders the icon PNGs in public/icons with Playwright's Chromium.
//   icon.svg     the full drawing → 128 px (96 px of artwork inside 16 px of padding, as the
//                Chrome Web Store asks) and 48 px
//   icon-32.svg  drawn on the pixel grid → 32 px (the toolbar on high-density screens)
//   icon-16.svg  drawn on the pixel grid → 16 px (the toolbar)
// The small sizes are their own drawings because the full one turns to mush below about 40 px.
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../public/icons/${name}`, import.meta.url), 'utf8');
const sized = (svg, px) => svg.replace('<svg ', `<svg width="${px}" height="${px}" style="display:block" `);

const icons = [
  { size: 128, source: 'icon.svg', padding: 16 },
  { size: 48, source: 'icon.svg', padding: 0 },
  { size: 32, source: 'icon-32.svg', padding: 0 },
  { size: 16, source: 'icon-16.svg', padding: 0 },
];

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const { size, source, padding } of icons) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;padding:${padding}px;background:transparent">${sized(read(source), size - padding * 2)}</body></html>`);
  await page.screenshot({ path: `public/icons/icon${size}.png`, omitBackground: true });
}
await browser.close();
console.log('icons written');
