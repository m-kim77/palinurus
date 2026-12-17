import { useMemo } from "react";
import { reportOfRun } from "../../lib/delegate/report";
import type { Diagnosis } from "../../lib/delegate/diagnose";
import type { DelegateRecord } from "../../lib/delegate/types";
import { extensionVersion, StuckReport } from "./StuckReport";

/** The stuck report of one delegated run (delegate-task §4.8): see StuckReport. */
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
  return <StuckReport report={report} />;
}
