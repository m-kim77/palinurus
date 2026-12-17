import { useState, useSyncExternalStore } from "react";
import {
  detailView,
  listView,
  type DetailView,
  type ListRow,
  type RowGroup,
} from "../../lib/delegate/panel-view";
import type { Evidence } from "../../lib/delegate/diagnose";
import type { DelegateRecord } from "../../lib/delegate/types";
import { t } from "../../lib/i18n";
import type { DelegatePanelState } from "../bridge-delegate";
import type { CaptureShare } from "../sessions/capture-share";
import { DelegateReport } from "./DelegateReport";

const GROUP_TITLES: Record<RowGroup, () => string> = {
  running: () => t("진행 중", "Running"),
  waiting: () => t("대기 중", "Waiting"),
  done: () => t("끝남", "Finished"),
};

const REASONS: Record<string, () => string> = {
  answer: () => t("답변함", "answered"),
  "max-steps": () => t("단계 한도", "step limit"),
  repeating: () => t("같은 동작 반복", "repeating"),
  aborted: () => t("중지됨", "stopped"),
  error: () => t("오류", "error"),
  declined: () => t("거부됨", "declined"),
  "needs-user": () => t("도움 필요", "needs help"),
  timeout: () => t("시간 초과", "timed out"),
};

const OUTCOMES: Record<string, () => string> = {
  complete: () => t("완료", "complete"),
  partial: () => t("일부", "partial"),
  failed: () => t("실패", "failed"),
  unverified: () => t("확인 전", "unverified"),
};

const KINDS: Record<string, () => string> = {
  "missing-tool": () => t("필요한 툴이 없음", "a needed tool is missing"),
  "tool-misuse": () => t("툴을 잘못 씀", "tool misused"),
  site: () => t("사이트가 막음", "blocked by the site"),
  "needs-user": () => t("사용자 도움 필요", "needs the user"),
  model: () => t("작업을 이해하지 못함", "did not understand the task"),
  unknown: () => t("알 수 없음", "unknown"),
};

const STATES: Record<string, () => string> = {
  running: () => t("실행 중", "running"),
  waiting_approval: () => t("허용 대기", "waiting for approval"),
  waiting_user: () => t("도움 대기", "waiting for you"),
  stopping: () => t("중지하는 중", "stopping"),
};

const label = (map: Record<string, () => string>, key: string): string =>
  map[key]?.() ?? key;

function evidenceLine(e: Evidence): string {
  switch (e.type) {
    case "failed-call":
      return t(
        `${e.n}단계 ${e.tool} 실패${e.text ? `: ${e.text}` : ""}`,
        `step ${e.n}: ${e.tool} failed${e.text ? `: ${e.text}` : ""}`,
      );
    case "repeated":
      return t(
        `${e.n}단계 ${e.tool}을(를) ${e.count}번 반복`,
        `step ${e.n}: ${e.tool} repeated ${e.count} times`,
      );
    case "unoffered-tool":
      return t(
        `${e.n}단계: 받지 않은 툴을 부름`,
        `step ${e.n}: called a tool it was not offered`,
      );
  }
}

function RunRow({
  row,
  open,
  onToggle,
  onStop,
}: {
  row: ListRow;
  open: boolean;
  onToggle: () => void;
  onStop: () => void;
}) {
  const status =
    row.state === "done"
      ? `${label(REASONS, row.reason ?? "")}${row.outcome ? ` · ${label(OUTCOMES, row.outcome)}` : ""}`
      : label(STATES, row.state);
  return (
    <div
      className="delegate-row row tight"
      data-testid="delegate-row"
      data-run={row.run}
      data-state={row.state}
    >
      <button
        className="ghost delegate-row-main"
        data-testid="delegate-row-open"
        aria-expanded={open}
        onClick={onToggle}
      >
        <b>{row.requester}</b> → {row.model}
        <small className="muted">
          {" · "}
          {t(`${row.stepsDone}단계`, `${row.stepsDone} steps`)}
          {" · "}
          <span data-testid="delegate-row-status">{status}</span>
          {row.blockedKind && (
            <span className="tag" data-testid="delegate-row-blocked">
              {label(KINDS, row.blockedKind)}
            </span>
          )}
        </small>
        {row.state !== "done" && row.last && (
          <small className="muted delegate-last"> {row.last}</small>
        )}
      </button>
      {row.canStop && (
        <button
          className="danger"
          data-testid="delegate-stop"
          data-run={row.run}
          onClick={onStop}
        >
          {t("중지", "Stop")}
        </button>
      )}
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="delegate-block">
      <small className="muted">{title}</small>
      {children}
    </div>
  );
}

