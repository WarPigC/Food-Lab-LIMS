/**
 * Hybrid & Review Lifecycle Helpers (SP-3 P19)
 *
 * Centralizes transitions into the REVIEW state, synchronized Hybrid sibling
 * entry, parameter + TestInstance migration when swapping parameters between
 * Hybrid siblings, and 0-parameter Hybrid-to-NABL/Non-NABL conversion.
 *
 * FUTURE BIDIRECTIONAL FLOW NOTE:
 * Currently REVIEW -> COMPLETED is unidirectional. To support returning a job
 * (or one/both siblings of a Hybrid pair) from REVIEW back to Head Dispatcher:
 *   1. Set target job.status = 'ACTIVE' (do NOT wipe TestInstance.results).
 *   2. Set target job.distribution[dept].status = 'PENDING' (or 'ASSIGNED_TO_ASSISTANT')
 *      for the department(s) needing re-testing so it re-appears on Head Dispatcher.
 *   3. Because TestInstance migration here keeps each job's TestInstances and
 *      distribution flags accurate per-job, Heads can dispatch specific params
 *      with prior values pre-filled and approve them to re-enter REVIEW cleanly.
 */

const mongoose = require('mongoose');
const Job = require('../models/Job');
const TestInstance = require('../models/TestInstance');
const Parameter = require('../models/Parameter');
const UlrCounter = require('../models/UlrCounter');
const {
  isJobFullyTested,
  normalizeLegacySpecialProfiles,
  assignUlrAndSaveJob,
  rollbackUlrCounterSlot
} = require('./ulrService');
const { notifyAdminOfficers } = require('./notifier');
const { invalidateByPrefix } = require('./serverCache');
const { parseNablScope } = require('./parameterUtils');

const REVIEW_ENTRY_NOTE = 'Testing complete; Awaiting review';

function getParamKey(p) {
  const raw = p?.parameterId?._id || p?.parameterId || p?._id || p?.name;
  return raw ? String(raw) : '';
}

function getInstanceDept(inst) {
  if (inst?.department) return inst.department.toLowerCase();
  if (inst?.createdBy?.department) return inst.createdBy.department.toLowerCase();
  if (inst?.testCode?.includes('-1')) return 'micro';
  if (inst?.testCode?.includes('-2')) return 'chemical';
  return '';
}

/**
 * Transitions a single non-Hybrid job (or saves if waiting) into REVIEW.
 */
async function transitionJobIntoReview(job, reqUser, timestamp = new Date()) {
  if (!job) return { assigned: false };
  return await assignUlrAndSaveJob(job, reqUser, { validateBeforeSave: false }, (updatedJob) => {
    if (updatedJob.status === 'ACTIVE') {
      updatedJob.status = 'REVIEW';
    }
    if (!Array.isArray(updatedJob.history)) {
      updatedJob.history = [];
    }
    const lastEntry = updatedJob.history[updatedJob.history.length - 1];
    if (!lastEntry || lastEntry.action !== 'MOVED_TO_REVIEW') {
      updatedJob.history.push({
        action: 'MOVED_TO_REVIEW',
        ...(reqUser?._id ? { by: reqUser._id } : {}),
        note: REVIEW_ENTRY_NOTE,
        timestamp
      });
    }
  });
}

/**
 * Evaluates whether testing is concluded for `job` (and its Hybrid sibling, if any).
 * For Hybrid pairs, both siblings enter REVIEW together once BOTH have finished all
 * required departmental testing.
 *
 * FUTURE BIDIRECTIONAL FLOW NOTE:
 * If one Hybrid sibling is later sent back to testing while the other remains done,
 * re-approving the returned sibling will run this same function and wait until
 * both siblings satisfy `isJobFullyTested(...)` before re-entering REVIEW together.
 */
