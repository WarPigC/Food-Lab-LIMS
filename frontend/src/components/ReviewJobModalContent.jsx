import React, { useState, useMemo } from "react";
import axios from "axios";
import {
  FileText,
  Download,
  Save,
  CheckCircle2,
  GripVertical,
  AlertTriangle,
  FlaskConical,
  UserCheck,
  Calendar,
  Loader2,
  Pencil,
  Check,
} from "lucide-react";
import API_URL from "../utils/api";
import { formatJobCode } from "../utils/serialUtils";
import { formatDate } from "../utils/dateUtils";
import {
  DEFAULT_ABBREVIATIONS_TEXT,
  DEFAULT_NOTES_TEXT,
} from "../utils/jobStatusUtils";
import { invalidateCache, CACHE_KEYS } from "../utils/cache";
import { useToast } from "../hooks/useToast";
import ReportModal from "./ReportModal";

const buildResultMap = (jobObj) => {
  const byId = new Map();
  const byName = new Map();
  let earliestStart = jobObj?.testingPeriod?.startDate
    ? new Date(jobObj.testingPeriod.startDate)
    : null;
  let latestEnd = jobObj?.testingPeriod?.endDate
    ? new Date(jobObj.testingPeriod.endDate)
    : null;

  const instances = (jobObj?.testInstances || []).filter(
    (i) => !["REOPENED", "CANCELLED"].includes(i.status)
  );

  for (const inst of instances) {
    if (inst.testingPeriod?.startDate) {
      const s = new Date(inst.testingPeriod.startDate);
      if (!Number.isNaN(s.getTime()) && (!earliestStart || s < earliestStart)) {
        earliestStart = s;
      }
    }
    if (inst.testingPeriod?.endDate) {
      const e = new Date(inst.testingPeriod.endDate);
      if (!Number.isNaN(e.getTime()) && (!latestEnd || e > latestEnd)) {
        latestEnd = e;
      }
    }

    for (const r of inst.results || []) {
      const idKey = r.parameterId
        ? String(r.parameterId?._id || r.parameterId)
        : "";
      const nameKey = (r.name || "").trim().toLowerCase();
      if (idKey && !byId.has(idKey)) byId.set(idKey, r);
      if (nameKey && !byName.has(nameKey)) byName.set(nameKey, r);
    }
  }

  return { byId, byName, earliestStart, latestEnd };
};

const toParamItems = (jobObj) => {
  if (!jobObj) return [];
  const { byId, byName } = buildResultMap(jobObj);

  return (jobObj.parameters || []).map((p, idx) => {
    const paramDoc =
      p.parameterId && typeof p.parameterId === "object" ? p.parameterId : null;
    const rawParamId = paramDoc?._id
      ? String(paramDoc._id)
      : p.parameterId
      ? String(p.parameterId)
      : null;
    const rawKey =
      rawParamId || (p._id ? String(p._id) : null) || p.name || `param-${idx}`;
    const originalName = p.name || paramDoc?.name || "Unnamed Parameter";
    const nameKey = originalName.trim().toLowerCase();
    const resMatch =
      (rawParamId && byId.get(rawParamId)) || (nameKey && byName.get(nameKey)) || null;

    return {
      key: String(rawKey),
      parameterId: rawParamId,
      originalName,
      name: originalName,
      type: p.type || paramDoc?.type || "Chemical",
      unit: resMatch?.unit || p.unit || paramDoc?.unit || "-",
      value: resMatch?.value || p.value || "",
      testMethod: resMatch?.testMethod || p.testMethod || "",
      specification: p.specification || resMatch?.specification || "",
      nablScope: paramDoc?.nablScope || p.nablScope || "non_nabl",
      sourceJobId: String(jobObj._id),
    };
  });
};

const resolveInitialUserId = (entry) => {
  if (!entry?.userId) return "";
  return typeof entry.userId === "object"
    ? String(entry.userId._id)
    : String(entry.userId);
};

function FixedSizeButton({
  loading = false,
  disabled = false,
  className = "btn btn-secondary",
  style = {},
  onClick,
  children,
}) {
  return (
    <button
      type="button"
      className={className}
      disabled={disabled || loading}
      onClick={onClick}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        ...style,
      }}
    >
      <span
        style={{
          visibility: loading ? "hidden" : "visible",
          display: "inline-flex",
          alignItems: "center",
          gap: "0.4rem",
        }}
      >
        {children}
      </span>
      {loading && (
        <Loader2
          size={16}
          aria-label="Loading"
          style={{
            position: "absolute",
            animation: "spin 1s linear infinite",
          }}
        />
      )}
    </button>
  );
}

