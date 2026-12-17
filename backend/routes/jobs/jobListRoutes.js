const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Job = require('../../models/Job');
const TestInstance = require('../../models/TestInstance');
const SampleTransfer = require('../../models/SampleTransfer');
const SystemLog = require('../../models/SystemLog');
const { protect } = require('../../middlewares/authMiddleware');
const { authorize } = require('../../middlewares/roleMiddleware');
const { cacheMiddleware } = require('../../utils/serverCache');
const { validateCustomUlrSlot } = require('../../utils/ulrService');
const { getLegacyReviewCutoffDate } = require('../../config/reviewConfig');

// GET /api/jobs/validate-ulr?number=26
// Validates a custom ULR counter number: checks duplicate + sequencing rules
router.get('/validate-ulr', protect, async (req, res) => {
  try {
    if (req.user.role !== 'ADMIN_OFFICER' && req.user.role !== 'ADMIN') {
      return res.status(403).json({ valid: false, error: 'Forbidden', existingJobCode: null, fullUlr: null });
    }

    const excludeJobId = req.query.excludeJobId && mongoose.Types.ObjectId.isValid(req.query.excludeJobId)
      ? req.query.excludeJobId
      : undefined;
    const result = await validateCustomUlrSlot(req.query.number, { excludeJobId });
    return res.json({
      valid: result.valid,
      error: result.error,
      existingJobCode: result.existingJobCode,
      fullUlr: result.fullUlr
    });
  } catch (err) {
    res.status(500).json({ valid: false, error: 'Server error', existingJobCode: null, fullUlr: null });
  }
});