async function syncJobsToReviewOnTestingComplete(job, reqUser, { io = null, timestamp = new Date() } = {}) {
  if (!job) return { transitioned: false };

  const concluded = isJobFullyTested(job);
  if (!concluded) {
    normalizeLegacySpecialProfiles(job);
    await job.save({ validateBeforeSave: false });
    return { transitioned: false };
  }

  let sibling = null;
  if (job.siblingJobId) {
    sibling = await Job.findById(job.siblingJobId);
    if (sibling && sibling.status === 'CANCELLED') {
      sibling = null;
    }
  }

  // Hybrid job: wait until BOTH siblings have completed testing before entering REVIEW
  if (sibling) {
    const siblingConcluded = isJobFullyTested(sibling);
    if (!siblingConcluded) {
      normalizeLegacySpecialProfiles(job);
      await job.save({ validateBeforeSave: false });
      return { transitioned: false, waitingForSibling: true };
    }

    // Both siblings are fully tested: transition both to REVIEW together.
    // Transition the NABL (or ULR-reserved) sibling first so any ULR failure leaves the other untouched.
    const isJobUlrFirst = job.sample?.nabl_type === 'Nabl' || job.reservedUlrSlot != null;
    const firstJob = isJobUlrFirst ? job : sibling;
    const secondJob = isJobUlrFirst ? sibling : job;

    await transitionJobIntoReview(firstJob, reqUser, timestamp);
    await transitionJobIntoReview(secondJob, reqUser, timestamp);

    await notifyAdminOfficers({
      type: 'ACTION_REQUIRED',
      title: 'Hybrid Job Ready for Review',
      message: `Hybrid jobs ${job.jobCode} and ${sibling.jobCode} have completed testing and are awaiting final review.`,
      relatedJobId: job._id,
      link: '/admin-officer/review'
    });

    if (io) {
      io.emit('JOB_REVIEW', { jobId: job._id, siblingJobId: sibling._id });
      io.emit('JOB_UPDATED');
    }

    return { transitioned: true, jobs: [job, sibling] };
  }

  // Standard (non-Hybrid) job
  await transitionJobIntoReview(job, reqUser, timestamp);

  await notifyAdminOfficers({
    type: 'ACTION_REQUIRED',
    title: 'Job Ready for Review',
    message: `Job ${job.jobCode} has completed testing and is awaiting final review.`,
    relatedJobId: job._id,
    link: '/admin-officer/review'
  });

  if (io) {
    io.emit('JOB_REVIEW', { jobId: job._id });
    io.emit('JOB_UPDATED');
  }

  return { transitioned: true, jobs: [job] };
}

/**
 * Updates global Parameter.nablScope documents in MongoDB when explicitly toggled
 * inside the Review workspace, and invalidates the server `parameters` cache.
 * Special Profile parameters with generated IDs that do not exist in `Parameter`
 * are safely skipped (they remain updated on `Job.parameters` only).
 */
async function syncGlobalParameterScopes(scopeUpdates = []) {
  if (!Array.isArray(scopeUpdates) || scopeUpdates.length === 0) return 0;

  let modified = 0;
  for (const item of scopeUpdates) {
    const paramId = item?.parameterId;
    const scope = parseNablScope(item?.nablScope, null);
    if (!paramId || !scope || !mongoose.Types.ObjectId.isValid(String(paramId))) continue;

    const res = await Parameter.updateOne(
      { _id: paramId, nablScope: { $ne: scope } },
      { $set: { nablScope: scope } }
    );
    modified += res.modifiedCount ?? res.nModified ?? 0;
  }

  if (modified > 0) {
    invalidateByPrefix('parameters');
  }
  return modified;
}

/**
 * Generates the next available TestInstance code on `targetJob` for `deptName`.
 */
async function buildNextTestCodeForJob(targetJob, deptName) {
  const deptSuffix = deptName === 'micro' ? '1' : '2';
  const deptBase = `${targetJob.jobCode}-${deptSuffix}`;
  const existingCount = await TestInstance.countDocuments({
    jobId: targetJob._id,
    testCode: { $regex: `^${deptBase.replace(/-/g, '\\-')}[a-z]?$` }
  });
  const letter = String.fromCharCode(97 + existingCount);
  return `${deptBase}${letter}`;
}

/**
 * Recomputes `distribution.micro` and `distribution.chemical` required/status flags
 * on a job from its current `parameters` and active `TestInstance`s.
 */
async function recomputeDistributionFromParams(job) {
  const params = job.parameters || [];
  const hasMicro = params.some((p) => (p.type || '').toLowerCase() === 'micro');
  const isSpecialChem = Boolean(
    job.specialProfiles?.pesticides
    || job.specialProfiles?.waterIso10500?.enabled
    || job.specialProfiles?.fattyAcids?.enabled
  );
  const hasChem = params.some((p) => (p.type || '').toLowerCase() !== 'micro') || isSpecialChem;

  const activeInstances = await TestInstance.find({
    jobId: job._id,
    status: { $nin: ['CANCELLED', 'REOPENED'] }
  }).populate('createdBy', 'department');

  const resolveDeptStatus = (deptName, required) => {
    if (!required) return 'PENDING';
    const deptInsts = activeInstances.filter((i) => getInstanceDept(i) === deptName);
    if (deptInsts.length > 0 && deptInsts.every((i) => i.status === 'COMPLETED')) {
      return 'COMPLETED';
    }
    return job.distribution?.[deptName]?.status || 'COMPLETED';
  };

  if (!job.distribution) job.distribution = { micro: {}, chemical: {} };
  job.distribution.micro = {
    ...(job.distribution.micro?.toObject ? job.distribution.micro.toObject() : job.distribution.micro || {}),
    required: hasMicro,
    status: resolveDeptStatus('micro', hasMicro)
  };
  job.distribution.chemical = {
    ...(job.distribution.chemical?.toObject ? job.distribution.chemical.toObject() : job.distribution.chemical || {}),
    required: hasChem,
    status: resolveDeptStatus('chemical', hasChem)
  };
}

