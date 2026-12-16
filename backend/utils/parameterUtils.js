/**
 * Utility functions for parameter name normalization and duplicate guarding.
 */

/**
 * Builds a regex that matches a parameter name regardless of internal whitespace variations.
 * Collapses whitespace across characters, so "0.1%" matches "0.1 %", "E.coli" matches "E. coli", etc.
 *
 * @param {string} str - Raw parameter name
 * @returns {RegExp} Regex matching the parameter with optional whitespace between characters
 */
function buildFlexibleParamRegex(str) {
  const chars = (str || '').trim().replace(/\s+/g, '').split('').map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (chars.length === 0) {
    return /^$/;
  }
  return new RegExp('^\\s*' + chars.join('\\s*') + '\\s*$', 'i');
}

/**
 * Normalizes a parameter name for comparison by removing all whitespace and converting to lowercase.
 *
 * @param {string} str
 * @returns {string}
 */
function normalizeParamName(str) {
  return (str || '').toLowerCase().replace(/\s+/g, '');
}

const VALID_NABL_SCOPES = new Set(['nabl', 'non_nabl']);

/**
 * Validates and normalizes an incoming nablScope value.
 * Returns null if explicitly provided with an invalid value, or the normalized string.
 *
 * @param {string|undefined|null} val
 * @param {string} [defaultValue='non_nabl']
 * @returns {string|null}
 */
function parseNablScope(val, defaultValue = 'non_nabl') {
  if (val === undefined || val === null || val === '') return defaultValue;
  const normalized = String(val).trim().toLowerCase();
  return VALID_NABL_SCOPES.has(normalized) ? normalized : null;
}

/**
 * Hydrates `nablScope` on job parameter objects from the global Parameter library
 * (matching by parameterId first, then normalized name). Preserves valid explicit
 * scopes only if no global library match exists, defaulting to 'non_nabl'.
 *
 * @param {Array} params - Array of job parameter objects
 * @param {Object} ParameterModel - Mongoose Parameter model
 * @returns {Promise<Array>}
 */
async function hydrateParameterNablScope(params, ParameterModel) {
  if (!Array.isArray(params) || params.length === 0) return [];

  const ids = params
    .map((p) => p.parameterId?._id || p.parameterId)
    .filter((id) => id && /^[0-9a-fA-F]{24}$/.test(String(id)));

  const allLibraryParams = ids.length > 0
    ? await ParameterModel.find({ _id: { $in: ids } }, '_id name nablScope').lean()
    : [];

  const scopeById = new Map();
  for (const lib of allLibraryParams) {
    scopeById.set(String(lib._id), lib.nablScope || 'non_nabl');
  }

  return params.map((p) => {
    const pId = p.parameterId?._id || p.parameterId;
    const libScope = pId ? scopeById.get(String(pId)) : undefined;
    const explicit = parseNablScope(p.nablScope, null);
    return {
      ...p,
      nablScope: libScope || explicit || 'non_nabl'
    };
  });
}

module.exports = {
  buildFlexibleParamRegex,
  normalizeParamName,
  parseNablScope,
  hydrateParameterNablScope
};

