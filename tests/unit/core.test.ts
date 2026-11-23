import { describe, expect, it } from 'vitest';
import { announcesAction, delegatesAction, OLD_SNAPSHOT, parseBool, parseRef, pruneHistory } from '../../src/lib/agent/history';
import { formatSnapshot } from '../../src/lib/browser/format';
import { parseKeyCombo } from '../../src/lib/browser/keys';
import { parseAnthropicResponse, toAnthropicMessages } from '../../src/lib/providers/anthropic';
import { parseOllamaResponse, toOllamaMessages } from '../../src/lib/providers/ollama';
import { parseOpenAIResponse, toOpenAIMessages } from '../../src/lib/providers/openai';
import type { ChatMessage } from '../../src/lib/providers/types';
import { extractTextToolCalls, isLocalUrl, parseArgs, stripThink } from '../../src/lib/providers/util';

const IMG = 'data:image/jpeg;base64,AAAA';

const convo: ChatMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'hi', images: [IMG] },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'click', arguments: { ref: 3 } }, { id: 'c2', name: 'get_page', arguments: {} }] },
  { role: 'tool', toolCallId: 'c1', name: 'click', content: 'clicked', images: [IMG] },
  { role: 'tool', toolCallId: 'c2', name: 'get_page', content: 'page' },
  { role: 'assistant', content: 'done' },
];

describe('OpenAI conversion', () => {
  it('maps tool calls, tool results and moves tool images into a following user message', () => {
    const out = toOpenAIMessages(convo);
    expect(out.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant']);
    expect(out[1].content[1]).toEqual({ type: 'image_url', image_url: { url: IMG } });
    expect(out[2].content).toBeNull();
    expect(out[2].tool_calls[0]).toEqual({ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref":3}' } });
    expect(out[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'clicked' });
    expect(out[5].content[1].image_url.url).toBe(IMG);
  });

  it('parses responses with string arguments and <think> blocks', () => {
    const r = parseOpenAIResponse({
      choices: [{ message: { content: '<think>hmm</think>Hello', tool_calls: [{ id: 'x', function: { name: 'type', arguments: '{"ref":"2","text":"a"}' } }] } }],
    });
    expect(r.content).toBe('Hello');
    expect(r.reasoning).toBe('hmm');
    expect(r.toolCalls).toEqual([{ id: 'x', name: 'type', arguments: { ref: '2', text: 'a' } }]);
  });
});

describe('Ollama conversion', () => {
  it('uses object arguments, tool_name and raw base64 images', () => {
    const out = toOllamaMessages(convo) as any[];
    expect(out[1].images).toEqual(['AAAA']);
    expect(out[2].tool_calls[0]).toEqual({ function: { name: 'click', arguments: { ref: 3 } } });
    expect(out[3]).toMatchObject({ role: 'tool', tool_name: 'click', content: 'clicked', images: ['AAAA'] });
  });
  it('parses native responses', () => {
    const r = parseOllamaResponse({ message: { content: 'ok', thinking: 't', tool_calls: [{ function: { name: 'click', arguments: { ref: 1 } } }] } });
    expect(r.toolCalls[0].name).toBe('click');
    expect(r.toolCalls[0].arguments).toEqual({ ref: 1 });
    expect(r.toolCalls[0].id).toBeTruthy();
    expect(r.reasoning).toBe('t');
  });
});

describe('Anthropic conversion', () => {
  it('extracts system, merges consecutive tool results into one user message', () => {
    const { system, messages } = toAnthropicMessages(convo);
    expect(system).toBe('sys');
    expect(messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[1].content.map((b: any) => b.type)).toEqual(['tool_use', 'tool_use']);
    expect(messages[2].content.map((b: any) => b.tool_use_id)).toEqual(['c1', 'c2']);
    expect(messages[2].content[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } });
  });
  it('parses tool_use blocks', () => {
    const r = parseAnthropicResponse({ content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't1', name: 'click', input: { ref: 4 } }] });
    expect(r).toMatchObject({ content: 'hi', toolCalls: [{ id: 't1', name: 'click', arguments: { ref: 4 } }] });
  });
});

