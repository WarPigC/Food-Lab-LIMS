const UlrCounter = require('../models/UlrCounter');
const Job = require('../models/Job');
const { getNextUlr } = require('./serialUtils');

/**
 * Normalizes legacy boolean `specialProfiles` fields on a Mongoose Job document
 * in-place via `.set()` so Mongoose replaces the scalar instead of emitting a
 * failing nested dot-path `$set` during `job.save()`.
 *
 * @param {Object} job - Mongoose Job document
 * @returns {boolean} true if any field was normalized
 */
function normalizeLegacySpecialProfiles(job) {
  if (!job || !job.specialProfiles) return false;

  let changed = false;
  const rawWater = typeof job.get === 'function'
    ? job.get('specialProfiles.waterIso10500', null, { getters: false })
    : job.specialProfiles.waterIso10500;

  if (typeof rawWater === 'boolean') {
    const normalized = { enabled: rawWater, variant: rawWater ? 'full' : null };
    if (typeof job.set === 'function') {
      job.set('specialProfiles.waterIso10500', normalized);
    } else {
      job.specialProfiles.waterIso10500 = normalized;
    }
    changed = true;
  }

  const rawFatty = typeof job.get === 'function'
    ? job.get('specialProfiles.fattyAcids', null, { getters: false })
    : job.specialProfiles.fattyAcids;

  if (typeof rawFatty === 'boolean') {
    const normalized = { enabled: rawFatty, variant: rawFatty ? 'compiled' : null };
    if (typeof job.set === 'function') {
      job.set('specialProfiles.fattyAcids', normalized);
    } else {
      job.specialProfiles.fattyAcids = normalized;
    }
    changed = true;
  }

  return changed;
}

/**
 * Evaluates if a job has completed all its required testing phases.
 * Reads from job.distribution (authoritative status) rather than counting
 * individual TestInstance documents, so it is immune to the createdBy.department
 * population bug on older instances.
 *
 * @param {Object} job - Mongoose Job document
 * @returns {boolean}
 */
function isJobFullyTested(job) {
  if (!job) return false;
  if (job.pendingParamAmendments?.status && job.pendingParamAmendments.status !== 'NONE') {
    return false;
  }
  const microOk = !job.distribution?.micro?.required
    || job.distribution.micro.status === 'COMPLETED';
  const chemOk = !job.distribution?.chemical?.required
    || job.distribution.chemical.status === 'COMPLETED';
  return microOk && chemOk;
}

/**
 * Validates a custom ULR numeric slot against strict sequencing and uniqueness rules:
 *   - Must be a positive integer
 *   - Must be <= currentMax + 1 (gap fill or next in sequence, never ahead)
 *   - Must not already be assigned (`sample.ulr_no`) or reserved (`reservedUlrSlot`)
 */
async function validateCustomUlrSlot(rawNumber, { excludeJobId } = {}) {
  const requestedNum = parseInt(rawNumber, 10);
  if (!Number.isInteger(requestedNum) || requestedNum < 1 || String(rawNumber).trim() !== String(requestedNum)) {
    return { valid: false, error: 'Must be a positive integer', existingJobCode: null, fullUlr: null };
  }

  const counter = await UlrCounter.findOne({});
  const currentMax = counter?.currentValue || 0;
  const prefix = counter?.prefix || 'TC-12434';

  if (requestedNum > currentMax + 1) {
    return { valid: false, error: 'ULR not in sequence', existingJobCode: null, fullUlr: null };
  }

  const yy = String(new Date().getFullYear()).slice(2);
  const numStr = String(requestedNum).padStart(8, '0');
  const fullUlr = `${prefix}${yy}${numStr}`;

  const conflictQuery = {
    $or: [
      { 'sample.ulr_no': fullUlr },
      { reservedUlrSlot: requestedNum, reservedUlrYear: yy }
    ]
  };
  if (excludeJobId) {
    conflictQuery._id = { $ne: excludeJobId };
  }

  const existing = await Job.findOne(conflictQuery, { jobCode: 1 }).lean();
  if (existing) {
    return {
      valid: false,
      error: 'Already assigned to another job',
      existingJobCode: existing.jobCode,
      fullUlr: null
    };
  }

  return {
    valid: true,
    error: null,
    existingJobCode: null,
    fullUlr,
    slot: requestedNum,
    yy,
    prefix,
    currentMax
  };
}

