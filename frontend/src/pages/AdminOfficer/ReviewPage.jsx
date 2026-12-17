import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import axios from "axios";
import Fuse from "fuse.js";
import { ClipboardCheck, Users, FlaskConical, CheckCircle2 } from "lucide-react";
import API_URL from "../../utils/api";
import { formatJobCode } from "../../utils/serialUtils";
import { formatDate } from "../../utils/dateUtils";
import { getJobNablMode } from "../../utils/jobStatusUtils";
import { fetchWithCache, invalidateCache, CACHE_KEYS } from "../../utils/cache";
import { useSocket } from "../../context/SocketContext";
import { useModal } from "../../hooks/useModal";
import { useToast } from "../../hooks/useToast";
import { useListControls } from "../../hooks/useListControls";
import PageHeader from "../../components/PageHeader";
import Spinner from "../../components/Spinner";
import InfiniteScroll from "../../components/InfiniteScroll";
import ReviewJobModalContent from "../../components/ReviewJobModalContent";

const PAGE_LIMIT = 30;

export default function ReviewPage() {
  const socket = useSocket();
  const modal = useModal();
  const toast = useToast();

  const [reviewJobs, setReviewJobs] = useState([]);
  const [hasMoreJobs, setHasMoreJobs] = useState(false);
  const [jobsCursor, setJobsCursor] = useState(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  const [allReviewJobs, setAllReviewJobs] = useState([]);
  const [allJobsLoaded, setAllJobsLoaded] = useState(false);
  const [isLoadingAllJobs, setIsLoadingAllJobs] = useState(false);

  const [signatoryUsers, setSignatoryUsers] = useState([]);
  const [loading, setLoading] = useState(true);

  const fetchedSiblingCodesRef = useRef(new Set());

  const applyUsersData = useCallback((raw) => {
    const usersList = Array.isArray(raw) ? raw : raw?.users || [];
    setSignatoryUsers(usersList.filter((u) => ["HEAD", "ASSISTANT"].includes(u.role)));
  }, []);

  const mergeMissingHybridSiblings = useCallback((jobsList, setterFn) => {
    if (!Array.isArray(jobsList) || jobsList.length === 0) return;
    const loadedIds = new Set(jobsList.map((j) => String(j._id)));
    const missingCodes = [];

    for (const job of jobsList) {
      const sib = job.siblingJobId;
      if (
        sib &&
        typeof sib === "object" &&
        sib._id &&
        sib.status === "REVIEW" &&
        !loadedIds.has(String(sib._id)) &&
        sib.jobCode &&
        !fetchedSiblingCodesRef.current.has(sib.jobCode)
      ) {
        fetchedSiblingCodesRef.current.add(sib.jobCode);
        missingCodes.push(sib.jobCode);
      }
    }

    if (missingCodes.length === 0) return;

    axios
      .get(`${API_URL}/api/jobs?status=REVIEW&jobCodes=${encodeURIComponent(missingCodes.join(","))}`)
      .then((res) => {
        const fetched = res.data?.jobs || [];
        if (fetched.length === 0) return;
        setterFn((prev) => {
          const existing = new Set(prev.map((j) => String(j._id)));
          const additions = fetched.filter((j) => !existing.has(String(j._id)));
          return additions.length > 0 ? [...prev, ...additions] : prev;
        });
      })
      .catch(() => { });
  }, []);

  const handleJobsData = useCallback(
    (data) => {
      const incoming = data?.jobs || (Array.isArray(data) ? data : []);
      setReviewJobs(incoming);
      setHasMoreJobs(Boolean(data?.hasMore));
      setJobsCursor(data?.nextCursor || null);
      setLoading(false);
      mergeMissingHybridSiblings(incoming, setReviewJobs);
    },
    [mergeMissingHybridSiblings]
  );

  const fetchReviewData = useCallback(async () => {
    fetchedSiblingCodesRef.current.clear();
    try {
      setAllJobsLoaded(false);
      await Promise.all([
        fetchWithCache(
          `${API_URL}/api/jobs?status=REVIEW&limit=${PAGE_LIMIT}`,
          CACHE_KEYS.JOBS_REVIEW,
          handleJobsData
        ),
        fetchWithCache(`${API_URL}/api/users`, CACHE_KEYS.USERS, applyUsersData),
      ]);
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to load review queue.");
    } finally {
      setLoading(false);
    }
  }, [handleJobsData, applyUsersData, toast]);

  useEffect(() => {
    let active = true;
    fetchedSiblingCodesRef.current.clear();

    const loadInitial = async () => {
      try {
        await Promise.all([
          fetchWithCache(
            `${API_URL}/api/jobs?status=REVIEW&limit=${PAGE_LIMIT}`,
            CACHE_KEYS.JOBS_REVIEW,
            (data) => {
              if (!active) return;
              handleJobsData(data);
            }
          ),
          fetchWithCache(`${API_URL}/api/users`, CACHE_KEYS.USERS, (data) => {
            if (!active) return;
            applyUsersData(data);
          }),
        ]);
      } catch (err) {
        if (active) {
          toast.error(err.response?.data?.message || "Failed to load review queue.");
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    loadInitial();
    return () => {
      active = false;
    };
  }, [handleJobsData, applyUsersData, toast]);

  const loadMoreJobs = useCallback(async () => {
    if (!jobsCursor || isLoadingMore) return;
    setIsLoadingMore(true);
    try {
      const res = await axios.get(
        `${API_URL}/api/jobs?status=REVIEW&limit=${PAGE_LIMIT}&cursor=${jobsCursor}`
      );
      const nextJobs = res.data?.jobs || [];
      setReviewJobs((prev) => {
        const existingIds = new Set(prev.map((j) => String(j._id)));
        const filtered = nextJobs.filter((j) => !existingIds.has(String(j._id)));
        const merged = [...prev, ...filtered];
        mergeMissingHybridSiblings(merged, setReviewJobs);
        return merged;
      });
      setHasMoreJobs(Boolean(res.data?.hasMore));
      setJobsCursor(res.data?.nextCursor || null);
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to load more review jobs.");
    } finally {
      setIsLoadingMore(false);
    }
  }, [jobsCursor, isLoadingMore, mergeMissingHybridSiblings, toast]);

  useEffect(() => {
    if (!socket) return;
    const handleRefresh = () => {
      invalidateCache(
        CACHE_KEYS.JOBS_REVIEW,
        CACHE_KEYS.JOBS_REVIEW_ALL,
        CACHE_KEYS.JOBS,
        CACHE_KEYS.STATS
      );
      fetchReviewData();
    };
    const events = ["JOB_REVIEW", "JOB_FINALIZED", "JOB_UPDATED", "JOB_MOVED_TO_REVIEW"];
    events.forEach((e) => socket.on(e, handleRefresh));
    return () => {
      events.forEach((e) => socket.off(e, handleRefresh));
    };
  }, [socket, fetchReviewData]);

  const displayedSourceJobs = allJobsLoaded ? allReviewJobs : reviewJobs;

  // Pair Hybrid sibling jobs together so the officer reviews both side-by-side in one entry
  const reviewEntries = useMemo(() => {
    const byId = new Map(displayedSourceJobs.map((j) => [String(j._id), j]));
    const consumedIds = new Set();
    const entries = [];

    for (const job of displayedSourceJobs) {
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
  }, [displayedSourceJobs]);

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

  // Hydrate full list when user searches or filters while paginated
  useEffect(() => {
    const hasSearch = Boolean(controls.searchQuery?.trim());
    const hasFilter = Object.keys(controls.activeFilters || {}).length > 0;
    if ((!hasSearch && !hasFilter) || allJobsLoaded || isLoadingAllJobs || !hasMoreJobs) {
      return;
    }

    let active = true;
    const hydrateAll = async () => {
      setIsLoadingAllJobs(true);
      try {
        await fetchWithCache(
          `${API_URL}/api/jobs?status=REVIEW&limit=500`,
          CACHE_KEYS.JOBS_REVIEW_ALL,
          (data) => {
            if (!active) return;
            const list = data?.jobs || (Array.isArray(data) ? data : []);
            setAllReviewJobs(list);
            setAllJobsLoaded(true);
          }
        );
      } catch (err) {
        console.error("Failed to fetch full review queue for search:", err);
      } finally {
        if (active) setIsLoadingAllJobs(false);
      }
    };

    hydrateAll();
    return () => {
      active = false;
    };
  }, [controls.searchQuery, controls.activeFilters, allJobsLoaded, isLoadingAllJobs, hasMoreJobs]);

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

          <InfiniteScroll
            hasMore={!allJobsLoaded && hasMoreJobs}
            isLoading={isLoadingMore || isLoadingAllJobs}
            onLoadMore={loadMoreJobs}
          />
        </div>
      )}
    </div>
  );
}
