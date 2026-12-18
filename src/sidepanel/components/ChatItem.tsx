import { useState } from 'react';
import { toCSV, toMarkdownTable } from '../../lib/agent/table';
import { t } from '../../lib/i18n';
import { dividerText, downloadText, type Source, type UIItem } from './chatItems';
import { Markdown } from './ChatMarkdown';

export function Item({
  item,
  showReasoning = true,
  canEdit = false,
  onRetry,
  onEdit,
  onRate,
  photos,
  onOpenPhoto,
}: {
  item: UIItem;
  showReasoning?: boolean;
  canEdit?: boolean;
  onRetry?: (id: number) => void;
  onEdit?: (id: number) => void;
  onRate?: (itemId: number, runId: string, rating: 'up' | 'down') => void;
  /** The pictures sent with this message, while the panel still has them (session-screen §4.3): shown in the bubble. */
  photos?: readonly { name: string; url: string }[];
  onOpenPhoto?: (photo: { name: string; url: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  switch (item.kind) {
    case 'user':
      return (
        <div className="msg user" data-testid="msg-user">
          <div>{item.text}</div>
          {photos && photos.length > 0 && (
            <div className="msg-photos" data-testid="msg-photos">
              {photos.map((p, i) => (
                <button key={i} type="button" className="msg-photo" aria-label={t(`${p.name} 크게 보기`, `View ${p.name} larger`)} onClick={() => onOpenPhoto?.(p)}>
                  <img src={p.url} alt={p.name} />
                </button>
              ))}
            </div>
          )}
          {photos && photos.length === 0 && !!item.photoCount && (
            <div className="msg-photos-gone" data-testid="msg-photos-gone">
              {t(`사진 ${item.photoCount}장`, `${item.photoCount} photo${item.photoCount === 1 ? '' : 's'}`)}
            </div>
          )}
          {item.attachments.length > 0 && <div className="msg-attach">📎 {item.attachments.join(', ')}</div>}
          {canEdit && (onRetry || onEdit) && (
            <div className="msg-actions">
              {onRetry && (
                <button
                  className="icon-btn"
                  data-testid="msg-retry"
                  title={t('이 메시지부터 다시 보내기 (브라우저 상태는 되돌리지 않습니다)', 'Retry from this message (browser state is not reverted)')}
                  onClick={() => onRetry(item.id)}
                >
                  ↻
                </button>
              )}
              {onEdit && (
                <button
                  className="icon-btn"
                  data-testid="msg-edit"
                  title={t('이 메시지 수정해서 다시 보내기 (브라우저 상태는 되돌리지 않습니다)', 'Edit and resend from this message (browser state is not reverted)')}
                  onClick={() => onEdit(item.id)}
                >
                  ✎
                </button>
              )}
            </div>
          )}
        </div>
      );
    case 'assistant':
      return (
        <>
          {item.model && (
            <div className="msg-head" data-testid="msg-model">
              <b>{item.model.model || item.model.name}</b>
              <span className={`badge ${item.model.local ? 'local' : 'api'}`}>{item.model.local ? t('로컬', 'Local') : 'API'}</span>
            </div>
          )}
          <div className={`msg assistant${item.streaming ? ' streaming' : ''}`} data-testid={item.streaming ? 'msg-streaming' : 'msg-assistant'}>
            {showReasoning && item.reasoning && (
              <details className="reasoning" open={item.streaming && !item.text ? true : undefined}>
                <summary>{t('생각 과정', 'Reasoning')}</summary>
                <pre>{item.reasoning}</pre>
              </details>
            )}
            {(item.text || !item.streaming) && (
              <div className="text md">
                <Markdown text={item.text} />
              </div>
            )}
          </div>
          {!item.streaming && item.runId && onRate && (
            <div className="rating-row" data-testid="msg-rating">
              <button
                className={`icon-btn${item.rating === 'up' ? ' rated' : ''}`}
                data-testid="rate-up"
                aria-pressed={item.rating === 'up'}
                title={t('좋아요 (사용량 대시보드에 기록)', 'Helpful (recorded in local Usage dashboard)')}
                onClick={() => onRate(item.id, item.runId!, 'up')}
              >
                👍
              </button>
              <button
                className={`icon-btn${item.rating === 'down' ? ' rated' : ''}`}
                data-testid="rate-down"
                aria-pressed={item.rating === 'down'}
                title={t('아쉬워요 (사용량 대시보드에 기록)', 'Not helpful (recorded in local Usage dashboard)')}
                onClick={() => onRate(item.id, item.runId!, 'down')}
              >
                👎
              </button>
            </div>
          )}
        </>
      );
    case 'tool':
      return (
        <div className={`msg tool ${item.status}`} data-testid="msg-tool" data-status={item.status}>
          <button className="tool-line" onClick={() => setOpen(!open)}>
            <span className="tool-icon">{item.status === 'running' ? <span className="spinner" /> : item.status === 'ok' ? '✓' : '✕'}</span>
            {item.label}
            {item.ms != null && (
              <small className="muted tool-time" title={item.llmMs ? t(`모델 판단 ${(item.llmMs / 1000).toFixed(1)}s + 동작 ${(item.ms / 1000).toFixed(1)}s`, `model ${(item.llmMs / 1000).toFixed(1)}s + action ${(item.ms / 1000).toFixed(1)}s`) : undefined}>
                {item.llmMs ? `${(item.llmMs / 1000).toFixed(1)}s + ` : ''}
                {(item.ms / 1000).toFixed(1)}s
              </small>
            )}
          </button>
          {item.sources && item.sources.length > 0 && <Sources list={item.sources} />}
          {open && item.detail && <pre className="tool-detail">{item.detail}</pre>}
        </div>
      );
    case 'error':
      return (
        <div className="msg error" data-testid="msg-error">
          {item.text}
        </div>
      );
    case 'info':
      return <div className="msg info">{item.text}</div>;
    case 'divider':
      return (
        <div className="msg-divider" role="separator" data-testid="model-divider">
          <span>{dividerText(item.model)}</span>
        </div>
      );
    case 'guidance':
      return (
        <div className={`msg guidance ${item.state}`} data-testid="msg-guidance" data-state={item.state}>
          <div className="guidance-head">
            <b>{item.mode === 'change' ? t('남은 작업 변경', 'Change the rest') : t('지시 추가', 'Added instruction')}</b>
            <span className="badge" data-testid="guidance-state">
              {item.state === 'pending' ? t('대기', 'Waiting') : item.state === 'applied' ? t('반영됨', 'Applied') : t('전달 안 됨', 'Not delivered')}
            </span>
          </div>
          <div>{item.text}</div>
          {item.state === 'discarded' && <small className="muted">{t('실행이 끝났거나 계획이 먼저 바뀌어서 전달하지 않았습니다. 새 실행으로 보내지 않습니다.', 'The run ended or the plan changed first, so it was not delivered. It is not sent to a new run.')}</small>}
        </div>
      );
    case 'plan':
      return (
        <div className="msg plan" data-testid="plan">
          <div className="plan-title">📋 {t(`긴 요청이라 ${item.steps.length}단계로 나눠서 진행합니다`, `A long request: doing it in ${item.steps.length} steps`)}</div>
          <ol>
            {item.steps.map((s, i) => (
              <li key={i} className={s.status} data-testid="plan-step" data-status={s.status}>
                <span className="plan-icon">{s.status === 'running' ? <span className="spinner" /> : s.status === 'done' ? '✓' : s.status === 'failed' ? '✕' : '○'}</span>
                <span>
                  {s.text}
                  {s.note && <small className="plan-note">{s.note}</small>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      );
    case 'table':
      return <TableItem item={item} />;
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Pages a web_search found or read, as links the user can open. */
function Sources({ list }: { list: Source[] }) {
  return (
    <ol className="sources" data-testid="sources">
      {list.map((s, i) => (
        <li key={i}>
          <a href={s.url} target="_blank" rel="noreferrer" title={s.url}>
            {s.title}
          </a>{' '}
          <small className="muted">
            {hostOf(s.url)}
            {s.date ? ` · ${s.date}` : ''}
          </small>
        </li>
      ))}
    </ol>
  );
}

const TABLE_PREVIEW_ROWS = 100;

function TableItem({ item }: { item: Extract<UIItem, { kind: 'table' }> }) {
  const [copied, setCopied] = useState('');
  const copy = async (label: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };
  const shown = item.rows.slice(0, TABLE_PREVIEW_ROWS);
  return (
    <div className="msg table" data-testid="msg-table">
      <div className="table-head">
        <b>{item.title || t('표', 'Table')}</b> <small className="muted">{t(`${item.rows.length}행`, `${item.rows.length} rows`)}</small>
        <span className="spacer" />
        <button className="ghost" onClick={() => copy('csv', toCSV(item))}>
          {copied === 'csv' ? t('복사됨', 'Copied') : t('CSV 복사', 'Copy CSV')}
        </button>
        <button className="ghost" data-testid="table-csv" onClick={() => downloadText(`${(item.title || 'table').replace(/[^\p{L}\p{N}_-]+/gu, '_')}.csv`, '\ufeff' + toCSV(item), 'text/csv')}>
          {t('CSV 저장', 'Save CSV')}
        </button>
        <button className="ghost" onClick={() => copy('md', toMarkdownTable(item))}>
          {copied === 'md' ? t('복사됨', 'Copied') : 'Markdown'}
        </button>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {item.columns.map((c, i) => (
                <th key={i}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {item.rows.length > shown.length && <small className="muted">{t(`(+${item.rows.length - shown.length}행 더 — CSV로 받으세요)`, `(+${item.rows.length - shown.length} more rows — download the CSV)`)}</small>}
    </div>
  );
}
