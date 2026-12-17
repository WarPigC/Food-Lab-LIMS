const express = require('express');
const router = express.Router();
const Job = require('../../models/Job');
const TestInstance = require('../../models/TestInstance');
const SampleTransfer = require('../../models/SampleTransfer');
const User = require('../../models/User');
const { protect } = require('../../middlewares/authMiddleware');
const { authorize } = require('../../middlewares/roleMiddleware');
const { createNotification, notifyAdminOfficers, notifyAdmins } = require('../../utils/notifier');
const { audit } = require('../../utils/auditLogger');
const { isSampleHandoverRequired } = require('../../utils/sampleUtils');
const { isJobFullyTested, normalizeLegacySpecialProfiles } = require('../../utils/ulrService');
const { parseNablScope } = require('../../utils/parameterUtils');
const { isLegacyReviewEligible, isJobCompletedState } = require('../../config/reviewConfig');
const {
  syncGlobalParameterScopes,
  migrateSwappedParametersAndResults,
  convertEmptyHybridSibling
} = require('../../utils/hybridReviewHelper');

// Return Job to Officer (HEAD only)
// PUT — Head approves the job during joint review
router.put('/:id/approve-review', protect, authorize('HEAD'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    const dept = req.user.department ? req.user.department.toLowerCase() : '';
    const myDept = (dept === 'chemical') ? 'chemical' : 'micro';
    const otherDept = myDept === 'micro' ? 'chemical' : 'micro';

    if (!job.distribution[myDept] || job.distribution[myDept].status !== 'PENDING_REVIEW') {
      return res.status(400).json({ message: 'Job is not pending your review' });
    }

    job.headApproval[myDept] = true;
    job.distribution[myDept].status = 'REVIEW_APPROVED';

    // CHECK UNLOCK (universal for single and multi-dept)
    const isMultiDept = job.distribution.micro.required && job.distribution.chemical.required;
    const otherApproved = job.headApproval[otherDept] === true || !job.distribution[otherDept].required;

    // If all required departments for THIS job have approved:
    if (otherApproved) {
      if (job.distribution.micro.required) job.distribution.micro.status = 'PENDING';
      if (job.distribution.chemical.required) job.distribution.chemical.status = 'PENDING';
      
      const handoverNeeded = isSampleHandoverRequired(job);
      if (!handoverNeeded) {
        job.sampleTransferState = 'NOT_REQUIRED';
      } else if (!job.siblingJobId) {
        job.sampleTransferState = 'PENDING_TRANSFER';
      } else {
        // Hybrid sync logic: Transfer unlock requires ALL siblings to be fully approved
        const sibling = await Job.findById(job.siblingJobId);
        if (sibling) {
          const siblingFullyApproved = (!sibling.distribution.micro.required || sibling.headApproval.micro === true) &&
                                       (!sibling.distribution.chemical.required || sibling.headApproval.chemical === true);
          
          if (siblingFullyApproved) {
            job.sampleTransferState = 'PENDING_TRANSFER';
            // Unlock sibling if it was also waiting AND handover is required
            const siblingHandoverNeeded = isSampleHandoverRequired(sibling);
            if (siblingHandoverNeeded && (sibling.distribution.micro.status === 'PENDING' || sibling.distribution.chemical.status === 'PENDING')) {
              sibling.sampleTransferState = 'PENDING_TRANSFER';
              await sibling.save();
            }
          } else {
            // Sibling not ready yet, keep this one waiting
            job.sampleTransferState = 'PENDING_APPROVAL';
          }
        } else {
          job.sampleTransferState = 'PENDING_TRANSFER'; // fallback if no sibling found
        }
      }
    }

    job.history.push({
      action: 'REVIEW_APPROVED',
      by: req.user._id,
      note: `${myDept.toUpperCase()} HEAD approved job details.`
    });

    await job.save();

    audit('JOB_REVIEW_APPROVED', {
      req,
      message: `Job ${job.jobCode} approved by ${req.user.name || `${myDept.toUpperCase()} Head`}`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode, department: myDept }
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json(job);
  } catch (error) {
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

router.post('/:id/return', protect, authorize('HEAD'), async (req, res) => {
  try {
    const { department, note } = req.body; // 'micro' or 'chemical'
    if (!department || !note) {
      return res.status(400).json({ message: 'Department and note are required' });
    }

    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    if (!job.distribution[department]) {
      return res.status(400).json({ message: 'Invalid department' });
    }

    if (!['PENDING', 'PENDING_REVIEW', 'REVIEW_APPROVED'].includes(job.distribution[department].status)) {
      return res.status(400).json({ message: 'Job cannot be returned at this stage' });
    }

    job.distribution[department].status = 'RETURNED';

    // Reset approval tracking and transfer state
    job.headApproval = { micro: false, chemical: false };
    job.sampleTransferState = 'NOT_REQUIRED';

    // If it's a multi-department job in the joint review phase, force both to RETURNED
    if (job.distribution.micro.required && job.distribution.chemical.required) {
      if (['PENDING_REVIEW', 'REVIEW_APPROVED', 'RETURNED'].includes(job.distribution.micro.status) ||
        ['PENDING_REVIEW', 'REVIEW_APPROVED', 'RETURNED'].includes(job.distribution.chemical.status)) {
        job.distribution.micro.status = 'RETURNED';
        job.distribution.chemical.status = 'RETURNED';
      }
    }

    job.history.push({
      action: 'RETURNED_TO_OFFICER',
      by: req.user._id,
      note: note
    });

    await job.save();

    audit('JOB_RETURNED', {
      req,
      message: `Job ${job.jobCode} returned by ${department.toUpperCase()} Head; Reason: ${note}`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode, department }
    });

    // Notification to Admin Officer
    await notifyAdminOfficers({
      type: 'WARNING',
      title: 'Job Returned',
      message: `Job ${job.jobCode} was returned by ${department.toUpperCase()} HEAD. Reason: ${note}`,
      relatedJobId: job._id,
      link: '/admin-officer/jobs'
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_RETURNED');
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Job returned successfully', job });
  } catch (error) {
    res.status(500).json({ message: 'Error returning job', error: error.message });
  }
});

// Spawn a Child Retest Job (ADMIN_OFFICER only)
router.post('/:id/retest', protect, authorize('ADMIN_OFFICER'), async (req, res) => {
  try {
    const parentJob = await Job.findById(req.params.id);
    if (!parentJob) return res.status(404).json({ message: 'Job not found' });

    const rootJobId = parentJob.isRetest ? parentJob.parentJobId : parentJob._id;
    if (!rootJobId) {
      console.error('RETEST ERROR: Missing rootJobId for parentJob', parentJob._id);
      return res.status(400).json({ message: 'Invalid job lineage: Missing parent ID' });
    }
    const rootJob = await Job.findById(rootJobId);
    if (!rootJob) {
      console.error('RETEST ERROR: Root job not found for ID', rootJobId);
      return res.status(404).json({ message: 'Root job not found for this retest' });
    }

    const retestCount = await Job.countDocuments({ parentJobId: rootJobId });
    const retestNumber = retestCount + 1;
    const jobCode = `${rootJob.jobCode}-retest-${retestNumber}`;

    const { customer, sample, compliance, parameters, groupMetadata, specialProfiles, pesticidePanel, reopenReason } = req.body;

    const activeSpecialProfiles = specialProfiles || (pesticidePanel?.enabled ? { waterIso10500: { enabled: false, variant: null }, pesticides: true, fattyAcids: { enabled: false, variant: null } } : { waterIso10500: { enabled: false, variant: null }, pesticides: false, fattyAcids: { enabled: false, variant: null } });
    const isWaterActive = typeof activeSpecialProfiles?.waterIso10500 === 'object' ? Boolean(activeSpecialProfiles?.waterIso10500?.enabled) : Boolean(activeSpecialProfiles?.waterIso10500);
    const isSpecialChem = Boolean(activeSpecialProfiles?.pesticides || isWaterActive || activeSpecialProfiles?.fattyAcids?.enabled);

    if (!parameters || (!Array.isArray(parameters) && !isSpecialChem)) {
      return res.status(400).json({ message: 'Parameters or Special Profiles are required for retest' });
    }

    const hasMicro = parameters && parameters.some(p => p.type && p.type.toLowerCase() === 'micro');
    const hasChemical = (parameters && parameters.some(p => p.type && p.type.toLowerCase() !== 'micro')) || isSpecialChem;

    const job = new Job({
      jobCode,
      sampleSerial: rootJob.sampleSerial,
      clientName: customer?.customer_name || 'N/A',
      totalSampleVolume: parseFloat(sample.sample_quantity) || 0,
      customer,
      sample,
      compliance,
      parameters: parameters || [],
      groupMetadata,
      specialProfiles: activeSpecialProfiles,
      distribution: {
        micro: { required: hasMicro, status: 'PENDING' },
        chemical: { required: hasChemical, status: 'PENDING' }
      },
      createdBy: req.user._id,
      isRetest: true,
      parentJobId: rootJobId,
      reopenReason: reopenReason,
      retestNumber: retestNumber
    });

    await job.save();

    // Mark parent job's completed instances as REOPENED to trigger timeline UI changes
    await TestInstance.updateMany(
      { jobId: parentJob._id, status: 'COMPLETED' },
      { $set: { status: 'REOPENED', reopenNote: reopenReason, reopenedBy: req.user._id } }
    );

    // Notifications
    if (hasMicro) {
      const microHeads = await User.find({ role: 'HEAD', department: { $regex: /^micro/i } });
      for (const head of microHeads) {
        await createNotification({ recipient: head._id, type: 'ACTION_REQUIRED', title: 'Retest Available', message: `Job ${jobCode} requires MICRO retest.`, relatedJobId: job._id, link: '/head/dispatcher' });
      }
    }
    if (hasChemical) {
      const chemicalHeads = await User.find({ role: 'HEAD', department: { $regex: /^(chemical|chemical)$/i } });
      for (const head of chemicalHeads) {
        await createNotification({ recipient: head._id, type: 'ACTION_REQUIRED', title: 'Retest Available', message: `Job ${jobCode} requires CHEMICAL retest.`, relatedJobId: job._id, link: '/head/dispatcher' });
      }
    }

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_RETEST_INITIATED');
    }

    res.status(201).json(job);
  } catch (error) {
    console.error('RETEST ERROR:', error);
    res.status(500).json({
      message: 'Error creating retest job',
      error: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// Place a job on hold
router.put('/:id/hold', protect, authorize('ADMIN_OFFICER', 'ADMIN'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });
    
    if (job.status === 'CANCELLED') {
      return res.status(400).json({ message: 'Cannot hold a cancelled job.' });
    }
    if (['REVIEW', 'COMPLETED'].includes(job.status) || isJobCompletedState(job)) {
      return res.status(400).json({ message: 'Cannot hold a job that is in review or completed.' });
    }
    if (job.status === 'ON_HOLD') {
      return res.status(400).json({ message: 'Job is already on hold.' });
    }

    const { holdReason } = req.body;
    if (!holdReason || holdReason.trim().length === 0) {
      return res.status(400).json({ message: 'A hold reason is required.' });
    }

    job.status = 'ON_HOLD';
    job.holdReason = holdReason;
    job.heldAt = new Date();
    job.heldBy = req.user._id;

    job.history.push({
      action: 'HELD',
      by: req.user._id,
      note: `Job placed on hold: ${holdReason}`
    });

    // Clear ULR slot reservation if any
    if (job.reservedUlrSlot) {
      job.reservedUlrSlot = null;
      job.reservedUlrYear = null;
    }

    await job.save();

    // Sibling hold logic
    if (job.siblingJobId) {
      const sibling = await Job.findById(job.siblingJobId);
      if (sibling && sibling.status !== 'ON_HOLD' && sibling.status !== 'CANCELLED') {
        sibling.status = 'ON_HOLD';
        sibling.holdReason = holdReason;
        sibling.heldAt = new Date();
        sibling.heldBy = req.user._id;
        
        sibling.history.push({
          action: 'HELD',
          by: req.user._id,
          note: `Job placed on hold: ${holdReason} (Synced from sibling job)`
        });
        
        if (sibling.reservedUlrSlot) {
          sibling.reservedUlrSlot = null;
          sibling.reservedUlrYear = null;
        }
        
        await sibling.save();
        
        audit('JOB_HELD', {
          req,
          message: `Job ${sibling.jobCode} placed on hold (sync)`,
          target: { model: 'Job', documentId: sibling._id.toString(), identifier: sibling.jobCode }
        });
        
        if (req.app.get('io')) {
          req.app.get('io').emit('JOB_HELD', { jobId: sibling._id });
        }
      }
    }

    audit('JOB_HELD', {
      req,
      message: `Job ${job.jobCode} placed on hold`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode }
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_HELD', { jobId: job._id });
    }

    res.json({ message: 'Job successfully placed on hold', job });
  } catch (error) {
    res.status(500).json({ message: 'Error holding job', error: error.message });
  }
});

// Cancel a job (Soft Delete)
router.put('/:id/cancel', protect, authorize('ADMIN_OFFICER', 'ADMIN'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    if (job.status === 'CANCELLED') {
      return res.status(400).json({ message: 'Job is already cancelled' });
    }
    if (['REVIEW', 'COMPLETED'].includes(job.status) || isJobCompletedState(job)) {
      return res.status(400).json({ message: 'Cannot cancel a job that is in review or completed.' });
    }

    job.status = 'CANCELLED';
    job.cancelledAt = new Date();
    job.cancelledBy = req.user._id;
    job.history.push({
      action: 'UPDATED',
      by: req.user._id,
      note: 'Job was cancelled.'
    });

    await job.save();

    audit('JOB_CANCELLED', {
      req,
      message: `Job ${job.jobCode} cancelled`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode }
    });

    // Cascade cancellation to any generated tasks or transfers
    await TestInstance.updateMany({ jobId: job._id }, { status: 'CANCELLED' });
    await SampleTransfer.updateMany({ jobId: job._id }, { status: 'CANCELLED' });

    // If it has a sibling job (hybrid), cancel it too to keep them in sync
    if (job.siblingJobId) {
      const sibling = await Job.findById(job.siblingJobId);
      if (sibling && sibling.status !== 'CANCELLED') {
        sibling.status = 'CANCELLED';
        sibling.cancelledAt = new Date();
        sibling.cancelledBy = req.user._id;
        sibling.history.push({
          action: 'UPDATED',
          by: req.user._id,
          note: 'Sibling job was cancelled.'
        });
        await sibling.save();

        audit('JOB_CANCELLED', {
          req,
          message: `Sibling job ${sibling.jobCode} auto-cancelled`,
          target: { model: 'Job', documentId: sibling._id.toString(), identifier: sibling.jobCode }
        });
        
        await TestInstance.updateMany({ jobId: sibling._id }, { status: 'CANCELLED' });
        await SampleTransfer.updateMany({ jobId: sibling._id }, { status: 'CANCELLED' });
      }
    }

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_CANCELLED');
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Job successfully cancelled', job });
  } catch (error) {
    res.status(500).json({ message: 'Error cancelling job', error: error.message });
  }
});

// Approve Parameter Amendment and Assign to Analysts (HEAD, ADMIN)
router.post('/:id/approve-amendment', protect, authorize('HEAD', 'ADMIN'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    if (job.pendingParamAmendments?.status !== 'PENDING_HEAD_REVIEW') {
      return res.status(400).json({ message: 'No pending parameter amendments to approve' });
    }

    const { assignments } = req.body;
    if (!assignments || !Array.isArray(assignments) || assignments.length === 0) {
      return res.status(400).json({ message: 'Assignments are required for all amended parameters' });
    }

    const stagedParams = job.pendingParamAmendments.parameters || [];
    const assignmentMap = new Map();
    for (const a of assignments) {
      assignmentMap.set(a.parameterId.toString(), a.analystId);
    }

    // Verify all staged parameters have an analyst assigned
    for (const sp of stagedParams) {
      const spId = (sp.parameterId || sp._id).toString();
      if (!assignmentMap.get(spId)) {
        return res.status(400).json({ message: `Analyst assignment missing for parameter: ${sp.name}` });
      }
    }

    // 1. Merge staged params into job.parameters
    for (const sp of stagedParams) {
      const exists = job.parameters.some(p => (p.parameterId || p._id).toString() === (sp.parameterId || sp._id).toString());
      if (!exists) {
        job.parameters.push(sp);
      }
    }

    // 2. Group assignments by analystId
    const byAnalyst = {};
    for (const sp of stagedParams) {
      const spId = (sp.parameterId || sp._id).toString();
      const analystId = assignmentMap.get(spId);
      if (!byAnalyst[analystId]) byAnalyst[analystId] = [];
      byAnalyst[analystId].push(sp);
    }

    // 3. For each analyst, append to their existing TestInstance or create a new sub-instance
    for (const [analystId, params] of Object.entries(byAnalyst)) {
      const paramIds = params.map(p => (p.parameterId || p._id).toString());
      const firstParamType = (params[0].type || '').toLowerCase();
      const deptName = firstParamType === 'micro' ? 'micro' : 'chemical';

      // Look for active instance for this analyst on this job
      const existingInstance = await TestInstance.findOne({
        jobId: job._id,
        assignedTo: analystId,
        status: { $in: ['PENDING', 'PENDING_HEAD_REVIEW'] }
      });

      const newResults = params.map(p => ({
        parameterId: (p.parameterId || p._id).toString(),
        name: p.name,
        value: '',
        unit: p.unit,
        isSaved: false,
        testMethod: '',
        specification: p.specification || ''
      }));

      const paramNames = params.map(p => p.name).filter(Boolean).join(', ');
      const amendmentNote = paramNames ? `${paramNames} added` : `${params.length} parameter(s) added`;

      if (existingInstance) {
        // Prevent parameter duplication: check both parameterId and normalized name
        const existingParamIds = new Set(existingInstance.results.map(r => (r.parameterId || r._id)?.toString()));
        const existingNames = new Set(existingInstance.results.map(r => (r.name || '').toLowerCase().trim()).filter(Boolean));

        const uniqueResults = newResults.filter(r =>
          !existingParamIds.has((r.parameterId || r._id)?.toString()) &&
          !existingNames.has((r.name || '').toLowerCase().trim())
        );

        if (uniqueResults.length > 0) {
          existingInstance.results.push(...uniqueResults);

          const addedParamIds = uniqueResults.map(r => (r.parameterId || r._id)?.toString());

          // If instance was in PENDING_HEAD_REVIEW (analyst had submitted), pull status back
          // to PENDING so analyst can input results, and add new params to retestOnly to preserve submitted work
          if (existingInstance.status === 'PENDING_HEAD_REVIEW' || (existingInstance.retestOnly && existingInstance.retestOnly.length > 0)) {
            const currentRetest = new Set((existingInstance.retestOnly || []).map(id => id.toString()));
            for (const pid of addedParamIds) {
              currentRetest.add(pid);
            }
            existingInstance.retestOnly = Array.from(currentRetest);
            existingInstance.status = 'PENDING';
          }

          existingInstance.reviewHistory.push({
            action: 'AMENDMENT_MERGED',
            by: req.user._id,
            role: 'HEAD',
            note: amendmentNote,
            date: new Date()
          });
          await existingInstance.save();

          // Subtle info notification to analyst
          await createNotification({
            recipient: analystId,
            type: 'INFO',
            title: 'Task Updated',
            message: `Task ${existingInstance.testCode} updated: ${uniqueResults.length === 1 ? 'a parameter was added' : `${uniqueResults.length} parameters were added`}.`,
            relatedJobId: job._id,
            relatedInstanceId: existingInstance._id,
            link: '/assistant'
          });
        }
      } else {
        // No existing instance for this analyst. Find a sibling instance to get base test code
        const baseInstance = await TestInstance.findOne({
          jobId: job._id,
          department: deptName
        }) || await TestInstance.findOne({ jobId: job._id });

        const deptCodeSuffix = deptName === 'micro' ? '1' : '2';
        const defaultBase = `${job.jobCode}-${deptCodeSuffix}`;
        const deptBase = baseInstance ? baseInstance.testCode.replace(/[a-z]$/, '') : defaultBase;

        const existingCount = await TestInstance.countDocuments({
          jobId: job._id,
          testCode: { $regex: `^${deptBase.replace(/-/g, '\\-')}[a-z]` }
        });

        const newLetter = String.fromCharCode(97 + existingCount);
        const newTestCode = `${deptBase}${newLetter}`;

        const newInstance = new TestInstance({
          jobId: job._id,
          testCode: newTestCode,
          clientName: job.clientName,
          deadline: baseInstance?.deadline || new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
          assignedTo: analystId,
          department: deptName,
          status: 'PENDING',
          results: newResults,
          retestOnly: paramIds,
          reviewHistory: [{
            action: 'AMENDMENT_MERGED',
            by: req.user._id,
            role: 'HEAD',
            note: amendmentNote,
            date: new Date()
          }],
          createdBy: req.user._id
        });
        await newInstance.save();

        await createNotification({
          recipient: analystId,
          type: 'ACTION_REQUIRED',
          title: 'New Parameters Assigned',
          message: `New amended parameters assigned to you under ${newTestCode}.`,
          relatedJobId: job._id,
          relatedInstanceId: newInstance._id,
          link: '/assistant'
        });
      }
    }

    // 4. Update department distribution status to reflect active testing
    const affectedDepts = new Set(stagedParams.map(p => (p.type || '').toLowerCase()));
    for (const d of affectedDepts) {
      const deptKey = d === 'micro' ? 'micro' : 'chemical';
      if (job.distribution[deptKey]) {
        job.distribution[deptKey].status = 'ASSIGNED_TO_ASSISTANT';
      }
    }

    // 5. Clear staged container
    job.pendingParamAmendments.status = 'NONE';
    job.pendingParamAmendments.parameters = [];
    job.pendingParamAmendments.rejectionReason = '';
    job.pendingParamAmendments.reviewedBy = req.user._id;
    job.pendingParamAmendments.reviewedAt = new Date();

    job.history.push({
      action: 'AMENDMENT_APPROVED',
      by: req.user._id,
      note: 'Parameter amendments approved and assigned by Head'
    });

    await job.save();

    await notifyAdminOfficers({
      type: 'SUCCESS',
      title: 'Amendments Approved',
      message: `Parameter amendments for job ${job.jobCode} were approved and dispatched by Head.`,
      relatedJobId: job._id,
      link: '/admin-officer/jobs'
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('job:amendment-approved', { jobId: job._id });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Parameter amendments approved and assigned successfully', job });
  } catch (error) {
    res.status(500).json({ message: 'Error approving parameter amendment', error: error.message });
  }
});

// Reject Parameter Amendment (HEAD, ADMIN)
router.post('/:id/reject-amendment', protect, authorize('HEAD', 'ADMIN'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    if (job.pendingParamAmendments?.status !== 'PENDING_HEAD_REVIEW') {
      return res.status(400).json({ message: 'No pending parameter amendments to reject' });
    }

    const { reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ message: 'Rejection reason is required' });
    }

    job.pendingParamAmendments.status = 'REJECTED';
    job.pendingParamAmendments.rejectionReason = reason.trim();
    job.pendingParamAmendments.reviewedBy = req.user._id;
    job.pendingParamAmendments.reviewedAt = new Date();

    job.history.push({
      action: 'AMENDMENT_REJECTED',
      by: req.user._id,
      note: `Parameter amendments rejected by Head: ${job.pendingParamAmendments.rejectionReason}`
    });

    await job.save();

    await notifyAdminOfficers({
      type: 'WARNING',
      title: 'Amendments Rejected',
      message: `Parameter amendments for job ${job.jobCode} were rejected by Head. Reason: ${job.pendingParamAmendments.rejectionReason}`,
      relatedJobId: job._id,
      link: '/admin-officer/jobs'
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('job:amendment-rejected', { jobId: job._id, reason: job.pendingParamAmendments.rejectionReason });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Parameter amendments rejected', job });
  } catch (error) {
    res.status(500).json({ message: 'Error rejecting parameter amendment', error: error.message });
  }
});

// POST /api/jobs/:id/monitor-withdraw
// Head pulls in-flight test back to dispatch queue; marks active TestInstances as CANCELLED (preserving results)
router.post('/:id/monitor-withdraw', protect, authorize('HEAD'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    const dept = req.user.department ? req.user.department.toLowerCase() : '';
    if (!['micro', 'chemical'].includes(dept)) {
      return res.status(403).json({ message: 'Invalid department' });
    }

    if (!job.distribution || !job.distribution[dept] || !job.distribution[dept].required) {
      return res.status(400).json({ message: 'This job does not require testing for your department' });
    }

    if (job.distribution[dept].status !== 'ASSIGNED_TO_ASSISTANT') {
      return res.status(400).json({ message: 'Job is not in a withdrawable state' });
    }

    const instances = await TestInstance.find({
      jobId: job._id,
      department: dept,
      status: 'PENDING'
    });

    if (instances.length === 0) {
      return res.status(400).json({ message: 'No active dispatched tasks found to withdraw' });
    }

    const { note } = req.body;
    const withdrawNote = note && note.trim() ? note.trim() : 'Withdrawn by Department Head back to dispatch queue';
    const affectedInstanceIds = [];
    const affectedAnalystIds = [];

    for (const inst of instances) {
      inst.status = 'CANCELLED';
      inst.reviewHistory.push({
        action: 'MONITOR_WITHDRAW',
        by: req.user._id,
        role: 'HEAD',
        note: withdrawNote
      });
      await inst.save();
      affectedInstanceIds.push(inst._id.toString());
      if (inst.assignedTo) {
        affectedAnalystIds.push(inst.assignedTo.toString());
      }
    }

    job.distribution[dept].status = 'PENDING';
    job.history.push({
      action: 'UPDATED',
      by: req.user._id,
      note: `${dept.toUpperCase()} HEAD withdrew dispatch, returning job to dispatch queue`
    });
    await job.save();

    for (const analystId of [...new Set(affectedAnalystIds)]) {
      await createNotification({
        recipient: analystId,
        type: 'WARNING',
        title: 'Test Withdrawn',
        message: `Test assignment for job ${job.jobCode} was withdrawn by ${dept.toUpperCase()} HEAD.`,
        relatedJobId: job._id,
        link: '/assistant'
      });
    }

    audit('MONITOR_WITHDRAW', {
      req,
      message: `${dept.toUpperCase()} Head withdrew dispatch for job ${job.jobCode}`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode, department: dept }
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('job:monitor-withdrawn', {
        jobId: job._id,
        department: dept,
        affectedInstanceIds,
        analystIds: affectedAnalystIds
      });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Job successfully withdrawn and returned to dispatch queue', job });
  } catch (error) {
    res.status(500).json({ message: 'Error withdrawing job', error: error.message });
  }
});

// PUT /api/jobs/:id/monitor-split
// Head moves one or more parameters from source analyst to target analyst mid-flight
router.put('/:id/monitor-split', protect, authorize('HEAD'), async (req, res) => {
  try {
    const { fromAnalystId, toAnalystId, paramIds } = req.body;

    if (!fromAnalystId || !toAnalystId || !paramIds || !Array.isArray(paramIds) || paramIds.length === 0) {
      return res.status(400).json({ message: 'fromAnalystId, toAnalystId, and a non-empty paramIds array are required' });
    }

    if (String(fromAnalystId) === String(toAnalystId)) {
      return res.status(400).json({ message: 'Source and target analysts must be different' });
    }

    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    const dept = req.user.department ? req.user.department.toLowerCase() : '';
    if (!['micro', 'chemical'].includes(dept)) {
      return res.status(403).json({ message: 'Invalid department' });
    }

    if (!job.distribution || !job.distribution[dept] || !job.distribution[dept].required) {
      return res.status(400).json({ message: 'This job does not require testing for your department' });
    }

    if (job.distribution[dept].status !== 'ASSIGNED_TO_ASSISTANT') {
      return res.status(400).json({ message: 'Job is not active in monitoring' });
    }

    const targetUser = await User.findById(toAnalystId);
    if (!targetUser || targetUser.role !== 'ASSISTANT' || targetUser.department.toLowerCase() !== dept) {
      return res.status(400).json({ message: 'Target analyst must be an assistant in your department' });
    }

    const sourceInstance = await TestInstance.findOne({
      jobId: job._id,
      assignedTo: fromAnalystId,
      department: dept,
      status: 'PENDING'
    });

    if (!sourceInstance) {
      return res.status(404).json({ message: 'Active source test instance not found for this analyst' });
    }

    const sourceParamMap = new Map();
    sourceInstance.results.forEach(r => sourceParamMap.set(String(r.parameterId), r));

    const movingParams = [];
    for (const pId of paramIds) {
      const param = sourceParamMap.get(String(pId));
      if (!param) {
        return res.status(400).json({ message: `Parameter ${pId} not found on source instance` });
      }
      movingParams.push(param.toObject ? param.toObject() : param);
    }

    let targetInstance = await TestInstance.findOne({
      jobId: job._id,
      assignedTo: toAnalystId,
      department: dept,
      status: 'PENDING'
    });

    if (targetInstance) {
      // Merge path: add to existing target instance (deduping)
      for (const mp of movingParams) {
        const alreadyHas = targetInstance.results.some(r => String(r.parameterId) === String(mp.parameterId));
        if (!alreadyHas) {
          targetInstance.results.push({
            parameterId: mp.parameterId,
            name: mp.name,
            value: mp.value || '',
            unit: mp.unit,
            testMethod: mp.testMethod || '',
            specification: mp.specification || '',
            isPanel: mp.isPanel || false,
            panelName: mp.panelName || '',
            isSaved: false
          });
        }
      }
      await targetInstance.save();
    } else {
      // Create path: generate new instance for target analyst
      const deptSuffix = (dept === 'micro') ? '1' : '2';
      const baseTestCode = `${job.jobCode}-${deptSuffix}`;
      const existingCount = await TestInstance.countDocuments({
        testCode: { $regex: `^${baseTestCode.replace(/-/g, '\\-')}` }
      });
      const letter = String.fromCharCode(97 + existingCount);
      const testCode = `${baseTestCode}${letter}`;

      targetInstance = await TestInstance.create({
        jobId: job._id,
        testCode,
        clientName: (job.customer && job.customer.customer_name) || job.clientName || '',
        deadline: sourceInstance.deadline,
        department: dept,
        assignedTo: toAnalystId,
        results: movingParams.map(p => ({
          parameterId: p.parameterId,
          name: p.name,
          value: p.value || '',
          unit: p.unit,
          testMethod: p.testMethod || '',
          specification: p.specification || '',
          isPanel: p.isPanel || false,
          panelName: p.panelName || '',
          isSaved: false
        })),
        createdBy: req.user._id,
        status: 'PENDING'
      });
    }

    // Remove moved parameters from source instance
    const stringParamIds = paramIds.map(String);
    sourceInstance.results = sourceInstance.results.filter(r => !stringParamIds.includes(String(r.parameterId)));
    if (sourceInstance.retestOnly && sourceInstance.retestOnly.length > 0) {
      sourceInstance.retestOnly = sourceInstance.retestOnly.filter(pId => !stringParamIds.includes(String(pId)));
    }

    if (sourceInstance.results.length === 0) {
      sourceInstance.status = 'CANCELLED';
    }
    sourceInstance.reviewHistory.push({
      action: 'MONITOR_REASSIGN',
      by: req.user._id,
      role: 'HEAD',
      note: `${paramIds.length} parameter(s) moved to ${targetUser.name || 'another analyst'} via Monitor split`,
      date: new Date()
    });
    await sourceInstance.save();

    targetInstance.reviewHistory.push({
      action: 'MONITOR_REASSIGN',
      by: req.user._id,
      role: 'HEAD',
      note: `${paramIds.length} parameter(s) received via Monitor split`,
      date: new Date()
    });
    await targetInstance.save();

    audit('MONITOR_SPLIT', {
      req,
      message: `${dept.toUpperCase()} Head moved ${paramIds.length} parameter(s) between analysts for job ${job.jobCode}`,
      target: { model: 'Job', documentId: job._id.toString(), identifier: job.jobCode, department: dept }
    });

    await createNotification({
      recipient: fromAnalystId,
      type: 'INFO',
      title: 'Parameters Reassigned',
      message: `${paramIds.length} parameter(s) for job ${job.jobCode} were reassigned to another analyst.`,
      relatedJobId: job._id
    });

    await createNotification({
      recipient: toAnalystId,
      type: 'ACTION_REQUIRED',
      title: 'New Parameters Assigned',
      message: `You have received ${paramIds.length} parameter(s) for job ${job.jobCode}.`,
      relatedJobId: job._id,
      link: '/assistant'
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('instance:params-split', {
        jobId: job._id,
        fromAnalystId,
        toAnalystId,
        paramIds,
        sourceInstanceId: sourceInstance._id,
        targetInstanceId: targetInstance._id
      });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({ message: 'Parameters successfully moved', sourceInstance, targetInstance });
  } catch (error) {
    res.status(500).json({ message: 'Error splitting parameters', error: error.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
//  ADMIN OFFICER REVIEW LIFECYCLE ROUTES (SP-3 P19)
// ═══════════════════════════════════════════════════════════════════════════

async function resolveReviewUserAccount(userId, label) {
  if (!userId) return { userId: null, name: '' };
  const mongoose = require('mongoose');
  if (!mongoose.Types.ObjectId.isValid(String(userId))) {
    const err = new Error(`Invalid ${label} user ID`);
    err.statusCode = 400;
    throw err;
  }
  const account = await User.findById(userId).select('name role').lean();
  if (!account || !['HEAD', 'ASSISTANT'].includes(account.role)) {
    const err = new Error(`${label} must be a HEAD or ASSISTANT user account`);
    err.statusCode = 400;
    throw err;
  }
  return { userId: account._id, name: account.name };
}

async function applyJobReviewMetadata(targetJob, payload = {}) {
  if (!targetJob || !payload) return [];

  if (payload.abbreviations !== undefined) {
    targetJob.abbreviations = String(payload.abbreviations);
  }

  if (payload.notes !== undefined) {
    targetJob.notes = String(payload.notes);
  }

  if (payload.reviewer !== undefined) {
    const reviewerId = typeof payload.reviewer === 'object' ? payload.reviewer?.userId : payload.reviewer;
    targetJob.reviewer = await resolveReviewUserAccount(reviewerId, 'Reviewer');
  }

  if (payload.signatories !== undefined && typeof payload.signatories === 'object') {
    if (!targetJob.signatories) targetJob.signatories = {};
    if (payload.signatories.chemical !== undefined) {
      const chemId = typeof payload.signatories.chemical === 'object'
        ? payload.signatories.chemical?.userId
        : payload.signatories.chemical;
      targetJob.signatories.chemical = await resolveReviewUserAccount(chemId, 'Chemical signatory');
    }
    if (payload.signatories.micro !== undefined) {
      const microId = typeof payload.signatories.micro === 'object'
        ? payload.signatories.micro?.userId
        : payload.signatories.micro;
      targetJob.signatories.micro = await resolveReviewUserAccount(microId, 'Microbiology signatory');
    }
  }

  // Update per-job parameter display names (e.g. adding * or tweaking label for the report)
  // without altering global Parameter master records, and sync active TestInstance results
  // so exportRoutes attaches results cleanly without duplicates.
  if (Array.isArray(payload.paramNames) && payload.paramNames.length > 0) {
    const renameByKey = new Map();
    const renameByOldName = new Map();
    for (const item of payload.paramNames) {
      const nextName = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!nextName) continue;
      const key = String(item?.parameterId || item?.key || '');
      const oldName = typeof item?.oldName === 'string' ? item.oldName.trim() : '';
      if (key) renameByKey.set(key, nextName);
      if (oldName) renameByOldName.set(oldName.toLowerCase(), nextName);
    }

    const appliedRenames = [];
    for (const param of targetJob.parameters || []) {
      const pKey = String(param.parameterId?._id || param.parameterId || param._id || param.name || '');
      const currentName = String(param.name || '').trim();
      const matchedName =
        (pKey && renameByKey.get(pKey)) ||
        (currentName && renameByOldName.get(currentName.toLowerCase()));
      if (matchedName && matchedName !== param.name) {
        appliedRenames.push({
          key: pKey,
          prevName: param.name,
          nextName: matchedName
        });
        param.name = matchedName;
      }
    }

    if (appliedRenames.length > 0) {
      const activeInstances = await TestInstance.find({
        jobId: targetJob._id,
        status: { $in: ['PENDING', 'PENDING_HEAD_REVIEW', 'COMPLETED'] }
      });
      for (const inst of activeInstances) {
        let changed = false;
        for (const r of inst.results || []) {
          const rKey = String(r.parameterId?._id || r.parameterId || r._id || r.name || '');
          const rNameLower = String(r.name || '').trim().toLowerCase();
          const rename = appliedRenames.find(
            (ar) => (rKey && ar.key === rKey) || (rNameLower && ar.prevName && ar.prevName.trim().toLowerCase() === rNameLower)
          );
          if (rename && r.name !== rename.nextName) {
            r.name = rename.nextName;
            changed = true;
          }
        }
        if (changed) {
          await inst.save();
        }
      }
    }
  }

  const globalScopeUpdates = [];
  if (Array.isArray(payload.paramScopes) && payload.paramScopes.length > 0) {
    const scopeMap = new Map();
    for (const item of payload.paramScopes) {
      const key = String(item?.parameterId || item?.key || '');
      const parsed = parseNablScope(item?.nablScope, null);
      if (!parsed) {
        const err = new Error("nablScope must be 'nabl' or 'non_nabl'");
        err.statusCode = 400;
        throw err;
      }
      if (key) scopeMap.set(key, parsed);
    }

    for (const param of targetJob.parameters || []) {
      const pKey = String(param.parameterId?._id || param.parameterId || param._id || param.name || '');
      if (pKey && scopeMap.has(pKey)) {
        const nextScope = scopeMap.get(pKey);
        param.nablScope = nextScope;
        if (param.parameterId) {
          globalScopeUpdates.push({
            parameterId: param.parameterId?._id || param.parameterId,
            nablScope: nextScope
          });
        }
      }
    }
  }

  return globalScopeUpdates;
}

/**
 * Shared handler for saving review drafts and finalizing review (including Hybrid sibling
 * parameter swapping and 0-parameter Hybrid-to-NABL/Non-NABL conversion).
 */
async function processReviewSubmission({ job, body, reqUser, finalize = false }) {
  if (job.status !== 'REVIEW') {
    const err = new Error('Job is not in REVIEW state');
    err.statusCode = 400;
    throw err;
  }

  if (finalize && job.pendingParamAmendments?.status && job.pendingParamAmendments.status !== 'NONE') {
    const err = new Error('Cannot finalize job while parameter amendments are pending');
    err.statusCode = 400;
    throw err;
  }

  let sibling = null;
  if (job.siblingJobId) {
    sibling = await Job.findById(job.siblingJobId);
    if (sibling && sibling.status === 'CANCELLED') {
      sibling = null;
    }
    if (sibling && sibling.status !== 'REVIEW') {
      const err = new Error(`Hybrid sibling job ${sibling.jobCode} must also be in REVIEW state`);
      err.statusCode = 400;
      throw err;
    }
    if (finalize && sibling && sibling.pendingParamAmendments?.status && sibling.pendingParamAmendments.status !== 'NONE') {
      const err = new Error(`Cannot finalize while sibling job ${sibling.jobCode} has pending parameter amendments`);
      err.statusCode = 400;
      throw err;
    }
  }

  const { siblingSwap, siblingDraft } = body || {};
  let conversionInfo = null;

  if (siblingSwap && sibling) {
    const isPrimaryNabl = job.sample?.nabl_type === 'Nabl';
    const nablJob = isPrimaryNabl ? job : sibling;
    const nonNablJob = isPrimaryNabl ? sibling : job;
    const nablParamIds = Array.isArray(siblingSwap.nablParamIds) ? siblingSwap.nablParamIds : [];
    const nonNablParamIds = Array.isArray(siblingSwap.nonNablParamIds) ? siblingSwap.nonNablParamIds : [];

    // Check 0-parameter edge case before mutating any documents
    const isNablEmpty = nablParamIds.length === 0;
    const isNonNablEmpty = nonNablParamIds.length === 0;
    if ((isNablEmpty || isNonNablEmpty) && !siblingSwap.confirmEmptySiblingConversion) {
      if (isNablEmpty && isNonNablEmpty) {
        const err = new Error('Cannot leave both Hybrid sibling jobs with 0 parameters');
        err.statusCode = 400;
        throw err;
      }
      const emptyJob = isNablEmpty ? nablJob : nonNablJob;
      const remainingJob = isNablEmpty ? nonNablJob : nablJob;
      return {
        requiresConversionConfirm: true,
        emptyJobCode: emptyJob.jobCode,
        remainingJobCode: remainingJob.jobCode,
        remainingType: remainingJob.sample?.nabl_type === 'Nabl' ? 'NABL' : 'Non-NABL'
      };
    }

    await migrateSwappedParametersAndResults({
      nablJob,
      nonNablJob,
      nablParamIds,
      nonNablParamIds,
      reqUser
    });

    if (isNablEmpty || isNonNablEmpty) {
      const emptyJob = isNablEmpty ? nablJob : nonNablJob;
      const remainingJob = isNablEmpty ? nonNablJob : nablJob;
      conversionInfo = { emptyJob, remainingJob };
    }
  }

  const globalScopeUpdates = [
    ...(await applyJobReviewMetadata(job, body))
  ];
  if (sibling && siblingDraft) {
    globalScopeUpdates.push(...(await applyJobReviewMetadata(sibling, siblingDraft)));
  }

  await syncGlobalParameterScopes(globalScopeUpdates);

  if (conversionInfo) {
    await convertEmptyHybridSibling({
      emptyJob: conversionInfo.emptyJob,
      remainingJob: conversionInfo.remainingJob,
      reqUser
    });
  }

  const activeJobs = conversionInfo
    ? [conversionInfo.remainingJob]
    : (sibling ? [job, sibling] : [job]);

  if (finalize) {
    const finalizedAt = new Date();
    for (const target of activeJobs) {
      target.status = 'COMPLETED';
      target.reviewCompletedAt = finalizedAt;
      target.finalizedBy = reqUser._id;
      if (!Array.isArray(target.history)) target.history = [];
      target.history.push({
        action: 'COMPLETED',
        by: reqUser._id,
        note: 'Finalized after Admin Officer review',
        timestamp: finalizedAt
      });
    }
  }

  for (const target of activeJobs) {
    normalizeLegacySpecialProfiles(target);
    await target.save({ validateBeforeSave: false });
  }

  const primaryOut = conversionInfo ? conversionInfo.remainingJob : job;
  const siblingOut = conversionInfo ? null : sibling;

  return {
    requiresConversionConfirm: false,
    job: primaryOut,
    sibling: siblingOut,
    convertedFromHybrid: Boolean(conversionInfo)
  };
}

// PUT /api/jobs/:id/review-draft — Save abbreviations, signatories, global param scopes, or Hybrid swap
router.put('/:id/review-draft', protect, authorize('ADMIN_OFFICER'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    const result = await processReviewSubmission({
      job,
      body: req.body || {},
      reqUser: req.user,
      finalize: false
    });

    if (result.requiresConversionConfirm) {
      return res.status(409).json(result);
    }

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({
      message: 'Review draft saved',
      job: result.job,
      sibling: result.sibling,
      convertedFromHybrid: result.convertedFromHybrid
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ message: status === 400 ? error.message : 'Error saving review draft', error: error.message });
  }
});

// PUT /api/jobs/:id/finalize-review — Finalize job(s) from REVIEW to COMPLETED
// FUTURE BIDIRECTIONAL FLOW NOTE: Currently transitions REVIEW -> COMPLETED unidirectionally.
// Future return-to-testing can introduce a separate PUT /api/jobs/:id/return-to-testing route
// resetting job.status = 'ACTIVE' and selected distribution[dept].status = 'PENDING' without wiping results.
router.put('/:id/finalize-review', protect, authorize('ADMIN_OFFICER'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    const result = await processReviewSubmission({
      job,
      body: req.body || {},
      reqUser: req.user,
      finalize: true
    });

    if (result.requiresConversionConfirm) {
      return res.status(409).json(result);
    }

    const finalizedList = result.sibling ? [result.job, result.sibling] : [result.job];
    for (const finJob of finalizedList) {
      audit('JOB_FINALIZED', {
        req,
        message: `Job ${finJob.jobCode} finalized by ${req.user.name || 'Admin Officer'}`,
        target: { model: 'Job', documentId: finJob._id.toString(), identifier: finJob.jobCode }
      });
    }

    await notifyAdmins({
      type: 'SUCCESS',
      title: 'Job Finalized',
      message: `${finalizedList.map((j) => j.jobCode).join(' & ')} finalized after Admin Officer review.`,
      relatedJobId: result.job._id
    });

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_FINALIZED', {
        jobId: result.job._id,
        siblingJobId: result.sibling?._id || null
      });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({
      message: 'Job finalized successfully',
      job: result.job,
      sibling: result.sibling,
      convertedFromHybrid: result.convertedFromHybrid
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ message: status === 400 ? error.message : 'Error finalizing review', error: error.message });
  }
});

// PUT /api/jobs/:id/move-to-review — Legacy compatibility toggle for COMPLETED jobs before LEGACY_REVIEW_CUTOFF_DATE
router.put('/:id/move-to-review', protect, authorize('ADMIN_OFFICER'), async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ message: 'Job not found' });

    if (!isLegacyReviewEligible(job)) {
      return res.status(400).json({
        message: 'Only completed jobs created before the legacy cutoff date can be moved to review.'
      });
    }

    const targets = [job];
    if (job.siblingJobId) {
      const sibling = await Job.findById(job.siblingJobId);
      if (sibling && sibling.status !== 'CANCELLED' && sibling.status !== 'REVIEW') {
        if (!isLegacyReviewEligible(sibling)) {
          return res.status(400).json({
            message: `Hybrid sibling job ${sibling.jobCode} is not eligible for legacy review switch.`
          });
        }
        targets.push(sibling);
      }
    }

    const now = new Date();
    for (const target of targets) {
      target.status = 'REVIEW';
      if (!Array.isArray(target.history)) target.history = [];
      target.history.push({
        action: 'MOVED_TO_REVIEW',
        by: req.user._id,
        note: 'Legacy completed job moved to review',
        timestamp: now
      });
      normalizeLegacySpecialProfiles(target);
      await target.save({ validateBeforeSave: false });

      audit('JOB_MOVED_TO_REVIEW', {
        req,
        message: `Legacy job ${target.jobCode} moved from COMPLETED to REVIEW by ${req.user.name || 'Admin Officer'}`,
        target: { model: 'Job', documentId: target._id.toString(), identifier: target.jobCode }
      });
    }

    if (req.app.get('io')) {
      req.app.get('io').emit('JOB_REVIEW', { jobId: job._id });
      req.app.get('io').emit('JOB_UPDATED');
    }

    res.json({
      message: 'Job moved to review',
      job,
      sibling: targets[1] || null
    });
  } catch (error) {
    res.status(500).json({ message: 'Error moving job to review', error: error.message });
  }
});

module.exports = router;