/**
 * Reserves a ULR slot for a Non-NABL opt-in job (either validating `customUlrNumber`
 * or allocating the next gap-free slot via `getNextUlr`). Returns rollback metadata
 * in case the caller's subsequent `Job.create()` / `job.save()` fails.
 */
async function reserveUlrSlot(customUlrNumber, { excludeJobId } = {}) {
  if (customUlrNumber !== undefined && customUlrNumber !== null && String(customUlrNumber).trim() !== '') {
    const check = await validateCustomUlrSlot(customUlrNumber, { excludeJobId });
    if (!check.valid) {
      const err = new Error(check.error);
      err.statusCode = 400;
      throw err;
    }

    let incrementedCounter = false;
    if (check.slot === check.currentMax + 1) {
      await UlrCounter.findOneAndUpdate(
        {},
        { $inc: { currentValue: 1 }, $set: { lastYear: check.yy } },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );
      incrementedCounter = true;
    }

    return {
      slot: check.slot,
      yy: check.yy,
      prefix: check.prefix,
      fullUlr: check.fullUlr,
      incrementedCounter
    };
  }

  const counter = await UlrCounter.findOne({}, 'prefix').lean();
  const prefix = counter?.prefix || 'TC-12434';
  const fullUlr = await getNextUlr();
  const suffix = fullUlr.slice(prefix.length);
  const yy = suffix.slice(0, 2);
  const slot = parseInt(suffix.slice(2), 10);

  return { slot, yy, prefix, fullUlr, incrementedCounter: true };
}

/**
 * Rolls back a freshly incremented UlrCounter slot only if no concurrent request
 * has incremented past it, preventing ULR sequence gaps when `job.save()` fails.
 */
async function rollbackUlrCounterSlot(assignedUlr, prefix = 'TC-12434') {
  if (!assignedUlr || !assignedUlr.startsWith(prefix)) return false;
  const suffix = assignedUlr.slice(prefix.length);
  if (suffix.length < 10) return false;

  const yy = suffix.slice(0, 2);
  const slot = parseInt(suffix.slice(2), 10);
  if (!Number.isInteger(slot) || slot < 1) return false;

  const reverted = await UlrCounter.findOneAndUpdate(
    { currentValue: slot, lastYear: yy },
    { $inc: { currentValue: -1 } },
    { new: true }
  );
  return Boolean(reverted);
}

/**
 * Isolated ULR assignment logic. Call this (or `assignUlrAndSaveJob`) inside
 * the HEAD APPROVE block in testResultRoutes.js.
 *
 * Eligibility rules:
 *   - Job must not already have a ulr_no set (idempotent guard)
 *   - Job must be fully tested (all required depts COMPLETED)
 *   - Job must be NABL (auto-assign) OR have a reservedUlrSlot (Non-NABL opt-in)
 *
 * Mutates job in-place. Returns true if a ULR was assigned (caller must save).
 *
 * @param {Object} job - Mongoose Job document (already mutated with dept statuses)
 * @param {Object} reqUser - req.user from the express request
 * @returns {Promise<boolean>}
 */