/**
 * Migrates swapped parameters AND their TestInstance results between two Hybrid sibling jobs.
 * Does NOT alter any parameter's `nablScope` (officer controls nablScope independently).
 */
async function migrateSwappedParametersAndResults({
  nablJob,
  nonNablJob,
  nablParamIds,
  nonNablParamIds,
  reqUser
}) {
  const nablParams = nablJob.parameters || [];
  const nonNablParams = nonNablJob.parameters || [];
  const combinedMap = new Map();

  for (const p of [...nablParams, ...nonNablParams]) {
    const key = getParamKey(p);
    if (key && !combinedMap.has(key)) {
      combinedMap.set(key, p.toObject ? p.toObject() : { ...p });
    }
  }

  const nextNablSet = new Set((nablParamIds || []).map(String));
  const nextNonNablSet = new Set((nonNablParamIds || []).map(String));

  // Verify clean partition with no overlap and no lost parameters
  for (const key of combinedMap.keys()) {
    const inNabl = nextNablSet.has(key);
    const inNonNabl = nextNonNablSet.has(key);
    if (inNabl === inNonNabl) {
      const err = new Error('Hybrid parameter swap must assign every parameter to exactly one sibling job.');
      err.statusCode = 400;
      throw err;
    }
  }
  for (const id of [...nextNablSet, ...nextNonNablSet]) {
    if (!combinedMap.has(id)) {
      const err = new Error(`Unknown parameter '${id}' in Hybrid swap payload.`);
      err.statusCode = 400;
      throw err;
    }
  }

  const oldNablKeys = new Set(nablParams.map(getParamKey));
  const oldNonNablKeys = new Set(nonNablParams.map(getParamKey));

  const movedToNonNabl = [...nextNonNablSet].filter((k) => oldNablKeys.has(k));
  const movedToNabl = [...nextNablSet].filter((k) => oldNonNablKeys.has(k));

  // Update Job.parameters on both siblings
  nablJob.parameters = [...nextNablSet].map((k) => combinedMap.get(k));
  nonNablJob.parameters = [...nextNonNablSet].map((k) => combinedMap.get(k));

  // Migrate matching TestInstance.results entries whenever parameters crossed sibling boundary
  const migrateDirection = async (sourceJob, targetJob, movedKeys) => {
    if (movedKeys.length === 0) return;

    const movedSet = new Set(movedKeys);
    const sourceInstances = await TestInstance.find({
      jobId: sourceJob._id,
      status: { $in: ['COMPLETED', 'PENDING_HEAD_REVIEW', 'PENDING'] }
    }).populate('createdBy', 'department');

    const targetInstances = await TestInstance.find({
      jobId: targetJob._id,
      status: { $in: ['COMPLETED', 'PENDING_HEAD_REVIEW', 'PENDING'] }
    }).populate('createdBy', 'department');

    // Extract moved result objects from source instances and track metadata
    const extractedByDept = { micro: [], chemical: [] };
    for (const sInst of sourceInstances) {
      const instDept = getInstanceDept(sInst);
      const remainingResults = [];
      for (const r of sInst.results || []) {
        const rKey = String(r.parameterId || r._id || r.name);
        if (movedSet.has(rKey)) {
          const plain = r.toObject ? r.toObject() : { ...r };
          const paramMeta = combinedMap.get(rKey);
          const dept = instDept || ((paramMeta?.type || '').toLowerCase() === 'micro' ? 'micro' : 'chemical');
          extractedByDept[dept].push({
            result: plain,
            sourceInstance: sInst
          });
        } else {
          remainingResults.push(r);
        }
      }

      if (remainingResults.length !== (sInst.results || []).length) {
        sInst.results = remainingResults;
        if (sInst.results.length === 0) {
          sInst.status = 'CANCELLED';
        }
        await sInst.save();
      }
    }

    // Ensure any moved parameter without a source TestInstance result still gets a placeholder if needed
    for (const k of movedKeys) {
      const foundInExtracted = [...extractedByDept.micro, ...extractedByDept.chemical].some(
        (e) => String(e.result.parameterId || e.result._id || e.result.name) === k
      );
      if (!foundInExtracted) {
        const p = combinedMap.get(k);
        const dept = (p?.type || '').toLowerCase() === 'micro' ? 'micro' : 'chemical';
        extractedByDept[dept].push({
          result: {
            parameterId: String(p.parameterId || p._id || p.name),
            name: p.name,
            value: '',
            unit: p.unit || '',
            specification: p.specification || '',
            testMethod: '',
            isSaved: true
          },
          sourceInstance: null
        });
      }
    }

    // Attach extracted results onto targetJob's TestInstance(s) per department
    for (const dept of ['micro', 'chemical']) {
      const items = extractedByDept[dept];
      if (items.length === 0) continue;

      let targetInst = targetInstances.find((ti) => getInstanceDept(ti) === dept && ti.status === 'COMPLETED')
        || targetInstances.find((ti) => getInstanceDept(ti) === dept);

      if (!targetInst) {
        const refInst = items.find((i) => i.sourceInstance)?.sourceInstance;
        const newTestCode = await buildNextTestCodeForJob(targetJob, dept);
        targetInst = new TestInstance({
          jobId: targetJob._id,
          testCode: newTestCode,
          clientName: targetJob.clientName || targetJob.customer?.customer_name || '',
          deadline: refInst?.deadline || new Date(),
          assignedTo: refInst?.assignedTo || null,
          department: dept,
          status: 'COMPLETED',
          results: [],
          createdBy: refInst?.createdBy?._id || refInst?.createdBy || reqUser._id,
          completedAt: refInst?.completedAt || new Date(),
          submittedAt: refInst?.submittedAt || new Date(),
          testingPeriod: refInst?.testingPeriod || undefined
        });
        targetInstances.push(targetInst);
      }

      const existingIds = new Set((targetInst.results || []).map((r) => String(r.parameterId || r._id || r.name)));
      for (const { result } of items) {
        const rKey = String(result.parameterId || result._id || result.name);
        if (!existingIds.has(rKey)) {
          targetInst.results.push(result);
          existingIds.add(rKey);
        }
      }
      await targetInst.save();
    }
  };

  await migrateDirection(nablJob, nonNablJob, movedToNonNabl);
  await migrateDirection(nonNablJob, nablJob, movedToNabl);

  await recomputeDistributionFromParams(nablJob);
  await recomputeDistributionFromParams(nonNablJob);

  return { movedToNonNabl, movedToNabl };
}