// GET /api/jobs/recent-ulrs
// Returns last 5 assigned ULR numbers (for convenience display in the ULR assignment UI)
router.get('/recent-ulrs', protect, async (req, res) => {
  try {
    const jobs = await Job.find(
      { 'sample.ulr_no': { $ne: null, $exists: true, $gt: '' } },
      { 'sample.ulr_no': 1, jobCode: 1 }
    ).sort({ updatedAt: -1 }).limit(5);

    const result = jobs.map(j => ({
      ulr: j.sample.ulr_no,
      jobCode: j.jobCode,
    }));
    res.json(result);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Operational events to include in recent activity feed
const RECENT_ACTIVITY_EVENTS = [
  'JOB_CREATED',
  'TEST_DISPATCHED',
  'BULK_DISPATCHED',
  'TEST_RESULTS_SUBMITTED',
  'TEST_REVIEWED',
  'JOB_REVIEW_APPROVED',
  'JOB_RETURNED',
  'JOB_HELD',
  'JOB_CANCELLED',
  'JOB_MOVED_TO_REVIEW',
  'JOB_FINALIZED',
  'MONITOR_WITHDRAW',
  'MONITOR_SPLIT',
  'SAMPLE_TRANSFER_INITIATED',
  'SAMPLE_TRANSFER_RECEIVED',
  'REPORT_UPLOADED',
  'REPORT_REVERTED',
  'PARAMETERS_MODIFIED'
];

function cleanJobCodeString(raw, message) {
  if (raw) {
    const nonNablMatch = String(raw).match(/^(\d{8,12}-N)(?:-.*)?$/);
    if (nonNablMatch) return nonNablMatch[1];
    const nablMatch = String(raw).match(/^(\d{8,12})(?:-.*)?$/);
    if (nablMatch) return nablMatch[1];
  }
  if (message) {
    const msgNonNabl = String(message).match(/\b(\d{8,12}-N)\b/);
    if (msgNonNabl) return msgNonNabl[1];
    const msgNabl = String(message).match(/\b(\d{8,12})\b/);
    if (msgNabl) return msgNabl[1];
  }
  return raw || '';
}

function cleanNarrativeMessage(msg) {
  if (!msg) return '';
  return String(msg)
    .replace(/—/g, '; ')
    .replace(/\bCHEMICAL HEAD\b/g, 'Chemical Head')
    .replace(/\bMICRO HEAD\b/g, 'Micro Head')
    .replace(/\bHEAD\b/g, 'Head')
    .replace(/\b(\d{8,12}(?:-N)?)(?:-[0-9]+[a-z]?(-v[0-9]+)?|-R[a-zA-Z0-9]+)\b/g, '$1')
    .trim();
}

function resolveActionType(event, message) {
  switch (event) {
    case 'TEST_DISPATCHED':
    case 'BULK_DISPATCHED':
      return 'DISPATCHED';
    case 'TEST_RESULTS_SUBMITTED':
      return 'SUBMITTED';
    case 'TEST_REVIEWED':
      return (message && /reassign/i.test(message)) ? 'REASSIGNED' : 'APPROVED';
    case 'JOB_REVIEW_APPROVED':
    case 'JOB_FINALIZED':
      return 'APPROVED';
    case 'JOB_MOVED_TO_REVIEW':
      return 'REVIEW';
    case 'JOB_RETURNED':
      return 'RETURNED';
    case 'JOB_CREATED':
      return 'CREATED';
    case 'JOB_HELD':
      return 'HELD';
    case 'JOB_CANCELLED':
      return 'CANCELLED';
    case 'SAMPLE_TRANSFER_INITIATED':
    case 'SAMPLE_TRANSFER_RECEIVED':
      return 'TRANSFER';
    case 'MONITOR_WITHDRAW':
      return 'WITHDRAWN';
    case 'MONITOR_SPLIT':
    case 'PARAMETERS_MODIFIED':
      return 'AMENDED';
    case 'REPORT_UPLOADED':
    case 'REPORT_REVERTED':
      return 'REPORT';
    default:
      return 'ACTIVITY';
  }
}

// GET /api/jobs/recent-activity
// Operational activity feed for Admin, Admin Officer, and Head dashboards.
router.get('/recent-activity', protect, authorize('ADMIN', 'ADMIN_OFFICER', 'HEAD'), async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 20);
    const filter = {
      level: 'audit',
      event: { $in: RECENT_ACTIVITY_EVENTS }
    };

    const dept = req.user.department ? req.user.department.toLowerCase() : '';
    if (req.user.role === 'HEAD') {
      if (dept === 'micro' || dept === 'chemical') {
        filter.$or = [
          { 'target.department': dept },
          { 'user.department': dept },
          { message: { $regex: dept, $options: 'i' } }
        ];
      } else {
        filter._id = null;
      }
    }

    const logs = await SystemLog.find(filter)
      .sort({ timestamp: -1 })
      .limit(limit)
      .lean();

    // Collect jobCodes to batch-fetch client names
    const jobCodesToLookup = new Set();
    logs.forEach(l => {
      const code = cleanJobCodeString(l.target?.identifier, l.message);
      if (code) jobCodesToLookup.add(code);
    });

    let jobClientMap = {};
    if (jobCodesToLookup.size > 0) {
      const foundJobs = await Job.find(
        { jobCode: { $in: Array.from(jobCodesToLookup) } },
        'jobCode clientName customer'
      ).lean();
      foundJobs.forEach(j => {
        jobClientMap[j.jobCode] = j.customer?.customer_name || j.clientName || '';
      });
    }

    const activityList = logs.map(l => {
      const cleanCode = cleanJobCodeString(l.target?.identifier, l.message);
      const client = jobClientMap[cleanCode] || '';
      const action = resolveActionType(l.event, l.message);
      const cleanMsg = cleanNarrativeMessage(l.message);

      return {
        _id: l._id.toString(),
        event: l.event,
        action,
        message: cleanMsg,
        jobCode: cleanCode,
        clientName: client,
        user: {
          name: l.user?.name || 'System User',
          role: l.user?.role || '',
          department: l.user?.department || null
        },
        timestamp: l.timestamp
      };
    });

    // Fallback synthesis if logs are fewer than requested limit and jobs exist
    if (activityList.length < limit) {
      const needed = limit - activityList.length;
      let jobFallbackQuery = {};
      if (req.user.role === 'HEAD' && dept) {
        jobFallbackQuery[`distribution.${dept}.required`] = true;
      }
      const existingJobCodes = new Set(activityList.map(a => a.jobCode).filter(Boolean));
      if (existingJobCodes.size > 0) {
        jobFallbackQuery.jobCode = { $nin: Array.from(existingJobCodes) };
      }

      const fallbackJobs = await Job.find(jobFallbackQuery)
        .sort({ updatedAt: -1 })
        .limit(needed)
        .populate('createdBy', 'name role department')
        .lean();

      fallbackJobs.forEach(fj => {
        const isReview = fj.status === 'REVIEW';
        const isCompleted = fj.status === 'COMPLETED' ||
          (fj.status === 'ACTIVE' &&
            (!fj.distribution?.micro?.required || fj.distribution?.micro?.status === 'COMPLETED') &&
            (!fj.distribution?.chemical?.required || fj.distribution?.chemical?.status === 'COMPLETED'));
        const action = isCompleted ? 'APPROVED' : isReview ? 'REVIEW' : fj.status === 'ON_HOLD' ? 'HELD' : 'CREATED';
        const client = fj.customer?.customer_name || fj.clientName || 'Client';
        const msg = isCompleted
          ? `Job ${fj.jobCode} completed and verified`
          : isReview
          ? `Job ${fj.jobCode} is awaiting final review`
          : fj.status === 'ON_HOLD'
          ? `Job ${fj.jobCode} is currently on hold`
          : `Job ${fj.jobCode} created for ${client}`;

        activityList.push({
          _id: `synth-${fj._id.toString()}`,
          event: isCompleted ? 'JOB_COMPLETED' : isReview ? 'JOB_MOVED_TO_REVIEW' : fj.status === 'ON_HOLD' ? 'JOB_HELD' : 'JOB_CREATED',
          action,
          message: msg,
          jobCode: fj.jobCode,
          clientName: client,
          user: {
            name: fj.createdBy?.name || 'Admin Officer',
            role: fj.createdBy?.role || 'ADMIN_OFFICER',
            department: fj.createdBy?.department || null
          },
          timestamp: fj.updatedAt || fj.createdAt || new Date()
        });
      });
    }

    res.json(activityList);
  } catch (error) {
    console.error('Error fetching recent activity:', error);
    res.status(500).json({ message: 'Error fetching recent activity', error: error.message });
  }
});

