const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const TestInstance = require('../../models/TestInstance');
const Job = require('../../models/Job');
const Notification = require('../../models/Notification');
const { protect } = require('../../middlewares/authMiddleware');
const { authorize } = require('../../middlewares/roleMiddleware');
const { createNotification, notifyAdminOfficers, notifyAdmins } = require('../../utils/notifier');
const { audit } = require('../../utils/auditLogger');
const { assignUlrAndSaveJob } = require('../../utils/ulrService');
const { logError } = require('../../utils/logger');

/**
 * Normalizes CastError / ValidationError into 400 responses and records full
 * 5xx error details (including stack traces) in SystemLog.
 */
function handleRouteError(res, req, err, fallbackMessage) {
  if (err?.name === 'CastError') {
    return res.status(400).json({ message: `Invalid identifier for '${err.path || 'id'}'` });
  }
  if (err?.name === 'ValidationError') {
    return res.status(400).json({ message: err.message });
  }

  console.error(`${fallbackMessage}:`, err);
  logError('API_ERROR', {
    message: `${req.method} ${req.originalUrl} failed with status 500: ${err?.message || fallbackMessage}`,
    user: req.user ? {
      id: req.user._id,
      name: req.user.name,
      role: req.user.role
    } : undefined,
    request: {
      method: req.method,
      url: req.originalUrl,
      ip: req.ip || req.headers?.['x-forwarded-for'],
      userAgent: req.headers?.['user-agent'],
      statusCode: 500
    },
    error: {
      name: err?.name || 'Error',
      message: err?.message || fallbackMessage,
      stack: err?.stack
    }
  });
  if (res.locals) {
    res.locals.errorHandled = true;
  }

  return res.status(500).json({ message: fallbackMessage, error: err?.message });
}

/**
 * Checks if all non-cancelled TestInstances for a department are COMPLETED.
 */
function isDeptCompleted(allInstances, deptName) {
  const deptInstances = allInstances
    .filter(i => {
      const instDept = i.department?.toLowerCase()
        || i.createdBy?.department?.toLowerCase()
        || (i.testCode?.includes('-1') ? 'micro' : i.testCode?.includes('-2') ? 'chemical' : '');
      return instDept === deptName.toLowerCase();
    })
    .filter(i => i.status !== 'CANCELLED');

  if (deptInstances.length === 0) return false;
  return deptInstances.every(i => i.status === 'COMPLETED');
}

/**
 * Syncs parent Job distribution statuses, ULR assignment, and COMPLETED history
 * after a HEAD approves a TestInstance.
 */
async function syncJobCompletionOnApproval(instance, reqUser) {
  const job = await Job.findById(instance.jobId);
  if (!job) return;

  const allInstances = await TestInstance.find({ jobId: instance.jobId }).populate('createdBy', 'department');

  const hasPendingAmendments = job.pendingParamAmendments?.status && job.pendingParamAmendments.status !== 'NONE';
  const pendingMicroAmendments = hasPendingAmendments
    && (job.pendingParamAmendments.parameters || []).some(p => p.type?.toLowerCase() === 'micro');
  const pendingChemAmendments = hasPendingAmendments
    && (job.pendingParamAmendments.parameters || []).some(p => p.type?.toLowerCase() !== 'micro');

  if (job.distribution?.micro?.required && isDeptCompleted(allInstances, 'micro') && !pendingMicroAmendments) {
    job.distribution.micro.status = 'COMPLETED';
  }
  if (job.distribution?.chemical?.required && isDeptCompleted(allInstances, 'chemical') && !pendingChemAmendments) {
    job.distribution.chemical.status = 'COMPLETED';
  }

  const microDone = !job.distribution?.micro?.required || job.distribution?.micro?.status === 'COMPLETED';
  const chemDone = !job.distribution?.chemical?.required || job.distribution?.chemical?.status === 'COMPLETED';
  const hasRequired = Boolean(job.distribution?.micro?.required || job.distribution?.chemical?.required);
  const isJobConcluded = hasRequired && microDone && chemDone && !hasPendingAmendments;

  // Deferred ULR assignment + atomic counter rollback + legacy schema normalization.
  await assignUlrAndSaveJob(job, reqUser, { validateBeforeSave: false }, (updatedJob) => {
    const hasCompletedHistory = (updatedJob.history || []).some(h => h.action === 'COMPLETED');
    if (isJobConcluded && !hasCompletedHistory) {
      if (!Array.isArray(updatedJob.history)) {
        updatedJob.history = [];
      }
      updatedJob.history.push({
        action: 'COMPLETED',
        note: 'All tests approved',
        timestamp: instance.completedAt || new Date()
      });
    }
  });
}

