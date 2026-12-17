/**
 * Review Lifecycle Configuration
 *
 * LEGACY_REVIEW_CUTOFF_DATE controls which completed jobs can be switched back
 * from COMPLETED to REVIEW (and finalized back to COMPLETED repeatedly) by an
 * Admin Officer. Only jobs created strictly before this timestamp are eligible.
 */

const DEFAULT_LEGACY_CUTOFF_ISO = '2026-12-20T00:00:00.000Z';

function getLegacyReviewCutoffDate() {
  const raw = process.env.LEGACY_REVIEW_CUTOFF_DATE;
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date(DEFAULT_LEGACY_CUTOFF_ISO);
}

/**
 * Checks whether a job is in a completed state (either explicit status === 'COMPLETED'
 * or legacy status === 'ACTIVE' where all required departments are COMPLETED).
 *
 * @param {Object} job
 * @returns {boolean}
 */
function isJobCompletedState(job) {
  if (!job) return false;
  if (job.status === 'COMPLETED') return true;
  if (job.status !== 'ACTIVE') return false;

  const hasMicro = Boolean(job.distribution?.micro?.required);
  const hasChem = Boolean(job.distribution?.chemical?.required);
  if (!hasMicro && !hasChem) return false;

  const microDone = !hasMicro || job.distribution?.micro?.status === 'COMPLETED';
  const chemDone = !hasChem || job.distribution?.chemical?.status === 'COMPLETED';
  const noPendingAmendments = !job.pendingParamAmendments?.status || job.pendingParamAmendments.status === 'NONE';
  return microDone && chemDone && noPendingAmendments;
}

/**
 * Returns true if the job is completed and was created strictly before the legacy cutoff date.
 *
 * @param {Object} job
 * @returns {boolean}
 */
function isLegacyReviewEligible(job) {
  if (!job || !isJobCompletedState(job)) return false;
  if (!job.createdAt) return false;
  const created = new Date(job.createdAt);
  if (Number.isNaN(created.getTime())) return false;
  return created < getLegacyReviewCutoffDate();
}

module.exports = {
  DEFAULT_LEGACY_CUTOFF_ISO,
  getLegacyReviewCutoffDate,
  isJobCompletedState,
  isLegacyReviewEligible
};
