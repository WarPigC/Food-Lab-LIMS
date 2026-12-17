import React, { useState, useEffect, useCallback, useMemo } from "react";
import axios from "axios";
import Fuse from "fuse.js";
import { ClipboardCheck, Users, FlaskConical, CheckCircle2 } from "lucide-react";
import API_URL from "../../utils/api";
import { formatJobCode } from "../../utils/serialUtils";
import { formatDate } from "../../utils/dateUtils";
import { getJobNablMode } from "../../utils/jobStatusUtils";
import { invalidateCache, CACHE_KEYS } from "../../utils/cache";
import { useSocket } from "../../context/SocketContext";
import { useModal } from "../../hooks/useModal";
import { useToast } from "../../hooks/useToast";
import { useListControls } from "../../hooks/useListControls";
import PageHeader from "../../components/PageHeader";
import Spinner from "../../components/Spinner";
import ReviewJobModalContent from "../../components/ReviewJobModalContent";

export default function ReviewPage() {
  const socket = useSocket();
  const modal = useModal();
  const toast = useToast();

  const [reviewJobs, setReviewJobs] = useState([]);
  const [signatoryUsers, setSignatoryUsers] = useState([]);
  const [loading, setLoading] = useState(true);

  const fetchReviewData = useCallback(async () => {
    try {
      const [jobsRes, usersRes] = await Promise.all([
        axios.get(`${API_URL}/api/jobs?status=REVIEW&limit=500`),
        axios.get(`${API_URL}/api/users`),
      ]);
      const jobsList = jobsRes.data?.jobs || (Array.isArray(jobsRes.data) ? jobsRes.data : []);
      const usersList = Array.isArray(usersRes.data) ? usersRes.data : usersRes.data?.users || [];
      setReviewJobs(jobsList);
      setSignatoryUsers(usersList.filter((u) => ["HEAD", "ASSISTANT"].includes(u.role)));
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to load review queue.");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    let active = true;
    Promise.all([
      axios.get(`${API_URL}/api/jobs?status=REVIEW&limit=500`),
      axios.get(`${API_URL}/api/users`),
    ])
      .then(([jobsRes, usersRes]) => {
        if (!active) return;
        const jobsList = jobsRes.data?.jobs || (Array.isArray(jobsRes.data) ? jobsRes.data : []);
        const usersList = Array.isArray(usersRes.data) ? usersRes.data : usersRes.data?.users || [];
        setReviewJobs(jobsList);
        setSignatoryUsers(usersList.filter((u) => ["HEAD", "ASSISTANT"].includes(u.role)));
      })
      .catch((err) => {
        if (active) {
          toast.error(err.response?.data?.message || "Failed to load review queue.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [toast]);

  useEffect(() => {
    if (!socket) return;
    const handleRefresh = () => {
      invalidateCache(CACHE_KEYS.JOBS, CACHE_KEYS.STATS);
      fetchReviewData();
    };
    const events = ["JOB_REVIEW", "JOB_FINALIZED", "JOB_UPDATED", "JOB_MOVED_TO_REVIEW"];
    events.forEach((e) => socket.on(e, handleRefresh));
    return () => {
      events.forEach((e) => socket.off(e, handleRefresh));
    };
  }, [socket, fetchReviewData]);

  // Pair Hybrid sibling jobs together so the officer reviews both side-by-side in one entry
  const reviewEntries = useMemo(() => {
    const byId = new Map(reviewJobs.map((j) => [String(j._id), j]));
    const consumedIds = new Set();
    const entries = [];

    for (const job of reviewJobs) {
      const jobId = String(job._id);
      if (consumedIds.has(jobId)) continue;

      const sibRaw = job.siblingJobId;
      const sibId = sibRaw ? String(sibRaw._id || sibRaw) : null;
      const sibDoc = sibId ? byId.get(sibId) : null;

      if (sibDoc) {
        consumedIds.add(jobId);
        consumedIds.add(sibId);
        const primaryJob = job.sample?.nabl_type === "Nabl" ? job : sibDoc;
        const siblingJob = job.sample?.nabl_type === "Nabl" ? sibDoc : job;
        entries.push({
          ...primaryJob,
          _entryKey: `${primaryJob._id}-${siblingJob._id}`,
          _primaryJob: primaryJob,
          _siblingJob: siblingJob,
          _combinedSearchCode: `${primaryJob.jobCode || ""} ${siblingJob.jobCode || ""}`,
        });
      } else {
        consumedIds.add(jobId);
        entries.push({
          ...job,
          _entryKey: jobId,
          _primaryJob: job,
          _siblingJob: null,
          _combinedSearchCode: job.jobCode || "",
        });
      }
    }

    return entries;
  }, [reviewJobs]);

  const listConfig = useMemo(
    () => ({
      defaultSortKey: "updatedAt",
      defaultSortDir: "desc",
      sortOptions: [
        { key: "updatedAt", label: "Recently Ready" },
        { key: "createdAt", label: "Date Created" },
        { key: "jobCode", label: "Job Code" },
        { key: "clientName", label: "Client Name" },
      ],
      filterDefs: [
        {
          id: "nablMode",
          label: "NABL Mode",
          type: "select",
          options: [
            { value: "nabl", label: "NABL" },
            { value: "non nabl", label: "Non-NABL" },
            { value: "hybrid", label: "Hybrid Pair" },
          ],
          test: (entry, value) => !value || getJobNablMode(entry) === value,
        },
      ],
    }),
    []
  );

  const fuse = useMemo(
    () =>
      new Fuse(reviewEntries, {
        keys: [
          "jobCode",
          "_combinedSearchCode",
          "clientName",
          "sampleName",
          "customer.customer_name",
          "sample.sample_name",
          "sample.ulr_no",
        ],
        threshold: 0.35,
      }),
    [reviewEntries]
  );

  const controls = useListControls(reviewEntries, listConfig, { fuse });

  const handleOpenReviewModal = async (entry) => {
    const primary = entry._primaryJob;
    const sibling = entry._siblingJob;
    const titleSuffix = sibling
      ? `${formatJobCode(primary.jobCode)} | ${formatJobCode(sibling.jobCode)}`
      : formatJobCode(primary.jobCode);

    await modal.custom({
      title: `Final Review: ${titleSuffix}`,
      icon: <ClipboardCheck size={20} style={{ color: "#2563EB" }} />,
      accentColor: "#2563EB",
      className: "review-modal-shell",
      maxWidth: "1280px",
      dismissOnBackdrop: false,
      content: ({ resolve }) => (
        <ReviewJobModalContent
          initialJob={primary}
          initialSibling={sibling}
          signatoryUsers={signatoryUsers}
          onSaved={() => fetchReviewData()}
          onFinalized={() => fetchReviewData()}
          resolve={resolve}
        />
      ),
    });
  };

  if (loading) {
    return (
      <div style={{ padding: "3rem 1rem" }}>
        <Spinner message="Loading jobs awaiting final review..." />
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: "0.75rem" }}>
        <div>
          <h1 style={{ margin: 0, display: "flex", alignItems: "center", gap: "0.55rem" }}>
            <ClipboardCheck size={28} style={{ color: "#2563EB" }} />
            Final Review Queue
          </h1>
          <p style={{ margin: "0.35rem 0 0 0", color: "var(--color-text-muted)", fontSize: "0.92rem" }}>
            Inspect completed test reports, set signatories &amp; abbreviations, swap Hybrid
            parameters, and finalize jobs to lock them.
          </p>
        </div>
      </div>

      <PageHeader
        config={listConfig}
        controls={controls}
        onSearchChange={controls.setSearchQuery}
        resultCount={controls.processedItems.length}
        totalCount={reviewEntries.length}
        placeholder="Search Job Code, Client, Sample, or ULR..."
      />

      {controls.processedItems.length === 0 ? (
        <div
          className="card"
          style={{
            textAlign: "center",
            padding: "3.5rem 1.5rem",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: "0.75rem",
          }}
        >
          <CheckCircle2 size={44} style={{ color: "#10B981" }} />
          <h3 style={{ margin: 0 }}>No jobs awaiting final review</h3>
          <p style={{ margin: 0, color: "var(--color-text-muted)", maxWidth: "420px" }}>
            Jobs move here automatically once all departmental test results are approved by their
            Department Heads.
          </p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.9rem" }}>
          {controls.processedItems.map((entry) => {
            const primary = entry._primaryJob;
            const sibling = entry._siblingJob;
            const isHybrid = Boolean(sibling);
            const totalParams =
              (primary.parameters?.length || 0) + (sibling?.parameters?.length || 0);

            return (
              <div
                key={entry._entryKey}
                className="card review-queue-card"
                role="button"
                tabIndex={0}
                data-testid={`review-entry-${primary.jobCode}`}
                onClick={() => handleOpenReviewModal(entry)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleOpenReviewModal(entry);
                  }
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem", flex: 1, minWidth: "250px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, fontSize: "1.05rem", color: "var(--color-text-main)" }}>
                      <span>{formatJobCode(primary.jobCode)}</span>
                      {isHybrid && (
                        <>
                          <span style={{ color: "var(--color-text-muted)", fontWeight: 400, margin: "0 0.45rem", opacity: 0.6 }}>|</span>
                          <span>{formatJobCode(sibling.jobCode)}</span>
                        </>
                      )}
                    </span>
                    {primary.sample?.ulr_no && (
                      <span style={{ fontSize: "0.78rem", color: "var(--color-text-muted)" }}>
                        ULR: <strong>{primary.sample.ulr_no}</strong>
                      </span>
                    )}
                  </div>

                  <div className="review-value-wrap" style={{ fontSize: "0.92rem", fontWeight: 600, color: "var(--color-text-main)" }}>
                    {primary.customer?.customer_name || primary.clientName || "Unknown Client"}
                    <span style={{ fontWeight: 400, color: "var(--color-text-muted)" }}>
                      {" "}
                      | {primary.sample?.sample_name || primary.sampleName || "Sample"}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "1rem",
                      flexWrap: "wrap",
                      fontSize: "0.8rem",
                      color: "var(--color-text-muted)",
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                      <FlaskConical size={13} /> {totalParams} Parameter{totalParams === 1 ? "" : "s"}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                      <Users size={13} />
                      {primary.reviewer?.name
                        ? `Reviewer: ${primary.reviewer.name}`
                        : "Default Reviewer"}
                    </span>
                    <span>Created: {formatDate(primary.createdAt)}</span>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", marginLeft: "auto" }}>
                  <span
                    className="badge"
                    style={{
                      backgroundColor: isHybrid ? "#EEF2FF" : "#DBEAFE",
                      color: isHybrid ? "#4338CA" : "#1D4ED8",
                      border: isHybrid ? "1px solid #C7D2FE" : "1px solid #BFDBFE",
                      fontSize: "0.82rem",
                      padding: "0.35rem 0.85rem",
                      fontWeight: 600,
                    }}
                  >
                    {isHybrid ? "Hybrid Pair" : primary.sample?.nabl_type || "Non Nabl"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