// Get high-level stats for the dashboard
router.get('/stats', protect, async (req, res) => {
  try {
    let baseQuery = { status: { $ne: 'CANCELLED' } };
    
    if (req.user.role === 'HEAD') {
      const dept = req.user.department ? req.user.department.toLowerCase() : '';
      if (dept === 'micro') {
        baseQuery['distribution.micro.required'] = true;
      } else if (dept === 'chemical') {
        baseQuery['distribution.chemical.required'] = true;
      } else {
        baseQuery._id = null;
      }
    }
    const totalJobs = await Job.countDocuments(baseQuery);
    
    // A completed job is one with status COMPLETED, or a legacy ACTIVE job where all required distributions are COMPLETED.
    // Jobs in REVIEW are NOT counted as completed yet.
    const completedJobs = await Job.countDocuments({
      ...baseQuery,
      $or: [
        { status: 'COMPLETED' },
        {
          status: 'ACTIVE',
          $and: [
            {
              $or: [
                { 'distribution.micro.required': false },
                { 'distribution.micro.status': 'COMPLETED' }
              ]
            },
            {
              $or: [
                { 'distribution.chemical.required': false },
                { 'distribution.chemical.status': 'COMPLETED' }
              ]
            }
          ]
        }
      ]
    });
    const ongoingJobs = totalJobs - completedJobs;
    // Fast active analyst count (takes ~2ms vs 600ms full collection load)
    let instanceQuery = { status: 'PENDING', assignedTo: { $ne: null } };
    if (req.user.role === 'HEAD') {
      const dept = req.user.department ? req.user.department.toLowerCase() : '';
      if (dept) {
        instanceQuery.department = dept;
      } else {
        instanceQuery.createdBy = req.user._id;
      }
    }
    const distinctAnalysts = await TestInstance.distinct('assignedTo', instanceQuery);
    const activeAnalysts = distinctAnalysts.length;
    res.json({ ongoingJobs, completedJobs, activeAnalysts });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching stats' });
  }
});

