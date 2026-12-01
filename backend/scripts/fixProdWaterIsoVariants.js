/**
 * Migrates legacy boolean `specialProfiles.waterIso10500` fields to the
 * `{ enabled, variant }` object shape and repairs jobs left stuck when
 * `PUT /api/tests/instances/:id/review` saved `TestInstance` as COMPLETED
 * before `job.save()` failed on the unmigrated boolean field.
 *
 * Defaults to DRY RUN (read-only). Pass `--apply` to persist changes.
 * Pass `--prod` to replace `local` with `prod` in `MONGODB_URI`.
 * Pass `--skip-stuck` to only convert `specialProfiles.waterIso10500`.
 *
 * Examples:
 *   node scripts/fixProdWaterIsoVariants.js --prod
 *   node scripts/fixProdWaterIsoVariants.js --prod --apply
 */
const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const Job = require('../models/Job');
const TestInstance = require('../models/TestInstance');
const UlrCounter = require('../models/UlrCounter');
// Required so populate('createdBy', 'department') resolves the User model.
require('../models/User');
const { attemptUlrAssignment } = require('../utils/ulrService');

const ORPHANED_1907_ULR = 'TC-124342600000322';
const ORPHANED_1907_SLOT = 322;

/**
 * Resolves CLI flags and target MongoDB URI.
 */
function parseOptions(argv = process.argv.slice(2)) {
  const flags = new Set(argv);
  const rawUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/local_db';
  const useProd = flags.has('--prod');
  const apply = flags.has('--apply');
  const skipStuck = flags.has('--skip-stuck');

  const mongoUri = useProd ? rawUri.replace('local', 'prod') : rawUri;
  return { mongoUri, useProd, apply, skipStuck };
}

/**
 * Determines whether every non-cancelled TestInstance in `deptName` is COMPLETED.
 */
function isDeptCompleted(allInstances, deptName) {
  const deptInstances = allInstances
    .filter((inst) => {
      const instDept =
        inst.department?.toLowerCase() ||
        inst.createdBy?.department?.toLowerCase() ||
        (inst.testCode?.includes('-1') ? 'micro' : inst.testCode?.includes('-2') ? 'chemical' : '');
      return instDept === deptName.toLowerCase();
    })
    .filter((inst) => inst.status !== 'CANCELLED');

  if (deptInstances.length === 0) return false;
  return deptInstances.every((inst) => inst.status === 'COMPLETED');
}

/**
 * Converts legacy boolean `specialProfiles.waterIso10500` values to objects.
 */
async function migrateBooleanWaterIso(apply) {
  const [trueJobs, falseJobs] = await Promise.all([
    Job.find({ 'specialProfiles.waterIso10500': true }, 'jobCode').lean(),
    Job.find({ 'specialProfiles.waterIso10500': false }, 'jobCode').lean()
  ]);

  console.log(
    `[Step 1] Found ${trueJobs.length} job(s) with waterIso10500: true and ${falseJobs.length} job(s) with waterIso10500: false.`
  );

  if (!apply) {
    if (trueJobs.length > 0) console.log('  true jobCodes:', trueJobs.map((j) => j.jobCode).join(', '));
    if (falseJobs.length > 0) console.log('  false jobCodes:', falseJobs.map((j) => j.jobCode).join(', '));
    return { modifiedTrue: 0, modifiedFalse: 0 };
  }

  const resTrue = await Job.updateMany(
    { 'specialProfiles.waterIso10500': true },
    { $set: { 'specialProfiles.waterIso10500': { enabled: true, variant: 'full' } } }
  );
  const resFalse = await Job.updateMany(
    { 'specialProfiles.waterIso10500': false },
    { $set: { 'specialProfiles.waterIso10500': { enabled: false, variant: null } } }
  );

  console.log(
    `[Step 1] Converted ${resTrue.modifiedCount} (true) and ${resFalse.modifiedCount} (false) job(s).`
  );
  return { modifiedTrue: resTrue.modifiedCount, modifiedFalse: resFalse.modifiedCount };
}

/**
 * Assigns a ULR to a newly repaired NABL job, reclaiming the orphaned slot 322
 * specifically for job 2611021907 when available so no sequence gap remains.
 */
