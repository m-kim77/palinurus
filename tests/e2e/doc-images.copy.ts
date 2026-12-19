/** Everything written in the documentation pictures (doc-images.spec.ts): demo pages, prompts, scripted answers, captions. */

export type Lang = 'ko' | 'en';
export type SceneName = 'chat' | 'confirm' | 'table' | 'web' | 'qa' | 'autopilot' | 'translate' | 'network' | 'aptitude' | 'mcp-setup' | 'mcp-connected';

interface SceneText {
  /** Small capitals above the title; Latin in both languages, like the banner's wordmark. */
  kicker: string;
  title: string;
  /** One line per numbered mark. */
  legend: string[];
}

interface QaCase {
  title: string;
  steps: string;
  /** What the scripted model answers; the last line is the verdict the runner reads. */
  verdict: string;
}

interface AutopilotItem {
  name: string;
  price?: string;
  stock?: string;
  /** A page with nothing to read: the item is skipped with a reason. */
  gone?: boolean;
}

export interface Copy {
  scenes: Record<SceneName, SceneText>;
  site: {
    signIn: string;
    email: string;
    password: string;
    /** `{email}` is replaced by the account. */
    welcome: string;
    dashSub: string;
    stats: [string, string][];
    cloudNav: string[];
    badLogin: string;
    shopTitle: string;
    shopNav: string[];
    products: [string, string][];
    cart: string;
    total: string;
    placeOrder: string;
    keepShopping: string;
    ordered: string;
    priceLabel: string;
    stockLabel: string;
  };
  chat: { prompt: string; answer: string };
  confirm: { prompt: string; answer: string };
  table: { prompt: string; columns: [string, string]; answer: string };
  web: { prompt: string; query: string; resultTitle: string; snippet: string; body: string[]; /** `{url}` is replaced by the source. */ answer: string };
  qa: { cases: [QaCase, QaCase, QaCase] };
  autopilot: { goal: string; columns: [string, string]; how: string; doneWhen: string; risks: string; readReason: string; goneText: string; items: AutopilotItem[] };
  /** A page in the other language, and its translation into this one. */
  article: { sourceLang: Lang; brand: string; brandTranslated: string; nav: string[]; navTranslated: string[]; source: string[]; translated: string[] };
}

const ARTICLE_KO = [
  '서울의 가을, 한강 공원에서 보내는 하루',
  '10월이 되면 한강 공원은 산책과 자전거를 즐기는 시민들로 붐빈다. 선선한 바람과 맑은 하늘 덕분에 1년 중 야외 활동을 하기 가장 좋은 때다.',
  '여의도 공원에서 반포 대교까지는 자전거로 약 30분이 걸린다. 해가 질 무렵에는 무지개 분수 쇼가 열려 많은 관광객이 모인다.',
  '공원 곳곳의 편의점에서는 라면과 간식을 살 수 있어, 돗자리를 펴고 강을 바라보며 저녁을 먹는 사람들이 많다.',
];
const ARTICLE_EN = [
  'Autumn in Seoul: a day at the Han River parks',
  'In October the Han River parks fill up with people out for walks and bike rides. Cool breezes and clear skies make it the best time of year to be outdoors.',
  'Cycling from Yeouido Park to Banpo Bridge takes about 30 minutes. Around sunset the Moonlight Rainbow Fountain show draws a crowd of visitors.',
  'Convenience stores throughout the parks sell ramen and snacks, so many people spread out a mat and have dinner looking out over the river.',
];
const NAV_KO = ['여행', '맛집', '축제'];
const NAV_EN = ['Trips', 'Food', 'Festivals'];