/**
 * Converts a Hybrid pair into a single NABL or Non-NABL job when one sibling
 * has 0 parameters left after parameter swapping.
 */
async function convertEmptyHybridSibling({ emptyJob, remainingJob, reqUser }) {
  const remainingTypeLabel = remainingJob.sample?.nabl_type === 'Nabl' ? 'NABL' : 'Non-NABL';

  remainingJob.siblingJobId = null;
  if (!Array.isArray(remainingJob.history)) remainingJob.history = [];
  remainingJob.history.push({
    action: 'UPDATED',
    ...(reqUser?._id ? { by: reqUser._id } : {}),
    note: `Converted from Hybrid to ${remainingTypeLabel} during Review (sibling ${emptyJob.jobCode} had 0 parameters)`
  });

  // Cancel empty sibling and its instances; roll back ULR if it held an unused freshly incremented slot
  if (emptyJob.sample?.nabl_type === 'Nabl' && emptyJob.sample?.ulr_no) {
    try {
      const counter = await UlrCounter.findOne({}, 'prefix').lean();
      await rollbackUlrCounterSlot(emptyJob.sample.ulr_no, counter?.prefix || 'TC-12434');
    } catch (rbErr) {
      console.warn('Could not rollback ULR counter on empty hybrid sibling conversion:', rbErr.message);
    }
    emptyJob.sample.ulr_no = null;
  }

  emptyJob.status = 'CANCELLED';
  emptyJob.cancelledAt = new Date();
  emptyJob.cancelledBy = reqUser?._id || null;
  emptyJob.siblingJobId = null;
  if (!Array.isArray(emptyJob.history)) emptyJob.history = [];
  emptyJob.history.push({
    action: 'UPDATED',
    ...(reqUser?._id ? { by: reqUser._id } : {}),
    note: `Cancelled during Review: all parameters moved to ${remainingJob.jobCode}`
  });

  await TestInstance.updateMany({ jobId: emptyJob._id }, { $set: { status: 'CANCELLED' } });

  normalizeLegacySpecialProfiles(emptyJob);
  normalizeLegacySpecialProfiles(remainingJob);
  await emptyJob.save({ validateBeforeSave: false });
  await remainingJob.save({ validateBeforeSave: false });

  return { emptyJob, remainingJob, remainingTypeLabel };
}

module.exports = {
  REVIEW_ENTRY_NOTE,
  syncJobsToReviewOnTestingComplete,
  syncGlobalParameterScopes,
  migrateSwappedParametersAndResults,
  convertEmptyHybridSibling
};
