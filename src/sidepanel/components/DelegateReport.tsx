import { useMemo, useState } from "react";
import { buildIssueLink, reportOfRun } from "../../lib/delegate/report";
import type { Diagnosis } from "../../lib/delegate/diagnose";
import type { DelegateRecord } from "../../lib/delegate/types";
import { t } from "../../lib/i18n";

/** The extension's version for the report; 'unknown' where no manifest is readable. */
export function extensionVersion(): string {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return "unknown";
  }
}

/**
 * The stuck report of one run, shown before anything leaves the panel (delegate-task §4.8). The text is
 * what report.ts builds from the allowed fields only; the user may edit it. The panel sends nothing: the
 * link opens GitHub's new-issue page with the text filled in, and the user submits it with their own account.
 */
export function DelegateReport({
  record,
  diagnosis,
  version = extensionVersion(),
}: {
  record: DelegateRecord;
  diagnosis: Diagnosis;
  version?: string;
}) {
  const report = useMemo(
    () => reportOfRun(record, diagnosis, version),
    [record, diagnosis, version],
  );
  const [text, setText] = useState(report.body);
  const [copied, setCopied] = useState(false);
  const link = buildIssueLink({ ...report, body: text });
  return (
    <div className="delegate-report" data-testid="delegate-report">
      <p className="hint small">
        {t(
          "아무것도 자동으로 보내지 않습니다. 아래 내용만 보고서가 됩니다(주소, 페이지 글, 지시문, 답변은 들어 있지 않습니다). 고쳐도 됩니다. 확인한 뒤 직접 GitHub에서 올리거나 복사해 보내세요.",
          "Nothing is sent automatically. Only the text below becomes the report (no addresses, page text, instructions or answers). You may edit it. Check it, then post it on GitHub yourself or copy it.",
        )}
      </p>
      <b className="small" data-testid="delegate-report-title">
        {report.title}
      </b>
      <textarea
        className="delegate-report-text"
        data-testid="delegate-report-text"
        rows={10}
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
      />
      {link.summarised && (
        <p className="hint small" data-testid="delegate-report-long">
          {t(
            "보고서가 링크에 담기엔 깁니다. 링크에는 요약만 들어가니, 복사한 전체 내용을 이슈에 붙여 넣으세요.",
            "The report is too long for a link. The link carries only a summary: paste the copied full text into the issue.",
          )}
        </p>
      )}
      <div className="row tight">
        <button
          className="ghost"
          data-testid="delegate-report-copy"
          onClick={async () => {
            await navigator.clipboard.writeText(link.fullText);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? t("복사됨", "Copied") : t("보고서 복사", "Copy report")}
        </button>
        <a
          className="ghost-link"
          data-testid="delegate-report-open"
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("GitHub에서 이슈 열기", "Open a GitHub issue")}
        </a>
      </div>
    </div>
  );
}