/**
 * "이번 실행의 새 캡처만 요청한 세션에 공유" (delegate-task §5): off by default, the user's own
 * choice for this run, withdrawable until the run ends.
 */
function ShareCapturesCheck({ share, run, ended }: { share: CaptureShare; run: string; ended: boolean }) {
  useSyncExternalStore(share.subscribe, share.getVersion);
  return (
    <label className="ss-share">
      <input
        type="checkbox"
        data-testid="delegate-share-captures"
        checked={share.shared(run)}
        disabled={ended}
        onChange={(e) => share.set(run, e.target.checked, ended)}
      />
      {t("새 캡처 공유", "Share new captures")}
      <small className="muted">
        {t(" · 이번 실행에서 새로 찍은 것만, 요청한 세션에", " · only what this run captures, with the session that asked")}
      </small>
    </label>
  );
}

/** Everything in a detail is the user's own screen: plain text only (React escapes it; never Markdown or HTML). */
function Detail({
  view,
  record,
  delegates,
  shareCaptures,
}: {
  view: DetailView;
  record: DelegateRecord;
  delegates: DelegatePanelState;
  shareCaptures?: CaptureShare;
}) {
  const [reporting, setReporting] = useState(false);
  const diagnosis = delegates.diagnosisOf(view.run);
  return (
    <div className="delegate-detail card" data-testid="delegate-detail">
      {shareCaptures && (
        <ShareCapturesCheck share={shareCaptures} run={view.run} ended={record.state === "done"} />
      )}
      <Section title={t("맡긴 작업", "Task")}>
        <pre className="tool-detail" data-testid="delegate-task">
          {view.task}
        </pre>
      </Section>
      {view.wait && (
        <p className="small" data-testid="delegate-wait">
          {view.wait.message}
        </p>
      )}
      {view.plan && (
        <Section title={t("계획", "Plan")}>
          <ol className="small" data-testid="delegate-plan">
            {view.plan.map((p, i) => (
              <li key={i}>
                {p.text} <small className="muted">· {p.status}</small>
                {p.note && <small className="muted"> — {p.note}</small>}
              </li>
            ))}
          </ol>
        </Section>
      )}
      <Section
        title={t(`단계 (${view.stepsDone})`, `Steps (${view.stepsDone})`)}
      >
        {view.omittedSteps > 0 && (
          <small className="muted">
            {t(
              `가운데 ${view.omittedSteps}단계는 줄였습니다`,
              `${view.omittedSteps} steps in the middle were left out`,
            )}
          </small>
        )}
        <ul className="delegate-steps small" data-testid="delegate-steps">
          {view.steps.map((s) => (
            <li
              key={s.n}
              data-ok={s.ok === undefined ? "running" : String(s.ok)}
            >
              {s.ok === undefined ? "…" : s.ok ? "✓" : "✕"} {s.n}. {s.label}
              {s.result && <pre className="tool-detail">{s.result}</pre>}
            </li>
          ))}
        </ul>
      </Section>
      {view.notes.length > 0 && (
        <Section title={t("모델 메모", "Model notes")}>
          <ul className="small" data-testid="delegate-notes">
            {view.notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </Section>
      )}
      {view.tables.map((tb, i) => (
        <Section key={i} title={tb.title ?? t("표", "Table")}>
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  {tb.columns.map((c, j) => (
                    <th key={j}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tb.rows.map((r, j) => (
                  <tr key={j}>
                    {r.map((c, k) => (
                      <td key={k}>{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ))}
      {view.answer != null && (
        <Section title={t("답변", "Answer")}>
          <pre className="tool-detail" data-testid="delegate-answer">
            {view.answer}
          </pre>
        </Section>
      )}
      {view.error && (
        <p className="small" data-testid="delegate-error">
          {view.error}
        </p>
      )}
      {view.blockedBy && (
        <Section title={t("막힌 이유", "Why it got stuck")}>
          <div className="small" data-testid="delegate-blocked">
            <b>{label(KINDS, view.blockedBy.kind)}</b>
            {view.blockedBy.neededLabel && (
              <span> · {view.blockedBy.neededLabel}</span>
            )}
            {view.blockedBy.where != null && (
              <span>
                {t(
                  ` · ${view.blockedBy.where}단계`,
                  ` · step ${view.blockedBy.where}`,
                )}
              </span>
            )}
            <ul>
              {view.blockedBy.evidence.map((e, i) => (
                <li key={i}>{evidenceLine(e)}</li>
              ))}
            </ul>
          </div>
        </Section>
      )}
      {view.localOnly && (
        <div className="warn-box" data-testid="delegate-local-only">
          <b className="small">
            {t(
              "이 컴퓨터에서만 보임 · 보고서와 MCP 결과에는 들어가지 않음",
              "Shown only here · not in the report or the MCP results",
            )}
          </b>
          <p className="small">
            {t("모델이 직접 쓴 말입니다.", "The model’s own words.")}
          </p>
          {view.localOnly.neededText && (
            <pre className="tool-detail" data-testid="delegate-local-needed">
              {view.localOnly.neededText}
            </pre>
          )}
          {view.localOnly.note && (
            <pre className="tool-detail" data-testid="delegate-local-note">
              {view.localOnly.note}
            </pre>
          )}
          {view.localOnly.unofferedTools.length > 0 && (
            <small className="muted" data-testid="delegate-local-tools">
              {t(
                "받지 않은 툴 이름: ",
                "Tools it called without being offered: ",
              )}
              {view.localOnly.unofferedTools.join(", ")}
            </small>
          )}
        </div>
      )}
      {view.reportButton === "diagnosing" && (
        <button
          className="ghost"
          data-testid="delegate-report-button"
          data-state="diagnosing"
          disabled
        >
          {t("막힌 이유를 묻는 중…", "Asking why it got stuck…")}
        </button>
      )}
      {view.reportButton === "ready" && diagnosis && (
        <>
          <button
            className="ghost"
            data-testid="delegate-report-button"
            data-state="ready"
            onClick={() => setReporting(!reporting)}
          >
            {t("오류 보고", "Report the problem")}
          </button>
          {reporting && (
            <DelegateReport record={record} diagnosis={diagnosis} />
          )}
        </>
      )}
    </div>
  );
}

/**
 * The delegated runs of the MCP connection (delegate-task §7): running, waiting and finished, with a stop button
 * on the ones still going, a detail of each, and the stuck report. Panel only; nothing here goes to an MCP client.
 */
export function DelegateRuns({
  delegates,
  only,
  shareCaptures,
}: {
  delegates: DelegatePanelState;
  /** Only the runs this accepts (a session's screen shows the runs that session asked for). */
  only?: (record: DelegateRecord) => boolean;
  /** Offers the "새 캡처 공유" choice in an open run (the session screen only). */
  shareCaptures?: CaptureShare;
}) {
  const [openRun, setOpenRun] = useState<string | undefined>();
  const runs = only ? delegates.runs.filter(only) : delegates.runs;
  if (!runs.length) return null;
  const list = listView(runs, delegates.diagnosisOf);
  const groups: RowGroup[] = ["running", "waiting", "done"];
  const record = openRun ? runs.find((r) => r.run === openRun) : undefined;
  return (
    <div className="delegate-runs" data-testid="delegate-runs">
      <b className="small">{t("위임된 작업", "Delegated work")}</b>
      {groups.map((g) =>
        list[g].length ? (
          <div key={g} data-testid={`delegate-group-${g}`}>
            <small className="muted">{GROUP_TITLES[g]()}</small>
            {list[g].map((row) => (
              <div key={row.run}>
                <RunRow
                  row={row}
                  open={openRun === row.run}
                  onToggle={() =>
                    setOpenRun(openRun === row.run ? undefined : row.run)
                  }
                  onStop={() => delegates.stop(row.run)}
                />
                {record && openRun === row.run && (
                  <Detail
                    view={detailView(
                      record,
                      delegates.diagnosisOf(row.run),
                      delegates.isDiagnosing(row.run),
                    )}
                    record={record}
                    delegates={delegates}
                    shareCaptures={shareCaptures}
                  />
                )}
              </div>
            ))}
          </div>
        ) : null,
      )}
    </div>
  );
}