// ASSISTANT saves partial progress
router.put('/instances/:id/save-progress', protect, authorize('ASSISTANT'), async (req, res) => {
  try {
    const { results, testingPeriod } = req.body;
    const instance = await TestInstance.findOne({ _id: req.params.id, assignedTo: req.user._id });

    if (!instance) return res.status(404).json({ message: 'Test not found or not assigned to you' });
    if (instance.status !== 'PENDING') return res.status(400).json({ message: 'Test is not in a submittable state' });

    const Job = require('../../models/Job');
    const job = await Job.findById(instance.jobId);
    if (!job || job.status !== 'ACTIVE') {
      return res.status(400).json({ message: 'Cannot submit results for a job that is on hold or cancelled' });
    }

    instance.results = results;
    if (testingPeriod) {
      instance.testingPeriod = {
        startDate: testingPeriod.startDate || null,
        endDate: testingPeriod.endDate || null
      };
    }
    await instance.save();

    if (req.app.get('io')) {
      req.app.get('io').emit('PARAM_SAVED', {
        instanceId: instance._id,
        jobId: instance.jobId,
        department: instance.department,
        paramResults: instance.results.map(r => ({
          parameterId: r.parameterId,
          isSaved: r.isSaved,
          value: r.value,
          testMethod: r.testMethod
        }))
      });
    }

    res.json(instance);
  } catch (err) {
    return handleRouteError(res, req, err, 'Error saving progress');
  }
});

