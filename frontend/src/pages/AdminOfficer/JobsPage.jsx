import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import axios from "axios";
import { useLocation, useNavigate } from "react-router-dom";
import { fetchWithCache, invalidateCache, CACHE_KEYS, isCached } from "../../utils/cache";
import { cacheGet, cacheSet } from "../../utils/cacheStorage";
import API_URL from "../../utils/api";
import { BLANK_FORM } from "../../utils/formUtils";
import Spinner from "../../components/Spinner";

import {
  Play, Plus, Check, Clock, Edit, FileText, XCircle, Search, LogOut, ChevronDown,
  ChevronRight, ArrowLeft, Download, Eye, LayoutDashboard, Users, AlertTriangle, RefreshCw, X, Shield,
  Calendar, Repeat2, PauseCircle
} from "lucide-react";
import JobLogTable from "../../components/JobLogTable";
import InfiniteScroll from "../../components/InfiniteScroll";
import { useSocket } from "../../context/SocketContext";
import CascadingParameterSelector from "../../components/CascadingParameterSelector";
import SpecialProfilesSection from "../../components/SpecialProfilesSection";
import { useToast } from "../../hooks/useToast";
import { useModal } from "../../hooks/useModal";
import { handleApiError } from "../../utils/errorHandler";
import Fuse from "fuse.js";
import PageHeader from "../../components/PageHeader";
import { useListControls } from "../../hooks/useListControls";

function getJobStatus(job) {
  if (job.status === "ON_HOLD") return "ON_HOLD";
  if (job.status === "CANCELLED") return "CANCELLED";

  let statuses = [];
  if (job.distribution?.micro?.required)
    statuses.push(job.distribution.micro.status);
  if (job.distribution?.chemical?.required)
    statuses.push(job.distribution.chemical.status);

  if (statuses.length === 0) return "PENDING";
  if (statuses.some((s) => s === "RETURNED")) return "RETURNED";
  if (statuses.every((s) => s === "COMPLETED")) return "COMPLETED";
  if (statuses.every((s) => s === "PENDING")) return "PENDING";
  return "IN_PROGRESS";
}

function getJobNablMode(job) {
  if (job.siblingJobId || (job.sample?.nabl_type || "").toLowerCase() === "hybrid") {
    return "hybrid";
  }
  if ((job.sample?.nabl_type || "").toLowerCase() === "nabl") {
    return "nabl";
  }
  return "non nabl";
}