function SiblingReportConfigPanel({
  panelIdPrefix,
  title,
  accentColor,
  reviewerId,
  onReviewerChange,
  abbreviations,
  onAbbreviationsChange,
  notes,
  onNotesChange,
  signatoryUsers,
}) {
  return (
    <div
      style={{
        padding: "0.95rem 1rem",
        borderRadius: "10px",
        border: "1px solid #E2E8F0",
        borderTop: `3px solid ${accentColor}`,
        backgroundColor: "#F8FAFC",
        display: "flex",
        flexDirection: "column",
        gap: "0.85rem",
      }}
    >
      {title && (
        <div style={{ fontWeight: 700, fontSize: "0.9rem", color: accentColor }}>
          {title}
        </div>
      )}

      <div>
        <label
          htmlFor={`${panelIdPrefix}-reviewer-select`}
          style={{
            display: "block",
            fontSize: "0.78rem",
            fontWeight: 600,
            marginBottom: "0.3rem",
          }}
        >
          Reviewed By (Designation: Analyst)
        </label>
        <select
          id={`${panelIdPrefix}-reviewer-select`}
          className="modal-input-field"
          value={reviewerId}
          onChange={(e) => onReviewerChange(e.target.value)}
          style={{ width: "100%", backgroundColor: "white" }}
        >
          <option value="">Use Assigned Analyst / Default</option>
          {signatoryUsers.map((u) => (
            <option key={u._id} value={u._id}>
              {u.name} ({u.role})
            </option>
          ))}
        </select>
      </div>

      <div>
        <label
          htmlFor={`${panelIdPrefix}-abbreviations-input`}
          style={{
            display: "block",
            fontSize: "0.78rem",
            fontWeight: 600,
            marginBottom: "0.3rem",
          }}
        >
          Abbreviations Used
        </label>
        <textarea
          id={`${panelIdPrefix}-abbreviations-input`}
          rows={3}
          className="modal-input-field"
          value={abbreviations}
          onChange={(e) => onAbbreviationsChange(e.target.value)}
          style={{
            width: "100%",
            fontFamily: "inherit",
            resize: "vertical",
            backgroundColor: "white",
          }}
        />
      </div>

      <div>
        <label
          htmlFor={`${panelIdPrefix}-notes-input`}
          style={{
            display: "block",
            fontSize: "0.78rem",
            fontWeight: 600,
            marginBottom: "0.3rem",
          }}
        >
          Report Notes (NOTE:)
        </label>
        <textarea
          id={`${panelIdPrefix}-notes-input`}
          rows={3}
          className="modal-input-field"
          value={notes}
          onChange={(e) => onNotesChange(e.target.value)}
          style={{
            width: "100%",
            fontFamily: "inherit",
            resize: "vertical",
            backgroundColor: "white",
          }}
        />
      </div>
    </div>
  );
}

