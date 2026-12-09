/**
 * A stand-in for the 행정안전부 간편인증 window, with the structure the live window had on
 * 2026-12-09 (ids, data-ids, classes, labels and option texts were read from it; the certificate
 * list follows its Vue template). The script mimics what the real one does on clicks.
 * No request leaves the page: "인증 요청" only records what would have been sent.
 */
export const EASYSIGN_ORIGIN = 'https://easysign.anyid.go.kr';
export const EASYSIGN_URL = `${EASYSIGN_ORIGIN}/esign/`;

const PROVIDERS = ['통신사PASS', '뱅크샐러드', '토스', '네이버', 'NH인증서', '국민인증서', '삼성패스', 'IBK인증서', '카카오톡', '신한인증서', '하나인증서', '우리인증서', '카카오뱅크'];

export function easysignBody(opts: { providers?: string[]; extraConsent?: boolean; ssn?: boolean } = {}): string {
  const providers = opts.providers ?? PROVIDERS;
  return `
<div id="oacxDiv"><div id="oacxEmbededContents" tabindex="0" class="wrap oacxWrap"><div id="oacxBody">
  <header><div class="step1-header"><h1><span>간편인증</span></h1></div></header>
  <div class="pcView">
    <div class="selectLayout"><div class="provider-list"><h2>민간 인증서</h2>
      <div class="list list-top"><ul class="oacx-scroll-y">
        ${providers.map((p) => `<li class=""><label><a href="javascript:void(0);" class="logoBg"><span class="imgBox"><img alt="${p}"></span></a> <span class="label-nm"><p>${p}</p></span></label></li>`).join('\n        ')}
      </ul></div>
    </div></div>
    <div class="formLayout"><section class="select"><form>
      <h2>본인인증 정보 입력</h2>
      <div class="tab-content"><div data-id="tabPush" class="tab-content-item"><ul class="userInfo">
        <li><div class="ul-th"><label for="oacx_name">이름</label></div>
          <div class="ul-td"><input data-id="oacx_name" type="text" title="이름" id="oacx_name" placeholder="홍길동" maxlength="50"></div></li>
        <li><div class="ul-th"><label for="oacx_birth">생년월일</label></div>
          <div class="ul-td"><input data-id="oacx_birth" type="text" id="oacx_birth" inputmode="numeric" title="생년월일 여덟자리" placeholder="19900101" maxlength="8" class="onlyNum"></div></li>
        <li class="oacx-ssn" style="${opts.ssn ? '' : 'display: none;'}"><div class="ul-th"><label for="oacx_num1">주민등록번호</label></div>
          <div class="ul-td"><input data-id="oacx_num1" type="text" id="oacx_num1" maxlength="6"> <input data-id="oacx_num2" type="password" maxlength="7"></div></li>
        <li class="none-telecom"><div class="ul-th"><label for="oacx_phone2">휴대폰 번호</label></div>
          <div class="ul-td">
            <select title="통신사 선택" data-id="oacx_phone0" class="one-third mr15" style="display: none;">
              <option value="통신사">통신사</option><option value="S">SKT</option><option value="K">KT</option><option value="L">LGU+</option>
              <option value="S">SKT알뜰폰</option><option value="K">KT알뜰폰</option><option value="L">LGU+알뜰폰</option>
            </select>
            <select title="휴대폰번호 앞자리 선택" data-id="oacx_phone1">
              <option value="010">010</option><option value="011">011</option><option value="016">016</option><option value="017">017</option><option value="018">018</option><option value="019">019</option>
            </select>
            <input data-id="oacx_phone2" type="text" inputmode="numeric" title="휴대폰번호 뒷자리 여덟자리" id="oacx_phone2" placeholder="12341234" maxlength="8" class="onlyNum phone">
          </div></li>
      </ul></div></div>
      <dl class="agree">
        <dt><span>서비스 이용에 대한 동의</span> <label for="totalAgree" class="smBtn"><input id="totalAgree" type="checkbox"> 전체동의 </label></dt>
        <dd class="pcAgree"><ul>
          <li><input id="privacy" type="checkbox"> <label for="privacy">개인정보 수집ㆍ이용 동의</label> <button type="button" class="smBtn2">보기</button></li>
          <li><input id="policy3" type="checkbox"> <label for="policy3">개인정보 제3자 제공 동의</label> <button type="button" class="smBtn2">보기</button></li>
          <li><input id="policy4" type="checkbox"> <label for="policy4">서비스이용약관 동의</label> <button type="button" class="smBtn2">보기</button></li>
          ${opts.extraConsent ? '<li><input id="policy9" type="checkbox"> <label for="policy9">마케팅 정보 수신 동의 (선택)</label></li>' : ''}
        </ul></dd>
      </dl>
      <div class="btnArea">
        <button type="button" class="basic white w30 popup-close">닫기</button>
        <button type="button" class="basic sky w70">인증 요청</button>
        <button type="button" class="basic sky w70" style="display: none;">인증 완료</button>
      </div>
      <p id="sent" data-testid="sent"></p>
    </form></section></div>
  </div>
</div></div></div>`;
}

/** What the window's own script does, reduced to what autofill touches. Runs against `document`. */
export const EASYSIGN_SCRIPT = `
(function () {
  window.__requests = [];
  var items = Array.prototype.slice.call(document.querySelectorAll('ul.oacx-scroll-y > li'));
  var telecom = document.querySelector('select[data-id="oacx_phone0"]');
  items.forEach(function (li) {
    li.addEventListener('click', function () {
      // The real window re-renders a tick later (Vue).
      setTimeout(function () {
        items.forEach(function (x) { x.className = x === li ? 'selected' : ''; });
        telecom.style.display = /PASS/.test(li.textContent) ? '' : 'none';
      }, 30);
    });
  });
  var boxes = Array.prototype.slice.call(document.querySelectorAll('dl.agree dd input[type=checkbox]'));
  document.getElementById('totalAgree').addEventListener('change', function (e) {
    boxes.forEach(function (b) { b.checked = e.target.checked; });
  });
  Array.prototype.slice.call(document.querySelectorAll('.btnArea button.sky')).forEach(function (btn) {
    if (btn.textContent.replace(/\\s/g, '') !== '인증요청') return;
    btn.addEventListener('click', function () {
      var selected = document.querySelector('ul.oacx-scroll-y > li.selected');
      var sent = {
        provider: selected ? selected.textContent.replace(/\\s/g, '') : '',
        name: document.getElementById('oacx_name').value,
        birth: document.getElementById('oacx_birth').value,
        telecom: telecom.style.display === 'none' ? '' : telecom.options[telecom.selectedIndex].text,
        phone: document.querySelector('select[data-id="oacx_phone1"]').value + document.getElementById('oacx_phone2').value,
        agreed: boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.id; }),
      };
      window.__requests.push(sent);
      document.getElementById('sent').textContent = 'requests: ' + window.__requests.length;
    });
  });
})();`;

export function easysignPage(opts: Parameters<typeof easysignBody>[0] = {}): string {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>행정안전부 간편인증</title></head><body>${easysignBody(opts)}<script>${EASYSIGN_SCRIPT}</script></body></html>`;
}