async function attemptUlrAssignment(job, reqUser) {
  if (!job || !job.sample) return false;

  // Guard: already assigned
  if (job.sample.ulr_no) return false;

  // Guard: testing not done yet
  if (!isJobFullyTested(job)) return false;

  const isNabl = job.sample.nabl_type === 'Nabl';
  const hasReservation = job.reservedUlrSlot != null;

  // Guard: not eligible for a ULR
  if (!isNabl && !hasReservation) return false;

  let assignedUlr;

  if (hasReservation) {
    const slotNum = Number(job.reservedUlrSlot);
    if (!Number.isInteger(slotNum) || slotNum < 1) {
      throw new Error(`Invalid reservedUlrSlot on job ${job.jobCode || job._id}: ${job.reservedUlrSlot}`);
    }
    // Non-NABL opt-in path: consume the reserved slot.
    // Use the year that was stored at reservation time to prevent year-rollover
    // collisions (a job reserved in Dec 2026 must use year '26', not '27').
    const counter = await UlrCounter.findOne({});
    const yy = job.reservedUlrYear || String(new Date().getFullYear()).slice(2);
    const numStr = String(slotNum).padStart(8, '0');
    assignedUlr = `${counter?.prefix || 'TC-12434'}${yy}${numStr}`;

    const duplicate = await Job.exists({ 'sample.ulr_no': assignedUlr, _id: { $ne: job._id } });
    if (duplicate) {
      throw new Error(`Reserved ULR ${assignedUlr} is already assigned to another job`);
    }

    // Clear reservation fields now that the ULR is official
    job.reservedUlrSlot = null;
    job.reservedUlrYear = null;
  } else {
    // Standard NABL auto-assignment: increment counter and build string
    assignedUlr = await getNextUlr();
  }

  job.sample.ulr_no = assignedUlr;
  // Once a job receives a ULR, it is officially a NABL job.
  job.sample.nabl_type = 'Nabl';
  if (!Array.isArray(job.history)) {
    job.history = [];
  }
  job.history.push({
    action: 'ULR_ASSIGNED',
    ...(reqUser?._id ? { by: reqUser._id } : {}),
    note: `ULR ${assignedUlr} officially assigned upon test completion`
  });

  return true;
}

/**
 * Normalizes legacy specialProfiles fields, assigns a ULR if eligible, runs an
 * optional `beforeSaveHook`, and saves the Job document. If `job.save()` throws
 * after incrementing `UlrCounter`, rolls back the in-memory mutations and
 * conditionally reverts the counter slot.
 *
 * @param {Object} job - Mongoose Job document
 * @param {Object} reqUser - req.user from the express request
 * @param {Object} [saveOptions] - Options forwarded to `job.save()`
 * @param {Function} [beforeSaveHook] - Optional callback run after ULR assignment, before `job.save()`
 * @returns {Promise<{ assigned: boolean }>}
 */
async function assignUlrAndSaveJob(job, reqUser, saveOptions = {}, beforeSaveHook = null) {
  if (!job) return { assigned: false };

  normalizeLegacySpecialProfiles(job);

  const prevUlr = job.sample?.ulr_no ?? null;
  const prevNablType = job.sample?.nabl_type ?? null;
  const prevReservedSlot = job.reservedUlrSlot ?? null;
  const prevReservedYear = job.reservedUlrYear ?? null;
  const prevHistoryLen = Array.isArray(job.history) ? job.history.length : 0;

  const assigned = await attemptUlrAssignment(job, reqUser);
  const assignedUlr = assigned ? job.sample?.ulr_no : null;

  try {
    if (typeof beforeSaveHook === 'function') {
      await beforeSaveHook(job, { assigned });
    }
    await job.save(saveOptions);
    return { assigned };
  } catch (err) {
    if (job.sample) {
      job.sample.ulr_no = prevUlr;
      job.sample.nabl_type = prevNablType;
    }
    job.reservedUlrSlot = prevReservedSlot;
    job.reservedUlrYear = prevReservedYear;
    if (Array.isArray(job.history)) {
      job.history.splice(prevHistoryLen);
    }

    if (assigned && prevReservedSlot == null && assignedUlr) {
      try {
        const counter = await UlrCounter.findOne({}, 'prefix').lean();
        await rollbackUlrCounterSlot(assignedUlr, counter?.prefix || 'TC-12434');
      } catch (rollbackErr) {
        console.error('Failed to rollback UlrCounter after job.save() error:', rollbackErr);
      }
    }

    throw err;
  }
}

module.exports = {
  attemptUlrAssignment,
  assignUlrAndSaveJob,
  isJobFullyTested,
  normalizeLegacySpecialProfiles,
  reserveUlrSlot,
  rollbackUlrCounterSlot,
  validateCustomUlrSlot
};