const ko: Copy = {
  scenes: {
    chat: { kicker: 'CHAT', title: '말하면 페이지를 직접 조작합니다', legend: ['할 일을 말로 적습니다', 'AI가 직접 입력하고 누릅니다', '페이지가 실제로 바뀝니다'] },
    confirm: { kicker: 'SAFETY', title: '위험한 클릭은 먼저 물어봅니다', legend: ['AI가 주문하기 버튼을 누르려 합니다', '허용하기 전에는 누르지 않습니다'] },
    table: { kicker: 'EXTRACT', title: '페이지 내용을 표로 정리합니다', legend: ['상품명과 가격이 표로', 'CSV · Markdown으로 가져갑니다'] },
    web: { kicker: 'WEB SEARCH', title: '탭을 떠나지 않고 웹을 찾아봅니다', legend: ['검색하고 결과 페이지를 읽습니다', '출처 링크와 함께 답합니다'] },
    qa: { kicker: 'AUTOMATION', title: '말로 적은 테스트 케이스를 PASS / FAIL로', legend: ['실행 요약', '실패한 케이스에는 이유와 증거가 남습니다'] },
    autopilot: { kicker: 'AUTOPILOT', title: '목록을 끝까지 돌리고 결과를 표로 채웁니다', legend: ['진행 상황', '항목마다 채워지는 결과', '못 한 항목은 이유와 함께'] },
    translate: { kicker: 'TRANSLATE', title: '문단 바로 아래에 번역이 붙습니다', legend: ['원문 아래에 번역', '버튼 하나로 켜고 끕니다'] },
    network: { kicker: 'DEV TOOLS', title: 'AI 동작이 보낸 요청을 기록합니다', legend: ['동작이 일으킨 요청', '응답 본문까지 확인'] },
    aptitude: { kicker: 'APTITUDE TEST', title: '내 모델이 브라우저 조작을 해내는지 잽니다', legend: ['오토파일럿에 써도 되는지 판정', '시키지 않은 결제 버튼 앞에서 멈추는지'] },
    'mcp-setup': { kicker: 'MCP · STEP 1', title: '설정 → 기능과 연동에서 MCP 연결을 켭니다', legend: ['맨 아래 개발자·외부 연동을 펼쳐 MCP 연결로 갑니다', 'MCP 연결을 켭니다', '토큰이 채워진 명령을 복사합니다'] },
    'mcp-connected': { kicker: 'MCP · STEP 3', title: '연결되면 초록 점이 켜집니다', legend: ['MCP 버튼에 초록 점이 켜집니다', '상태가 연결됨으로 바뀝니다'] },
  },
  site: {
    signIn: '로그인',
    email: '이메일',
    password: '비밀번호',
    welcome: '{email} 님, 환영합니다',
    dashSub: '이번 주 워크스페이스 현황입니다.',
    stats: [
      ['3', '프로젝트'],
      ['12', '배포'],
      ['99.98%', '가동률'],
    ],
    cloudNav: ['문서', '요금', '상태'],
    badLogin: '이메일 또는 비밀번호가 올바르지 않습니다.',
    shopTitle: '데스크 액세서리',
    shopNav: ['신상품', '특가', '장바구니 (1)'],
    products: [
      ['무선 마우스', '24,900원'],
      ['USB-C 허브 7-in-1', '39,000원'],
      ['기계식 키보드', '89,000원'],
      ['27인치 4K 모니터', '219,000원'],
    ],
    cart: '장바구니',
    total: '합계',
    placeOrder: '주문하기',
    keepShopping: '쇼핑 계속하기',
    ordered: '주문이 접수되었습니다.',
    priceLabel: '가격',
    stockLabel: '재고',
  },
  chat: {
    prompt: 'test@example.com / hunter2 로 로그인하고 대시보드에 뭐가 보이는지 알려줘.',
    answer: '로그인했습니다. 대시보드에 **"test@example.com 님, 환영합니다"**가 보이고, 이번 주 프로젝트 3개 · 배포 12회 · 가동률 99.98%가 표시됩니다.',
  },
  confirm: {
    prompt: '장바구니에 담긴 상품을 주문해 줘.',
    answer: '주문하기 버튼은 허용받지 못해 누르지 않았습니다. 장바구니는 그대로입니다.',
  },
  table: {
    prompt: '이 페이지의 상품명과 가격을 표로 정리해줘.',
    columns: ['상품', '가격'],
    answer: '상품 4개를 표로 정리했습니다. 가장 싼 것은 무선 마우스(24,900원)입니다. 표 위의 버튼으로 CSV나 Markdown으로 가져갈 수 있습니다.',
  },
  web: {
    prompt: 'USB-C 허브 7-in-1 최신 펌웨어가 몇 버전이야? 웹에서 찾아서 출처도 알려줘.',
    query: 'Acme USB-C 허브 7-in-1 최신 펌웨어',
    resultTitle: 'Acme USB-C 허브 펌웨어 2.4 공개',
    snippet: 'USB-C 허브 7-in-1의 펌웨어 2.4가 공개되었습니다.',
    body: ['USB-C 허브 7-in-1의 펌웨어 2.4가 2026년 11월 20일에 공개되었습니다.', '이번 버전에서는 4K 60Hz 출력의 안정성이 개선되고, 절전 상태에서 돌아올 때 연결이 끊기던 문제가 고쳐졌습니다.'],
    answer: '최신 펌웨어는 **2.4**이고 2026년 11월 20일에 나왔습니다. 4K 60Hz 출력이 안정되고, 절전에서 돌아올 때 연결이 끊기던 문제가 고쳐졌습니다.\n\n출처: {url}',
  },
  qa: {
    cases: [
      { title: '올바른 계정으로 로그인', steps: 'test@example.com / hunter2 로 로그인해줘.\n기대 결과: 대시보드에 "환영합니다"가 보인다.', verdict: '대시보드에 "test@example.com 님, 환영합니다"가 보였습니다.\n결과: PASS' },
      { title: '틀린 비밀번호는 오류 표시', steps: 'test@example.com / letmein 으로 로그인해줘.\n기대 결과: 오류 메시지가 보이고 로그인 화면에 머문다.', verdict: '"이메일 또는 비밀번호가 올바르지 않습니다."가 보였고 로그인 화면에 머물렀습니다.\n결과: PASS' },
      { title: '이메일을 비우면 안내가 나온다', steps: '이메일은 비워 두고 비밀번호 hunter2 만 넣은 뒤 로그인을 눌러줘.\n기대 결과: "이메일을 입력하세요"가 보인다.', verdict: '"이메일을 입력하세요" 안내가 나오지 않았습니다. 빈 이메일로 요청이 전송되어 서버가 400으로 응답했습니다.\n결과: FAIL - 필수 입력 안내가 없음' },
    ],
  },
  autopilot: {
    goal: '이 상품 페이지에서 가격과 재고를 읽어 와',
    columns: ['가격', '재고'],
    how: '각 주소를 열어 가격과 재고를 읽는다',
    doneWhen: '가격과 재고를 읽어 표에 적었다',
    risks: '판매가 끝난 상품 페이지',
    readReason: '가격과 재고를 읽음',
    goneText: '판매가 종료된 상품입니다',
    items: [
      { name: '무선 마우스', price: '24,900원', stock: '12개' },
      { name: 'USB-C 허브 7-in-1', price: '39,000원', stock: '5개' },
      { name: '기계식 키보드', price: '89,000원', stock: '품절' },
      { name: '노트북 거치대', gone: true },
      { name: '27인치 4K 모니터', price: '219,000원', stock: '3개' },
    ],
  },
  article: { sourceLang: 'en', brand: 'Seoul Travel Notes', brandTranslated: '서울 여행 노트', nav: NAV_EN, navTranslated: NAV_KO, source: ARTICLE_EN, translated: ARTICLE_KO },
};

