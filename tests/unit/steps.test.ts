import { describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { locatorFor, stepToCode, toPlaywright } from '../../src/lib/agent/steps';

setLang('en');

describe('locatorFor', () => {
  it('prefers test ids, then role + name, then ids, then text', () => {
    expect(locatorFor({ role: 'button', name: 'Add', tag: 'button', hint: 'add-btn', hintAttr: 'data-testid' }).code).toBe('page.getByTestId("add-btn")');
    expect(locatorFor({ role: 'button', name: 'Add to cart', tag: 'button', hint: 'add-to-cart-backpack', hintAttr: 'data-test' }).code).toBe('page.locator("[data-test=\\"add-to-cart-backpack\\"]")');
    expect(locatorFor({ role: 'textbox', name: 'Email', tag: 'input', hint: 'email', hintAttr: 'id' }).code).toBe('page.getByRole("textbox", { name: "Email", exact: true })');
    expect(locatorFor({ role: 'image', name: 'avatar.png', tag: 'img' }).code).toBe('page.getByRole("img", { name: "avatar.png", exact: true })');
    expect(locatorFor({ role: 'clickable', name: '', tag: 'div', hint: 'user-menu', hintAttr: 'id' }).code).toBe('page.locator("#user-menu")');
    expect(locatorFor({ role: 'clickable', name: '', tag: 'input', hint: 'q', hintAttr: 'name' }).code).toBe('page.locator("input[name=\\"q\\"]")');
    expect(locatorFor({ role: 'clickable', name: 'Open', tag: 'div' }).code).toBe('page.getByText("Open", { exact: true })');
  });
  it('flags generated ids and unnamed elements', () => {
    const r = locatorFor({ role: 'clickable', name: '', tag: 'div', hint: 'mui-1042', hintAttr: 'id' });
    expect(r.code).toBe('page.locator("#mui-1042")');
    expect(r.note).toBeTruthy();
    expect(locatorFor({ role: 'button', name: '', tag: 'button' })).toEqual({ code: 'page.getByRole("button").nth(0)', note: expect.any(String) });
  });
  it('picks the nth of same-looking elements and maps input types to their roles', () => {
    expect(locatorFor({ role: 'image', name: 'User Avatar', tag: 'img', nth: 1 }).code).toBe('page.getByRole("img", { name: "User Avatar", exact: true }).nth(1)');
    expect(locatorFor({ role: 'button', name: 'Add to cart', tag: 'button', hint: 'add', hintAttr: 'data-test', hintNth: 2 }).code).toBe('page.locator("[data-test=\\"add\\"]").nth(2)');
    expect(locatorFor({ role: 'textbox', name: '', tag: 'input', inputType: 'number' }).code).toBe('page.getByRole("spinbutton").nth(0)');
    expect(locatorFor({ role: 'searchbox', name: 'Search', tag: 'input', inputType: 'search' }).code).toBe('page.getByRole("searchbox", { name: "Search", exact: true })');
    expect(locatorFor({ role: 'textbox', name: '', tag: 'input', inputType: 'date' }).code).toBe('page.locator("input[type=\\"date\\"]").nth(0)');
    expect(locatorFor({ role: 'textbox', name: 'When', tag: 'input', inputType: 'date', hint: 'when', hintAttr: 'id' }).code).toBe('page.locator("#when")');
  });
});

describe('stepToCode', () => {
  it('turns each action into a Playwright statement', () => {
    const btn = { role: 'button', name: 'Login', tag: 'button' };
    expect(stepToCode({ action: 'click', target: btn })).toBe('await page.getByRole("button", { name: "Login", exact: true }).click();');
    expect(stepToCode({ action: 'click', target: btn, double: true, dialog: true })).toBe("page.once('dialog', (d) => d.accept());\nawait page.getByRole(\"button\", { name: \"Login\", exact: true }).dblclick();");
    expect(stepToCode({ action: 'type', target: { role: 'textbox', name: 'Search', tag: 'input' }, value: 'shoes', submit: true })).toBe(
      'await page.getByRole("textbox", { name: "Search", exact: true }).fill("shoes");\nawait page.getByRole("textbox", { name: "Search", exact: true }).press(\'Enter\');',
    );
    // The option that was chosen, by value, not the words the model used to find it.
    expect(stepToCode({ action: 'select', target: { role: 'combobox', name: 'Country', tag: 'select' }, value: 'kr', label: 'South Korea' })).toBe('await page.getByRole("combobox", { name: "Country", exact: true }).selectOption({ value: "kr" }); // South Korea');
    expect(stepToCode({ action: 'select', target: { role: 'combobox', name: 'Sort', tag: 'select' }, label: 'Price (low to high)' })).toBe('await page.getByRole("combobox", { name: "Sort", exact: true }).selectOption({ label: "Price (low to high)" });');
    // Typing with clear: false adds to the field instead of replacing it.
    expect(stepToCode({ action: 'type', target: { role: 'textbox', name: 'Notes', tag: 'textarea' }, value: ' more', append: true })).toBe('await page.getByRole("textbox", { name: "Notes", exact: true }).click();\nawait page.keyboard.insertText(" more");');
    // Elements inside iframes are found through their frames.
    expect(stepToCode({ action: 'click', target: { role: 'button', name: 'Go', tag: 'button', frames: ['iframe[src="frame.html"]', 'iframe >> nth=1'] } })).toBe(
      'await page.frameLocator("iframe[src=\\"frame.html\\"]").frameLocator("iframe >> nth=1").getByRole("button", { name: "Go", exact: true }).click();',
    );
    // An upload goes into the file input it actually went into.
    expect(stepToCode({ action: 'upload', target: { role: 'file-input', name: '', tag: 'input', inputType: 'file', hint: 'avatar', hintAttr: 'name' }, value: 'a.png' })).toContain('page.locator("input[name=\\"avatar\\"]").setInputFiles("a.png");');
    expect(stepToCode({ action: 'upload', target: { role: 'file-input', name: '', tag: 'input', inputType: 'file', nth: 1 }, value: 'b.png' })).toContain('page.locator("input[type=\\"file\\"]").nth(1).setInputFiles("b.png");');
    expect(stepToCode({ action: 'goto', value: 'https://example.com/' })).toBe('await page.goto("https://example.com/");');
    expect(stepToCode({ action: 'back' })).toBe('await page.goBack();');
    expect(stepToCode({ action: 'press', value: 'Control+a' })).toBe('await page.keyboard.press("Control+a");');
    expect(stepToCode({ action: 'scroll', value: 'up', amount: 300 })).toBe('await page.mouse.wheel(0, -300);');
    expect(stepToCode({ action: 'wait', value: 'Hello World!', seconds: 5 })).toBe('await expect(page.getByText("Hello World!").first()).toBeVisible({ timeout: 5000 });');
    expect(stepToCode({ action: 'wait', seconds: 2 })).toBe('await page.waitForTimeout(2000);');
    expect(stepToCode({ action: 'hover', target: { role: 'image', name: '', tag: 'img', hint: 'avatar', hintAttr: 'class' } })).toContain('await page.getByRole("img").nth(0).hover(); //');
  });
});

describe('toPlaywright', () => {
  it('writes one test per case with the case text, verdict and start URL', () => {
    const out = toPlaywright(
      [
        { title: 'Login', text: 'Login: user / pw\nExpected: products page', status: 'PASS', verdict: 'PASS', startUrl: 'https://shop.test/', steps: [{ action: 'type', target: { role: 'textbox', name: 'Username', tag: 'input' }, value: 'user' }, { action: 'click', target: { role: 'button', name: 'Login', tag: 'input' } }] },
        { title: 'Nothing', text: 'Nothing', status: 'ERROR', verdict: '', steps: [] },
      ],
      { model: 'm', startedAt: 0, url: 'https://shop.test/' },
    );
    expect(out).toContain("import { test, expect } from '@playwright/test';");
    expect(out).toContain('test("1. Login", async ({ page }) => {');
    expect(out).toContain('    // Login: user / pw\n    // Expected: products page\n    // Result when recorded: PASS · PASS\n    await page.goto("https://shop.test/");');
    expect(out).toContain('    await page.getByRole("textbox", { name: "Username", exact: true }).fill("user");\n    await page.getByRole("button", { name: "Login", exact: true }).click();\n    // TODO: expect(…)');
    expect(out).toContain('test("2. Nothing", async ({ page }) => {');
    expect(out).toContain('// no actions were performed');
    // Non-web start pages (new tab, chrome://) are not turned into goto() calls.
    expect(toPlaywright([{ title: 'x', text: 'x', status: '', verdict: '', startUrl: 'chrome://newtab/', steps: [] }], { model: 'm', startedAt: 0 })).not.toContain('goto(');
    expect(out.trim().endsWith('});')).toBe(true);
  });

  it('keeps a page per tab, so switching back to a tab replays in that tab', () => {
    const out = toPlaywright(
      [
        {
          title: 'Compare',
          text: 'compare',
          status: '',
          verdict: '',
          startUrl: 'https://a.test/',
          startTab: 'T1',
          steps: [
            { action: 'tab', value: 'T2', url: 'https://b.test/', opened: true },
            { action: 'click', target: { role: 'button', name: 'B', tag: 'button' } },
            { action: 'tab', value: 'T1', url: 'https://a.test/' },
            { action: 'click', target: { role: 'button', name: 'A', tag: 'button' } },
          ],
        },
      ],
      { model: 'm', startedAt: 0 },
    );
    expect(out).toContain('test("1. Compare", async ({ page: first }) => {\n    let page = first;\n    const tabs: Record<string, typeof page> = { "T1": page };');
    expect(out).toContain('    page = await page.context().newPage();\n    tabs["T2"] = page;\n    await page.goto("https://b.test/");');
    expect(out).toContain('    if (!tabs["T1"]) {\n      tabs["T1"] = await page.context().newPage();\n      await tabs["T1"].goto("https://a.test/");\n    }\n    page = tabs["T1"];\n    await page.getByRole("button", { name: "A", exact: true }).click();');
    expect(out).not.toContain('TODO: The AI switched');
  });
});

describe('secret fields', () => {
  it('are recognized and never written into the script', async () => {
    const { isSecretField } = await import('../../src/lib/agent/steps');
    expect(isSecretField({ inputType: 'password', name: 'x' })).toBe(true);
    expect(isSecretField({ name: '비밀번호' })).toBe(true);
    expect(isSecretField({ name: 'Card number' })).toBe(true);
    expect(isSecretField({ name: 'Shipping address' })).toBe(false);
    expect(isSecretField({ name: 'Email', inputType: 'email' })).toBe(false);
    const code = stepToCode({ action: 'type', target: { role: 'textbox', name: 'Password', tag: 'input', inputType: 'password' }, secret: true });
    expect(code).toContain("fill(process.env.BP_SECRET ?? '')");
  });
});

describe('masking typed secrets in text', () => {
  it('replaces every occurrence, merges overlaps and skips values too short to be told apart', async () => {
    const { applyMask, maskSecrets, secretRanges } = await import('../../src/lib/agent/steps');
    const text = 'Password 칸에 hunter2 입력, 다시 hunter2. PIN 1';
    expect(maskSecrets(text, ['hunter2', '1'])).toBe('Password 칸에 •••• 입력, 다시 ••••. PIN 1');
    expect(secretRanges('abcdef', ['abcd', 'cdef'])).toEqual([[0, 6]]);
    expect(applyMask('abcdef', [[0, 6]])).toBe('••••');
    expect(applyMask('short', [[2, 99]])).toBe('short');
    expect(maskSecrets('nothing', [])).toBe('nothing');
  });
});
