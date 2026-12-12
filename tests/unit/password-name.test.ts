import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The password-like name check runs inside the page (chrome.scripting serializes each function on its
 * own), so it is copied into each injected function. The copies must stay the same.
 */
const FILES = ['src/lib/browser/injected.ts', 'src/lib/browser/injected-snapshot.ts'];
const START = '// PASSWORD_NAME:';
const END = '// PASSWORD_NAME end';

function blocks(): string[][] {
  return FILES.flatMap((f) => {
    const lines = readFileSync(f, 'utf8').split('\n').map((l) => l.trim());
    const out: string[][] = [];
    let i = lines.findIndex((l) => l.startsWith(START));
    while (i >= 0) {
      const end = lines.indexOf(END, i);
      if (end < 0) throw new Error(`${f}: a PASSWORD_NAME block without its end line`);
      out.push(lines.slice(i, end + 1));
      i = lines.findIndex((l, k) => k > end && l.startsWith(START));
    }
    return out;
  });
}

describe('the password-like name check in injected code', () => {
  it('is the same in every copy (find, snapshot, screenshot masking)', () => {
    const all = blocks();
    expect(all).toHaveLength(3);
    for (const b of all) expect(b).toEqual(all[0]);
  });

  it('knows the usual spellings, camelCase ones included, and leaves ordinary names alone', () => {
    const passwordName = new Function(`${blocks()[0].join('\n')}\nreturn passwordName;`)() as (name?: string) => boolean;
    for (const n of ['pw', 'pwd', 'userPwd', 'passwd', 'user_pw', 'loginPw', 'USER_PWD', 'pwd1', 'userpwd', 'pass', 'password', 'passwordConfirm', 'newPasswordAgain', 'Passcode', 'passphrase', 'pin', 'otp_code', 'secretKey']) {
      expect(passwordName(n), n).toBe(true);
    }
    for (const n of ['', 'username', 'email', 'passport', 'passenger', 'bypass', 'compass', 'shipping', 'spinner', 'option', 'topic', 'pinned']) {
      expect(passwordName(n), n).toBe(false);
    }
  });
});
