const SpecialProfile = require('../models/SpecialProfile');
const { SPECIAL_PROFILE_CONSTANTS } = require('./specialProfileConstants');
const { invalidateByPrefix } = require('./serverCache');

let inFlightSeedPromise = null;

/**
 * Ensures any missing baseline variants (e.g. `full` and `short` on waterIso10500)
 * exist on an existing SpecialProfile document without overwriting existing variants.
 * Returns true if the document was modified.
 */
async function syncMissingBaselineVariants(doc, baseline) {
  if (!doc || !baseline) return false;

  let modified = false;
  const baselineVariants = Array.isArray(baseline.variants) ? baseline.variants : [];
  if (baselineVariants.length > 0) {
    const existingVariants = Array.isArray(doc.variants) ? doc.variants : [];
    const existingKeys = new Set(existingVariants.map(v => v.key));
    const missingVariants = baselineVariants.filter(v => !existingKeys.has(v.key));

    if (missingVariants.length > 0) {
      doc.variants = [...existingVariants, ...missingVariants];
      modified = true;
    }
  }

  // Ensure waterIso10500 top-level parameters exist if empty
  if (
    baseline.key === 'waterIso10500' &&
    Array.isArray(baseline.parameters) &&
    baseline.parameters.length > 0 &&
    (!Array.isArray(doc.parameters) || doc.parameters.length === 0)
  ) {
    doc.parameters = baseline.parameters;
    modified = true;
  }

  if (modified) {
    await doc.save();
  }
  return modified;
}

/**
 * Idempotently ensures all baseline special profiles (`waterIso10500`, `pesticides`, `fattyAcids`)
 * and their required baseline variants (including `full` and `short` for waterIso10500)
 * exist in MongoDB. Preserves existing user customizations.
 */
async function ensureSpecialProfilesSeeded() {
  if (inFlightSeedPromise) {
    return inFlightSeedPromise;
  }

  inFlightSeedPromise = (async () => {
    let changed = false;

    for (const baseline of SPECIAL_PROFILE_CONSTANTS) {
      const existing = await SpecialProfile.findOne({ key: baseline.key });

      if (!existing) {
        await SpecialProfile.updateOne(
          { key: baseline.key },
          {
            $setOnInsert: {
              key: baseline.key,
              label: baseline.label,
              description: baseline.description,
              isExclusive: baseline.isExclusive,
              parameters: baseline.parameters || [],
              variants: baseline.variants || []
            }
          },
          { upsert: true }
        );
        changed = true;
      } else {
        const updated = await syncMissingBaselineVariants(existing, baseline);
        if (updated) changed = true;
      }
    }

    if (changed) {
      invalidateByPrefix('specialProfiles');
    }

    return SpecialProfile.find().sort({ createdAt: 1 });
  })();

  try {
    return await inFlightSeedPromise;
  } finally {
    inFlightSeedPromise = null;
  }
}

/**
 * Fetches a SpecialProfile by key, automatically seeding it (and any missing
 * baseline variants such as `full` / `short`) from SPECIAL_PROFILE_CONSTANTS
 * if absent. Returns null only when `key` is not a known baseline profile.
 */
async function ensureSpecialProfileByKey(key) {
  let doc = await SpecialProfile.findOne({ key });
  const baseline = SPECIAL_PROFILE_CONSTANTS.find(p => p.key === key);

  if (!baseline) {
    return doc || null;
  }

  if (!doc) {
    try {
      doc = await SpecialProfile.findOneAndUpdate(
        { key: baseline.key },
        {
          $setOnInsert: {
            key: baseline.key,
            label: baseline.label,
            description: baseline.description,
            isExclusive: baseline.isExclusive,
            parameters: baseline.parameters || [],
            variants: baseline.variants || []
          }
        },
        { upsert: true, returnDocument: 'after' }
      );
      invalidateByPrefix('specialProfiles');
      return doc;
    } catch (err) {
      if (err && err.code === 11000) {
        doc = await SpecialProfile.findOne({ key: baseline.key });
      } else {
        throw err;
      }
    }
  }

  const updated = await syncMissingBaselineVariants(doc, baseline);
  if (updated) {
    invalidateByPrefix('specialProfiles');
  }
  return doc;
}

module.exports = {
  ensureSpecialProfilesSeeded,
  ensureSpecialProfileByKey
};
