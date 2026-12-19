/** Translate only complete menus at the live end of the terminal. Output is untrusted:
 * it may suggest a key, but must never supply keystrokes or trigger a response. */
export interface CliPrompt {
  title: string;
  path?: string;
  detail: string;
  options: string[];
  selected: number;
  trustIndex?: number;
}

const arrow = '[›❯➜>]';
const marker = new RegExp('^' + arrow);
const choice = (text: string) => '(' + arrow + '?\\s*' + text + ')';
const codexFolder = new RegExp(
  'Folder access (.+?) Config, hooks, and exec policies .+? ' +
  choice('1\\. Open restricted') + ' ' + choice('2\\. Back to Agent Command Center') +
  ' enter continue (?:· )?esc back (?:· )?(?:\\^c|ctrl\\+c) quit$', 'i',
);
const hooks = new RegExp(
  'Hooks need review (\\d+) hooks? (?:are|is) new or changed\\. Hooks can run outside the sandbox after you trust them\\. ' +
  choice('1\\. Review hooks') + ' ' + choice('2\\. Trust all and continue') + ' ' +
  choice("3\\. Continue without trusting \\(hooks won['’]t run\\)") + ' enter confirm (?:· )?esc skip$', 'i',
);
const claudeFolder = new RegExp(
  "Adding a new directory: (.+?) This session hasn['’]t worked here before\\. .+? " +
  choice('No, start without it') + ' ' + choice('Yes, add it') + ' enter to confirm (?:· )?esc to exit$', 'i',
);

export function readCliPrompt(agent: string, screen: string): CliPrompt | null {
  const text = screen.replace(/\s+/g, ' ').trim();
  if (!/(?: quit| skip| exit)$/i.test(text)) return null;
  const match = agent === 'codex' ? hooks.exec(text) ?? codexFolder.exec(text)
    : agent === 'claude' ? claudeFolder.exec(text) : null;
  if (!match) return null;
  const [, subject, ...choices] = match;
  const selected = choices.findIndex((item) => marker.test(item));
  if (selected < 0 || choices.filter((item) => marker.test(item)).length !== 1) return null;
  if (agent === 'claude') return {
    title: 'Claude Code에 폴더를 추가할까요?', path: subject,
    detail: '추가하면 이번 세션에서 파일을 읽고 수정하거나 명령을 실행할 수 있습니다. 폴더 안의 설정과 스킬도 실행될 수 있습니다.',
    options: ['추가 없이 시작', '이 폴더 추가'], selected, trustIndex: 1,
  };
  if (choices.length === 3) return {
    title: '새로 추가되거나 바뀐 훅 ' + subject + '개',
    detail: '훅은 자동으로 실행되는 명령입니다. 신뢰하면 샌드박스 밖에서도 실행될 수 있습니다.',
    options: ['훅 검토', '모두 신뢰하고 계속', '훅 실행 없이 계속'], selected, trustIndex: 1,
  };
  return {
    title: 'Codex 폴더 접근', path: subject,
    detail: '제한 모드에서는 신뢰하지 않은 폴더의 설정·훅·실행 정책을 끕니다. 스킬은 로드되며 저장된 신뢰 설정은 바뀌지 않습니다.',
    options: ['제한 모드로 열기', '에이전트 시작 화면으로 돌아가기'], selected,
  };
}
