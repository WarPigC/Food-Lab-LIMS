/**
 * Migration script to ensure every existing Parameter document has `nablScope: 'non_nabl'`.
 *
 * Defaults to DRY RUN (read-only). Pass `--apply` to persist changes.
 * Pass `--prod` to replace `local` with `prod` in `MONGODB_URI`.
 *
 * Examples:
 *   node scripts/setAllParamsNonNabl.js
 *   node scripts/setAllParamsNonNabl.js --apply
 *   node scripts/setAllParamsNonNabl.js --prod --apply
 */
const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const Parameter = require('../models/Parameter');

function parseOptions(argv = process.argv.slice(2)) {
  const flags = new Set(argv);
  const rawUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/local_db';
  const useProd = flags.has('--prod');
  const apply = flags.has('--apply');

  const mongoUri = useProd ? rawUri.replace(/local/g, 'prod') : rawUri;
  return { mongoUri, useProd, apply };
}

async function setAllParamsNonNabl({ apply = false } = {}) {
  const totalCount = await Parameter.countDocuments({});
  const toUpdateCount = await Parameter.countDocuments({ nablScope: { $ne: 'non_nabl' } });

  if (!apply) {
    return { totalCount, toUpdateCount, modifiedCount: 0, applied: false };
  }

  const res = await Parameter.updateMany(
    { nablScope: { $ne: 'non_nabl' } },
    { $set: { nablScope: 'non_nabl' } }
  );

  return {
    totalCount,
    toUpdateCount,
    modifiedCount: res.modifiedCount ?? res.nModified ?? 0,
    applied: true
  };
}

async function run() {
  const { mongoUri, useProd, apply } = parseOptions();
  const safeTarget = mongoUri.replace(/\/\/([^:]+):([^@]+)@/, '//***:***@');
  console.log(`Target DB (${useProd ? 'PROD' : 'LOCAL'}): ${safeTarget}`);
  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'}`);

  await mongoose.connect(mongoUri);

  try {
    const result = await setAllParamsNonNabl({ apply });
    console.log(`Total parameters: ${result.totalCount}`);
    console.log(`Parameters needing update to 'non_nabl': ${result.toUpdateCount}`);
    if (apply) {
      console.log(`Modified parameters: ${result.modifiedCount}`);
    } else {
      console.log('Dry run complete. Re-run with --apply to write changes.');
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

module.exports = { parseOptions, setAllParamsNonNabl };