// GET /api/jobs/monitoring
// Returns in-flight dispatched jobs with active PENDING instances for the Head's department
router.get('/monitoring', protect, authorize('HEAD', 'ADMIN'), async (req, res) => {
  try {
    const dept = req.user.department ? req.user.department.toLowerCase() : '';
    let query = { status: 'ACTIVE' };

    if (req.user.role === 'HEAD') {
      if (!['micro', 'chemical'].includes(dept)) {
        return res.json({ jobs: [], hasMore: false, nextCursor: null });
      }
      query[`distribution.${dept}.required`] = true;
      query[`distribution.${dept}.status`] = 'ASSIGNED_TO_ASSISTANT';
    } else {
      // ADMIN role fallback
      query.$or = [
        { 'distribution.micro.status': 'ASSIGNED_TO_ASSISTANT' },
        { 'distribution.chemical.status': 'ASSIGNED_TO_ASSISTANT' }
      ];
    }

    const limit = Math.min(parseInt(req.query.limit) || 20, 1000);
    const cursor = req.query.cursor;

    if (cursor) {
      query._id = { ...(query._id || {}), $lt: cursor };
    }

    const jobs = await Job.find(query)
      .populate('createdBy', 'name email')
      .populate('parameters.parameterId', 'name unit type')
      .populate('distribution.micro.assignedHead', 'name email')
      .populate('distribution.chemical.assignedHead', 'name email')
      .populate('history.by', 'name')
      .sort({ _id: -1 })
      .limit(limit + 1);

    const hasMore = jobs.length > limit;
    const pageJobs = hasMore ? jobs.slice(0, limit) : jobs;
    const nextCursor = hasMore ? pageJobs[pageJobs.length - 1]._id : null;

    const jobIds = pageJobs.map(j => j._id);
    let instQuery = { jobId: { $in: jobIds }, status: 'PENDING' };
    if (req.user.role === 'HEAD' && dept) {
      instQuery.department = dept;
    }
    const allInstances = await TestInstance.find(instQuery)
      .populate('assignedTo', 'name email department')
      .populate('createdBy', 'name department')
      .sort({ createdAt: 1 })
      .lean();

    const instancesByJobId = {};
    for (const inst of allInstances) {
      const key = inst.jobId ? inst.jobId.toString() : '';
      if (!instancesByJobId[key]) instancesByJobId[key] = [];
      instancesByJobId[key].push(inst);
    }

    const jobsWithInstances = pageJobs.map((job) => {
      const jobObj = job.toObject();
      return {
        ...jobObj,
        testInstances: instancesByJobId[job._id.toString()] || []
      };
    });

    // Exclude jobs that have no active in-progress PENDING instances
    const activeJobs = jobsWithInstances.filter(j => j.testInstances && j.testInstances.length > 0);

    res.json({
      jobs: activeJobs,
      hasMore,
      nextCursor
    });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching monitoring jobs', error: error.message });
  }
});

// GET /api/jobs/review-config
// Returns legacy review cutoff configuration for UI eligibility checks
router.get('/review-config', protect, (req, res) => {
  res.json({
    legacyCutoffDate: getLegacyReviewCutoffDate().toISOString()
  });
});