// ASSISTANT fills in results and submits for HEAD review
router.put('/instances/:id/results', protect, authorize('ASSISTANT'), async (req, res) => {
  try {
    const { results, testingPeriod } = req.body;
    const instance = await TestInstance.findOne({ _id: req.params.id, assignedTo: req.user._id });

    if (!instance) return res.status(404).json({ message: 'Test not found or not assigned to you' });
    if (instance.status !== 'PENDING') return res.status(400).json({ message: 'Test is not in a submittable state' });

    const Job = require('../../models/Job');
    const job = await Job.findById(instance.jobId);
    if (!job || job.status !== 'ACTIVE') {
      return res.status(400).json({ message: 'Cannot submit results for a job that is on hold or cancelled' });
    }

    instance.results = results;
    if (testingPeriod) {
      instance.testingPeriod = {
        startDate: testingPeriod.startDate || null,
        endDate: testingPeriod.endDate || null
      };
    }
    // Move to HEAD review: NOT completed yet
    instance.status = 'PENDING_HEAD_REVIEW';
    instance.submittedAt = new Date();
    // Clear previousResults since this is a fresh submission
    instance.previousResults = [];

    await instance.save();

    // Delete the 'New Test Assigned' or 'Job Reassigned' notification for the assistant
    await Notification.deleteMany({
      recipient: req.user._id,
      relatedInstanceId: instance._id,
      $or: [{ title: 'New Test Assigned' }, { title: 'Job Reassigned' }]
    });

    // Notify HEAD for review
    await createNotification({
      recipient: instance.createdBy,
      type: 'ACTION_REQUIRED',
      title: 'Review Required',
      message: `Analyst has submitted results for test ${instance.testCode}. Pending your review.`,
      relatedJobId: instance.jobId,
      relatedInstanceId: instance._id,
      link: '/head/review'
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('TEST_SUBMITTED', {
        instanceId: instance._id,
        jobId: instance.jobId,
        department: instance.department
      });
    }

    const relatedJob = await Job.findById(instance.jobId).select('jobCode');
    const cleanCode = relatedJob?.jobCode || instance.testCode.replace(/-[0-9]+[a-z]?(-v[0-9]+)?$/, '');

    audit('TEST_RESULTS_SUBMITTED', {
      req,
      message: `Results submitted for Job ${cleanCode} by ${req.user.name || 'Analyst'}`,
      target: {
        model: 'Job',
        documentId: (instance.jobId || instance._id).toString(),
        identifier: cleanCode,
        department: instance.department || null
      }
    });

    res.json(instance);
  } catch (err) {
    return handleRouteError(res, req, err, 'Error updating results');
  }
});

// HEAD reviews an instance: APPROVE (→ COMPLETED) or REASSIGN (→ PENDING)
router.put('/instances/:id/review', protect, authorize('HEAD'), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid test instance ID' });
    }

    const { action, note, selectedParams } = req.body;
    // selectedParams: [{ parameterId, assignedTo }] — only for REASSIGN with selective params
    if (!['APPROVE', 'REASSIGN'].includes(action)) {
      return res.status(400).json({ message: 'Invalid action. Must be APPROVE or REASSIGN.' });
    }
    if (selectedParams !== undefined && !Array.isArray(selectedParams)) {
      return res.status(400).json({ message: 'selectedParams must be an array' });
    }

    let instance = await TestInstance.findOne({ _id: req.params.id, createdBy: req.user._id });
    if (!instance) return res.status(404).json({ message: 'Instance not found or not yours to review' });
    if (instance.status !== 'PENDING_HEAD_REVIEW') {
      return res.status(400).json({ message: 'Instance is not awaiting HEAD review' });
    }

    const reviewEntry = {
      action,
      by: req.user._id,
      role: 'HEAD',
      note: note || ''
    };

    if (action === 'APPROVE') {
      const prevState = {
        status: instance.status,
        completedAt: instance.completedAt || null,
        retestOnly: Array.isArray(instance.retestOnly) ? [...instance.retestOnly] : [],
        reviewHistory: (instance.reviewHistory || []).map(r => (r.toObject ? r.toObject() : { ...r }))
      };

      const completedAt = new Date();
      const updatedInstance = await TestInstance.findOneAndUpdate(
        { _id: instance._id, createdBy: req.user._id, status: 'PENDING_HEAD_REVIEW' },
        {
          $set: { status: 'COMPLETED', completedAt, retestOnly: [] },
          $push: { reviewHistory: reviewEntry }
        },
        { new: true }
      );
      if (!updatedInstance) {
        return res.status(400).json({ message: 'Instance is not awaiting HEAD review' });
      }
      instance = updatedInstance;

      // Sync parent Job completion + ULR; roll back instance if Job persistence fails
      try {
        await syncJobCompletionOnApproval(instance, req.user);
      } catch (jobErr) {
        try {
          await TestInstance.findByIdAndUpdate(instance._id, {
            $set: {
              status: prevState.status,
              completedAt: prevState.completedAt,
              retestOnly: prevState.retestOnly,
              reviewHistory: prevState.reviewHistory
            }
          });
        } catch (rollbackErr) {
          console.error('Failed to rollback TestInstance after Job save failure:', rollbackErr);
        }
        throw jobErr;
      }

      await notifyAdminOfficers({
        type: 'SUCCESS',
        title: 'Report Generated',
        message: `Department Head has approved test ${instance.testCode}. Report generated.`,
        relatedJobId: instance.jobId,
        relatedInstanceId: instance._id,
        link: '/admin-officer/audit'
      });
      
      await notifyAdmins({
        type: 'SUCCESS',
        title: 'Report Generated',
        message: `Test ${instance.testCode} has been finalized by Department Head.`,
        relatedJobId: instance.jobId,
        relatedInstanceId: instance._id
      });
    } else {
      // REASSIGN flow
      instance.reviewHistory.push(reviewEntry);
      instance.previousResults = instance.results.map(r => ({ ...(r.toObject ? r.toObject() : r) }));

      if (selectedParams && selectedParams.length > 0) {
        // ── Selective reassignment ──
        const selectedParamIds = selectedParams.map(sp => sp.parameterId);
        const originalAssigneeId = instance.assignedTo ? instance.assignedTo.toString() : '';

        // Group selected params by target analyst
        const byAnalyst = {};
        for (const sp of selectedParams) {
          const targetId = sp.assignedTo || originalAssigneeId;
          if (!targetId) {
            return res.status(400).json({ message: 'Target analyst is required for reassignment' });
          }
          if (!byAnalyst[targetId]) byAnalyst[targetId] = [];
          byAnalyst[targetId].push(sp.parameterId);
        }

        const uniqueAnalysts = Object.keys(byAnalyst);

        // Check if all selected params go to the original analyst (simple case)
        if (uniqueAnalysts.length === 1 && uniqueAnalysts[0] === originalAssigneeId) {
          // Simple case: same analyst, just mark retestOnly and wipe selected param values
          instance.retestOnly = selectedParamIds;
          instance.results = instance.results.map(r => {
            const obj = r.toObject ? r.toObject() : r;
            if (selectedParamIds.includes(obj.parameterId.toString())) {
              return { ...obj, isSaved: false };
            }
            return obj; // keep approved values intact
          });
          instance.status = 'PENDING';
          await instance.save();

          await createNotification({
            recipient: instance.assignedTo,
            type: 'WARNING',
            title: 'Partial Retest Required',
            message: `${selectedParamIds.length} parameter(s) in test ${instance.testCode} need retesting.`,
            relatedJobId: instance.jobId,
            relatedInstanceId: instance._id,
            link: '/assistant'
          });
        } else {
          // Complex case: multiple analysts
          // The original instance keeps the params assigned to the original analyst (if any)
          const originalAnalystParams = byAnalyst[originalAssigneeId] || [];
          
          if (originalAnalystParams.length > 0) {
            // Original analyst retests some params
            instance.retestOnly = originalAnalystParams;
            // REMOVE params going to other analysts from results entirely (don't wipe in-place).
            // Wiping leaves them in the array — frontend shows non-retestOnly params as 'Approved',
            // and HEAD's review card shows an empty row for them. Filtering is the correct fix.
            instance.results = instance.results
              .filter(r => {
                const obj = r.toObject ? r.toObject() : r;
                const paramId = obj.parameterId.toString();
                // Keep only: params going back to original analyst OR params not selected at all
                if (selectedParamIds.includes(paramId) && !originalAnalystParams.includes(paramId)) {
                  return false; // going to another analyst — remove entirely
                }
                return true;
              })
              .map(r => {
                const obj = r.toObject ? r.toObject() : r;
                if (originalAnalystParams.includes(obj.parameterId.toString())) {
                  // Param stays with original analyst — reset isSaved for retest
                  return { ...obj, isSaved: false };
                }
                return obj; // not selected for reassign — keep approved values intact
              });
            instance.status = 'PENDING';
            await instance.save();

            await createNotification({
              recipient: instance.assignedTo,
              type: 'WARNING',
              title: 'Partial Retest Required',
              message: `${originalAnalystParams.length} parameter(s) in test ${instance.testCode} need retesting.`,
              relatedJobId: instance.jobId,
              relatedInstanceId: instance._id,
              link: '/assistant'
            });
          } else {
            // Original analyst has no params to retest—remove reassigned params from their results
            // so the HEAD's review card shows only the remaining (non-reassigned) params.
            instance.retestOnly = [];
            instance.results = instance.results.filter(r => {
              const obj = r.toObject ? r.toObject() : r;
              return !selectedParamIds.includes(obj.parameterId.toString());
            });

            if (instance.results.length === 0) {
              // All of A's params were sent to other analysts—nothing left for HEAD to review on this instance.
              // Auto-approve: mark COMPLETED so it doesn’t block the job's completion check.
              instance.status = 'COMPLETED';
              instance.completedAt = new Date();
            }
            // If results remain, keep PENDING_HEAD_REVIEW so HEAD sees the card
            // with only the surviving params and can explicitly approve them.
            await instance.save();
          }

          // Create or update instances for other analysts
          const transferSummaries = [];
          for (const [analystId, paramIds] of Object.entries(byAnalyst)) {
            if (analystId === originalAssigneeId) continue; // already handled above

            // Build wiped results for these params (from previousResults snapshot)
            const analystResults = instance.previousResults
              .filter(r => paramIds.includes(r.parameterId.toString()))
              .map(r => {
                const obj = r.toObject ? r.toObject() : r;
                return {
                  ...obj,
                  value: '',
                  testMethod: '',
                  isSaved: false,
                  assignedTo: analystId
                };
              });

            // ── Check if this analyst already has an active instance for this job ──
            const existingInstance = await TestInstance.findOne({
              jobId: instance.jobId,
              assignedTo: analystId,
              status: { $in: ['PENDING', 'PENDING_HEAD_REVIEW'] }
            });

            if (existingInstance) {
              // ── Merge: inject new params into the existing instance ──
              const existingParamIds = new Set(existingInstance.results.map(r => r.parameterId.toString()));

              // Add new params to results if not already present
              for (const result of analystResults) {
                if (!existingParamIds.has(result.parameterId.toString())) {
                  existingInstance.results.push(result);
                }
              }

              // retestOnly logic — add new params to retestOnly when:
              //   (a) B already submitted (PENDING_HEAD_REVIEW): existing submitted work stays Approved,
              //       only new params need re-doing.
              //   (b) B is a sub-instance from a prior split (retestOnly is already non-empty):
              //       the existing retestOnly already scopes which params are editable;
              //       new params must be added to retestOnly or they'll falsely show as Approved.
              // If B is a fresh PENDING instance with retestOnly=[], leave it untouched so
              //   all params (old + new) remain editable — adding retestOnly would wrongly
              //   mark B's own unsaved params as Approved.
              if (existingInstance.status === 'PENDING_HEAD_REVIEW' || existingInstance.retestOnly.length > 0) {
                const existingRetestIds = new Set(existingInstance.retestOnly.map(id => id.toString()));
                for (const paramId of paramIds) {
                  if (!existingRetestIds.has(paramId.toString())) {
                    existingInstance.retestOnly.push(paramId);
                  }
                }
              }

              // Pull back to PENDING (B must save the new params before submitting again)
              existingInstance.status = 'PENDING';

              existingInstance.reviewHistory.push({
                action: 'REASSIGN_MERGED',
                by: req.user._id,
                role: 'HEAD',
                note: `${paramIds.length} ${paramIds.length === 1 ? 'Parameter' : 'Parameters'} added from ${instance.testCode.split('-')[0]}`
              });

              await existingInstance.save();
              transferSummaries.push(`${paramIds.length} parameter(s) transferred to ${existingInstance.testCode}`);

              await createNotification({
                recipient: analystId,
                type: 'WARNING',
                title: 'Additional Params Assigned',
                message: `${paramIds.length} additional parameter(s) have been added to your existing test for job ${instance.testCode.split('-')[0]}.`,
                relatedJobId: instance.jobId,
                relatedInstanceId: existingInstance._id,
                link: '/assistant'
              });
            } else {
              // ── No existing instance — generate a clean letter-suffix test code ──
              // Strip the trailing letter from the parent test code to get the dept-base.
              // e.g. "2607031609-2a" → "2607031609-2"
              // Then count all instances whose code starts with that base to find the next letter.
              const deptBase = instance.testCode.replace(/[a-z]$/, '');
              const existingCount = await TestInstance.countDocuments({
                jobId: instance.jobId,
                testCode: { $regex: `^${deptBase.replace(/-/g, '\\-')}[a-z]` }
              });
              // existingCount=1 → next is 'b' (charCode 98), =2 → 'c', etc.
              const newLetter = String.fromCharCode(97 + existingCount);
              const newTestCode = `${deptBase}${newLetter}`;

              const subInstance = new TestInstance({
                jobId: instance.jobId,
                testCode: newTestCode,
                clientName: instance.clientName,
                deadline: instance.deadline,
                assignedTo: analystId,
                department: instance.department || (instance.testCode?.includes('-1') ? 'micro' : 'chemical'),
                status: 'PENDING',
                results: analystResults,
                retestOnly: paramIds,
                reviewHistory: [],
                createdBy: req.user._id,
                version: instance.version,
                parentInstanceId: instance._id
              });
              await subInstance.save();
              transferSummaries.push(`${paramIds.length} parameter(s) transferred to ${newTestCode}`);

              await createNotification({
                recipient: analystId,
                type: 'WARNING',
                title: 'Parameters Assigned',
                message: `You have been assigned ${paramIds.length} parameter(s) on test ${newTestCode}.`,
                relatedJobId: instance.jobId,
                relatedInstanceId: subInstance._id,
                link: '/assistant'
              });
            }
          }

          if (transferSummaries.length > 0) {
            const lastEntry = instance.reviewHistory[instance.reviewHistory.length - 1];
            if (lastEntry && lastEntry.action === 'REASSIGN') {
              if (originalAnalystParams.length === 0) {
                lastEntry.note = transferSummaries.join(', ');
              } else {
                lastEntry.note = `${originalAnalystParams.length} parameter(s) retained for retest, ${transferSummaries.join(', ')}`;
              }
            }
            await instance.save();
          }
        }
      } else {
        // ── Legacy: full reassignment (preserve values) ──
        instance.retestOnly = [];
        instance.results = instance.results.map(r => {
          const obj = r.toObject ? r.toObject() : r;
          return {
            ...obj,
            isSaved: false
          };
        });
        instance.status = 'PENDING';
        await instance.save();

        await createNotification({
          recipient: instance.assignedTo,
          type: 'WARNING',
          title: 'Job Reassigned',
          message: `Your results for test ${instance.testCode} were rejected by HEAD. Please revise.`,
          relatedJobId: instance.jobId,
          relatedInstanceId: instance._id,
          link: '/assistant'
        });
      }

      await notifyAdminOfficers({
        type: 'INFO',
        title: 'Job Reassigned by HEAD',
        message: `HEAD rejected results for test ${instance.testCode} and sent it back for retesting.`,
        relatedJobId: instance.jobId,
        relatedInstanceId: instance._id
      });
    }

    if (req.app.get('io')) {
      req.app.get('io').emit('TEST_REVIEWED');
    }

    const relatedJob = await Job.findById(instance.jobId).select('jobCode');
    const cleanCode = relatedJob?.jobCode || instance.testCode.replace(/-[0-9]+[a-z]?(-v[0-9]+)?$/, '');

    audit('TEST_REVIEWED', {
      req,
      message: `Job ${cleanCode} results ${action.toLowerCase() === 'approve' ? 'approved' : 'reassigned'} by ${req.user.name || 'Head'}`,
      target: {
        model: 'Job',
        documentId: (instance.jobId || instance._id).toString(),
        identifier: cleanCode,
        department: instance.department || null
      }
    });

    res.json(instance);
  } catch (err) {
    return handleRouteError(res, req, err, 'Error processing review');
  }
});