function buildJobCodePreview(serial, dateStr) {
  if (!serial) return "…";
  const nn = String(serial).slice(-4).padStart(4, "0");
  if (dateStr) {
    const [yyyy, mm, dd] = dateStr.split("-");
    const yy = String(yyyy).slice(2);
    return `${yy}${mm}${dd}${nn}`;
  }
  const now = new Date();
  const yy = String(now.getFullYear()).slice(2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}${nn}`;
}

function getISTDateString() {
  const now = new Date();
  // Offset IST = UTC + 5h30m = 330 minutes
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  const yyyy = ist.getFullYear();
  const mm = String(ist.getMonth() + 1).padStart(2, "0");
  const dd = String(ist.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export default function Jobs() {
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const socket = useSocket();
  const [jobs, setJobs] = useState([]);
  const [hasMoreJobs, setHasMoreJobs] = useState(false);
  const [jobsCursor, setJobsCursor] = useState(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [formData, setFormData] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_FORM");
    return saved ? JSON.parse(saved) : { ...BLANK_FORM, reopenReason: "" };
  });
  const [customCreationDate, setCustomCreationDate] = useState(getISTDateString);
  const [sections, setSections] = useState({
    customer: true,
    sample: false,
    compliance: false,
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [nextSerial, setNextSerial] = useState(null);
  const [reopenParentId, setReopenParentId] = useState(null);
  const [editingJobId, setEditingJobId] = useState(null);
  const [isEditingReturnedJob, setIsEditingReturnedJob] = useState(false);
  const [isJobFullyComplete, setIsJobFullyComplete] = useState(false);
  const [originalEditParams, setOriginalEditParams] = useState(null); // snapshot for param diff
  const [isFormClosing, setIsFormClosing] = useState(false);
  const [retainForm, setRetainForm] = useState(false);
  const [selectorResetKey, setSelectorResetKey] = useState(0);

  // Parameter State - Cascading Selector
  const [selectedParams, setSelectedParams] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_SELECTED_PARAMS");
    return saved ? JSON.parse(saved) : [];
  });
  const [showSpecifications, setShowSpecifications] = useState(false);
  const [groupMetadata, setGroupMetadata] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_METADATA");
    return saved ? JSON.parse(saved) : null;
  });
  const [pesticidePanel, setPesticidePanel] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_PESTICIDE");
    return saved ? JSON.parse(saved) : { enabled: false, panelType: null };
  });
  const [specialProfiles, setSpecialProfiles] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_SPECIAL_PROFILES");
    return saved
      ? JSON.parse(saved)
      : {
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        };
  });
  const [nablSpecialProfiles, setNablSpecialProfiles] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NABL_SPECIAL_PROFILES");
    return saved
      ? JSON.parse(saved)
      : {
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        };
  });
  const [nonNablSpecialProfiles, setNonNablSpecialProfiles] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NON_NABL_SPECIAL_PROFILES");
    return saved
      ? JSON.parse(saved)
      : {
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        };
  });

  const [nablParams, setNablParams] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NABL_PARAMS");
    return saved ? JSON.parse(saved) : [];
  });
  const [nablShowSpecifications, setNablShowSpecifications] = useState(false);
  const [nablGroupMetadata, setNablGroupMetadata] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NABL_METADATA");
    return saved ? JSON.parse(saved) : null;
  });
  const [nablPesticidePanel, setNablPesticidePanel] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NABL_PESTICIDE");
    return saved ? JSON.parse(saved) : { enabled: false, panelType: null };
  });

  const [nonNablParams, setNonNablParams] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NON_NABL_PARAMS");
    return saved ? JSON.parse(saved) : [];
  });
  const [nonNablShowSpecifications, setNonNablShowSpecifications] =
    useState(false);
  const [nonNablGroupMetadata, setNonNablGroupMetadata] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NON_NABL_METADATA");
    return saved ? JSON.parse(saved) : null;
  });
  const [nonNablPesticidePanel, setNonNablPesticidePanel] = useState(() => {
    const saved = sessionStorage.getItem("DRAFT_JOB_NON_NABL_PESTICIDE");
    return saved ? JSON.parse(saved) : { enabled: false, panelType: null };
  });
  const [ulrPreview, setUlrPreview] = useState("");
  const [assignUlrToNonNabl, setAssignUlrToNonNabl] = useState(false);
  const [ulrEditMode, setUlrEditMode] = useState(false);
  const [customUlrNumber, setCustomUlrNumber] = useState('');
  const [ulrValidating, setUlrValidating] = useState(false);
  const [ulrValidation, setUlrValidation] = useState({ valid: null, error: null, fullUlr: null, checkedNum: null });
  const [recentUlrs, setRecentUlrs] = useState([]);

  // Fix 2: Shared group data, fetched once, passed to all CascadingParameterSelector instances
  const [allGroupData, setAllGroupData] = useState(null);

  const modal = useModal();
  const [loadingJobId, setLoadingJobId] = useState(null);
  const [heads, setHeads] = useState([]);
  const [assignedMicroHead, setAssignedMicroHead] = useState("");
  const [assignedChemicalHead, setAssignedChemicalHead] = useState("");

  const toggleSection = (s) =>
    setSections((prev) => ({ ...prev, [s]: !prev[s] }));
  const setField = (key, val) =>
    setFormData((prev) => ({ ...prev, [key]: val }));

  useEffect(() => {
    if (!showForm && !editingJobId) return;
    sessionStorage.setItem("DRAFT_JOB_FORM", JSON.stringify(formData));
    sessionStorage.setItem(
      "DRAFT_JOB_SELECTED_PARAMS",
      JSON.stringify(selectedParams),
    );
    sessionStorage.setItem("DRAFT_JOB_METADATA", JSON.stringify(groupMetadata));
    sessionStorage.setItem(
      "DRAFT_JOB_PESTICIDE",
      JSON.stringify(pesticidePanel),
    );
    sessionStorage.setItem("DRAFT_JOB_NABL_PARAMS", JSON.stringify(nablParams));
    sessionStorage.setItem(
      "DRAFT_JOB_NABL_METADATA",
      JSON.stringify(nablGroupMetadata),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NABL_PESTICIDE",
      JSON.stringify(nablPesticidePanel),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NON_NABL_PARAMS",
      JSON.stringify(nonNablParams),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NON_NABL_METADATA",
      JSON.stringify(nonNablGroupMetadata),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NON_NABL_PESTICIDE",
      JSON.stringify(nonNablPesticidePanel),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_SPECIAL_PROFILES",
      JSON.stringify(specialProfiles),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NABL_SPECIAL_PROFILES",
      JSON.stringify(nablSpecialProfiles),
    );
    sessionStorage.setItem(
      "DRAFT_JOB_NON_NABL_SPECIAL_PROFILES",
      JSON.stringify(nonNablSpecialProfiles),
    );
  }, [
    formData,
    selectedParams,
    groupMetadata,
    pesticidePanel,
    specialProfiles,
    nablSpecialProfiles,
    nonNablSpecialProfiles,
    nablParams,
    nablGroupMetadata,
    nablPesticidePanel,
    nonNablParams,
    nonNablGroupMetadata,
    nonNablPesticidePanel,
    showForm,
    editingJobId,
  ]);

  const clearDraft = async () => {
    const confirmed = await modal.confirm({
      title: "Clear Job Draft",
      body: "Are you sure you want to completely clear this draft? All unsaved inputs in this form will be lost.",
      variant: "danger",
      confirmLabel: "Clear Draft",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;

    sessionStorage.removeItem("DRAFT_JOB_FORM");
    sessionStorage.removeItem("DRAFT_JOB_SELECTED_PARAMS");
    sessionStorage.removeItem("DRAFT_JOB_METADATA");
    sessionStorage.removeItem("DRAFT_JOB_PESTICIDE");
    sessionStorage.removeItem("DRAFT_JOB_NABL_PARAMS");
    sessionStorage.removeItem("DRAFT_JOB_NABL_METADATA");
    sessionStorage.removeItem("DRAFT_JOB_NABL_PESTICIDE");
    sessionStorage.removeItem("DRAFT_JOB_NON_NABL_PARAMS");
    sessionStorage.removeItem("DRAFT_JOB_NON_NABL_METADATA");
    sessionStorage.removeItem("DRAFT_JOB_NON_NABL_PESTICIDE");
    sessionStorage.removeItem("DRAFT_JOB_SPECIAL_PROFILES");
    sessionStorage.removeItem("DRAFT_JOB_NABL_SPECIAL_PROFILES");
    sessionStorage.removeItem("DRAFT_JOB_NON_NABL_SPECIAL_PROFILES");
    setFormData({ ...BLANK_FORM, reopenReason: "" });
    setSelectedParams([]);
    setGroupMetadata(null);
    setPesticidePanel({ enabled: false, panelType: null });
    setSpecialProfiles({
      waterIso10500: { enabled: false, variant: null },
      pesticides: false,
      fattyAcids: { enabled: false, variant: null },
    });
    setNablSpecialProfiles({
      waterIso10500: { enabled: false, variant: null },
      pesticides: false,
      fattyAcids: { enabled: false, variant: null },
    });
    setNonNablSpecialProfiles({
      waterIso10500: { enabled: false, variant: null },
      pesticides: false,
      fattyAcids: { enabled: false, variant: null },
    });
    setNablParams([]);
    setNablGroupMetadata(null);
    setNablPesticidePanel({ enabled: false, panelType: null });
    setNonNablParams([]);
    setNonNablGroupMetadata(null);
    setNonNablPesticidePanel({ enabled: false, panelType: null });
    setAssignUlrToNonNabl(false);
    setUlrEditMode(false);
    setCustomUlrNumber('');
    setUlrValidating(false);
    setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null });
    setSelectorResetKey(k => k + 1);
  };

  const validationTimer = useRef(null);
  const validateCustomUlrNow = useCallback(async (num, excludeId = null) => {
    const trimmed = String(num ?? '').trim();
    if (!trimmed) {
      const emptyState = { valid: null, error: null, fullUlr: null, checkedNum: null };
      setUlrValidating(false);
      setUlrValidation(emptyState);
      return emptyState;
    }
    setUlrValidating(true);
    try {
      const params = new URLSearchParams({ number: trimmed });
      if (excludeId) params.set('excludeJobId', excludeId);
      const res = await axios.get(`${API_URL}/api/jobs/validate-ulr?${params.toString()}`);
      const nextState = { ...res.data, checkedNum: trimmed };
      setUlrValidation(nextState);
      return nextState;
    } catch {
      const errState = { valid: false, error: 'Validation failed', fullUlr: null, checkedNum: trimmed };
      setUlrValidation(errState);
      return errState;
    } finally {
      setUlrValidating(false);
    }
  }, []);

  const triggerUlrValidation = useCallback((num, excludeId = editingJobId) => {
    if (validationTimer.current) clearTimeout(validationTimer.current);
    const trimmed = String(num ?? '').trim();
    if (!trimmed) {
      setUlrValidating(false);
      setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null });
      return;
    }
    setUlrValidating(true);
    setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null });
    validationTimer.current = setTimeout(() => {
      validateCustomUlrNow(trimmed, excludeId);
    }, 400);
  }, [editingJobId, validateCustomUlrNow]);

  const handleJobsData = (data) => {
    if (data && data.jobs) {
      setJobs(data.jobs);
      setHasMoreJobs(data.hasMore);
      setJobsCursor(data.nextCursor);
    } else if (Array.isArray(data)) {
      setJobs(data);
    }
  };

  const fetchJobs = async () => {
    try {
      setAllJobsLoaded(false);
      await fetchWithCache(`${API_URL}/api/jobs?includeCancelled=true`, CACHE_KEYS.JOBS_ALL, handleJobsData);
    } catch (err) {
      console.error(err);
    }
  };

  const loadMoreJobs = async () => {
    if (!jobsCursor || isLoadingMore) return;
    setIsLoadingMore(true);
    try {
      const res = await axios.get(`${API_URL}/api/jobs?includeCancelled=true&cursor=${jobsCursor}`);
      setJobs(prev => {
        const existingIds = new Set(prev.map(j => (j._id || j.id)?.toString()));
        const incoming = (res.data.jobs || []).filter(j => !existingIds.has((j._id || j.id)?.toString()));
        return [...prev, ...incoming];
      });
      setHasMoreJobs(res.data.hasMore);
      setJobsCursor(res.data.nextCursor);
    } catch (err) {
      console.error(err);
    } finally {
      setIsLoadingMore(false);
    }
  };

  const [allJobs, setAllJobs] = useState([]);
  const [allJobsLoaded, setAllJobsLoaded] = useState(false);
  const [isLoadingAllJobs, setIsLoadingAllJobs] = useState(false);

  const currentJobsList = allJobsLoaded ? allJobs : jobs;

  const searchableJobs = useMemo(() => {
    return currentJobsList.map((job) => ({
      ...job,
      _searchKey: [
        job.jobCode,
        job.clientName,
        job.customer?.customer_name,
        job.sample?.sample_name,
        job.sample?.sample_id,
        job.sample?.ulr_no,
      ].filter(Boolean).join(" "),
    }));
  }, [currentJobsList]);

  const officerFuse = useMemo(() => new Fuse(searchableJobs, {
    keys: ["_searchKey", "jobCode", "clientName", "customer.customer_name", "sample.sample_name"],
    threshold: 0.35,
    ignoreLocation: true,
  }), [searchableJobs]);

  const officerFilterDefs = useMemo(() => [
    {
      id: "nabl",
      label: "NABL Type",
      type: "select",
      options: [
        { value: "Nabl", label: "NABL" },
        { value: "Non Nabl", label: "Non-NABL" },
        { value: "Hybrid", label: "Hybrid" },
      ],
      test: (job, value) => {
        if (!value) return true;
        const target = value.toLowerCase().replace("-", " ");
        return getJobNablMode(job) === target;
      },
    },
    {
      id: "status",
      label: "Overall Status",
      type: "select",
      options: [
        { value: "PENDING", label: "Pending" },
        { value: "IN_PROGRESS", label: "In Progress" },
        { value: "RETURNED", label: "Returned" },
        { value: "COMPLETED", label: "Completed" },
        { value: "ON_HOLD", label: "On Hold" },
        { value: "CANCELLED", label: "Cancelled" },
      ],
      test: (job, value) => !value || getJobStatus(job) === value,
    },
    {
      id: "dateRange",
      label: "Date Created",
      type: "dateRange",
      test: (job, value) => {
        if (!value) return true;
        const d = new Date(job.createdAt);
        if (isNaN(d.getTime())) return true;
        if (value.from) {
          const fromDate = new Date(value.from);
          fromDate.setHours(0, 0, 0, 0);
          if (d < fromDate) return false;
        }
        if (value.to) {
          const toDate = new Date(value.to);
          toDate.setHours(23, 59, 59, 999);
          if (d > toDate) return false;
        }
        return true;
      },
    },
  ], []);

  const officerSortConfig = useMemo(() => ({
    defaultSortKey: "createdAt",
    defaultSortDir: "desc",
    searchPlaceholder: "Search Client or Code...",
    sortOptions: [
      { key: "createdAt", label: "Date Created" },
      { key: "jobCode", label: "Job Code" },
    ],
    filterDefs: officerFilterDefs,
  }), [officerFilterDefs]);

  const officerControls = useListControls(
    searchableJobs,
    officerSortConfig,
    {
      fullItems: searchableJobs,
      fuse: officerFuse,
    }
  );

  const hasActiveFilters = Object.keys(officerControls.activeFilters || {}).length > 0;

  useEffect(() => {
    const delay = (officerControls.searchQuery || hasActiveFilters) ? 0 : 500;
    const timer = setTimeout(() => {
      if (!allJobsLoaded && !isLoadingAllJobs) {
        setIsLoadingAllJobs(true);
        axios
          .get(`${API_URL}/api/jobs?includeCancelled=true&limit=1000`)
          .then((res) => {
            setAllJobs(res.data.jobs || []);
            setAllJobsLoaded(true);
          })
          .catch(console.error)
          .finally(() => setIsLoadingAllJobs(false));
      }
    }, delay);

    return () => clearTimeout(timer);
  }, [officerControls.searchQuery, hasActiveFilters, allJobsLoaded, isLoadingAllJobs]);

  const fetchHeads = async () => {
    try {
      const res = await axios.get(`${API_URL}/api/users`);
      const allHeads = res.data.filter((u) => u.role === "HEAD");
      setHeads(allHeads);

      // Auto-select defaults
      const micro = allHeads.filter((h) => h.department === "Micro");
      if (micro.length > 0) setAssignedMicroHead(micro[0]._id);
      const chemical = allHeads.filter((h) => h.department === "Chemical");
      if (chemical.length > 0) setAssignedChemicalHead(chemical[0]._id);
    } catch (err) {
      console.error(err);
    }
  };

  const fetchNextSerial = async () => {
    try {
      const res = await axios.get(`${API_URL}/api/jobs/next-sample-id`);
      setNextSerial(res.data);
      if (!reopenParentId) {
        setFormData((prev) => ({ ...prev, sample_id: res.data.padded }));
      }
    } catch (err) {
      console.error("Could not fetch next sample ID", err);
    }
  };

  useEffect(() => {
    if (!socket) return;
    const triggerUpdate = () => {
      setAllJobsLoaded(false);
      invalidateCache(CACHE_KEYS.JOBS_ALL);
      invalidateCache(CACHE_KEYS.INSTANCES);
      fetchJobs();
      // fetchStats is defined in another useEffect but it has its own dependency array...
      // Actually, since invalidateCache forces a fresh fetch, window.location.reload() might be safest or we just call fetchJobs.
      // Wait, we can't call fetchStats from here if it's trapped in a closure.
      // Let's just do a fetchJobs() and that updates the table.
    };

    socket.on("JOB_CREATED", triggerUpdate);
    socket.on("JOB_RETEST_INITIATED", triggerUpdate);
    socket.on("TRANSFER_INITIATED", triggerUpdate);
    socket.on("TRANSFER_RECEIVED", triggerUpdate);
    socket.on("TEST_SUBMITTED", triggerUpdate);
    socket.on("TEST_REVIEWED", triggerUpdate);
    socket.on("JOB_UPDATED", triggerUpdate);
    socket.on("JOB_RETURNED", triggerUpdate);
    socket.on("JOB_DELETED", triggerUpdate);
    socket.on("JOB_HELD", triggerUpdate);

    return () => {
      socket.off("JOB_CREATED", triggerUpdate);
      socket.off("JOB_RETEST_INITIATED", triggerUpdate);
      socket.off("TRANSFER_INITIATED", triggerUpdate);
      socket.off("TRANSFER_RECEIVED", triggerUpdate);
      socket.off("TEST_SUBMITTED", triggerUpdate);
      socket.off("TEST_REVIEWED", triggerUpdate);
      socket.off("JOB_UPDATED", triggerUpdate);
      socket.off("JOB_RETURNED", triggerUpdate);
      socket.off("JOB_DELETED", triggerUpdate);
      socket.off("JOB_HELD", triggerUpdate);
    };
  }, [socket]);

  useEffect(() => {
    fetchJobs();
    fetchNextSerial();
    fetchHeads();
    // Fetch group data once for all CascadingParameterSelector instances
    (async () => {
      try {
        const res = await axios.get(`${API_URL}/api/parameter-groups/all`);
        setAllGroupData(res.data || []);
      } catch (err) {
        console.error("Failed to fetch group data", err);
      }
    })();
  }, []);

  const fetchUlrPreview = async () => {
    try {
      const res = await axios.get(`${API_URL}/api/jobs/next-ulr`);
      setUlrPreview(res.data.nextUlr);
    } catch (err) {
      console.error("Could not fetch next ULR", err);
    }
  };

  useEffect(() => {
    if (formData.nabl_mode === "nabl" || formData.nabl_mode === "hybrid") {
      fetchUlrPreview();
    } else {
      setUlrPreview("");
    }
  }, [formData.nabl_mode]);

  // Global Keyboard Shortcuts
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        const activeForm = document.querySelector("form:focus-within");
        if (activeForm) {
          const submitEvent = new Event("submit", {
            cancelable: true,
            bubbles: true,
          });
          activeForm.dispatchEvent(submitEvent);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Handle incoming Reopen request from JobLogTable
  useEffect(() => {
    if (location.state?.reopenJob) {
      const j = location.state.reopenJob;
      populateFormFromJob(j);
      setReopenParentId(j._id);
      window.history.replaceState({}, document.title);
      // Scroll both window and the layout container (overflow-y: auto)
      window.scrollTo({ top: 0, behavior: "smooth" });
      document.querySelector(".layout-content")?.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [location.state]);

  const populateFormFromJob = async (j) => {
    setFormData({
      ...BLANK_FORM,
      jobCode: j.jobCode || "",
      customer_name: j.clientName || "",
      customer_address: j.customer?.customer_address || "",
      contact_person: j.customer?.contact_person || "",
      mobile_number: j.customer?.mobile_number || "",
      email: j.customer?.email || "",
      customer_reference_no: j.customer?.customer_reference_no || "",
      batch_no: j.customer?.batch_no || "",
      dom: j.customer?.dom || "",
      brand_name: j.customer?.brand_name || "",
      any_other_info: j.customer?.any_other_info || "",
      batch_size: j.customer?.batch_size || "",
      doe: j.customer?.doe || "",
      sample_name: j.sample?.sample_name || "",
      sample_id: j.sample?.sample_id || "",
      sample_quantity: j.sample?.sample_quantity?.split(" ")[0] || "",
      sample_quantity_unit: j.sample?.sample_quantity?.split(" ")[1] || "ml",
      sample_count: j.sample?.sample_count || 1,

      condition_on_receipt: j.sample?.condition_on_receipt || "",
      packing_details: j.sample?.packing_details || "",
      marking_seal: j.sample?.marking_seal || "",
      sample_source: j.sample?.sample_source || "",
      received_date_dd: j.sample?.received_date
        ? new Date(j.sample.received_date).getDate().toString().padStart(2, "0")
        : "",
      received_date_mm: j.sample?.received_date
        ? (new Date(j.sample.received_date).getMonth() + 1)
          .toString()
          .padStart(2, "0")
        : "",
      received_date_yyyy: j.sample?.received_date
        ? new Date(j.sample.received_date).getFullYear().toString()
        : "",
      received_mode: j.sample?.received_mode || "Select",
      nabl_mode: j.siblingJobId ? "hybrid" : (j.sample?.nabl_type === "Nabl" ? "nabl" : "non_nabl"),
      nabl_type: j.sample?.nabl_type || "",
      ulr_no: j.sample?.ulr_no || "",
      reservedUlrSlot: j.reservedUlrSlot ?? null,
      reservedUlrYear: j.reservedUlrYear ?? null,
      test_parameters: j.sample?.test_parameters || [],
      statement_of_conformity: j.compliance?.statement_of_conformity || "",
      decision_rule: j.compliance?.decision_rule || "",
      accreditation_scope: j.compliance?.accreditation_scope || "",
      disclaimer_notes: j.compliance?.disclaimer_notes || "",
      special_handling_instructions:
        j.compliance?.special_handling_instructions || "",
      reopenReason: "",
    });
    // Restore the job's original creation date.
    // Priority: customCreationDate field → date parsed from jobCode → today
    let restoredDate = getISTDateString();
    if (j.customCreationDate) {
      restoredDate = new Date(j.customCreationDate).toISOString().split('T')[0];
    } else if (j.jobCode && j.jobCode.length >= 6) {
      // Parse YYMMDD from the start of the job code (e.g. "2607211660" → 2026-07-21)
      const yy = j.jobCode.slice(0, 2);
      const mm = j.jobCode.slice(2, 4);
      const dd = j.jobCode.slice(4, 6);
      restoredDate = `20${yy}-${mm}-${dd}`;
    }
    setCustomCreationDate(restoredDate);

    const mapParams = (params) => {
      if (!params) return [];
      return params.map((p) => {
        // If populated, parameterId is an object. Extract it cleanly.
        const id =
          (p.parameterId && typeof p.parameterId === "object" && p.parameterId._id)
            ? p.parameterId._id
            : (p.parameterId || p._id || p.name);
        return {
          _id: id,
          parameterId: id,
          name: p.name,
          unit: p.unit,
          type: p.type,
        };
      });
    };

    // Set standard parameter states
    const baseParams = mapParams(j.parameters);
    const isAmendmentRejected = j.pendingParamAmendments?.status === "REJECTED";
    if (isAmendmentRejected && j.pendingParamAmendments.parameters?.length > 0) {
      const rejectedParams = mapParams(j.pendingParamAmendments.parameters);
      const existingIds = new Set(baseParams.map(p => (p.parameterId || p._id)?.toString()));
      for (const rp of rejectedParams) {
        if (!existingIds.has((rp.parameterId || rp._id)?.toString())) {
          baseParams.push(rp);
        }
      }
    }
    setSelectedParams(baseParams);
    setShowSpecifications(!!j.showSpecifications);
    setGroupMetadata(j.groupMetadata || null);
    setPesticidePanel(j.pesticidePanel || { enabled: false, panelType: null });
    const normalizeLoadedProfiles = (sp) => {
      if (!sp) return { waterIso10500: { enabled: false, variant: null }, pesticides: false, fattyAcids: { enabled: false, variant: null } };
      const isWaterObj = typeof sp.waterIso10500 === 'object' && sp.waterIso10500 !== null;
      return {
        waterIso10500: isWaterObj
          ? { enabled: Boolean(sp.waterIso10500.enabled), variant: sp.waterIso10500.variant || (sp.waterIso10500.enabled ? 'full' : null) }
          : { enabled: Boolean(sp.waterIso10500), variant: sp.waterIso10500 ? 'full' : null },
        pesticides: Boolean(sp.pesticides),
        fattyAcids: sp.fattyAcids || { enabled: false, variant: null }
      };
    };

    setSpecialProfiles(normalizeLoadedProfiles(j.specialProfiles));

    if (j.siblingJobId) {
      try {
        const sibRes = await axios.get(`${API_URL}/api/jobs/${j.siblingJobId._id || j.siblingJobId}`);
        const sib = sibRes.data;
        const isCurrentJobNabl = j.sample?.nabl_type === 'Nabl';

        if (isCurrentJobNabl) {
          setNablParams(mapParams(j.parameters));
          setNablShowSpecifications(!!j.showSpecifications);
          setNablGroupMetadata(j.groupMetadata || null);
          setNablPesticidePanel(j.pesticidePanel || { enabled: false, panelType: null });
          setNablSpecialProfiles(normalizeLoadedProfiles(j.specialProfiles));

          setNonNablParams(mapParams(sib.parameters));
          setNonNablShowSpecifications(!!sib.showSpecifications);
          setNonNablGroupMetadata(sib.groupMetadata || null);
          setNonNablPesticidePanel(sib.pesticidePanel || { enabled: false, panelType: null });
          setNonNablSpecialProfiles(normalizeLoadedProfiles(sib.specialProfiles));
        } else {
          setNonNablParams(mapParams(j.parameters));
          setNonNablShowSpecifications(!!j.showSpecifications);
          setNonNablGroupMetadata(j.groupMetadata || null);
          setNonNablPesticidePanel(j.pesticidePanel || { enabled: false, panelType: null });
          setNonNablSpecialProfiles(normalizeLoadedProfiles(j.specialProfiles));

          setNablParams(mapParams(sib.parameters));
          setNablShowSpecifications(!!sib.showSpecifications);
          setNablGroupMetadata(sib.groupMetadata || null);
          setNablPesticidePanel(sib.pesticidePanel || { enabled: false, panelType: null });
          setNablSpecialProfiles(normalizeLoadedProfiles(sib.specialProfiles));
        }
      } catch (err) {
        console.error('Failed to load sibling job for hybrid edit:', err);
      }
    } else {
      // Non-hybrid fallback
      setNablParams(mapParams(j.parameters));
      setNablShowSpecifications(!!j.showSpecifications);
      setNablGroupMetadata(j.groupMetadata || null);
      setNablPesticidePanel(j.pesticidePanel || { enabled: false, panelType: null });
      setNablSpecialProfiles(normalizeLoadedProfiles(j.specialProfiles));

      setNonNablParams(mapParams(j.parameters));
      setNonNablShowSpecifications(!!j.showSpecifications);
      setNonNablGroupMetadata(j.groupMetadata || null);
      setNonNablPesticidePanel(j.pesticidePanel || { enabled: false, panelType: null });
      setNonNablSpecialProfiles(normalizeLoadedProfiles(j.specialProfiles));
    }

    setShowForm(true);
    setAssignUlrToNonNabl(false);
    setUlrEditMode(false);
    setCustomUlrNumber('');
    setUlrValidating(false);
    setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null });
    setSections({ customer: true, sample: true, compliance: true });
  };

  const handleEditJob = async (job) => {
    await populateFormFromJob(job);
    setEditingJobId(job._id);

    const isReturned =
      job.distribution?.micro?.status === "RETURNED" ||
      job.distribution?.chemical?.status === "RETURNED";
    setIsEditingReturnedJob(isReturned);

    // Check if the entire job is fully complete (both depts done = immutable)
    const isMicroDone = !job.distribution?.micro?.required || job.distribution?.micro?.status === 'COMPLETED';
    const isChemDone = !job.distribution?.chemical?.required || job.distribution?.chemical?.status === 'COMPLETED';
    setIsJobFullyComplete(isMicroDone && isChemDone);

    // Snapshot current params for diff detection in the confirmation modal
    setOriginalEditParams(
      (job.parameters || []).map(p => (p._id || p.parameterId)?.toString()).filter(Boolean)
    );

    setReopenParentId(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
    document.querySelector(".layout-content")?.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Closes the form with an exit animation before unmounting
  const closeForm = (callback) => {
    setIsFormClosing(true);
    // Duration matches the formCollapse animation (280ms)
    setTimeout(() => {
      setShowForm(false);
      setIsFormClosing(false);
      if (callback) callback();
    }, 280);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!e.currentTarget.checkValidity()) {
      e.currentTarget.reportValidity();
      return;
    }
    if (formData.nabl_mode === "hybrid") {
      const hasNablSpecial = Boolean(
        nablSpecialProfiles?.pesticides ||
        nablSpecialProfiles?.fattyAcids?.enabled
      );
      const hasNonNablSpecial = Boolean(
        nonNablSpecialProfiles?.pesticides ||
        nonNablSpecialProfiles?.fattyAcids?.enabled
      );

      // Fatty acid variant validation for hybrid siblings
      if (nablSpecialProfiles?.fattyAcids?.enabled && !nablSpecialProfiles?.fattyAcids?.variant) {
        toast.error("Please select a variant for NABL Fatty Acid Profile (Compiled or Full).");
        return;
      }
      if (nonNablSpecialProfiles?.fattyAcids?.enabled && !nonNablSpecialProfiles?.fattyAcids?.variant) {
        toast.error("Please select a variant for Non-NABL Fatty Acid Profile (Compiled or Full).");
        return;
      }

      if (nablParams.length === 0 && !nablPesticidePanel?.enabled && !hasNablSpecial) {
        toast.error(
          "NABL job must have at least one Test Parameter or a Special Profile.",
        );
        return;
      }
      if (nonNablParams.length === 0 && !nonNablPesticidePanel?.enabled && !hasNonNablSpecial) {
        toast.error(
          "Non-NABL job must have at least one Test Parameter or a Special Profile.",
        );
        return;
      }
      const missingNablUnit = nablParams.find((p) => !p.unit || !p.unit.trim());
      if (missingNablUnit) {
        toast.error(
          `Please select a unit for NABL parameter "${missingNablUnit.name}"`,
        );
        return;
      }
      const missingNonNablUnit = nonNablParams.find(
        (p) => !p.unit || !p.unit.trim(),
      );
      if (missingNonNablUnit) {
        toast.error(
          `Please select a unit for Non-NABL parameter "${missingNonNablUnit.name}"`,
        );
        return;
      }
    } else {
      const isWaterProfileActive = typeof specialProfiles?.waterIso10500 === 'object'
        ? Boolean(specialProfiles?.waterIso10500?.enabled)
        : Boolean(specialProfiles?.waterIso10500);
      const hasSpecial = Boolean(
        isWaterProfileActive ||
        specialProfiles?.pesticides ||
        specialProfiles?.fattyAcids?.enabled
      );

      // Water ISO variant validation
      if (typeof specialProfiles?.waterIso10500 === 'object' && specialProfiles?.waterIso10500?.enabled && !specialProfiles?.waterIso10500?.variant) {
        toast.error("Please select a variant for Water ISO 10500 (Full or Short).");
        return;
      }

      // Fatty acid variant validation
      if (specialProfiles?.fattyAcids?.enabled && !specialProfiles?.fattyAcids?.variant) {
        toast.error("Please select a variant for Fatty Acid Profile (Compiled or Full).");
        return;
      }

      if (selectedParams.length === 0 && !pesticidePanel?.enabled && !hasSpecial) {
        toast.error(
          "Please add at least one Test Parameter or a Special Profile before submitting.",
        );
        return;
      }
      const missingUnit = selectedParams.find((p) => !p.unit || !p.unit.trim());
      if (missingUnit) {
        toast.error(`Please select a unit for parameter "${missingUnit.name}"`);
        return;
      }
    }

    if (reopenParentId && !formData.reopenReason?.trim()) {
      toast.error("Reason for reopening is required");
      return;
    }

    const { received_date_dd, received_date_mm, received_date_yyyy } = formData;
    const dInt = parseInt(received_date_dd, 10);
    const mInt = parseInt(received_date_mm, 10);
    const yInt = parseInt(received_date_yyyy, 10);
    const dateObj = new Date(yInt, mInt - 1, dInt);
    if (
      dateObj.getFullYear() !== yInt ||
      dateObj.getMonth() !== mInt - 1 ||
      dateObj.getDate() !== dInt
    ) {
      toast.error("Please enter a strictly valid Received Date.");
      return;
    }

    if (formData.nabl_mode === "non_nabl" && assignUlrToNonNabl && ulrEditMode) {
      const trimmedUlr = String(customUlrNumber ?? '').trim();
      if (!trimmedUlr) {
        toast.error("Please enter a ULR sequence number or switch back to Auto-assign.");
        return;
      }
      let check = ulrValidation;
      if (ulrValidating || check.checkedNum !== trimmedUlr || check.valid === null) {
        if (validationTimer.current) clearTimeout(validationTimer.current);
        check = await validateCustomUlrNow(trimmedUlr, editingJobId);
      }
      if (check.valid !== true) {
        toast.error(
          check.existingJobCode
            ? `${check.error} (Job ${check.existingJobCode})`
            : (check.error || "Custom ULR number is not valid.")
        );
        return;
      }
    }

    // Compute parameter diff for confirmation modal
    let addedParams = [];
    let removedParams = [];
    let hasParamChanges = false;

    if (editingJobId && originalEditParams) {
      const currentIds = new Set(selectedParams.map(p => (p._id || p.parameterId)?.toString()).filter(Boolean));
      const originalIds = new Set(originalEditParams);
      addedParams = selectedParams.filter(p => {
        const id = (p._id || p.parameterId)?.toString();
        return id && !originalIds.has(id);
      });
      removedParams = originalEditParams
        .filter(id => !currentIds.has(id))
        .map(id => {
          const editingJob = jobs.find(j => j._id === editingJobId);
          const orig = editingJob?.parameters?.find(p => (p._id || p.parameterId)?.toString() === id);
          return orig || { name: 'Unknown parameter', parameterId: id };
        });
      hasParamChanges = addedParams.length > 0 || removedParams.length > 0;
    }

    const modalTitle = hasParamChanges
      ? "Parameter Modification"
      : editingJobId
      ? "Confirm Changes"
      : "Confirm Job Creation";

    const modalBody = editingJobId
      ? `You are about to save changes to the sample job for ${formData.customer_name}.`
      : `You are about to log and distribute a new sample job for ${formData.customer_name}.\n\nThis will generate job codes and notify the relevant department heads immediately.`;

    const detailPanel = hasParamChanges ? (
      <div
        style={{
          padding: "0.85rem",
          borderRadius: "var(--radius-md)",
          backgroundColor: "rgba(245, 158, 11, 0.08)",
          border: "1px solid rgba(245, 158, 11, 0.25)",
        }}
      >
        <div style={{ fontWeight: 600, fontSize: "0.85rem", color: "var(--color-warning)", marginBottom: "0.6rem" }}>
          The following parameters will be modified:
        </div>
        {addedParams.length > 0 && (
          <div style={{ marginBottom: "0.4rem", fontSize: "0.85rem" }}>
            <span style={{ color: "#16a34a", fontWeight: 600 }}>+ Added: </span>
            {addedParams.map(p => p.name).join(", ")}
          </div>
        )}
        {removedParams.length > 0 && (
          <div style={{ marginBottom: "0.4rem", fontSize: "0.85rem" }}>
            <span style={{ color: "var(--color-danger)", fontWeight: 600 }}>− Removed: </span>
            {removedParams.map(p => p.name).join(", ")}
          </div>
        )}
        <div style={{ fontSize: "0.78rem", color: "var(--color-text-muted)", marginTop: "0.6rem", lineHeight: 1.5 }}>
          This will update active test assignments. Completed work by analysts will be rolled back for review.
          {removedParams.length > 0 && " Any custom reports will be auto-reverted."}
        </div>
      </div>
    ) : null;

    const confirmed = await modal.confirm({
      title: modalTitle,
      body: modalBody,
      variant: hasParamChanges ? "warning" : "default",
      confirmLabel: "Confirm & Dispatch",
      cancelLabel: "Review Form",
      detail: detailPanel,
    });

    if (confirmed) {
      executeSubmit();
    }
  };

  const executeSubmit = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    if (editingJobId) setLoadingJobId(editingJobId);

    try {
      const { received_date_dd, received_date_mm, received_date_yyyy } =
        formData;
      const yInt = parseInt(received_date_yyyy, 10);
      const mInt = parseInt(received_date_mm, 10);
      const dInt = parseInt(received_date_dd, 10);
      const parsedDate = `${yInt}-${String(mInt).padStart(2, "0")}-${String(dInt).padStart(2, "0")}`;

      const parameters = selectedParams.map((p) => ({
        parameterId: p._id || p.parameterId,
        name: p.name,
        type: p.type,
        unit: p.unit,
        specification: p.specification || "",
      }));
      const nablParametersData = nablParams.map((p) => ({
        parameterId: p._id || p.parameterId,
        name: p.name,
        type: p.type,
        unit: p.unit,
        specification: p.specification || "",
      }));
      const nonNablParametersData = nonNablParams.map((p) => ({
        parameterId: p._id || p.parameterId,
        name: p.name,
        type: p.type,
        unit: p.unit,
        specification: p.specification || "",
      }));

      let parametersForThisJob = parameters;
      if (editingJobId && formData.nabl_mode === 'hybrid') {
        const isEditingNabl = formData.nabl_type === 'Nabl';
        parametersForThisJob = isEditingNabl ? nablParametersData : nonNablParametersData;
      }

      const payload = {
        assignUlrToNonNabl,
        customUlrNumber: ulrEditMode && customUlrNumber ? parseInt(customUlrNumber, 10) : undefined,
        nablMode: formData.nabl_mode,
        customer: {
          customer_name: formData.customer_name,
          customer_address: formData.customer_address,
          contact_person: formData.contact_person,
          mobile_number: formData.mobile_number,
          email: formData.email,
          customer_reference_no: formData.customer_reference_no,
          batch_no: formData.batch_no,
          dom: formData.dom,
          brand_name: formData.brand_name,
          any_other_info: formData.any_other_info,
          batch_size: formData.batch_size,
          doe: formData.doe,
        },
        sample: {
          sample_name: formData.sample_name,
          sample_id: formData.sample_id,
          sample_quantity:
            `${formData.sample_quantity} ${formData.sample_quantity_unit}`.trim(),
          sample_count: parseInt(formData.sample_count) || 1,

          condition_on_receipt: formData.condition_on_receipt,
          packing_details: formData.packing_details,
          marking_seal: formData.marking_seal,
          sample_source: formData.sample_source,
          received_date: parsedDate,
          received_mode:
            formData.received_mode === "Select"
              ? undefined
              : formData.received_mode,
        },
        compliance: {
          statement_of_conformity: formData.statement_of_conformity,
          decision_rule: formData.decision_rule,
          accreditation_scope: formData.accreditation_scope,
          disclaimer_notes: formData.disclaimer_notes,
          special_handling_instructions: formData.special_handling_instructions,
        },
        parameters: parametersForThisJob,
        nablParameters: nablParametersData,
        nonNablParameters: nonNablParametersData,
        groupMetadata,
        pesticidePanel,
        specialProfiles: formData.nabl_mode === "hybrid" ? undefined : specialProfiles,
        nablSpecialProfiles: formData.nabl_mode === "hybrid" ? nablSpecialProfiles : specialProfiles,
        nonNablSpecialProfiles: formData.nabl_mode === "hybrid" ? nonNablSpecialProfiles : specialProfiles,
        nablGroupMetadata,
        nablPesticidePanel,
        nonNablGroupMetadata,
        nonNablPesticidePanel,
        assignedMicroHead,
        assignedChemicalHead,
        showSpecifications,
        nablShowSpecifications,
        nonNablShowSpecifications,
        sampleFlow: {},
        customCreationDate: customCreationDate || undefined,
      };

      if (editingJobId) {
        // Editing existing job
        await axios.put(`${API_URL}/api/jobs/${editingJobId}`, payload);
      } else if (reopenParentId) {
        // Reopening / retesting
        payload.reopenReason = formData.reopenReason;
        await axios.post(
          `${API_URL}/api/jobs/${reopenParentId}/retest`,
          payload,
        );
      } else {
        // Creating new job
        await axios.post(`${API_URL}/api/jobs`, payload);
      }

      if (retainForm && !editingJobId && !reopenParentId) {
        // Keep form populated, just reset job-specific state and refresh sample ID
        setEditingJobId(null);
        setReopenParentId(null);
        setIsEditingReturnedJob(false);
        setAssignedMicroHead("");
        setAssignedChemicalHead("");
        setUlrPreview("");
        setAssignUlrToNonNabl(false);
        setUlrEditMode(false);
        setCustomUlrNumber("");
        setUlrValidation({ valid: null, error: null, fullUlr: null });
        // Re-select default heads
        const micro = heads.filter((h) => h.department === "Micro");
        if (micro.length > 0) setAssignedMicroHead(micro[0]._id);
        const chemical = heads.filter((h) => h.department === "Chemical");
        if (chemical.length > 0) setAssignedChemicalHead(chemical[0]._id);
        // Note: customCreationDate is intentionally kept so batch backdated jobs
        // don't require the user to re-select the date on every submission.
      } else {
        setShowForm(false);
        setFormData({ ...BLANK_FORM, reopenReason: "" });
        setCustomCreationDate(getISTDateString());
        setReopenParentId(null);
        setEditingJobId(null);
        setIsEditingReturnedJob(false);
        setIsJobFullyComplete(false);
        setOriginalEditParams(null);
        setSelectedParams([]);
        setShowSpecifications(false);
        setGroupMetadata(null);
        setPesticidePanel({ enabled: false, panelType: null });
        setSpecialProfiles({
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        });
        setNablSpecialProfiles({
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        });
        setNonNablSpecialProfiles({
          waterIso10500: { enabled: false, variant: null },
          pesticides: false,
          fattyAcids: { enabled: false, variant: null },
        });
        sessionStorage.removeItem("DRAFT_JOB_SPECIAL_PROFILES");
        sessionStorage.removeItem("DRAFT_JOB_NABL_SPECIAL_PROFILES");
        sessionStorage.removeItem("DRAFT_JOB_NON_NABL_SPECIAL_PROFILES");
        setNablParams([]);
        setNablShowSpecifications(false);
        setNablGroupMetadata(null);
        setNablPesticidePanel({ enabled: false, panelType: null });
        setNonNablParams([]);
        setNonNablShowSpecifications(false);
        setNonNablGroupMetadata(null);
        setNonNablPesticidePanel({ enabled: false, panelType: null });
        setAssignedMicroHead("");
        setAssignedChemicalHead("");
      }
      invalidateCache(CACHE_KEYS.JOBS_ALL, CACHE_KEYS.STATS);
      await fetchJobs();
      fetchNextSerial();
      toast.success(editingJobId ? "Job updated successfully!" : "Job created successfully!");
    } catch (err) {
      console.error(err);
      handleApiError(err, "Error saving job", toast);
    } finally {
      setIsSubmitting(false);
      setLoadingJobId(null);
    }
  };

  const handleHoldJob = async (jobId) => {
    const reason = await modal.input({
      title: "Hold Job",
      body: "Please specify why this job is being placed on hold. This reason will be logged and visible to supervisors.",
      placeholder: "Why is this job being placed on hold?",
      required: true,
      confirmLabel: "Hold Job",
      cancelLabel: "Cancel",
    });
    if (!reason) return;

    setLoadingJobId(jobId);
    try {
      await axios.put(
        `${API_URL}/api/jobs/${jobId}/hold`,
        { holdReason: reason },
      );
      invalidateCache(CACHE_KEYS.JOBS_ALL, CACHE_KEYS.STATS);
      await fetchJobs();
      toast.success("Job put on hold successfully.");
    } catch (err) {
      console.error(err);
      handleApiError(err, "Error holding job", toast);
    } finally {
      setLoadingJobId(null);
    }
  };

  const handleDeleteJob = async (jobId) => {
    const confirmed = await modal.confirm({
      title: "Confirm Cancellation",
      body: "Are you sure you want to cancel this job?\n\nThe job code will be permanently bound to this cancelled job and the serial number sequence will be maintained.",
      variant: "danger",
      confirmLabel: "Cancel Job",
      cancelLabel: "No, Keep it",
    });
    if (!confirmed) return;

    setLoadingJobId(jobId);
    try {
      await axios.put(
        `${API_URL}/api/jobs/${jobId}/cancel`,
        {},
      );
      invalidateCache(CACHE_KEYS.JOBS_ALL, CACHE_KEYS.STATS);
      await fetchJobs();
      toast.success("Job cancelled successfully.");
    } catch (err) {
      console.error(err);
      handleApiError(err, "Error cancelling job", toast);
    } finally {
      setLoadingJobId(null);
    }
  };

  const allParamsForFlow =
    formData.nabl_mode === "hybrid"
      ? [...nablParams, ...nonNablParams]
      : selectedParams;
  const needsMicro = allParamsForFlow.some((p) => p.type === "Micro");
  const needsChemical = allParamsForFlow.some((p) => p.type === "Chemical");

  return (
    <div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "1.5rem",
          flexWrap: "wrap",
          gap: "0.75rem",
        }}
      >
        <h1>
          {editingJobId
            ? "Edit Job"
            : reopenParentId
              ? "Retest / Reopen Job"
              : "Job Distributor"}
        </h1>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <button
            className="btn btn-primary"
            onClick={() => {
              if (showForm) {
                // Close with animation
                closeForm(() => {
                  setReopenParentId(null);
                  setEditingJobId(null);
                  setIsEditingReturnedJob(false);
                  setIsJobFullyComplete(false);
                  setOriginalEditParams(null);
                  setAssignedMicroHead("");
                  setAssignedChemicalHead("");
                });
              } else {
                // Open: pre-select first heads
                const micro = heads.filter((h) => h.department === "Micro");
                if (micro.length > 0) setAssignedMicroHead(micro[0]._id);
                const chemical = heads.filter((h) => h.department === "Chemical");
                if (chemical.length > 0) setAssignedChemicalHead(chemical[0]._id);
                setShowForm(true);
              }
            }}
          >
            {showForm ? "Close" : "+ New Client Sample Job"}
          </button>
        </div>
      </div>

      {showForm &&
        (() => {
          const editingJob = editingJobId
            ? jobs.find((j) => j._id === editingJobId)
            : null;
          let returnNote = null;
          if (editingJob) {
            const isReturned =
              editingJob.distribution?.micro?.status === "RETURNED" ||
              editingJob.distribution?.chemical?.status === "RETURNED";
            if (isReturned && editingJob.history) {
              const returnEvent = editingJob.history
                .slice()
                .reverse()
                .find((e) => e.action === "RETURNED_TO_OFFICER");
              if (returnEvent) returnNote = returnEvent.note;
            }
          }

          const isCancelled = editingJob?.status === "CANCELLED";

          return (
            <div
              className="card"
              style={{
                marginBottom: "2rem",
                overflow: "visible",
                border: reopenParentId
                  ? "2px solid var(--color-warning)"
                  : "none",
                maxWidth: "100%",
                boxSizing: "border-box",
                animation: isFormClosing
                  ? "formCollapse 0.28s cubic-bezier(0.4, 0, 1, 1) both"
                  : "formReveal 0.35s cubic-bezier(0.22, 1, 0.36, 1) both",
              }}
            >
              {returnNote && (
                <div
                  style={{
                    padding: "1rem",
                    backgroundColor: "#FEF2F2",
                    border: "1px solid #F87171",
                    borderRadius: "var(--radius-md)",
                    marginBottom: "1.5rem",
                    display: "flex",
                    gap: "0.75rem",
                    alignItems: "flex-start",
                  }}
                >
                  <div style={{ color: "#EF4444", marginTop: "0.1rem" }}>
                    <AlertTriangle size={20} />
                  </div>
                  <div>
                    <h4 style={{ margin: "0 0 0.25rem 0", color: "#B91C1C" }}>
                      Job Returned by Head
                    </h4>
                    <p
                      style={{
                        margin: 0,
                        fontSize: "0.9rem",
                        color: "#991B1B",
                      }}
                    >
                      <strong>Reason:</strong> {returnNote}
                    </p>
                    <p
                      style={{
                        margin: "0.5rem 0 0 0",
                        fontSize: "0.8rem",
                        color: "#B91C1C",
                        fontStyle: "italic",
                      }}
                    >
                      Please correct the details below and resubmit the job.
                    </p>
                  </div>
                </div>
              )}

              {editingJob?.pendingParamAmendments?.status === "REJECTED" && (
                <div
                  style={{
                    padding: "1rem",
                    backgroundColor: "#FEF2F2",
                    border: "1px solid #F87171",
                    borderRadius: "var(--radius-md)",
                    marginBottom: "1.5rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.5rem",
                  }}
                >
                  <div style={{ display: "flex", gap: "0.75rem", alignItems: "flex-start" }}>
                    <div style={{ color: "#EF4444", marginTop: "0.1rem" }}>
                      <AlertTriangle size={20} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <h4 style={{ margin: "0 0 0.25rem 0", color: "#B91C1C" }}>
                        Parameter Amendment Rejected by Head
                      </h4>
                      <p
                        style={{
                          margin: 0,
                          fontSize: "0.9rem",
                          color: "#991B1B",
                        }}
                      >
                        <strong>Reason:</strong> {editingJob.pendingParamAmendments.rejectionReason || "No reason provided"}
                      </p>
                      <p
                        style={{
                          margin: "0.4rem 0 0 0",
                          fontSize: "0.8rem",
                          color: "#7F1D1D",
                        }}
                      >
                        The rejected parameters have been pre-filled in the parameter list below. You can modify or remove them as needed.
                      </p>
                    </div>
                  </div>
                </div>
              )}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "1.5rem",
                }}
              >
                <h3
                  style={{
                    margin: 0,
                    color: reopenParentId ? "var(--color-warning)" : "inherit",
                  }}
                >
                  {reopenParentId
                    ? "Log Sample Retest"
                    : "Log New Sample & Distribute"}
                </h3>
                {reopenParentId && (
                  <div
                    style={{
                      padding: "1rem",
                      backgroundColor: "#fffbeb",
                      border: "1px solid #fcd34d",
                      borderRadius: "var(--radius-md)",
                      marginBottom: "1rem",
                      width: "100%",
                    }}
                  >
                    <label
                      style={{
                        display: "block",
                        fontWeight: 600,
                        color: "#b45309",
                        marginBottom: "0.5rem",
                      }}
                    >
                      Reason for Reopening / Retest{" "}
                      <span style={{ color: "red" }}>*</span>
                    </label>
                    <textarea
                      value={formData.reopenReason}
                      onChange={(e) => setField("reopenReason", e.target.value)}
                      required
                      placeholder="Explain why this job is being retested..."
                      style={{
                        width: "100%",
                        resize: "vertical",
                        minHeight: "60px",
                        borderColor: "#fcd34d",
                      }}
                    />
                  </div>
                )}
                {!reopenParentId && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-end",
                      gap: "0.2rem",
                    }}
                  >
                    <span
                      style={{
                        fontSize: "0.75rem",
                        color: "var(--color-text-muted)",
                      }}
                    >
                      {editingJobId ? "Job Code" : "Next Job Code"}
                    </span>
                    <span
                      style={{
                        fontFamily: "monospace",
                        fontSize: "1.1rem",
                        fontWeight: 700,
                        letterSpacing: "0.1em",
                        color: "var(--color-primary)",
                        backgroundColor: "var(--color-surface-hover)",
                        padding: "0.25rem 0.75rem",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--color-border)",
                      }}
                    >
                      {editingJobId && editingJob
                        ? editingJob.jobCode
                        : nextSerial
                          ? buildJobCodePreview(nextSerial.serial, customCreationDate)
                          : "—"}
                    </span>
                  </div>
                )}
              </div>
              <form
                onSubmit={handleSubmit}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.target.tagName !== "TEXTAREA")
                    e.preventDefault();
                }}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "1rem",
                  position: "relative",
                }}
              >
                {/* Overlay for cancelled jobs */}
                {isCancelled && (
                  <div
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      right: 0,
                      bottom: 0,
                      backgroundColor: "rgba(255, 255, 255, 0.6)",
                      zIndex: 100,
                      cursor: "not-allowed",
                      borderRadius: "var(--radius-md)",
                    }}
                  />
                )}
                {/* ── CUSTOMER INFORMATION ── */}
                <div
                  className="card"
                  style={{ padding: 0, overflow: "hidden" }}
                >
                  <div
                    onClick={() => toggleSection("customer")}
                    style={{
                      padding: "1rem 1.5rem",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      cursor: "pointer",
                      backgroundColor: sections.customer
                        ? "var(--color-surface-hover)"
                        : "transparent",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                      }}
                    >
                      {sections.customer ? (
                        <ChevronDown size={18} />
                      ) : (
                        <ChevronRight size={18} />
                      )}
                      <span style={{ fontWeight: 600 }}>
                        Customer Information
                      </span>
                    </div>
                  </div>
                  {sections.customer && (
                    <div
                      className="grid-2 mobile-form-grid"
                      style={{ borderTop: "1px solid var(--color-border)" }}
                    >
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Customer Name{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <input
                          value={formData.customer_name}
                          onChange={(e) =>
                            setField("customer_name", e.target.value)
                          }
                          required
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Mobile Number
                        </label>
                        <input
                          type="tel"
                          inputMode="numeric"
                          maxLength={10}
                          pattern="[0-9]{10}"
                          title="Enter exactly 10 digits"
                          value={formData.mobile_number}
                          onChange={(e) =>
                            setField(
                              "mobile_number",
                              e.target.value
                                .replace(/[^0-9]/g, "")
                                .slice(0, 10),
                            )
                          }
                        />
                      </div>
                      <div style={{ gridColumn: "1 / -1" }}>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Customer Address
                        </label>
                        <input
                          type="text"
                          value={formData.customer_address}
                          onChange={(e) =>
                            setField("customer_address", e.target.value)
                          }
                          style={{ width: "100%" }}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Contact Person
                        </label>
                        <input
                          value={formData.contact_person}
                          onChange={(e) =>
                            setField("contact_person", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Email
                        </label>
                        <input
                          type="email"
                          value={formData.email}
                          onChange={(e) => setField("email", e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Customer Reference No.
                        </label>
                        <input
                          type="text"
                          value={formData.customer_reference_no}
                          onChange={(e) =>
                            setField("customer_reference_no", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Batch No.
                        </label>
                        <input
                          type="text"
                          value={formData.batch_no}
                          onChange={(e) => setField("batch_no", e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          DOM
                        </label>
                        <input
                          type="text"
                          value={formData.dom}
                          onChange={(e) => setField("dom", e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Brand Name
                        </label>
                        <input
                          type="text"
                          value={formData.brand_name}
                          onChange={(e) => setField("brand_name", e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Any other information
                        </label>
                        <input
                          type="text"
                          value={formData.any_other_info}
                          onChange={(e) =>
                            setField("any_other_info", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Batch Size
                        </label>
                        <input
                          type="text"
                          value={formData.batch_size}
                          onChange={(e) => setField("batch_size", e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          DOE
                        </label>
                        <input
                          type="text"
                          value={formData.doe}
                          onChange={(e) => setField("doe", e.target.value)}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* ── SAMPLE INFORMATION ── */}
                <div
                  className="card"
                  style={{ padding: 0, overflow: "visible" }}
                >
                  <div
                    onClick={() => toggleSection("sample")}
                    style={{
                      padding: "1rem 1.5rem",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      cursor: "pointer",
                      backgroundColor: sections.sample
                        ? "var(--color-surface-hover)"
                        : "transparent",
                      borderTopLeftRadius: "inherit",
                      borderTopRightRadius: "inherit",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                      }}
                    >
                      {sections.sample ? (
                        <ChevronDown size={18} />
                      ) : (
                        <ChevronRight size={18} />
                      )}
                      <span style={{ fontWeight: 600 }}>
                        Sample Information
                      </span>
                    </div>
                  </div>
                  {sections.sample && (
                    <div
                      className="grid-2 mobile-form-grid"
                      style={{ borderTop: "1px solid var(--color-border)" }}
                    >
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Sample Name{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <input
                          value={formData.sample_name}
                          onChange={(e) =>
                            setField("sample_name", e.target.value)
                          }
                          required
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Sample ID{" "}
                          <span
                            style={{
                              color: "var(--color-text-muted)",
                              fontSize: "0.8rem",
                            }}
                          >
                            (auto-assigned)
                          </span>
                        </label>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "0.5rem",
                          }}
                        >
                          <input
                            value={
                              formData.sample_id ||
                              (nextSerial ? nextSerial.padded : "")
                            }
                            readOnly
                            style={{
                              flex: 1,
                              backgroundColor: "var(--color-surface-hover)",
                              cursor: "not-allowed",
                              fontFamily: "monospace",
                              fontWeight: 600,
                              letterSpacing: "0.1em",
                              color: "var(--color-primary)",
                            }}
                          />
                        </div>
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Sample Quantity{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <div style={{ display: "flex", gap: "0.5rem" }}>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={formData.sample_quantity}
                            onChange={(e) =>
                              setField("sample_quantity", e.target.value)
                            }
                            required
                            style={{ flex: 1 }}
                          />
                          <input
                            type="text"
                            placeholder="Unit"
                            value={formData.sample_quantity_unit}
                            onChange={(e) =>
                              setField("sample_quantity_unit", e.target.value)
                            }
                            required
                            style={{ width: "90px" }}
                          />
                        </div>
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Sample Count{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={formData.sample_count}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v === "" || parseInt(v) >= 1)
                              setField("sample_count", v);
                          }}
                          required
                          style={{ width: "100%" }}
                          placeholder="No. of samples received"
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Received Date{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <div
                          style={{
                            display: "flex",
                            gap: "0.5rem",
                            flexWrap: "wrap",
                            alignItems: "center",
                          }}
                        >
                          <input
                            type="text"
                            placeholder="DD"
                            maxLength="2"
                            pattern="(0?[1-9]|[12][0-9]|3[01])"
                            value={formData.received_date_dd}
                            onChange={(e) =>
                              setField(
                                "received_date_dd",
                                e.target.value.replace(/\D/g, ""),
                              )
                            }
                            required
                            style={{ width: "3.5rem", textAlign: "center" }}
                          />
                          <span
                            style={{
                              fontWeight: 500,
                              color: "var(--color-text-muted)",
                            }}
                          >
                            /
                          </span>
                          <input
                            type="text"
                            placeholder="MM"
                            maxLength="2"
                            pattern="(0?[1-9]|1[012])"
                            value={formData.received_date_mm}
                            onChange={(e) =>
                              setField(
                                "received_date_mm",
                                e.target.value.replace(/\D/g, ""),
                              )
                            }
                            required
                            style={{ width: "3.5rem", textAlign: "center" }}
                          />
                          <span
                            style={{
                              fontWeight: 500,
                              color: "var(--color-text-muted)",
                            }}
                          >
                            /
                          </span>
                          <input
                            type="text"
                            placeholder="YYYY"
                            maxLength="4"
                            pattern="\d{4}"
                            value={formData.received_date_yyyy}
                            onChange={(e) =>
                              setField(
                                "received_date_yyyy",
                                e.target.value.replace(/\D/g, ""),
                              )
                            }
                            required
                            style={{ width: "4.5rem", textAlign: "center" }}
                          />
                          <div
                            className="calendar-hint-pulse"
                            title="Pick from calendar"
                            style={{
                              position: "relative",
                              width: "2.8rem",
                              height: "2.4rem",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: "var(--color-surface-hover)",
                              border: "1px solid var(--color-border)",
                              borderRadius: "var(--radius-md)",
                              cursor: "pointer",
                              transition: "all 0.2s",
                            }}
                          >
                            <Calendar size={20} color="var(--color-primary)" />
                            <input
                              type="date"
                              onClick={(e) => {
                                if (e.target.showPicker) e.target.showPicker();
                              }}
                              onChange={(e) => {
                                if (!e.target.value) return;
                                const [y, m, d] = e.target.value.split("-");
                                setField("received_date_dd", d);
                                setField("received_date_mm", m);
                                setField("received_date_yyyy", y);
                              }}
                              style={{
                                position: "absolute",
                                top: 0,
                                left: 0,
                                width: "100%",
                                height: "100%",
                                opacity: 0,
                                cursor: "pointer",
                              }}
                            />
                          </div>
                        </div>
                      </div>

                      {/* ── Job Date ── */}
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Job Date
                          <span
                            style={{
                              marginLeft: "0.4rem",
                              fontSize: "0.75rem",
                              fontWeight: 400,
                              color: "var(--color-text-muted)",
                            }}
                          >
                            (sets the date in the job code)
                          </span>
                        </label>
                        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                          <input
                            type="date"
                            value={customCreationDate}
                            onChange={(e) => setCustomCreationDate(e.target.value)}
                            style={{
                              padding: "0.4rem 0.6rem",
                              border: "1px solid var(--color-border)",
                              borderRadius: "var(--radius-md)",
                              fontSize: "0.9rem",
                              cursor: "pointer",
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => setCustomCreationDate(getISTDateString())}
                            style={{
                              padding: "0.4rem 0.75rem",
                              fontSize: "0.8rem",
                              border: "1px solid var(--color-border)",
                              borderRadius: "var(--radius-md)",
                              backgroundColor: "var(--color-surface-hover)",
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            Reset to today
                          </button>
                        </div>
                        {customCreationDate !== getISTDateString() && (
                          <div
                            style={{
                              marginTop: "0.35rem",
                              fontSize: "0.78rem",
                              color: "#d97706",
                              display: "flex",
                              alignItems: "center",
                              gap: "0.3rem",
                            }}
                          >
                            Job code will use date{" "}
                            <strong>{customCreationDate}</strong> instead of today.
                          </div>
                        )}
                      </div>

                      <div style={{ gridColumn: "1 / -1" }}>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Condition on Receipt{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <select
                          value={formData.condition_on_receipt}
                          onChange={(e) =>
                            setField("condition_on_receipt", e.target.value)
                          }
                          required
                          style={{ width: "100%" }}
                        >
                          <option value="">Select...</option>
                          <option value="Satisfactory">Satisfactory</option>
                          <option value="Unsatisfactory">Unsatisfactory</option>
                        </select>
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Packing Details
                        </label>
                        <input
                          value={formData.packing_details}
                          onChange={(e) =>
                            setField("packing_details", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Marking / Seal
                        </label>
                        <input
                          value={formData.marking_seal}
                          onChange={(e) =>
                            setField("marking_seal", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Sample Source
                        </label>
                        <input
                          value={formData.sample_source}
                          onChange={(e) =>
                            setField("sample_source", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Received Mode
                        </label>
                        <select
                          value={formData.received_mode}
                          onChange={(e) =>
                            setField("received_mode", e.target.value)
                          }
                        >
                          <option value="Select">Select...</option>
                          <option>Courier</option>
                          <option>Hand Delivery</option>
                          <option>Post</option>
                          <option>Other</option>
                        </select>
                      </div>
                      <div
                        style={{
                          gridColumn: "1 / -1",
                          marginTop: "1rem",
                          paddingTop: "1rem",
                          borderTop: "1px solid var(--color-border)",
                        }}
                      >
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.8rem",
                            fontWeight: 600,
                            fontSize: "0.95rem",
                          }}
                        >
                          Job Type{" "}
                          <span style={{ color: "var(--color-danger)" }}>
                            *
                          </span>
                        </label>
                        <div
                          style={{
                            display: "flex",
                            gap: "0.75rem",
                            flexWrap: "wrap",
                            marginBottom: "1.5rem",
                          }}
                        >
                          {[
                            {
                              id: "non_nabl",
                              label: "Non-NABL",
                              desc: "Standard lab report",
                            },
                            {
                              id: "nabl",
                              label: "NABL",
                              desc: "Auto-generates ULR number",
                            },
                            {
                              id: "hybrid",
                              label: "Hybrid",
                              desc: (typeof specialProfiles?.waterIso10500 === 'object' ? specialProfiles?.waterIso10500?.enabled : specialProfiles?.waterIso10500)
                                ? "Disabled (Water ISO not supported in Hybrid)"
                                : "Creates both NABL & Non-NABL jobs",
                              disabled: Boolean(typeof specialProfiles?.waterIso10500 === 'object' ? specialProfiles?.waterIso10500?.enabled : specialProfiles?.waterIso10500),
                            },
                          ].map((mode) => {
                            const isModeDisabled = Boolean(editingJobId || mode.disabled);
                            return (
                              <button
                                key={mode.id}
                                type="button"
                                disabled={isModeDisabled}
                                onClick={() => {
                                  if (isModeDisabled) return;
                                  setField("nabl_mode", mode.id);
                                }}
                                style={{
                                  flex: "1 1 200px",
                                  padding: "0.75rem 1rem",
                                  borderRadius: "var(--radius-md)",
                                  textAlign: "left",
                                  cursor: isModeDisabled
                                    ? "not-allowed"
                                    : "pointer",
                                  opacity: isModeDisabled ? 0.5 : 1,
                                  border:
                                    formData.nabl_mode === mode.id
                                      ? "2px solid var(--color-primary)"
                                      : "1px solid var(--color-border)",
                                  backgroundColor:
                                    formData.nabl_mode === mode.id
                                      ? "var(--color-primary)10"
                                      : "var(--color-surface)",
                                  transition: "all 0.15s",
                                }}
                              >
                                <div
                                  style={{
                                    fontWeight:
                                      formData.nabl_mode === mode.id ? 700 : 500,
                                    color:
                                      formData.nabl_mode === mode.id
                                        ? "var(--color-primary)"
                                        : "var(--color-text)",
                                  }}
                                >
                                  {mode.label}
                                </div>
                                <div
                                  style={{
                                    fontSize: "0.75rem",
                                    color: "var(--color-text-muted)",
                                    marginTop: "0.2rem",
                                  }}
                                >
                                  {mode.desc}
                                </div>
                              </button>
                            );
                          })}
                        </div>

                        {(() => {
                          const ulrIsLocked = !!(editingJobId && formData.ulr_no && formData.ulr_no !== 'N/A');
                          const ulrIsReserved = !!(editingJobId && !ulrIsLocked && formData.reservedUlrSlot != null);
                          const isNonNablHybridSibling = !!(editingJobId && formData.jobCode?.includes('-N'));

                          if (ulrIsLocked) {
                            return (
                              <div style={{ marginBottom: '1.5rem', padding: '1rem', borderRadius: 'var(--radius-md)', backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
                                ULR Locked: <strong>{formData.ulr_no}</strong>
                              </div>
                            );
                          }

                          if (ulrIsReserved) {
                            const ulrPrefix = `TC-12434`;
                            const ulrYear = formData.reservedUlrYear || new Date().getFullYear().toString().slice(2);
                            const reservedPreview = `${ulrPrefix}${ulrYear}${String(formData.reservedUlrSlot).padStart(8, '0')}`;
                            return (
                              <div style={{ marginBottom: '1.5rem', padding: '1rem', borderRadius: 'var(--radius-md)', backgroundColor: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e3a8a' }}>
                                ULR Slot Reserved: <strong>{reservedPreview}</strong> (assigned on Head Approval)
                              </div>
                            );
                          }

                          if (formData.nabl_mode === "nabl" || formData.nabl_mode === "hybrid") {
                            return (
                              <div style={{ marginBottom: "1.5rem", backgroundColor: "#eff6ff", padding: "1rem", borderRadius: "var(--radius-md)", border: "1px solid #bfdbfe" }}>
                                <label style={{ display: "block", marginBottom: "0.4rem", fontWeight: 600, fontSize: "0.9rem", color: "#1e3a8a" }}>
                                  ULR Number <span style={{ color: "var(--color-danger)" }}>*</span>
                                </label>
                                <input value={editingJobId ? (formData.ulr_no || 'N/A') : (ulrPreview ? `~ ${ulrPreview}` : 'Loading…')} readOnly style={{ width: "100%", backgroundColor: "transparent", border: "1px solid #93c5fd", color: "#1e40af", fontWeight: 700, letterSpacing: "0.05em" }} />
                                {!editingJobId && (
                                  <div style={{ fontSize: "0.75rem", color: "#6b7280", marginTop: "0.4rem" }}>
                                    The number shown here is an estimate.
                                  </div>
                                )}
                              </div>
                            );
                          }

                          if (formData.nabl_mode === "non_nabl" && editingJobId) {
                            const ulrPrefix = `TC-12434`;
                            const ulrYear = new Date().getFullYear().toString().slice(2);
                            return (
                              <div
                                onClick={() => {
                                  if (isNonNablHybridSibling) return;
                                  const newVal = !assignUlrToNonNabl;
                                  setAssignUlrToNonNabl(newVal);
                                  if (!newVal) {
                                    setUlrEditMode(false);
                                    setCustomUlrNumber('');
                                    setUlrValidating(false);
                                    setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null });
                                  }
                                }}
                                style={{
                                  marginBottom: '1.5rem',
                                  padding: '1.25rem 1.5rem',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: assignUlrToNonNabl ? 'rgba(59, 130, 246, 0.04)' : 'var(--color-surface)',
                                  border: assignUlrToNonNabl ? '2px solid var(--color-primary)' : '2px solid var(--color-border)',
                                  cursor: isNonNablHybridSibling ? 'not-allowed' : 'pointer',
                                  opacity: isNonNablHybridSibling ? 0.5 : 1,
                                  boxShadow: assignUlrToNonNabl ? '0 0 0 4px rgba(59, 130, 246, 0.1)' : 'none',
                                  transition: 'all 0.2s ease-in-out',
                                }}
                              >
                                {/* Header Row */}
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: assignUlrToNonNabl ? '1rem' : '0' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                    <div style={{
                                      width: '8px', height: '8px', borderRadius: '50%',
                                      backgroundColor: assignUlrToNonNabl ? 'var(--color-primary)' : 'var(--color-border)',
                                      transition: 'background-color 0.2s',
                                      flexShrink: 0,
                                    }} />
                                    <span style={{ fontWeight: 600, color: assignUlrToNonNabl ? 'var(--color-primary)' : 'var(--color-text-main)', fontSize: '0.95rem' }}>
                                      Assign ULR to this job
                                    </span>
                                  </div>
                                  {assignUlrToNonNabl && (
                                    <span style={{
                                      fontSize: '0.75rem', fontWeight: 600,
                                      color: 'var(--color-primary)',
                                      backgroundColor: 'rgba(59,130,246,0.1)',
                                      padding: '0.2rem 0.6rem',
                                      borderRadius: '999px',
                                      letterSpacing: '0.04em',
                                    }}>
                                      ACTIVE
                                    </span>
                                  )}
                                </div>

                                {isNonNablHybridSibling && (
                                  <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginTop: '0.25rem' }}>
                                    ULR cannot be assigned to the Non-NABL half of a Hybrid job.
                                  </div>
                                )}

                                {assignUlrToNonNabl && (
                                  <div onClick={(e) => e.stopPropagation()}>

                                    {/* Mode Toggle Pills */}
                                    <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
                                      <button
                                        type="button"
                                        onClick={() => { setUlrEditMode(false); setCustomUlrNumber(''); setUlrValidating(false); setUlrValidation({ valid: null, error: null, fullUlr: null, checkedNum: null }); }}
                                        style={{
                                          padding: '0.3rem 0.9rem',
                                          borderRadius: '999px',
                                          fontSize: '0.8rem',
                                          fontWeight: 600,
                                          border: !ulrEditMode ? '1.5px solid var(--color-primary)' : '1.5px solid var(--color-border)',
                                          backgroundColor: !ulrEditMode ? 'var(--color-primary)' : 'transparent',
                                          color: !ulrEditMode ? '#fff' : 'var(--color-text-muted)',
                                          cursor: 'pointer',
                                          transition: 'all 0.15s',
                                        }}
                                      >
                                        Auto-assign
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setUlrEditMode(true);
                                          // Fetch recent ULRs for reference
                                          axios.get(`${API_URL}/api/jobs/recent-ulrs`)
                                            .then(r => setRecentUlrs(r.data))
                                            .catch(() => { });
                                        }}
                                        style={{
                                          padding: '0.3rem 0.9rem',
                                          borderRadius: '999px',
                                          fontSize: '0.8rem',
                                          fontWeight: 600,
                                          border: ulrEditMode ? '1.5px solid var(--color-primary)' : '1.5px solid var(--color-border)',
                                          backgroundColor: ulrEditMode ? 'var(--color-primary)' : 'transparent',
                                          color: ulrEditMode ? '#fff' : 'var(--color-text-muted)',
                                          cursor: 'pointer',
                                          transition: 'all 0.15s',
                                        }}
                                      >
                                        Custom number
                                      </button>
                                    </div>

                                    {/* Auto-assign mode */}
                                    {!ulrEditMode && (
                                      <div>
                                        <div style={{
                                          display: 'inline-flex', alignItems: 'center',
                                          backgroundColor: '#eff6ff',
                                          border: '1px solid #bfdbfe',
                                          borderRadius: 'var(--radius-sm)',
                                          padding: '0.5rem 0.9rem',
                                          fontFamily: 'monospace',
                                          fontSize: '1rem',
                                          fontWeight: 700,
                                          color: '#1e40af',
                                          letterSpacing: '0.04em',
                                        }}>
                                          {'—'}
                                        </div>
                                        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '0.5rem' }}>
                                          A slot is reserved on save. The final ULR is built on Head Approval.
                                        </div>
                                      </div>
                                    )}

                                    {/* Custom number mode */}
                                    {ulrEditMode && (
                                      <div>
                                        {/* Segmented ULR input */}
                                        <div style={{
                                          display: 'inline-flex', alignItems: 'center',
                                          border: ulrValidation.valid === false ? '1.5px solid var(--color-danger)' : ulrValidation.valid === true ? '1.5px solid var(--color-success)' : '1.5px solid var(--color-border)',
                                          borderRadius: 'var(--radius-sm)',
                                          overflow: 'hidden',
                                          fontFamily: 'monospace',
                                          fontSize: '0.95rem',
                                          transition: 'border-color 0.2s',
                                        }}>
                                          <span style={{
                                            padding: '0.5rem 0.75rem',
                                            backgroundColor: 'var(--color-surface-hover)',
                                            color: 'var(--color-text-muted)',
                                            fontWeight: 500,
                                            borderRight: '1px solid var(--color-border)',
                                            whiteSpace: 'nowrap',
                                            userSelect: 'none',
                                          }}>
                                            {ulrPrefix}{ulrYear}
                                          </span>
                                          <input
                                            type="number"
                                            min="1"
                                            value={customUlrNumber}
                                            onChange={e => { setCustomUlrNumber(e.target.value); triggerUlrValidation(e.target.value); }}
                                            placeholder="e.g. 25"
                                            style={{
                                              width: '100px',
                                              padding: '0.5rem 0.6rem',
                                              border: 'none',
                                              outline: 'none',
                                              fontSize: '0.95rem',
                                              fontFamily: 'monospace',
                                              fontWeight: 600,
                                              background: 'transparent',
                                              color: 'var(--color-text-main)',
                                            }}
                                          />
                                        </div>

                                        {/* Validation feedback */}
                                        {ulrValidating && (
                                          <div style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)', marginTop: '0.4rem', fontWeight: 500 }}>
                                            Checking ULR availability…
                                          </div>
                                        )}
                                        {!ulrValidating && ulrValidation.valid === true && (
                                          <div style={{ fontSize: '0.82rem', color: 'var(--color-success)', marginTop: '0.4rem', fontWeight: 500 }}>
                                            {ulrValidation.fullUlr} available
                                          </div>
                                        )}
                                        {!ulrValidating && ulrValidation.valid === false && (
                                          <div style={{ fontSize: '0.82rem', color: 'var(--color-danger)', marginTop: '0.4rem', fontWeight: 500 }}>
                                            {ulrValidation.error}{ulrValidation.existingJobCode ? ` (Job ${ulrValidation.existingJobCode})` : ''}
                                          </div>
                                        )}

                                        {/* Recent ULRs for reference */}
                                        {recentUlrs.length > 0 && (
                                          <div style={{ marginTop: '0.75rem' }}>
                                            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginBottom: '0.4rem', fontWeight: 500 }}>Recent ULRs:</div>
                                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                                              {recentUlrs.map((r) => {
                                                // Extract the 8-digit sequence number (everything after the 2-digit year)
                                                const seqNum = parseInt(r.ulr.slice(-8), 10);
                                                return (
                                                  <button
                                                    key={r.ulr}
                                                    type="button"
                                                    title={`Job ${r.jobCode}`}
                                                    onClick={() => { setCustomUlrNumber(String(seqNum)); triggerUlrValidation(String(seqNum)); }}
                                                    style={{
                                                      fontFamily: 'monospace',
                                                      fontSize: '0.78rem',
                                                      padding: '0.25rem 0.6rem',
                                                      borderRadius: '999px',
                                                      border: '1px solid var(--color-border)',
                                                      background: 'var(--color-surface-hover)',
                                                      color: 'var(--color-text-main)',
                                                      cursor: 'pointer',
                                                      transition: 'border-color 0.15s',
                                                    }}
                                                  >
                                                    {r.ulr}
                                                  </button>
                                                );
                                              })}
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    )}

                                  </div>
                                )}
                              </div>
                            );
                          }
                          return null;
                        })()}

                        <div
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: "1.5rem",
                            width: "100%",
                          }}
                        >
                          {formData.nabl_mode === "hybrid" ? (
                            <>
                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "0.75rem",
                                  padding: "1.25rem",
                                  backgroundColor: "var(--color-surface)",
                                  borderRadius: "var(--radius-md)",
                                  border: "1px solid var(--color-border)",
                                }}
                              >
                                <SpecialProfilesSection
                                  idPrefix="nabl"
                                  title="NABL Special Profiles & Panels"
                                  hideWaterIso={true}
                                  specialProfiles={nablSpecialProfiles}
                                  disabled={!!editingJobId && isJobFullyComplete}
                                  disabledProfiles={{
                                    pesticides: Boolean(nonNablSpecialProfiles?.pesticides),
                                    fattyAcids: Boolean(nonNablSpecialProfiles?.fattyAcids?.enabled),
                                  }}
                                  disabledReason="Selected in Non-NABL"
                                  onChange={(newProfiles) => setNablSpecialProfiles(newProfiles)}
                                />
                                <CascadingParameterSelector
                                  key={`nabl-${selectorResetKey}`}
                                  label="NABL Job Parameters"
                                  modeClass="nabl-card"
                                  allGroupData={allGroupData}
                                  initialSelectedParams={nablParams}
                                  initialGroupMetadata={nablGroupMetadata}
                                  initialPesticidePanel={nablPesticidePanel}
                                  initialShowSpecifications={
                                    nablShowSpecifications
                                  }
                                  externalSync={nonNablGroupMetadata}
                                  immutable={
                                    !!editingJobId && isJobFullyComplete
                                  }
                                  onDataChange={(data) => {
                                    setNablParams(data.parameters);
                                    setNablGroupMetadata(data.groupMetadata);
                                    setNablPesticidePanel(data.pesticidePanel);
                                    if (data.showSpecifications !== undefined)
                                      setNablShowSpecifications(
                                        data.showSpecifications,
                                      );
                                  }}
                                />
                              </div>

                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "0.75rem",
                                  padding: "1.25rem",
                                  backgroundColor: "var(--color-surface)",
                                  borderRadius: "var(--radius-md)",
                                  border: "1px solid var(--color-border)",
                                }}
                              >
                                <SpecialProfilesSection
                                  idPrefix="non-nabl"
                                  title="Non-NABL Special Profiles & Panels"
                                  hideWaterIso={true}
                                  specialProfiles={nonNablSpecialProfiles}
                                  disabled={!!editingJobId && isJobFullyComplete}
                                  disabledProfiles={{
                                    pesticides: Boolean(nablSpecialProfiles?.pesticides),
                                    fattyAcids: Boolean(nablSpecialProfiles?.fattyAcids?.enabled),
                                  }}
                                  disabledReason="Selected in NABL"
                                  onChange={(newProfiles) => setNonNablSpecialProfiles(newProfiles)}
                                />
                                <CascadingParameterSelector
                                  key={`nonnabl-${selectorResetKey}`}
                                  label="Non-NABL Job Parameters"
                                  modeClass="non-nabl-card"
                                  allGroupData={allGroupData}
                                  initialSelectedParams={nonNablParams}
                                  initialGroupMetadata={nonNablGroupMetadata}
                                  initialPesticidePanel={nonNablPesticidePanel}
                                  initialShowSpecifications={
                                    nonNablShowSpecifications
                                  }
                                  externalSync={nablGroupMetadata}
                                  immutable={
                                    !!editingJobId && isJobFullyComplete
                                  }
                                  onDataChange={(data) => {
                                    setNonNablParams(data.parameters);
                                    setNonNablGroupMetadata(data.groupMetadata);
                                    setNonNablPesticidePanel(data.pesticidePanel);
                                    if (data.showSpecifications !== undefined)
                                      setNonNablShowSpecifications(
                                        data.showSpecifications,
                                      );
                                  }}
                                />
                              </div>
                            </>
                          ) : (
                            <>
                              <SpecialProfilesSection
                                idPrefix="single"
                                specialProfiles={specialProfiles}
                                disabled={!!editingJobId && isJobFullyComplete}
                                onChange={(newProfiles) => {
                                  setSpecialProfiles(newProfiles);
                                  const isNewWater = typeof newProfiles?.waterIso10500 === 'object'
                                    ? Boolean(newProfiles?.waterIso10500?.enabled)
                                    : Boolean(newProfiles?.waterIso10500);
                                  if (isNewWater) {
                                    setSelectedParams([]);
                                    setGroupMetadata(null);
                                    setNablParams([]);
                                    setNablGroupMetadata(null);
                                    setNonNablParams([]);
                                    setNonNablGroupMetadata(null);
                                  }
                                }}
                              />

                              {(typeof specialProfiles?.waterIso10500 === 'object' ? specialProfiles?.waterIso10500?.enabled : specialProfiles?.waterIso10500) ? (
                                <div
                                  style={{
                                    padding: "1rem 1.25rem",
                                    borderRadius: "8px",
                                    backgroundColor: "rgba(52, 152, 219, 0.08)",
                                    border: "1px solid rgba(52, 152, 219, 0.2)",
                                    color: "var(--color-text-main)",
                                    fontSize: "0.9rem",
                                    display: "flex",
                                    alignItems: "center",
                                    gap: "0.75rem",
                                  }}
                                >
                                  <Shield size={20} style={{ color: "var(--color-primary)", flexShrink: 0 }} />
                                  <div>
                                    <strong>Water ISO 10500:2012 Standard Profile is active ({typeof specialProfiles?.waterIso10500 === 'object' && specialProfiles?.waterIso10500?.variant === 'short' ? 'Short / 3 Parameters' : 'Full 60+ Parameters'}).</strong>
                                    <p style={{ margin: "0.2rem 0 0", fontSize: "0.82rem", color: "var(--color-text-muted)" }}>
                                      {typeof specialProfiles?.waterIso10500 === 'object' && specialProfiles?.waterIso10500?.variant === 'short'
                                        ? "3 key parameters (Total Dissolved solid, Total Coliform, E. coli) will be automatically included."
                                        : "All 102 required parameters from IS 10500:2012 will be automatically included in this job."}
                                    </p>
                                  </div>
                                </div>
                              ) : (
                                <CascadingParameterSelector
                                  key={`standard-${selectorResetKey}`}
                                  label="Test Parameters"
                                  allGroupData={allGroupData}
                                  initialSelectedParams={selectedParams}
                                  initialGroupMetadata={groupMetadata}
                                  initialPesticidePanel={pesticidePanel}
                                  initialShowSpecifications={showSpecifications}
                                  immutable={
                                    !!editingJobId && isJobFullyComplete
                                  }
                                  onDataChange={(data) => {
                                    setSelectedParams(data.parameters);
                                    setGroupMetadata(data.groupMetadata);
                                    setPesticidePanel(data.pesticidePanel);
                                    if (data.showSpecifications !== undefined)
                                      setShowSpecifications(
                                        data.showSpecifications,
                                      );
                                  }}
                                />
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* ── COMPLIANCE & LEGAL ── */}
                <div
                  className="card"
                  style={{ padding: 0, overflow: "hidden" }}
                >
                  <div
                    onClick={() => toggleSection("compliance")}
                    style={{
                      padding: "1rem 1.5rem",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      cursor: "pointer",
                      backgroundColor: sections.compliance
                        ? "var(--color-surface-hover)"
                        : "transparent",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                      }}
                    >
                      {sections.compliance ? (
                        <ChevronDown size={18} />
                      ) : (
                        <ChevronRight size={18} />
                      )}
                      <span style={{ fontWeight: 600 }}>
                        Compliance & Legal Information
                      </span>
                    </div>
                  </div>
                  {sections.compliance && (
                    <div
                      className="mobile-form-grid"
                      style={{
                        borderTop: "1px solid var(--color-border)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "1rem",
                      }}
                    >
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Statement of Conformity
                        </label>
                        <textarea
                          rows={2}
                          value={formData.statement_of_conformity}
                          onChange={(e) =>
                            setField("statement_of_conformity", e.target.value)
                          }
                          style={{ width: "100%", resize: "vertical" }}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Accreditation Scope
                        </label>
                        <input
                          value={formData.accreditation_scope}
                          onChange={(e) =>
                            setField("accreditation_scope", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Disclaimer Notes
                        </label>
                        <textarea
                          rows={2}
                          value={formData.disclaimer_notes}
                          onChange={(e) =>
                            setField("disclaimer_notes", e.target.value)
                          }
                          style={{ width: "100%", resize: "vertical" }}
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Decision Rule
                        </label>
                        <input
                          value={formData.decision_rule}
                          onChange={(e) =>
                            setField("decision_rule", e.target.value)
                          }
                        />
                      </div>
                      <div>
                        <label
                          style={{
                            display: "block",
                            marginBottom: "0.4rem",
                            fontWeight: 500,
                            fontSize: "0.9rem",
                          }}
                        >
                          Special Handling Instructions
                        </label>
                        <textarea
                          rows={2}
                          value={formData.special_handling_instructions}
                          onChange={(e) =>
                            setField(
                              "special_handling_instructions",
                              e.target.value,
                            )
                          }
                          style={{ width: "100%", resize: "vertical" }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* ── Head Assignment ── */}
                {(needsMicro || needsChemical) && (
                  <div
                    className="card"
                    style={{
                      position: "relative",
                      padding: 0,
                      overflow: "hidden",
                      border: "1px solid var(--color-border)",
                      borderRadius: "var(--radius-lg)",
                    }}
                  >
                    <div
                      style={{
                        padding: "1rem 1.5rem",
                        backgroundColor: "var(--color-surface-hover)",
                        display: "flex",
                        alignItems: "center",
                        gap: "0.75rem",
                        borderBottom: "1px solid var(--color-border)",
                      }}
                    >
                      <div style={{ fontWeight: 700, fontSize: "1rem" }}>
                        Department Head Assignment
                      </div>
                    </div>
                    <div
                      className="mobile-form-grid"
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "1.25rem",
                      }}
                    >
                      <div className="grid-2">
                        {needsMicro && (
                          <div>
                            <label
                              style={{
                                display: "block",
                                marginBottom: "0.4rem",
                                fontWeight: 600,
                                fontSize: "0.9rem",
                              }}
                            >
                              Microbiology Head{" "}
                              <span style={{ color: "var(--color-danger)" }}>
                                *
                              </span>
                            </label>
                            <select
                              value={assignedMicroHead}
                              onChange={(e) =>
                                setAssignedMicroHead(e.target.value)
                              }
                              required
                              style={{ width: "100%" }}
                            >
                              {heads
                                .filter((h) => h.department === "Micro")
                                .map((h) => (
                                  <option key={h._id} value={h._id}>
                                    {h.name}
                                  </option>
                                ))}
                            </select>
                          </div>
                        )}
                        {needsChemical && (
                          <div>
                            <label
                              style={{
                                display: "block",
                                marginBottom: "0.4rem",
                                fontWeight: 600,
                                fontSize: "0.9rem",
                              }}
                            >
                              Chemical Analysis Head{" "}
                              <span style={{ color: "var(--color-danger)" }}>
                                *
                              </span>
                            </label>
                            <select
                              value={assignedChemicalHead}
                              onChange={(e) =>
                                setAssignedChemicalHead(e.target.value)
                              }
                              required
                              style={{ width: "100%" }}
                            >
                              {heads
                                .filter((h) => h.department === "Chemical")
                                .map((h) => (
                                  <option key={h._id} value={h._id}>
                                    {h.name}
                                  </option>
                                ))}
                            </select>
                          </div>
                        )}
                      </div>
                      {editingJobId && (
                        <div
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            height: "100%",
                            backgroundColor: "rgba(255,255,255,0.6)",
                            cursor: "not-allowed",
                            zIndex: 10,
                          }}
                        ></div>
                      )}
                    </div>
                  </div>
                )}

                <div
                  style={{ display: "flex", gap: "1rem", alignItems: "center" }}
                >
                  {(() => {
                    const hasUlrBlockingIssue = Boolean(
                      formData.nabl_mode === "non_nabl" &&
                      assignUlrToNonNabl &&
                      ulrEditMode &&
                      (ulrValidating || !String(customUlrNumber ?? '').trim() || ulrValidation.valid === false)
                    );
                    return (
                      <button
                        type="submit"
                        className="btn btn-primary"
                        title="Save/Dispatch Job (Ctrl + Enter)"
                        style={{ padding: "0.8rem 2rem", ...(isCancelled ? { backgroundColor: "var(--color-border)", borderColor: "var(--color-border)", color: "var(--color-text-muted)" } : {}) }}
                        disabled={isSubmitting || isCancelled || hasUlrBlockingIssue}
                      >
                        {isSubmitting
                          ? "Processing..."
                          : isCancelled
                            ? "Job Cancelled"
                            : editingJobId
                              ? "Save Changes"
                              : reopenParentId
                                ? "Save Retest Job"
                                : "Create Job & Dispatch"}
                      </button>
                    );
                  })()}
                  {!editingJobId && !reopenParentId && (
                    <button
                      type="button"
                      onClick={clearDraft}
                      className="btn"
                      style={{
                        padding: "0.8rem 2rem",
                        border: "1px solid var(--color-danger)",
                        color: "var(--color-danger)",
                        backgroundColor: "transparent",
                      }}
                    >
                      Clear Draft
                    </button>
                  )}
                  {!editingJobId && !reopenParentId && (
                    <button
                      type="button"
                      onClick={() => setRetainForm(!retainForm)}
                      className="btn"
                      style={{
                        padding: "0.6rem 1.4rem",
                        marginLeft: "auto",
                        display: "flex",
                        alignItems: "center",
                        gap: "0.5rem",
                        border: "none",
                        borderRadius: "999px",
                        fontSize: "0.82rem",
                        fontWeight: 600,
                        color: retainForm ? "#fff" : "var(--color-text-muted)",
                        background: retainForm
                          ? "linear-gradient(135deg, #6366f1, #8b5cf6)"
                          : "var(--color-surface-elevated, #f1f5f9)",
                        boxShadow: retainForm
                          ? "0 2px 12px rgba(99, 102, 241, 0.35)"
                          : "inset 0 1px 3px rgba(0,0,0,0.06)",
                        transition: "all 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
                        transform: retainForm ? "scale(1.02)" : "scale(1)",
                      }}
                    >
                      <Repeat2
                        size={15}
                        style={{
                          transition: "transform 0.4s ease",
                          transform: retainForm ? "rotate(180deg)" : "rotate(0deg)",
                        }}
                      />
                      {retainForm ? "Retaining" : "Retain Form"}
                    </button>
                  )}
                </div>
              </form>
            </div>
          );
        })()}

      <div style={{ marginTop: "2rem" }}>
        <PageHeader
          config={officerSortConfig}
          controls={officerControls}
          onSearchChange={officerControls.setSearchQuery}
          resultCount={officerControls.processedItems.length}
          totalCount={currentJobsList.length}
          placeholder="Search Client or Code..."
        />
        <JobLogTable
          jobs={officerControls.processedItems}
          searchTerm={officerControls.searchQuery}
          title="All Client Sample Jobs"
          enableGrouping={true}
          onMergeJobs={(newJobs) => {
            setJobs((prev) => {
              const existingIds = new Set(prev.map((j) => j._id));
              const toAdd = newJobs.filter((j) => !existingIds.has(j._id));
              if (toAdd.length === 0) return prev;
              return [...prev, ...toAdd].sort((a, b) => {
                const idA = a._id ? a._id.toString() : "";
                const idB = b._id ? b._id.toString() : "";
                return idB.localeCompare(idA);
              });
            });
            if (allJobsLoaded) {
              setAllJobs((prev) => {
                const existingIds = new Set(prev.map((j) => j._id));
                const toAdd = newJobs.filter((j) => !existingIds.has(j._id));
                if (toAdd.length === 0) return prev;
                return [...prev, ...toAdd].sort((a, b) => {
                  const idA = a._id ? a._id.toString() : "";
                  const idB = b._id ? b._id.toString() : "";
                  return idB.localeCompare(idA);
                });
              });
            }
          }}
          loadingJobId={loadingJobId}
          onDeleteJob={handleDeleteJob}
          onEditJob={handleEditJob}
          onHoldJob={handleHoldJob}
          editingJobId={editingJobId}
          onReopen={(job) =>
            navigate("/admin-officer/jobs", { state: { reopenJob: job } })
          }
          defaultExpandedId={location.state?.expandJobId}
          hasMoreData={!allJobsLoaded && hasMoreJobs}
          isLoadingMoreData={isLoadingMore || isLoadingAllJobs}
          onLoadMoreData={loadMoreJobs}
        />
      </div>
    </div>
  );
}