// Get jobs with cursor-based pagination
router.get('/', protect, async (req, res) => {
  try {
    let query = {};
    if (req.query.status) {
      const requestedStatus = String(req.query.status).toUpperCase();
      if (requestedStatus === 'COMPLETED') {
        query.$or = [
          { status: 'COMPLETED' },
          {
            status: 'ACTIVE',
            $and: [
              { $or: [{ 'distribution.micro.required': false }, { 'distribution.micro.status': 'COMPLETED' }] },
              { $or: [{ 'distribution.chemical.required': false }, { 'distribution.chemical.status': 'COMPLETED' }] }
            ]
          }
        ];
      } else {
        query.status = requestedStatus;
      }
    } else if (req.query.includeCancelled !== 'true') {
      query.status = { $nin: ['CANCELLED', 'ON_HOLD'] };
    }

    if (req.user.role === 'HEAD') {
      const dept = req.user.department ? req.user.department.toLowerCase() : '';
      if (dept === 'micro') {
        query['distribution.micro.required'] = true;
      } else if (dept === 'chemical') {
        query['distribution.chemical.required'] = true;
      } else {
        query._id = null;
      }

      if (req.query.activeForHead === 'true' && dept) {
        const statusField = `distribution.${dept}.status`;
        const headField = `distribution.${dept}.assignedHead`;
        
        query.$or = [
          {
            [statusField]: { $in: ['PENDING', 'PENDING_REVIEW', 'REVIEW_APPROVED'] },
            $or: [
              { [headField]: null },
              { [headField]: req.user._id }
            ]
          },
          {
            'pendingParamAmendments.status': 'PENDING_HEAD_REVIEW',
            'pendingParamAmendments.parameters': {
              $elemMatch: { type: new RegExp(`^${dept}$`, 'i') }
            }
          }
        ];
      }
    }

    // ── Search parameter ──
    const searchTerm = req.query.search;
    if (searchTerm) {
      const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      // Search by job code, client name, or sample description
      const searchConditions = [
        { jobCode: regex },
        { clientName: regex },
        { 'sample.sampleDescription': regex },
      ];
      // Preserve any existing $or (e.g., from HEAD role filtering)
      if (query.$or) {
        query.$and = [...(query.$and || []), { $or: query.$or }, { $or: searchConditions }];
        delete query.$or;
      } else {
        query.$or = searchConditions;
      }
    }

    // Group query (for on-demand job group expansion)
    const { rangeStart, rangeEnd, startSerial, endSerial, jobCodes } = req.query;
    if (jobCodes) {
      const codeList = typeof jobCodes === 'string'
        ? jobCodes.split(',').map(s => s.trim()).filter(Boolean)
        : Array.isArray(jobCodes) ? jobCodes : [];
      if (codeList.length > 0) {
        query.jobCode = { $in: codeList };
      }
    } else if (startSerial && endSerial) {
      const s1 = parseInt(startSerial, 10);
      const s2 = parseInt(endSerial, 10);
      if (!isNaN(s1) && !isNaN(s2)) {
        const minSerial = Math.min(s1, s2);
        const maxSerial = Math.max(s1, s2);
        const serialCondition = {
          $or: [
            { sampleSerial: { $gte: minSerial, $lte: maxSerial } },
            {
              $expr: {
                $and: [
                  { $gte: [{ $mod: ['$sampleSerial', 10000] }, minSerial] },
                  { $lte: [{ $mod: ['$sampleSerial', 10000] }, maxSerial] }
                ]
              }
            }
          ]
        };
        if (query.$or) {
          query.$and = [...(query.$and || []), { $or: query.$or }, serialCondition];
          delete query.$or;
        } else {
          query.$or = serialCondition.$or;
        }
      }
    } else if (rangeStart && rangeEnd) {
      const minCode = rangeStart < rangeEnd ? rangeStart : rangeEnd;
      const maxCode = rangeStart < rangeEnd ? rangeEnd : rangeStart;
      query.jobCode = { $gte: minCode, $lte: maxCode };
    }

    // Pagination parameters
    const isRangeQuery = Boolean(jobCodes || (rangeStart && rangeEnd) || (startSerial && endSerial));
    const limit = isRangeQuery
      ? 200
      : Math.min(parseInt(req.query.limit) || 50, 1000);
    const cursor = req.query.cursor;  // MongoDB _id of the last item from previous page

    if (cursor) {
      query._id = { ...(query._id || {}), $lt: cursor };
    }

    const jobs = await Job.find(query)
      .populate('createdBy', 'name email')
      .populate('parameters.parameterId', 'name unit type nablScope')
      .populate('distribution.micro.assignedHead', 'name email')
      .populate('distribution.chemical.assignedHead', 'name email')
      .populate('reviewer.userId', 'name role department')
      .populate('signatories.chemical.userId', 'name role department')
      .populate('signatories.micro.userId', 'name role department')
      .populate('history.by', 'name')
      .populate('siblingJobId', 'sampleTransferState distribution headApproval jobCode sample status')
      .sort({ _id: -1 })
      .limit(limit + 1);  // fetch one extra to check if there are more

    // Determine if there's a next page
    const hasMore = jobs.length > limit;
    const pageJobs = hasMore ? jobs.slice(0, limit) : jobs;
    const nextCursor = hasMore ? pageJobs[pageJobs.length - 1]._id : null;

    // Attach test instances and transfers for timeline view via bulk queries
    const jobIds = pageJobs.map(j => j._id);
    const sampleSerials = pageJobs.map(j => j.sampleSerial).filter(Boolean);

    const [allInstances, allTransfers] = await Promise.all([
      TestInstance.find({ jobId: { $in: jobIds } })
        .populate('assignedTo', 'name')
        .populate('createdBy', 'name department')
        .populate('reviewHistory.by', 'name')
        .sort({ createdAt: 1 })
        .lean(),
      SampleTransfer.find({ sampleSerial: { $in: sampleSerials } })
        .populate('sentBy', 'name department')
        .populate('receivedBy', 'name department')
        .sort({ createdAt: 1 })
        .lean()
    ]);

    const instancesByJobId = {};
    for (const inst of allInstances) {
      const key = inst.jobId ? inst.jobId.toString() : '';
      if (!instancesByJobId[key]) instancesByJobId[key] = [];
      instancesByJobId[key].push(inst);
    }

    const transfersBySerial = {};
    for (const tr of allTransfers) {
      const key = tr.sampleSerial;
      if (!transfersBySerial[key]) transfersBySerial[key] = [];
      transfersBySerial[key].push(tr);
    }

    const jobsWithTimeline = pageJobs.map((job) => {
      const jobObj = job.toObject();
      if (jobObj.parameters) {
        jobObj.parameters = jobObj.parameters.filter(p => p.parameterId || p.name);
      }
      return {
        ...jobObj,
        testInstances: instancesByJobId[job._id.toString()] || [],
        sampleTransfers: transfersBySerial[job.sampleSerial] || []
      };
    });

    return res.json({
      jobs: jobsWithTimeline,
      nextCursor,
      hasMore
    });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching jobs' });
  }
});

module.exports = router;