// ADMIN_OFFICER reopens a completed instance
router.post('/instances/:id/reopen', protect, authorize('ADMIN_OFFICER'), async (req, res) => {
  try {
    const { reopenNote, assignedHeadId } = req.body;
    if (!reopenNote) return res.status(400).json({ message: 'Reopen note is required' });

    const instance = await TestInstance.findById(req.params.id);
    if (!instance) return res.status(404).json({ message: 'Instance not found' });
    if (instance.status !== 'COMPLETED') {
      return res.status(400).json({ message: 'Only completed instances can be reopened' });
    }

    // Mark old instance as REOPENED
    instance.status = 'REOPENED';
    instance.reopenNote = reopenNote;
    instance.reopenedBy = req.user._id;
    await instance.save();

    // Reset Job distribution status to PENDING and store reopenInfo
    const job = await Job.findById(instance.jobId);
    if (job) {
      // Determine which department this instance belongs to
      const dept = ['micro', 'chemical'].find(d => {
        return job.distribution[d]?.required &&
          String(job.distribution[d]?.assignedTo) === String(instance.createdBy);
      });

      if (dept) {
        job.distribution[dept].status = 'PENDING';
        job.distribution[dept].reopenInfo = {
          parentInstanceId: instance._id,
          parentVersion: instance.version,
          note: reopenNote
        };
        // Optionally change the assigned HEAD
        if (assignedHeadId) {
          job.distribution[dept].assignedTo = assignedHeadId;
        }
        await job.save();
      }
    }

    res.json({ message: 'Job reopened successfully', reopenedInstance: instance });
  } catch (err) {
    return handleRouteError(res, req, err, 'Error reopening instance');
  }
});