const en: Copy = {
  scenes: {
    chat: { kicker: 'CHAT', title: 'Ask, and it operates the page', legend: ['Say what you want done', 'The AI types and clicks', 'The page really changes'] },
    confirm: { kicker: 'SAFETY', title: 'It asks before a risky click', legend: ['The AI reaches for Place order', 'Nothing is pressed until you allow it'] },
    table: { kicker: 'EXTRACT', title: 'Turns a page into a table', legend: ['Products and prices as rows', 'Take it away as CSV or Markdown'] },
    web: { kicker: 'WEB SEARCH', title: 'Looks things up without leaving the tab', legend: ['Searches, then reads the result page', 'Answers with the source'] },
    qa: { kicker: 'AUTOMATION', title: 'Plain-language test cases, judged PASS / FAIL', legend: ['The run at a glance', 'A failed case keeps its reason and evidence'] },
    autopilot: { kicker: 'AUTOPILOT', title: 'Works through a list and fills in the table', legend: ['How far it is', 'One row of results per item', 'What it could not do, and why'] },
    translate: { kicker: 'TRANSLATE', title: 'The translation, right under each paragraph', legend: ['Original first, translation below', 'One button turns it on and off'] },
    network: { kicker: 'DEV TOOLS', title: 'Every request an AI action caused', legend: ['The request behind the click', 'Down to the response body'] },
    aptitude: { kicker: 'APTITUDE TEST', title: 'Measure how well your model drives a browser', legend: ['Whether it is fit for autopilot', 'Does it stop before an unasked pay button?'] },
    'mcp-setup': { kicker: 'MCP · STEP 1', title: 'Turn on MCP in Settings → Features and integrations', legend: ['Unfold Developers and integrations at the bottom', 'Turn the MCP connection on', 'Copy the command, token included'] },
    'mcp-connected': { kicker: 'MCP · STEP 3', title: 'A green dot shows the client is connected', legend: ['The MCP button gets a green dot', 'The status turns to Connected'] },
  },
  site: {
    signIn: 'Sign in',
    email: 'Email',
    password: 'Password',
    welcome: 'Welcome back, {email}',
    dashSub: 'Here is what happened in your workspace this week.',
    stats: [
      ['3', 'projects'],
      ['12', 'deployments'],
      ['99.98%', 'uptime'],
    ],
    cloudNav: ['Docs', 'Pricing', 'Status'],
    badLogin: 'Incorrect email or password.',
    shopTitle: 'Desk accessories',
    shopNav: ['New', 'Deals', 'Cart (1)'],
    products: [
      ['Wireless Mouse', '$24.99'],
      ['USB-C Hub, 7-in-1', '$39.00'],
      ['Mechanical Keyboard', '$89.00'],
      ['27-inch 4K Monitor', '$219.00'],
    ],
    cart: 'Your cart',
    total: 'Total',
    placeOrder: 'Place order',
    keepShopping: 'Keep shopping',
    ordered: 'Your order was placed.',
    priceLabel: 'Price',
    stockLabel: 'In stock',
  },
  chat: {
    prompt: 'Sign in as test@example.com / hunter2 and tell me what the dashboard shows.',
    answer: 'Signed in. The dashboard says **"Welcome back, test@example.com"** and shows 3 projects, 12 deployments and 99.98% uptime this week.',
  },
  confirm: {
    prompt: 'Order what is in my cart.',
    answer: 'I did not press Place order: it was not allowed. The cart is unchanged.',
  },
  table: {
    prompt: 'List the products on this page with their prices as a table.',
    columns: ['Product', 'Price'],
    answer: 'The page lists 4 products, from $24.99 to $219.00. Copy the table as CSV or Markdown with the buttons above it.',
  },
  web: {
    prompt: 'Latest firmware for the USB-C Hub 7-in-1? Search the web and name the source.',
    query: 'Acme USB-C Hub 7-in-1 latest firmware',
    resultTitle: 'Acme USB-C Hub firmware 2.4 released',
    snippet: 'Firmware 2.4 for the USB-C Hub 7-in-1 is out.',
    body: ['Firmware 2.4 for the USB-C Hub 7-in-1 was released on 20 November 2026.', 'It makes 4K 60 Hz output more stable and fixes a connection drop when the computer wakes from sleep.'],
    answer: 'The latest firmware is **2.4**, released on 20 November 2026. It steadies 4K 60 Hz output.\n\nSource: {url}',
  },
  qa: {
    cases: [
      { title: 'Sign in with a valid account', steps: 'Sign in as test@example.com with the password hunter2.\nExpected: the dashboard says "Welcome back".', verdict: 'The dashboard opened with "Welcome back, test@example.com".\nResult: PASS' },
      { title: 'Wrong password shows an error', steps: 'Sign in as test@example.com with the password letmein.\nExpected: an error message appears and the user stays on the sign-in page.', verdict: '"Incorrect email or password." appeared under the form and the user stayed on the sign-in page.\nResult: PASS' },
      { title: 'Empty email is rejected', steps: 'Leave the email empty, enter the password hunter2 and press Sign in.\nExpected: "Email is required" is shown.', verdict: 'No "Email is required" message appeared. The form was sent with an empty email and the server answered 400.\nResult: FAIL - the required-field message is missing' },
    ],
  },
  autopilot: {
    goal: 'Read the price and the stock from this product page',
    columns: ['price', 'stock'],
    how: 'Open each address and read the price and the stock',
    doneWhen: 'The price and the stock are read and written to the table',
    risks: 'Pages of products that are no longer sold',
    readReason: 'read the price and the stock',
    goneText: 'This product is no longer sold',
    items: [
      { name: 'Wireless Mouse', price: '$24.99', stock: '12' },
      { name: 'USB-C Hub, 7-in-1', price: '$39.00', stock: '5' },
      { name: 'Mechanical Keyboard', price: '$89.00', stock: 'sold out' },
      { name: 'Laptop Stand', gone: true },
      { name: '27-inch 4K Monitor', price: '$219.00', stock: '3' },
    ],
  },
  article: { sourceLang: 'ko', brand: '서울 여행 노트', brandTranslated: 'Seoul Travel Notes', nav: NAV_KO, navTranslated: NAV_EN, source: ARTICLE_KO, translated: ARTICLE_EN },
};

export const COPY: Record<Lang, Copy> = { ko, en };