async function assignMissingUlr(job, approverId) {
  if (job.sample?.ulr_no) return null;

  if (job.jobCode === '2611021907' && job.sample?.nabl_type === 'Nabl') {
    const counter = await UlrCounter.findOne({}).lean();
    const existing = await Job.findOne({
      $or: [
        { 'sample.ulr_no': ORPHANED_1907_ULR },
        { reservedUlrSlot: ORPHANED_1907_SLOT, reservedUlrYear: '26' }
      ]
    }).lean();

    if (!existing && counter && counter.currentValue >= ORPHANED_1907_SLOT) {
      job.sample.ulr_no = ORPHANED_1907_ULR;
      job.history.push({
        action: 'ULR_ASSIGNED',
        by: approverId,
        note: `ULR ${ORPHANED_1907_ULR} restored (reclaimed slot ${ORPHANED_1907_SLOT} consumed during 2026-11-16 approval failure)`
      });
      return ORPHANED_1907_ULR;
    }
  }

  const assigned = await attemptUlrAssignment(job, { _id: approverId });
  return assigned ? job.sample.ulr_no : null;
}

/**
 * Finds and repairs active jobs where all required departments' non-cancelled
 * TestInstances are already COMPLETED, but the Job distribution status is not.
 */
async function repairStuckJobs(apply) {
  const candidateJobs = await Job.find({
    status: { $ne: 'CANCELLED' },
    $or: [
      { 'distribution.micro.required': true, 'distribution.micro.status': { $ne: 'COMPLETED' } },
      { 'distribution.chemical.required': true, 'distribution.chemical.status': { $ne: 'COMPLETED' } }
    ]
  });

  const planned = [];

  for (const job of candidateJobs) {
    const hasPendingAmendments =
      job.pendingParamAmendments?.status && job.pendingParamAmendments.status !== 'NONE';
    if (hasPendingAmendments) continue;

    const allInstances = await TestInstance.find({ jobId: job._id }).populate('createdBy', 'department');
    const updates = [];

    for (const dept of ['micro', 'chemical']) {
      if (job.distribution?.[dept]?.required && job.distribution[dept].status !== 'COMPLETED') {
        if (isDeptCompleted(allInstances, dept)) {
          updates.push(dept);
          job.distribution[dept].status = 'COMPLETED';
        }
      }
    }

    if (updates.length === 0) continue;

    const latestCompleted = allInstances
      .filter((i) => i.status === 'COMPLETED' && i.completedAt)
      .sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt))[0];
    const lastApproval = (latestCompleted?.reviewHistory || [])
      .filter((r) => r.action === 'APPROVE')
      .slice(-1)[0];
    const approverId = lastApproval?.by || job.distribution?.chemical?.assignedHead || job.createdBy;

    const microDone = !job.distribution?.micro?.required || job.distribution.micro.status === 'COMPLETED';
    const chemDone = !job.distribution?.chemical?.required || job.distribution.chemical.status === 'COMPLETED';
    const isJobConcluded =
      (job.distribution?.micro?.required || job.distribution?.chemical?.required) && microDone && chemDone;

    let ulrNote = null;
    const isUlrEligible = job.sample?.nabl_type === 'Nabl' || job.reservedUlrSlot != null;
    if (isJobConcluded && isUlrEligible && !job.sample?.ulr_no) {
      if (apply) {
        ulrNote = await assignMissingUlr(job, approverId);
      } else {
        ulrNote = job.jobCode === '2611021907' ? `${ORPHANED_1907_ULR} (reclaim slot 322)` : '(next ULR)';
      }
    }

    const hasCompletedHistory = (job.history || []).some((h) => h.action === 'COMPLETED');
    if (isJobConcluded && !hasCompletedHistory) {
      job.history.push({
        action: 'COMPLETED',
        note: 'All tests approved',
        timestamp: latestCompleted?.completedAt || new Date()
      });
    }

    if (apply) {
      await job.save({ validateBeforeSave: false });
    }

    planned.push({
      jobCode: job.jobCode,
      nablType: job.sample?.nabl_type,
      deptsMarkedCompleted: updates,
      ulrAssigned: ulrNote
    });
  }

  console.log(`[Step 2] ${apply ? 'Repaired' : 'Would repair'} ${planned.length} stuck job(s):`);
  for (const item of planned) {
    console.log(
      `  - ${item.jobCode} (${item.nablType}): dept=${item.deptsMarkedCompleted.join(',')}${item.ulrAssigned ? `, ulr=${item.ulrAssigned}` : ''}`
    );
  }
  return planned;
}

async function run(argv = process.argv.slice(2)) {
  const { mongoUri, useProd, apply, skipStuck } = parseOptions(argv);
  console.log(`Mode: ${apply ? 'APPLY (WRITES ENABLED)' : 'DRY RUN (read-only)'} | Target: ${useProd ? 'prod (--prod)' : 'env URI'}`);

  await mongoose.connect(mongoUri);
  console.log(`Connected to DB: ${mongoose.connection.name}`);

  try {
    await migrateBooleanWaterIso(apply);
    if (!skipStuck) {
      await repairStuckJobs(apply);
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { run, parseOptions, migrateBooleanWaterIso, repairStuckJobs };
