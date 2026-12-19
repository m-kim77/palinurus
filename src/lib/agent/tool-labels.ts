import { t } from '../i18n';
import { parseBool } from './history';
import { describeWebCall } from '../web/tool';

/** `mask` hides typed secrets and saved login IDs in what the call typed, before the label cuts it. */
export function describeCall(name: string, args: Record<string, unknown>, mask: (s: string) => string = (s) => s): string {
  const label = describeAction(name, args, mask);
  return parseBool(args.accept_dialog, false) ? `${label} · ${t('확인창 OK', 'dialog OK')}` : label;
}

const LABEL_TEXT_CHARS = 40;

function describeAction(name: string, args: Record<string, unknown>, mask: (s: string) => string): string {
  switch (name) {
    case 'click':
      return t(`클릭 [${args.ref}]`, `Click [${args.ref}]`);
    case 'type':
      return `${t('입력', 'Type')} [${args.ref}] "${mask(String(args.text ?? '')).slice(0, LABEL_TEXT_CHARS)}"${parseBool(args.submit, false) ? ' ⏎' : ''}`;
    case 'select_option':
      return `${t('선택', 'Select')} [${args.ref}] "${args.option}"`;
    case 'hover':
      return `${t('호버', 'Hover')} [${args.ref}]`;
    case 'press_key':
      return `${t('키', 'Key')} ${args.key}`;
    case 'scroll':
      return `${t('스크롤', 'Scroll')} ${args.direction ?? 'down'}`;
    case 'load_all':
      if (String(args.direction ?? '').toLowerCase() === 'up') return t('위쪽 끝까지 불러오기', 'Load up to the start');
      return parseBool(args.from_top, false) ? t('맨 위부터 끝까지 불러오기', 'Load to the end from the top') : t('끝까지 불러오기', 'Load to the end');
    case 'navigate':
      return `${t('이동', 'Go to')} ${args.url}`;
    case 'go_back':
      return t('뒤로 가기', 'Back');
    case 'go_forward':
      return t('앞으로 가기', 'Forward');
    case 'reload':
      return args.hard ? t('강력 새로고침', 'Hard reload') : t('새로고침', 'Reload');
    case 'drag':
      return args.to_ref != null
        ? t(`드래그 [${args.from_ref}] → [${args.to_ref}]`, `Drag [${args.from_ref}] → [${args.to_ref}]`)
        : t(`드래그 [${args.from_ref}] (${args.dx ?? 0}, ${args.dy ?? 0})`, `Drag [${args.from_ref}] (${args.dx ?? 0}, ${args.dy ?? 0})`);
    case 'find':
      return `${t('요소 찾기', 'Find')} "${String(args.query ?? '').slice(0, 30)}"`;
    case 'get_html': {
      const refs = (Array.isArray(args.refs) ? args.refs : [args.refs ?? '']).slice(0, 8).join(', ');
      return `${t('HTML 보기', 'Read HTML')} ${refs}${args.up ? ` ↑${args.up}` : ''}`.trim();
    }
    case 'ask_page':
      return `${t('페이지에 묻기', 'Ask page')} "${String(args.question ?? '').slice(0, 40)}"`;
    case 'search_text':
      return `${t('텍스트 검색', 'Search text')} "${String(args.query ?? '').slice(0, 30)}"`;
    case 'list_images':
      return t('이미지 목록', 'List images');
    case 'view_images':
      return `${t('이미지 보기', 'View images')} ${(Array.isArray(args.ids) ? args.ids : [args.ids ?? '']).slice(0, 6).join(', ')}`.trim();
    case 'view_hidden':
      return t('숨은 입력 항목 모아 보기', 'View hidden fields');
    case 'get_console':
      return t('콘솔 조회', 'Read console');
    case 'resend_request':
      return `${t('요청 다시 보내기', 'Resend request')} [${String(args.id ?? '').slice(0, 20)}]${args.as ? ` · ${t('신원', 'as')} ${String(args.as).slice(0, 20)}` : ''}${args.note ? ` · ${String(args.note).slice(0, 30)}` : ''}`;
    case 'endpoint_map':
      return `${t('엔드포인트 지도', 'Endpoint map')}${args.host ? ` ${String(args.host).slice(0, 30)}` : ''}`;
    case 'check_security_headers':
      return t('보안 헤더 점검 (보내지 않음)', 'Check security headers (sends nothing)');
    case 'get_storage':
      return `${t('쿠키·저장소 보기', 'Read cookies and storage')}${args.kind && args.kind !== 'all' ? ` (${String(args.kind).slice(0, 10)})` : ''}`;
    case 'search_sources':
      return `${t('스크립트 검색', 'Search scripts')} ${args.preset ? `[${String(args.preset).slice(0, 12)}]` : `"${String(args.query ?? '').slice(0, 30)}"`}`;
    case 'get_source':
      return `${t('스크립트 보기', 'Read script')} ${String(args.script ?? args.url ?? '').slice(0, 40)}${args.line ? `:${args.line}` : ''}`;
    case 'list_sockets':
      return t('WebSocket·SSE 연결 목록', 'List WebSocket/SSE connections');
    case 'get_frames':
      return `${t('프레임 보기', 'Read frames')} ${String(args.id ?? '').slice(0, 10)}`;
    case 'compare_access':
      return `${t('권한 비교', 'Compare access')} ${t('신원', 'as')} ${String(args.as ?? '').slice(0, 20)} (${Array.isArray(args.ids) ? args.ids.length : 0})`;
    case 'evaluate_js':
      return `${t('JS 실행', 'Eval JS')} ${String(args.expression ?? '').slice(0, 35)}`;
    case 'close_tab':
      return `${t('탭 닫기', 'Close tab')} ${args.tab ?? ''}`;
    case 'get_page':
      return t('페이지 읽기', 'Read page');
    case 'get_page_text':
      return t('전체 텍스트 읽기', 'Read full text');
    case 'inspect_request':
      return `${t('요청 확인', 'Inspect request')} ${args.query ?? ''}`;
    case 'present_table':
      return t('표로 정리', 'Table');
    case 'check_links':
      return t('링크 점검', 'Check links');
    case 'check_accessibility':
      return t('접근성 점검', 'Accessibility check');
    case 'screenshot': {
      if (parseBool(args.overview, false)) return t('스크린샷 (페이지 전체 개요)', 'Screenshot (whole-page overview)');
      const parts = [...(args.part != null ? [args.part] : []), ...(Array.isArray(args.parts) ? args.parts : [])].slice(0, 6).join(', ');
      return parts ? t(`스크린샷 (부분 ${parts})`, `Screenshot (part ${parts})`) : t('스크린샷', 'Screenshot');
    }
    case 'wait':
      return args.until_text
        ? t(`대기 "${String(args.until_text).slice(0, 30)}" 나올 때까지 (최대 ${args.seconds ?? 10}초)`, `Wait for "${String(args.until_text).slice(0, 30)}" (up to ${args.seconds ?? 10}s)`)
        : t(`대기 ${args.seconds ?? 2}초`, `Wait ${args.seconds ?? 2}s`);
    case 'list_files':
      return `${t('파일 목록', 'List files')} ${args.path ?? ''}`;
    case 'download_file':
    case 'write_file':
      return t('프로젝트 파일 저장', 'Save project file');
    case 'read_file':
      return `${t('파일 읽기', 'Read file')} ${args.path}`;
    case 'upload_file':
      return `${t('파일 올리기', 'Upload file')} [${args.ref}] ${args.path}`;
    case 'web_search':
      return describeWebCall(args, t);
    case 'list_tabs':
      return t('탭 목록', 'List tabs');
    case 'switch_tab':
      return `${t('탭 전환', 'Switch tab')} ${args.tab ?? ''}`;
    case 'open_tab':
      return `${t('새 탭 열기', 'Open tab')} ${args.url ?? ''}`;
    case 'request_user_action':
      return `${t('사용자 작업 요청', 'User action needed')} (${args.reason ?? 'other'})`;
    case 'fill_identity':
      return `${t('본인정보 입력', 'Fill identity')} ${args.profile ?? ''}`.trim();
    case 'run_steps': {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const tools = steps.slice(0, 5).map((x) => String((x as { tool?: unknown } | null)?.tool ?? '?'));
      return `${t('여러 단계', 'Steps')} (${steps.length}): ${tools.join(', ')}${steps.length > 5 ? '…' : ''}`;
    }
    case 'fill_form': {
      // Never the values: a field can be a password.
      const n = Array.isArray(args.fields) ? args.fields.length : 0;
      return t(`폼 채우기 (${n}칸)`, `Fill form (${n} field${n === 1 ? '' : 's'})`);
    }
    case 'fill_saved':
      return `${t('보관함 입력', 'Fill saved')} [${args.ref}] ${args.key ?? ''}`;
    default:
      return name;
  }
}