export default function ReviewJobModalContent({
  initialJob,
  initialSibling = null,
  signatoryUsers = [],
  onSaved,
  onFinalized,
  resolve,
}) {
  const toast = useToast();

  const initialNablIsPrimary =
    initialSibling && initialJob?.sample?.nabl_type === "Nabl";
  const initialPrimaryJob = initialSibling
    ? initialNablIsPrimary
      ? initialJob
      : initialSibling
    : initialJob;
  const initialSecondaryJob = initialSibling
    ? initialNablIsPrimary
      ? initialSibling
      : initialJob
    : null;

  const [jobState, setJobState] = useState(initialPrimaryJob);
  const [siblingState, setSiblingState] = useState(initialSecondaryJob);

  const [singleParams, setSingleParams] = useState(() =>
    initialSecondaryJob ? [] : toParamItems(initialPrimaryJob)
  );
  const [nablParams, setNablParams] = useState(() =>
    initialSecondaryJob ? toParamItems(initialPrimaryJob) : []
  );
  const [nonNablParams, setNonNablParams] = useState(() =>
    initialSecondaryJob ? toParamItems(initialSecondaryJob) : []
  );

  // Per-sibling report configuration (NABL primary + optional Non-NABL sibling)
  const [nablAbbreviations, setNablAbbreviations] = useState(
    () => initialPrimaryJob?.abbreviations || DEFAULT_ABBREVIATIONS_TEXT
  );
  const [nablNotes, setNablNotes] = useState(
    () => initialPrimaryJob?.notes || DEFAULT_NOTES_TEXT
  );
  const [nablReviewerId, setNablReviewerId] = useState(() =>
    resolveInitialUserId(initialPrimaryJob?.reviewer)
  );

  const [nonNablAbbreviations, setNonNablAbbreviations] = useState(
    () => initialSecondaryJob?.abbreviations || DEFAULT_ABBREVIATIONS_TEXT
  );
  const [nonNablNotes, setNonNablNotes] = useState(
    () => initialSecondaryJob?.notes || DEFAULT_NOTES_TEXT
  );
  const [nonNablReviewerId, setNonNablReviewerId] = useState(() =>
    resolveInitialUserId(initialSecondaryJob?.reviewer)
  );

  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [downloadingType, setDownloadingType] = useState(null);
  const [confirmingFinalize, setConfirmingFinalize] = useState(false);
  const [conversionPrompt, setConversionPrompt] = useState(null);
  const [previewJob, setPreviewJob] = useState(null);
  const [dragOverColumn, setDragOverColumn] = useState(null);
  const [draggingItem, setDraggingItem] = useState(null);
  const [editingParamKey, setEditingParamKey] = useState(null);

  const isHybridPair = Boolean(siblingState);

  const testingPeriodRange = useMemo(() => {
    const primaryRes = buildResultMap(jobState);
    const siblingRes = siblingState ? buildResultMap(siblingState) : null;
    const starts = [primaryRes.earliestStart, siblingRes?.earliestStart].filter(Boolean);
    const ends = [primaryRes.latestEnd, siblingRes?.latestEnd].filter(Boolean);
    if (starts.length === 0 && ends.length === 0) return "N/A";
    const minStart =
      starts.length > 0 ? new Date(Math.min(...starts.map((d) => d.getTime()))) : null;
    const maxEnd =
      ends.length > 0 ? new Date(Math.max(...ends.map((d) => d.getTime()))) : null;
    if (minStart && maxEnd) return `${formatDate(minStart)} to ${formatDate(maxEnd)}`;
    return formatDate(minStart || maxEnd);
  }, [jobState, siblingState]);

  const sortedReviewers = useMemo(() => {
    return [...signatoryUsers]
      .filter((u) => ["HEAD", "ASSISTANT"].includes(u.role))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [signatoryUsers]);

  const updateParamList = (listTarget, updater) => {
    if (listTarget === "single") {
      setSingleParams(updater);
    } else if (listTarget === "nabl") {
      setNablParams(updater);
    } else {
      setNonNablParams(updater);
    }
    setIsDirty(true);
  };

  const handleChangeParamScope = (listTarget, paramKey, nextScope) => {
    updateParamList(listTarget, (items) =>
      items.map((item) =>
        item.key === paramKey ? { ...item, nablScope: nextScope } : item
      )
    );
  };

  const handleChangeParamName = (listTarget, paramKey, nextName) => {
    updateParamList(listTarget, (items) =>
      items.map((item) =>
        item.key === paramKey ? { ...item, name: nextName } : item
      )
    );
  };

  // Dragging or moving a parameter between Hybrid siblings intentionally does NOT
  // mutate param.nablScope; only the explicit NABL/Non-NABL dropdown updates parameter scope.
  const handleMoveParamBetweenSiblings = (paramKey, fromSide, toSide) => {
    if (fromSide === toSide) return;
    if (fromSide === "nabl" && toSide === "non_nabl") {
      const target = nablParams.find((p) => p.key === paramKey);
      if (!target) return;
      setNablParams((prev) => prev.filter((p) => p.key !== paramKey));
      setNonNablParams((prev) => [...prev, target]);
    } else if (fromSide === "non_nabl" && toSide === "nabl") {
      const target = nonNablParams.find((p) => p.key === paramKey);
      if (!target) return;
      setNonNablParams((prev) => prev.filter((p) => p.key !== paramKey));
      setNablParams((prev) => [...prev, target]);
    }
    setIsDirty(true);
  };

  const buildPayload = ({ confirmEmptySiblingConversion = false } = {}) => {
    const formatScopes = (items) =>
      items.map((item) => ({
        parameterId: item.parameterId || item.key,
        key: item.key,
        nablScope: item.nablScope,
      }));

    const formatNames = (items) =>
      items
        .filter((item) => item.name.trim() !== "" && item.name !== item.originalName)
        .map((item) => ({
          parameterId: item.parameterId || item.key,
          key: item.key,
          oldName: item.originalName,
          name: item.name.trim(),
        }));

    if (!isHybridPair) {
      return {
        abbreviations: nablAbbreviations,
        notes: nablNotes,
        reviewer: nablReviewerId ? { userId: nablReviewerId } : null,
        paramScopes: formatScopes(singleParams),
        paramNames: formatNames(singleParams),
      };
    }

    const isPrimaryNabl = jobState?.sample?.nabl_type === "Nabl";
    const primaryParams = isPrimaryNabl ? nablParams : nonNablParams;
    const siblingParams = isPrimaryNabl ? nonNablParams : nablParams;

    const nablMeta = {
      abbreviations: nablAbbreviations,
      notes: nablNotes,
      reviewer: nablReviewerId ? { userId: nablReviewerId } : null,
    };
    const nonNablMeta = {
      abbreviations: nonNablAbbreviations,
      notes: nonNablNotes,
      reviewer: nonNablReviewerId ? { userId: nonNablReviewerId } : null,
    };

    const primaryMeta = isPrimaryNabl ? nablMeta : nonNablMeta;
    const secondaryMeta = isPrimaryNabl ? nonNablMeta : nablMeta;

    return {
      ...primaryMeta,
      paramScopes: formatScopes(primaryParams),
      paramNames: formatNames(primaryParams),
      siblingDraft: {
        ...secondaryMeta,
        paramScopes: formatScopes(siblingParams),
        paramNames: formatNames(siblingParams),
      },
      siblingSwap: {
        nablParamIds: nablParams.map((p) => p.parameterId || p.key),
        nonNablParamIds: nonNablParams.map((p) => p.parameterId || p.key),
        confirmEmptySiblingConversion,
      },
    };
  };

  const applyServerStateAfterSave = (data) => {
    const updatedPrimary = data?.job;
    const updatedSibling = data?.sibling || null;
    if (updatedPrimary) {
      const mergedPrimary = {
        ...updatedPrimary,
        testInstances: updatedPrimary.testInstances || jobState?.testInstances || [],
      };
      setJobState(mergedPrimary);
      if (!updatedSibling) {
        const refetched = toParamItems(mergedPrimary);
        setSingleParams(refetched);
        setNablAbbreviations(mergedPrimary.abbreviations || DEFAULT_ABBREVIATIONS_TEXT);
        setNablNotes(mergedPrimary.notes || DEFAULT_NOTES_TEXT);
        setNablReviewerId(resolveInitialUserId(mergedPrimary.reviewer));
      } else {
        setNablParams((prev) =>
          prev.map((item) => ({ ...item, originalName: item.name.trim() || item.originalName }))
        );
      }
    }
    if (updatedSibling) {
      setSiblingState((prev) => ({
        ...updatedSibling,
        testInstances: updatedSibling.testInstances || prev?.testInstances || [],
      }));
      setNonNablParams((prev) =>
        prev.map((item) => ({ ...item, originalName: item.name.trim() || item.originalName }))
      );
    } else if (data?.convertedFromHybrid) {
      setSiblingState(null);
    }
    setIsDirty(false);
    invalidateCache(
      CACHE_KEYS.JOBS,
      CACHE_KEYS.JOBS_REVIEW,
      CACHE_KEYS.JOBS_REVIEW_ALL,
      CACHE_KEYS.PARAMETERS
    );
    if (onSaved) onSaved(data);
  };

  const submitDraft = async ({
    confirmEmptySiblingConversion = false,
    silent = false,
  } = {}) => {
    if (isHybridPair && nablParams.length === 0 && nonNablParams.length === 0) {
      toast.error("Cannot leave both Hybrid siblings with 0 parameters.");
      return null;
    }

    setSaving(true);
    try {
      const payload = buildPayload({ confirmEmptySiblingConversion });
      const res = await axios.put(
        `${API_URL}/api/jobs/${jobState._id}/review-draft`,
        payload
      );
      setConversionPrompt(null);
      applyServerStateAfterSave(res.data);
      if (!silent) {
        toast.success(
          res.data?.convertedFromHybrid
            ? "Hybrid job converted to standalone and saved."
            : "Review draft saved."
        );
      }
      return res.data;
    } catch (err) {
      if (
        err.response?.status === 409 &&
        err.response?.data?.requiresConversionConfirm
      ) {
        setConversionPrompt({
          ...err.response.data,
          pendingAction: "draft",
        });
        return null;
      }
      toast.error(err.response?.data?.message || "Failed to save review draft.");
      return null;
    } finally {
      setSaving(false);
    }
  };

  const executeFinalize = async ({ confirmEmptySiblingConversion = false } = {}) => {
    if (isHybridPair && nablParams.length === 0 && nonNablParams.length === 0) {
      toast.error("Cannot leave both Hybrid siblings with 0 parameters.");
      return;
    }

    setFinalizing(true);
    try {
      const payload = buildPayload({ confirmEmptySiblingConversion });
      const res = await axios.put(
        `${API_URL}/api/jobs/${jobState._id}/finalize-review`,
        payload
      );
      setConversionPrompt(null);
      setConfirmingFinalize(false);
      invalidateCache(
        CACHE_KEYS.JOBS,
        CACHE_KEYS.JOBS_REVIEW,
        CACHE_KEYS.JOBS_REVIEW_ALL,
        CACHE_KEYS.STATS,
        CACHE_KEYS.RECENT_ACTIVITY,
        CACHE_KEYS.PARAMETERS
      );
      toast.success(
        `Job ${formatJobCode(res.data?.job?.jobCode || jobState.jobCode)} finalized and moved to Completed.`
      );
      if (onFinalized) onFinalized(res.data);
      resolve(true);
    } catch (err) {
      if (
        err.response?.status === 409 &&
        err.response?.data?.requiresConversionConfirm
      ) {
        setConfirmingFinalize(false);
        setConversionPrompt({
          ...err.response.data,
          pendingAction: "finalize",
        });
        return;
      }
      toast.error(err.response?.data?.message || "Failed to finalize review.");
    } finally {
      setFinalizing(false);
    }
  };

  const ensureSavedBeforeReport = async () => {
    if (!isDirty) return { job: jobState, sibling: siblingState };
    const saved = await submitDraft({ silent: true });
    if (!saved) return null;
    return { job: saved.job || jobState, sibling: saved.sibling ?? siblingState };
  };

  const handleOpenPreview = async (targetSide = "primary") => {
    const resolved = await ensureSavedBeforeReport();
    if (!resolved) return;
    const targetJob =
      targetSide === "sibling" && resolved.sibling ? resolved.sibling : resolved.job;
    setPreviewJob(targetJob);
  };

  const handleDirectDownload = async (targetSide = "primary") => {
    const resolved = await ensureSavedBeforeReport();
    if (!resolved) return;
    const targetJob =
      targetSide === "sibling" && resolved.sibling ? resolved.sibling : resolved.job;
    const rType = targetJob?.sample?.nabl_type === "Nabl" ? "nabl" : "non_nabl";
    setDownloadingType(targetSide);
    try {
      const response = await axios.get(
        `${API_URL}/api/export/report/${targetJob._id}?type=${rType}&_t=${Date.now()}`,
        { responseType: "blob" }
      );
      const url = window.URL.createObjectURL(response.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Report_${targetJob.jobCode}_${rType}.docx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to download report.");
    } finally {
      setDownloadingType(null);
    }
  };

  const renderParamCard = (param, side) => {
    const isEditingName = editingParamKey === `${side}:${param.key}`;

    return (
      <div
        key={param.key}
        className="review-param-card"
        draggable={side !== "single" && !isEditingName}
        onDragStart={() => setDraggingItem({ key: param.key, fromSide: side })}
        onDragEnd={() => {
          setDraggingItem(null);
          setDragOverColumn(null);
        }}
        data-testid={`review-param-card-${param.key}`}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "0.75rem",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "0.5rem",
              flex: 1,
              minWidth: 0,
            }}
          >
            {side !== "single" && (
              <GripVertical
                size={15}
                style={{
                  color: "var(--color-text-muted)",
                  flexShrink: 0,
                  marginTop: "0.2rem",
                }}
              />
            )}
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: "0.4rem" }}>
              {isEditingName ? (
                <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                  <input
                    type="text"
                    className="review-param-name-input"
                    aria-label={`Parameter name for ${param.originalName}`}
                    value={param.name}
                    autoFocus
                    onChange={(e) => handleChangeParamName(side, param.key, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        setEditingParamKey(null);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        handleChangeParamName(side, param.key, param.originalName);
                        setEditingParamKey(null);
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setEditingParamKey(null)}
                    aria-label={`Save name for ${param.originalName}`}
                    style={{
                      padding: "0.3rem 0.55rem",
                      borderRadius: "6px",
                      border: "1px solid #86EFAC",
                      backgroundColor: "#F0FDF4",
                      color: "#166534",
                      fontSize: "0.75rem",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "0.25rem",
                      flexShrink: 0,
                    }}
                  >
                    <Check size={13} /> Done
                  </button>
                </div>
              ) : (
                <div
                  className="review-value-wrap"
                  style={{
                    fontWeight: 600,
                    fontSize: "0.92rem",
                    color: "var(--color-text-main)",
                    lineHeight: 1.4,
                  }}
                >
                  {param.name}
                </div>
              )}

              <div className="review-value-wrap" style={{ fontSize: "0.76rem", color: "var(--color-text-muted)" }}>
                {param.type} | Unit: {param.unit || "-"}
                {param.testMethod ? ` | Method: ${param.testMethod}` : ""}
              </div>

              <div className="review-result-chip">
                <span style={{ color: "var(--color-text-muted)", flexShrink: 0 }}>Result:</span>
                <strong className="review-value-wrap" style={{ color: "var(--color-text-main)" }}>
                  {param.value !== undefined &&
                  param.value !== null &&
                  String(param.value).trim() !== ""
                    ? `${param.value}${param.unit && param.unit !== "-" ? ` ${param.unit}` : ""}`
                    : "Pending / Blank"}
                </strong>
              </div>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-end",
              gap: "0.4rem",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
              {!isEditingName && (
                <button
                  type="button"
                  onClick={() => setEditingParamKey(`${side}:${param.key}`)}
                  aria-label={`Edit name for ${param.originalName}`}
                  style={{
                    padding: "0.28rem 0.55rem",
                    borderRadius: "6px",
                    fontSize: "0.76rem",
                    fontWeight: 600,
                    cursor: "pointer",
                    border: "1px solid var(--color-border)",
                    backgroundColor: "white",
                    color: "var(--color-text-main)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "0.3rem",
                  }}
                  title="Edit parameter display name"
                >
                  <Pencil size={12} /> Edit
                </button>
              )}

              <select
                className={`review-scope-select ${param.nablScope === "nabl" ? "is-nabl" : ""}`}
                aria-label={`NABL status for ${param.originalName}`}
                value={param.nablScope}
                onChange={(e) => handleChangeParamScope(side, param.key, e.target.value)}
              >
                <option value="nabl">NABL</option>
                <option value="non_nabl">Non-NABL</option>
              </select>
            </div>

            {side === "nabl" && (
              <button
                type="button"
                onClick={() =>
                  handleMoveParamBetweenSiblings(param.key, "nabl", "non_nabl")
                }
                style={{
                  padding: "0.26rem 0.6rem",
                  borderRadius: "6px",
                  fontSize: "0.74rem",
                  fontWeight: 600,
                  cursor: "pointer",
                  border: "1px solid #BFDBFE",
                  backgroundColor: "#EFF6FF",
                  color: "#1D4ED8",
                  whiteSpace: "nowrap",
                }}
                title="Move parameter to Non-NABL sibling"
              >
                Move to Non-NABL &rarr;
              </button>
            )}
            {side === "non_nabl" && (
              <button
                type="button"
                onClick={() =>
                  handleMoveParamBetweenSiblings(param.key, "non_nabl", "nabl")
                }
                style={{
                  padding: "0.26rem 0.6rem",
                  borderRadius: "6px",
                  fontSize: "0.74rem",
                  fontWeight: 600,
                  cursor: "pointer",
                  border: "1px solid #BFDBFE",
                  backgroundColor: "#EFF6FF",
                  color: "#1D4ED8",
                  whiteSpace: "nowrap",
                }}
                title="Move parameter to NABL sibling"
              >
                &larr; Move to NABL
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const sample = jobState?.sample || {};
  const customer = jobState?.customer || {};

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1.4rem", marginTop: "0.35rem" }}>
      {/* Job, Sample & Customer Details */}
      <div
        style={{
          padding: "1.2rem 1.35rem",
          borderRadius: "10px",
          border: "1px solid var(--color-border)",
          backgroundColor: "#F8FAFC",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "0.65rem",
            marginBottom: "1rem",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
            <span style={{ fontWeight: 700, fontSize: "1.02rem" }}>
              {formatJobCode(jobState?.jobCode)}
              {isHybridPair && (
                <>
                  <span style={{ color: "var(--color-text-muted)", fontWeight: 400, margin: "0 0.45rem", opacity: 0.6 }}>|</span>
                  {formatJobCode(siblingState?.jobCode)}
                </>
              )}
            </span>
            <span
              className="badge"
              style={{
                backgroundColor: isHybridPair ? "#EEF2FF" : "#DBEAFE",
                color: isHybridPair ? "#4338CA" : "#1D4ED8",
                border: isHybridPair ? "1px solid #C7D2FE" : "1px solid #BFDBFE",
                fontWeight: 600,
              }}
            >
              {isHybridPair ? "Hybrid Pair" : sample.nabl_type || "Non Nabl"}
            </span>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem",
              fontSize: "0.84rem",
              color: "var(--color-text-muted)",
            }}
          >
            <Calendar size={14} />
            <span>Testing Period: {testingPeriodRange}</span>
          </div>
        </div>

        <div className="review-info-grid" style={{ fontSize: "0.86rem" }}>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Client Name
            </div>
            <div className="review-value-wrap" style={{ fontWeight: 600 }}>
              {customer.customer_name || jobState?.clientName || "N/A"}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Contact / Email
            </div>
            <div className="review-value-wrap" style={{ fontWeight: 500 }}>
              {[customer.contact_person, customer.mobile_number, customer.email]
                .filter(Boolean)
                .join(" | ") || "N/A"}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Sample Name
            </div>
            <div className="review-value-wrap" style={{ fontWeight: 600 }}>
              {sample.sample_name || jobState?.sampleName || "N/A"}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Sample ID / ULR No.
            </div>
            <div className="review-value-wrap" style={{ fontWeight: 600 }}>
              {sample.sample_id || "N/A"}
              {sample.ulr_no ? ` | ULR: ${sample.ulr_no}` : ""}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Quantity / Received
            </div>
            <div className="review-value-wrap">
              {sample.sample_quantity || "N/A"} | {formatDate(sample.received_date)}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Condition / Packing
            </div>
            <div className="review-value-wrap">
              {sample.condition_on_receipt || "N/A"}
              {sample.packing_details ? ` | ${sample.packing_details}` : ""}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Standard Specification
            </div>
            <div className="review-value-wrap">{jobState?.compliance?.standard_specification || "N/A"}</div>
          </div>
          <div>
            <div style={{ color: "var(--color-text-muted)", fontSize: "0.74rem", marginBottom: "0.18rem" }}>
              Brand / Batch / Category
            </div>
            <div className="review-value-wrap">
              {[
                customer.brand_name,
                customer.batch_no,
                jobState?.groupMetadata?.productCategory,
              ]
                .filter(Boolean)
                .join(" | ") || "N/A"}
            </div>
          </div>
        </div>
        {(customer.customer_address || sample.sample_description) && (
          <div
            style={{
              marginTop: "0.85rem",
              paddingTop: "0.75rem",
              borderTop: "1px solid #E2E8F0",
              fontSize: "0.84rem",
              color: "var(--color-text-muted)",
              display: "flex",
              flexDirection: "column",
              gap: "0.35rem",
            }}
          >
            {customer.customer_address && (
              <div className="review-value-wrap">
                <strong>Address:</strong> {customer.customer_address}
              </div>
            )}
            {sample.sample_description && (
              <div className="review-value-wrap">
                <strong>Sample Description:</strong> {sample.sample_description}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Parameters, Results & Global NABL Status (no outer box wrapper) */}
      <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "0.5rem",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
            <FlaskConical size={18} style={{ color: "var(--color-primary)" }} />
            <h4 style={{ margin: 0, fontSize: "0.98rem" }}>
              {isHybridPair
                ? "Hybrid Parameters & Results (Edit Names, NABL Mode, or Drag Between Siblings)"
                : "Parameters, Results & Global NABL Scope"}
            </h4>
          </div>
          <span style={{ fontSize: "0.78rem", color: "var(--color-text-muted)" }}>
            Changing NABL / Non-NABL updates the master Parameter globally; renaming parameters applies to this job&apos;s report.
          </span>
        </div>

        {isHybridPair ? (
          <div className="review-hybrid-columns">
            {/* NABL Column */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "0.5rem",
                }}
              >
                <div style={{ fontWeight: 700, fontSize: "0.88rem", color: "#1D4ED8" }}>
                  NABL Sibling: {formatJobCode(jobState?.jobCode)} ({nablParams.length})
                </div>
                {jobState?.sample?.ulr_no && (
                  <span style={{ fontSize: "0.76rem", color: "var(--color-text-muted)" }}>
                    ULR: {jobState.sample.ulr_no}
                  </span>
                )}
              </div>
              <div
                className={`review-dropzone ${dragOverColumn === "nabl" ? "is-drag-over" : ""}`}
                data-testid="hybrid-dropzone-nabl"
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverColumn("nabl");
                }}
                onDragLeave={() => setDragOverColumn(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverColumn(null);
                  if (draggingItem?.fromSide === "non_nabl") {
                    handleMoveParamBetweenSiblings(draggingItem.key, "non_nabl", "nabl");
                  }
                }}
              >
                {nablParams.length === 0 ? (
                  <div
                    style={{
                      textAlign: "center",
                      padding: "2rem 0.5rem",
                      color: "#B45309",
                      fontSize: "0.84rem",
                    }}
                  >
                    0 parameters in NABL sibling. Saving/finalizing will convert the remaining sibling
                    to Non-NABL.
                  </div>
                ) : (
                  nablParams.map((p) => renderParamCard(p, "nabl"))
                )}
              </div>
            </div>

            {/* Non-NABL Column */}
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "0.5rem",
                }}
              >
                <div style={{ fontWeight: 700, fontSize: "0.88rem", color: "#475569" }}>
                  Non-NABL Sibling: {formatJobCode(siblingState?.jobCode)} ({nonNablParams.length})
                </div>
                <span style={{ fontSize: "0.76rem", color: "var(--color-text-muted)" }}>
                  Non-NABL Mode
                </span>
              </div>
              <div
                className={`review-dropzone ${dragOverColumn === "non_nabl" ? "is-drag-over" : ""}`}
                data-testid="hybrid-dropzone-non-nabl"
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverColumn("non_nabl");
                }}
                onDragLeave={() => setDragOverColumn(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverColumn(null);
                  if (draggingItem?.fromSide === "nabl") {
                    handleMoveParamBetweenSiblings(draggingItem.key, "nabl", "non_nabl");
                  }
                }}
              >
                {nonNablParams.length === 0 ? (
                  <div
                    style={{
                      textAlign: "center",
                      padding: "2rem 0.5rem",
                      color: "#B45309",
                      fontSize: "0.84rem",
                    }}
                  >
                    0 parameters in Non-NABL sibling. Saving/finalizing will convert the remaining
                    sibling to standalone NABL.
                  </div>
                ) : (
                  nonNablParams.map((p) => renderParamCard(p, "non_nabl"))
                )}
              </div>
            </div>
          </div>
        ) : (
          <div>
            {singleParams.length === 0 ? (
              <div style={{ color: "var(--color-text-muted)", fontSize: "0.85rem" }}>
                No parameters found for this job.
              </div>
            ) : (
              singleParams.map((p) => renderParamCard(p, "single"))
            )}
          </div>
        )}
      </div>

      {/* Reviewer, Abbreviations & Notes Injection (no outer box wrapper) */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "0.9rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <UserCheck size={18} style={{ color: "var(--color-primary)" }} />
          <h4 style={{ margin: 0, fontSize: "0.98rem" }}>
            Reviewer, Abbreviations &amp; Report Notes
          </h4>
        </div>

        {isHybridPair ? (
          <div className="review-hybrid-columns">
            <SiblingReportConfigPanel
              panelIdPrefix="review-nabl"
              title={`NABL Report Config (${formatJobCode(jobState?.jobCode)})`}
              accentColor="#1D4ED8"
              reviewerId={nablReviewerId}
              onReviewerChange={(val) => {
                setNablReviewerId(val);
                setIsDirty(true);
              }}
              abbreviations={nablAbbreviations}
              onAbbreviationsChange={(val) => {
                setNablAbbreviations(val);
                setIsDirty(true);
              }}
              notes={nablNotes}
              onNotesChange={(val) => {
                setNablNotes(val);
                setIsDirty(true);
              }}
              signatoryUsers={sortedReviewers}
            />
            <SiblingReportConfigPanel
              panelIdPrefix="review-non-nabl"
              title={`Non-NABL Report Config (${formatJobCode(siblingState?.jobCode)})`}
              accentColor="#475569"
              reviewerId={nonNablReviewerId}
              onReviewerChange={(val) => {
                setNonNablReviewerId(val);
                setIsDirty(true);
              }}
              abbreviations={nonNablAbbreviations}
              onAbbreviationsChange={(val) => {
                setNonNablAbbreviations(val);
                setIsDirty(true);
              }}
              notes={nonNablNotes}
              onNotesChange={(val) => {
                setNonNablNotes(val);
                setIsDirty(true);
              }}
              signatoryUsers={sortedReviewers}
            />
          </div>
        ) : (
          <SiblingReportConfigPanel
            panelIdPrefix="review"
            title={null}
            accentColor="#2563EB"
            reviewerId={nablReviewerId}
            onReviewerChange={(val) => {
              setNablReviewerId(val);
              setIsDirty(true);
            }}
            abbreviations={nablAbbreviations}
            onAbbreviationsChange={(val) => {
              setNablAbbreviations(val);
              setIsDirty(true);
            }}
            notes={nablNotes}
            onNotesChange={(val) => {
              setNablNotes(val);
              setIsDirty(true);
            }}
            signatoryUsers={sortedReviewers}
          />
        )}
      </div>

      {/* Inline Hybrid Empty-Sibling Conversion Warning */}
      {conversionPrompt && (
        <div
          style={{
            padding: "0.95rem 1.1rem",
            borderRadius: "10px",
            backgroundColor: "#FFFBEB",
            border: "1px solid #FCD34D",
            display: "flex",
            flexDirection: "column",
            gap: "0.65rem",
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: "0.6rem", color: "#92400E" }}>
            <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: "2px" }} />
            <div style={{ fontSize: "0.86rem", lineHeight: 1.45 }}>
              All parameters were moved out of sibling{" "}
              <strong>{formatJobCode(conversionPrompt.emptyJobCode)}</strong>. Proceeding will
              cancel that empty sibling and convert{" "}
              <strong>{formatJobCode(conversionPrompt.remainingJobCode)}</strong> from Hybrid to a
              standalone <strong>{conversionPrompt.remainingType}</strong> job.
            </div>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConversionPrompt(null)}
              disabled={saving || finalizing}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || finalizing}
              onClick={() => {
                if (conversionPrompt.pendingAction === "finalize") {
                  executeFinalize({ confirmEmptySiblingConversion: true });
                } else {
                  submitDraft({ confirmEmptySiblingConversion: true });
                }
              }}
            >
              Confirm Conversion &amp;{" "}
              {conversionPrompt.pendingAction === "finalize" ? "Finalize" : "Save"}
            </button>
          </div>
        </div>
      )}

      {/* Inline Finalize Confirmation */}
      {confirmingFinalize && (
        <div
          style={{
            padding: "0.9rem 1.1rem",
            borderRadius: "10px",
            backgroundColor: "#EFF6FF",
            border: "1px solid #BFDBFE",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "0.75rem",
          }}
        >
          <span style={{ fontSize: "0.88rem", fontWeight: 600, color: "#1E3A8A" }}>
            Finalize {isHybridPair ? "both Hybrid sibling jobs" : "this job"} and mark as Completed?
          </span>
          <div style={{ display: "flex", gap: "0.55rem" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmingFinalize(false)}
              disabled={finalizing}
            >
              Back
            </button>
            <FixedSizeButton
              className="btn btn-primary"
              loading={finalizing}
              onClick={() => executeFinalize()}
            >
              Confirm Finalize
            </FixedSizeButton>
          </div>
        </div>
      )}

      {/* Report Preview & Download Utility Strip */}
      <div
        style={{
          padding: "0.85rem 1.1rem",
          borderRadius: "10px",
          backgroundColor: "#F8FAFC",
          border: "1px solid #E2E8F0",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "0.75rem",
        }}
      >
        {isHybridPair ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
              <span style={{ fontSize: "0.78rem", fontWeight: 700, color: "#1D4ED8", marginRight: "0.2rem" }}>
                NABL Report:
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving || finalizing}
                onClick={() => handleOpenPreview("primary")}
                style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}
              >
                <FileText size={15} />
                Preview NABL Report
              </button>
              <FixedSizeButton
                className="btn btn-secondary"
                disabled={saving || finalizing || downloadingType === "sibling"}
                loading={downloadingType === "primary"}
                onClick={() => handleDirectDownload("primary")}
              >
                <Download size={15} />
                Download NABL
              </FixedSizeButton>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
              <span style={{ fontSize: "0.78rem", fontWeight: 700, color: "#475569", marginRight: "0.2rem" }}>
                Non-NABL Report:
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving || finalizing}
                onClick={() => handleOpenPreview("sibling")}
                style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}
              >
                <FileText size={15} />
                Preview Non-NABL Report
              </button>
              <FixedSizeButton
                className="btn btn-secondary"
                disabled={saving || finalizing || downloadingType === "primary"}
                loading={downloadingType === "sibling"}
                onClick={() => handleDirectDownload("sibling")}
              >
                <Download size={15} />
                Download Non-NABL
              </FixedSizeButton>
            </div>
          </>
        ) : (
          <>
            <span style={{ fontSize: "0.84rem", fontWeight: 600, color: "var(--color-text-muted)" }}>
              Report Actions
            </span>
            <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving || finalizing}
                onClick={() => handleOpenPreview("primary")}
                style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}
              >
                <FileText size={15} />
                Preview Report
              </button>
              <FixedSizeButton
                className="btn btn-secondary"
                disabled={saving || finalizing}
                loading={downloadingType === "primary"}
                onClick={() => handleDirectDownload("primary")}
              >
                <Download size={15} />
                Download DOCX
              </FixedSizeButton>
            </div>
          </>
        )}
      </div>

      {/* Primary Action Footer */}
      {/* FUTURE BIDIRECTIONAL FLOW HOOK: A "Return to Testing" button calling PUT /api/jobs/:id/return-to-testing can be placed right before Finalize */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "0.75rem",
          paddingTop: "0.85rem",
          borderTop: "1px solid var(--color-border)",
        }}
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => resolve(false)}
          disabled={saving || finalizing}
        >
          Close
        </button>

        <div style={{ display: "flex", gap: "0.65rem", flexWrap: "wrap" }}>
          <FixedSizeButton
            className="btn btn-secondary"
            disabled={finalizing}
            loading={saving}
            onClick={() => submitDraft()}
          >
            <Save size={15} />
            Save Draft
          </FixedSizeButton>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || finalizing}
            onClick={() => setConfirmingFinalize(true)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.4rem",
              background: "linear-gradient(135deg, #2563EB 0%, #1D4ED8 100%)",
            }}
          >
            <CheckCircle2 size={15} />
            Finalize &amp; Complete
          </button>
        </div>
      </div>

      {previewJob && (
        <ReportModal
          job={previewJob}
          zIndex={10000}
          onClose={() => setPreviewJob(null)}
        />
      )}
    </div>
  );
}
