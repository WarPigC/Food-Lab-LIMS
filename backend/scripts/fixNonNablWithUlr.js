/**
 * Upgrades Non-NABL opt-in jobs that already have an assigned `sample.ulr_no`
 * so `sample.nabl_type` becomes `'Nabl'`.
 *
 * Defaults to DRY RUN (read-only). Pass `--apply` to persist changes.
 * Pass `--prod` to replace `local` with `prod` in `MONGODB_URI`.
 *
 * Examples:
 *   node scripts/fixNonNablWithUlr.js --prod
 *   node scripts/fixNonNablWithUlr.js --prod --apply
 */
const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const Job = require('../models/Job');

/**
 * Resolves CLI flags and target MongoDB URI.
 */
function parseOptions(argv = process.argv.slice(2)) {
  const flags = new Set(argv);
  const rawUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/local_db';
  const useProd = flags.has('--prod');
  const apply = flags.has('--apply');

  const mongoUri = useProd ? rawUri.replace(/local/g, 'prod') : rawUri;
  return { mongoUri, useProd, apply };
}

async function run() {
  const { mongoUri, useProd, apply } = parseOptions();
  const safeTarget = mongoUri.replace(/\/\/([^:]+):([^@]+)@/, '//***:***@');
  console.log(`Target DB (${useProd ? 'PROD' : 'LOCAL'}): ${safeTarget}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'}`);

  await mongoose.connect(mongoUri);

  try {
    const query = {
      'sample.nabl_type': 'Non Nabl',
      'sample.ulr_no': { $nin: [null, ''] }
    };

    const candidates = await Job.find(query)
      .select('jobCode sample.nabl_type sample.ulr_no reservedUlrSlot distribution')
      .lean();

    const targets = candidates.filter((j) => !String(j.jobCode || '').includes('-N'));
    const skippedHybrid = candidates.filter((j) => String(j.jobCode || '').includes('-N'));

    console.log(`\nFound ${targets.length} Non-NABL job(s) with assigned ULR:`);
    for (const j of targets) {
      console.log(`  - ${j.jobCode} (_id=${j._id}): nabl_type="${j.sample?.nabl_type}", ulr_no="${j.sample?.ulr_no}"`);
    }

    if (skippedHybrid.length > 0) {
      console.warn(`\nWARNING: Skipped ${skippedHybrid.length} hybrid -N job(s):`, skippedHybrid.map((j) => j.jobCode));
    }

    const reservedPending = await Job.find({
      'sample.nabl_type': 'Non Nabl',
      reservedUlrSlot: { $ne: null }
    })
      .select('jobCode reservedUlrSlot reservedUlrYear sample.ulr_no')
      .lean();

    console.log(`\nReserved-only Non-NABL opt-in job(s) (left untouched until Head approval): ${reservedPending.length}`);
    for (const j of reservedPending) {
      console.log(`  - ${j.jobCode} (_id=${j._id}): reservedUlrSlot=${j.reservedUlrSlot}, year="${j.reservedUlrYear}"`);
    }

    if (!apply) {
      console.log('\nDry run complete. Pass --apply to execute updates.');
      return;
    }

    if (targets.length === 0) {
      console.log('\nNothing to update.');
      return;
    }

    const targetIds = targets.map((j) => j._id);
    const updateRes = await Job.collection.updateMany(
      { _id: { $in: targetIds }, 'sample.nabl_type': 'Non Nabl' },
      { $set: { 'sample.nabl_type': 'Nabl' } }
    );
    console.log(`\nUpdated: matched=${updateRes.matchedCount}, modified=${updateRes.modifiedCount}`);

    // Cross-verification
    const afterDocs = await Job.find({ _id: { $in: targetIds } })
      .select('jobCode sample.nabl_type sample.ulr_no')
      .lean();
    console.log('\nPost-update target verification:');
    for (const j of afterDocs) {
      const before = targets.find((t) => String(t._id) === String(j._id));
      const sameUlr = before?.sample?.ulr_no === j.sample?.ulr_no;
      console.log(`  - ${j.jobCode}: nabl_type="${j.sample?.nabl_type}", ulr_no="${j.sample?.ulr_no}", ulrUnchanged=${sameUlr}`);
    }

    const remainingMismatch = await Job.countDocuments(query);
    const dupUlrs = await Job.aggregate([
      { $match: { 'sample.ulr_no': { $nin: [null, ''] } } },
      { $group: { _id: '$sample.ulr_no', count: { $sum: 1 }, jobs: { $push: '$jobCode' } } },
      { $match: { count: { $gt: 1 } } }
    ]);

    console.log(`\nCross-check summary:`);
    console.log(`  - Remaining Non-NABL jobs with sample.ulr_no: ${remainingMismatch}`);
    console.log(`  - Duplicate ULRs across DB: ${dupUlrs.length}`);
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