// Get version history for an instance (walk the parentInstanceId chain)
router.get('/instances/:id/history', protect, async (req, res) => {
  try {
    const versions = [];
    let currentId = req.params.id;

    // Start from the requested instance and walk backwards
    while (currentId) {
      const inst = await TestInstance.findById(currentId)
        .populate('blueprintId', 'name')
        .populate('assignedTo', 'name')
        .populate('createdBy', 'name department')
        .populate('reviewHistory.by', 'name')
        .populate('reopenedBy', 'name');
      if (!inst) break;
      versions.push(inst);
      currentId = inst.parentInstanceId;
    }

    // Also check if there are newer versions pointing to this instance
    let newerVersionId = req.params.id;
    while (true) {
      const newer = await TestInstance.findOne({ parentInstanceId: newerVersionId })
        .populate('blueprintId', 'name')
        .populate('assignedTo', 'name')
        .populate('createdBy', 'name department')
        .populate('reviewHistory.by', 'name')
        .populate('reopenedBy', 'name');
      if (!newer) break;
      versions.unshift(newer); // Add newer versions at the front
      newerVersionId = newer._id;
    }

    // Sort by version descending (newest first)
    versions.sort((a, b) => b.version - a.version);

    res.json(versions);
  } catch (err) {
    return handleRouteError(res, req, err, 'Error fetching version history');
  }
});

module.exports = router;
