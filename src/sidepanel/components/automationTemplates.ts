import { t } from '../../lib/i18n';

export const templates = (): { label: string; text: string }[] => [
  {
    label: t('스모크 테스트', 'Smoke test'),
    text: t(
      [
        '# 빈 줄로 테스트 케이스를 구분합니다. #으로 시작하는 줄은 무시됩니다.',
        '페이지의 모든 메뉴/링크를 하나씩 눌러서 각 페이지가 정상적으로 열리는지(404, 오류 메시지, 빈 화면이 없는지) 확인해줘. 외부 사이트로 나가는 링크는 제외하고, 하나를 확인하면 원래 페이지로 돌아와서 다음 링크를 확인해.',
        '',
        '페이지에 있는 버튼들을 하나씩 눌러보고, 눌렀을 때 아무 반응이 없거나 오류가 나는 버튼이 있는지 확인해줘. 결제/삭제/전송처럼 되돌릴 수 없는 버튼은 누르지 마.',
      ].join('\n'),
      [
        '# Separate test cases with a blank line. Lines starting with # are ignored.',
        'Click every menu item/link on the page one by one and check that each page opens correctly (no 404, error message or blank screen). Skip links to external sites; after checking one, go back to the original page and check the next.',
        '',
        'Click each button on the page one by one and report any button that does nothing or raises an error. Do not press buttons that cannot be undone (payment, delete, send).',
      ].join('\n'),
    ),
  },
  {
    label: t('폼 검증', 'Form validation'),
    text: t(
      [
        '페이지의 입력 폼에 모든 칸을 비운 채 제출해서, 필수 항목에 대한 안내 메시지가 나오는지 확인해줘. 기대 결과: 제출되지 않고 어떤 칸이 필요한지 알려준다.',
        '',
        '이메일 칸에 "abc"처럼 잘못된 형식을 넣고 제출해서 형식 오류 메시지가 나오는지 확인해줘. 기대 결과: 잘못된 이메일이라는 안내가 나오고 제출되지 않는다.',
        '',
        '모든 칸에 올바른 값을 넣고 제출해서 정상 처리되는지 확인해줘. 기대 결과: 완료 메시지가 보이고 오류 응답(4xx/5xx)이 없다.',
      ].join('\n'),
      [
        'Submit the form on the page with every field empty and check that it says which fields are required. Expected: nothing is submitted and the required fields are pointed out.',
        '',
        'Enter an invalid value such as "abc" in the email field and submit. Expected: an invalid-email message appears and nothing is submitted.',
        '',
        'Fill every field with valid values and submit. Expected: a success message appears and there are no error responses (4xx/5xx).',
      ].join('\n'),
    ),
  },
  {
    label: t('검증 예시', 'Explicit checks'),
    text: t(
      '# 준비 URL은 테스트 환경 주소로 바꾸세요.\n프로필 저장 테스트\n준비 URL: http://localhost:3000/profile\n준비: 이름 입력칸을 비워줘.\n이름에 Pilot을 입력하고 저장 버튼을 눌러줘.\n검증 문구: 저장 완료\n검증 URL: /profile\n검증 값: ["#display-name", "Pilot"]',
      '# Change the setup URL to your test environment.\nSave a profile\nSetup URL: http://localhost:3000/profile\nSetup: Clear the name field.\nEnter Pilot as the name and click Save.\nCheck text: Saved\nCheck URL: /profile\nCheck value: ["#display-name", "Pilot"]',
    ),
  },
  {
    label: t('쇼핑몰 예시', 'Shop example'),
    text: t(
      [
        '상품 목록에서 상품 2개를 장바구니에 담아줘. 기대 결과: 장바구니 합계가 두 상품 가격의 합과 같다.',
        '',
        '쿠폰 코드에 WELCOME10을 입력하고 적용을 눌러줘. 기대 결과: 적용되었다는 메시지가 보이고 합계가 10% 할인된다.',
        '',
        '장바구니에 상품을 담고 주문하기를 눌러줘. 기대 결과: 주문 완료 메시지와 주문번호가 보인다.',
      ].join('\n'),
      [
        'Add two products from the product list to the cart. Expected: the cart total equals the sum of the two prices.',
        '',
        'Enter the coupon code WELCOME10 and apply it. Expected: a confirmation message appears and the total is 10% lower.',
        '',
        'Add a product to the cart and place the order. Expected: an order-complete message with an order number appears.',
      ].join('\n'),
    ),
  },
];

export const suggestPrompt = () =>
  t(
    [
      '이 페이지를 살펴보고(필요하면 같은 사이트의 링크 주소 2~3개까지만 navigate로 열어 본 뒤 돌아와서), 이 사이트에서 검증할 만한 테스트 케이스를 5~8개 제안해줘. 페이지를 클릭하거나 입력하지는 마.',
      '형식: 각 케이스는 "수행 절차 한두 문장" 다음 줄에 "기대 결과: …"를 쓰고, 케이스 사이는 빈 줄 하나로 구분해.',
      '제목, 번호, 머리말, 설명 없이 케이스만 출력해. 결제·삭제·전송처럼 되돌릴 수 없는 동작은 케이스에 넣지 마.',
    ].join('\n'),
    [
      'Look around this page (if needed, open at most 2-3 same-site link URLs with navigate and come back) and suggest 5-8 test cases worth verifying on this site. Do not click or type on the page.',
      'Format: each case is one or two sentences of steps, then a line "Expected: …"; separate cases with one blank line.',
      'Output only the cases, with no title, numbering, preamble or explanation. Leave out anything irreversible such as payment, deletion or sending.',
    ].join('\n'),
  );