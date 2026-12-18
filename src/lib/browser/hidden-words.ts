/** Plain words for what kind of field a hidden control is and why a person cannot see it (card and summary picture). */
import { t } from '../i18n';
import type { HiddenReason } from './injected-snapshot';

export function kindName(role: string): string {
  switch (role) {
    case 'checkbox':
      return t('체크박스', 'Checkbox');
    case 'radio':
      return t('라디오 버튼', 'Radio button');
    case 'combobox':
      return t('선택 상자', 'Drop-down');
    case 'switch':
      return t('스위치', 'Switch');
    case 'slider':
      return t('슬라이더', 'Slider');
    case 'textbox':
    case 'searchbox':
      return t('입력란', 'Text field');
    default:
      return t('입력 항목', 'Field');
  }
}

export function reasonName(reason: HiddenReason): string {
  switch (reason) {
    case 'tiny':
      return t('작아서 안 보임', 'Too small to see');
    case 'transparent':
      return t('투명해서 안 보임', 'Transparent');
    case 'clipped':
      return t('잘려서 안 보임', 'Cut off');
    case 'off-page':
      return t('화면 밖에 있음', 'Placed off the page');
  }
}
