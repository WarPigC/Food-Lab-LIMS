/**
 * Shared job status, NABL mode, legacy eligibility, and review defaults helpers.
 */

export const DEFAULT_ABBREVIATIONS_TEXT = [
  "UOM: Unit of Measurement; BLQ-Below limit of Quantification, LOQ:-Limit of Quantification",
  "DOE: Date of Expiry; DOM: Date of Manufacturing; NA: Not Applicable.NMT: Not More Than , NLT: Not Less Than",
].join("\n");

export const DEFAULT_NOTES_TEXT = [
  "1) Report shall not be reproduced except in full without approval of the laboratory.",
  "2) The results relate only to the items as received.",
  "3) Duplicate report will be issued on chargeable basis.",
].join("\n");

export function getJobStatus(job) {
  if (!job) return "PENDING";
  if (job.status === "ON_HOLD") return "ON_HOLD";
  if (job.status === "CANCELLED") return "CANCELLED";
  if (job.status === "REVIEW") return "REVIEW";

  const statuses = [];
  if (job.distribution?.micro?.required) {
    statuses.push(job.distribution.micro.status);
  }
  if (job.distribution?.chemical?.required) {
    statuses.push(job.distribution.chemical.status);
  }

  if (statuses.length === 0) {
    return job.status === "COMPLETED" ? "COMPLETED" : "PENDING";
  }
  if (statuses.some((s) => s === "RETURNED")) return "RETURNED";
  if (statuses.every((s) => s === "COMPLETED")) return "COMPLETED";
  if (statuses.every((s) => s === "PENDING")) return "PENDING";
  return "IN_PROGRESS";
}

export function getJobNablMode(job) {
  if (
    job?.siblingJobId ||
    (job?.sample?.nabl_type || "").toLowerCase() === "hybrid"
  ) {
    return "hybrid";
  }
  if ((job?.sample?.nabl_type || "").toLowerCase() === "nabl") {
    return "nabl";
  }
  return "non nabl";
}

export function isLegacyReviewEligible(job, legacyCutoffDate) {
  if (!job || !legacyCutoffDate) return false;
  if (getJobStatus(job) !== "COMPLETED") return false;
  const cutoff = new Date(legacyCutoffDate);
  const created = new Date(job.createdAt);
  if (Number.isNaN(cutoff.getTime()) || Number.isNaN(created.getTime())) {
    return false;
  }
  return created < cutoff;
}