describe('helpers', () => {
  it('parseArgs tolerates sloppy JSON', () => {
    expect(parseArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgs("{'a': 'b',}")).toEqual({ a: 'b' });
    expect(parseArgs({ a: 2 })).toEqual({ a: 2 });
    expect(parseArgs('')).toEqual({});
    expect(parseArgs('nope')).toEqual({ _raw: 'nope' });
  });
  it('stripThink treats text before an orphan </think> as reasoning', () => {
    const r = stripThink('Okay, the user wants [2].\n</think>\n\nI clicked it.');
    expect(r.content).toBe('I clicked it.');
    expect(r.reasoning).toBe('Okay, the user wants [2].');
    expect(stripThink('plain').reasoning).toBeUndefined();
  });

  it('extractTextToolCalls parses <tool_call> blocks left in the text', () => {
    const r = extractTextToolCalls('Let me click.\n<tool_call>\n{"name": "click", "arguments": {"ref": 4}}\n</tool_call>');
    expect(r.content).toBe('Let me click.');
    expect(r.calls).toEqual([{ name: 'click', arguments: { ref: 4 } }]);
    expect(extractTextToolCalls('no calls').calls).toEqual([]);
    expect(parseOpenAIResponse({ choices: [{ message: { content: '<tool_call>{"name":"get_page","arguments":"{}"}</tool_call>' } }] }).toolCalls[0].name).toBe('get_page');
  });

  it('parseArgs keeps apostrophes inside valid-looking JSON', () => {
    expect(parseArgs('{"ref":3,"text":"don\'t stop",}')).toEqual({ ref: 3, text: "don't stop" });
  });

  it('isLocalUrl', () => {
    expect(isLocalUrl('http://localhost:8888/v1')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:1234/v1')).toBe(true);
    expect(isLocalUrl('http://192.168.0.10:8000/v1')).toBe(true);
    expect(isLocalUrl('https://api.openai.com/v1')).toBe(false);
    expect(isLocalUrl('https://openrouter.ai/api/v1')).toBe(false);
    expect(isLocalUrl('nonsense')).toBe(false);
  });

  it('stripThink handles unterminated think', () => {
    expect(stripThink('<think>abc').content).toBe('');
    expect(stripThink('plain').content).toBe('plain');
  });
  it('parseRef accepts many shapes', () => {
    expect(parseRef(3)).toBe(3);
    expect(parseRef('[12]')).toBe(12);
    expect(parseRef('ref 7')).toBe(7);
    expect(() => parseRef('x')).toThrow();
  });
  it('parseBool', () => {
    expect(parseBool(undefined, true)).toBe(true);
    expect(parseBool('false', true)).toBe(false);
    expect(parseBool('yes', false)).toBe(true);
  });
  it('parseKeyCombo', () => {
    expect(parseKeyCombo('Enter')).toMatchObject({ spec: { key: 'Enter', keyCode: 13, text: '\r' }, modifiers: 0 });
    expect(parseKeyCombo('Control+A')).toMatchObject({ spec: { key: 'A', code: 'KeyA', keyCode: 65 }, modifiers: 2 });
    expect(parseKeyCombo('Control+A').spec.text).toBeUndefined();
    expect(parseKeyCombo('pagedown').spec.key).toBe('PageDown');
    expect(() => parseKeyCombo('Hyper')).toThrow();
  });
});

describe('snapshots & pruning', () => {
  const snap = formatSnapshot({
    url: 'https://x.test/',
    title: 'X',
    scrollY: 0,
    scrollHeight: 2000,
    viewportHeight: 800,
    viewportWidth: 1200,
    elements: [
      { ref: 1, role: 'textbox', name: 'Email', value: '', inView: true },
      { ref: 2, role: 'checkbox', name: 'Remember', checked: false, inView: true },
      { ref: 3, role: 'link', name: 'Footer "a"', href: '/f', inView: false },
    ],
    omitted: 0,
    text: 'Hello',
    textTruncated: false,
  });

  it('formats elements compactly', () => {
    expect(snap).toContain('[1] textbox "Email" value=""');
    expect(snap).toContain('[2] checkbox "Remember" (unchecked)');
    expect(snap).toContain("-- off-screen");
    expect(snap).toContain(`[3] link "Footer 'a'" -> /f`);
    expect(snap).toContain('scrolled 0/1200px');
  });

  it('keeps only the newest snapshot and screenshot', () => {
    const h: ChatMessage[] = [
      { role: 'user', content: `do it\n${snap}`, images: [IMG] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'click', arguments: { ref: 1 } }] },
      { role: 'tool', toolCallId: 'a', name: 'click', content: `Clicked\n${snap}`, images: [IMG] },
    ];
    const p = pruneHistory(h);
    expect(p[0].content).toContain(OLD_SNAPSHOT);
    expect(p[0].content).not.toContain('[1] textbox');
    expect((p[0] as any).images).toBeUndefined();
    expect(p[2].content).toContain('[1] textbox');
    expect((p[2] as any).images).toEqual([IMG]);
    // original untouched
    expect(h[0].content).toContain('[1] textbox');
  });
});

describe('announcesAction', () => {
  it('detects unfinished intent', () => {
    expect(announcesAction('제목은 X입니다. 이제 해당 글의 댓글 페이지로 이동하겠습니다.')).toBe(true);
    expect(announcesAction("Now I'll click the comments link.")).toBe(true);
    expect(announcesAction('Let me search for it')).toBe(true);
  });
  it('ignores closing courtesies', () => {
    expect(announcesAction("The form has been submitted. I'll be here if you need anything else.")).toBe(false);
    expect(announcesAction('Done. Let me know if you need anything else.')).toBe(false);
    expect(announcesAction('완료했습니다. 더 필요하시면 말씀해 주세요.')).toBe(false);
  });

  it('ignores final answers', () => {
    expect(announcesAction('대한민국의 수도는 서울입니다.')).toBe(false);
    expect(announcesAction('로그인을 완료했습니다.')).toBe(false);
    expect(announcesAction('The first repository is playwright.')).toBe(false);
  });
});

describe('delegatesAction', () => {
  it('detects replies that tell the user to operate an element', () => {
    expect(delegatesAction('1위 글의 제목은 X입니다. 댓글 페이지로 이동하려면 [17]번 요소(댓글 링크)를 클릭하세요.')).toBe(true);
    expect(delegatesAction('You can click [4] to log in.')).toBe(true);
  });
  it('ignores numbers that are not instructions', () => {
    expect(delegatesAction('According to the article [3], you should select the premium plan.')).toBe(false);
    expect(delegatesAction('[17]번 링크를 클릭하세요.')).toBe(true);
    expect(delegatesAction('Click the [17] link to continue.')).toBe(true);
  });

  it('ignores normal answers', () => {
    expect(delegatesAction('대한민국의 수도는 서울특별시입니다.')).toBe(false);
    expect(delegatesAction('검색창에 입력하고 결과를 확인했습니다. 현재 기온은 8.4°C입니다.')).toBe(false);
    expect(delegatesAction('See footnote [2] for details.')).toBe(false);
  });
});
