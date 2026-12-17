/**
 * Job Review Lifecycle, Hybrid Parameter Swap & Legacy Cutoff Tests (SP-3 P19 Phase 2)
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const Job = require('../models/Job');
const TestInstance = require('../models/TestInstance');
const Parameter = require('../models/Parameter');
const UlrCounter = require('../models/UlrCounter');
const User = require('../models/User');
const SystemLog = require('../models/SystemLog');
const testRoutes = require('../routes/testRoutes');
const jobRoutes = require('../routes/jobRoutes');

describe('SP-3 P19 Phase 2: Backend REVIEW Lifecycle & Hybrid Swapping', () => {
  let app;
  let officerUser;
  let headMicro;
  let headChem;
  let analystChem;
  let analystMicro;
  let officerToken;
  let headMicroToken;
  let headChemToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_p19_phase2';
    await mongoose.connect(process.env.MONGO_TEST_URI);

    officerUser = await User.create({
      name: 'Officer Review',
      email: `officer_rev_${Date.now()}@example.com`,
      phone: '9876543201',
      password: 'password123',
      role: 'ADMIN_OFFICER'
    });
    headMicro = await User.create({
      name: 'Micro Head',
      email: `micro_head_rev_${Date.now()}@example.com`,
      phone: '9876543202',
      password: 'password123',
      role: 'HEAD',
      department: 'Micro'
    });
    headChem = await User.create({
      name: 'Chem Head',
      email: `chem_head_rev_${Date.now()}@example.com`,
      phone: '9876543203',
      password: 'password123',
      role: 'HEAD',
      department: 'Chemical'
    });
    analystChem = await User.create({
      name: 'Diksha Dwivedi',
      email: `diksha_rev_${Date.now()}@example.com`,
      phone: '9876543204',
      password: 'password123',
      role: 'ASSISTANT',
      department: 'Chemical'
    });
    analystMicro = await User.create({
      name: 'Micro Analyst',
      email: `micro_ast_rev_${Date.now()}@example.com`,
      phone: '9876543205',
      password: 'password123',
      role: 'ASSISTANT',
      department: 'Micro'
    });

    officerToken = jwt.sign({ id: officerUser._id, role: officerUser.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    headMicroToken = jwt.sign({ id: headMicro._id, role: headMicro.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
    headChemToken = jwt.sign({ id: headChem._id, role: headChem.role }, process.env.JWT_SECRET, { expiresIn: '1h' });

    app = express();
    app.use(express.json());
    app.use('/api/tests', testRoutes);
    app.use('/api/jobs', jobRoutes);
  });

  afterAll(async () => {
    await User.deleteMany({ _id: { $in: [officerUser._id, headMicro._id, headChem._id, analystChem._id, analystMicro._id] } });
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await Parameter.deleteMany({});
    await UlrCounter.deleteMany({});
    await SystemLog.deleteMany({});
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await Parameter.deleteMany({});
    await UlrCounter.deleteMany({});
    await SystemLog.deleteMany({});
    delete process.env.LEGACY_REVIEW_CUTOFF_DATE;
  });

  it('transitions single job to REVIEW on approval, excludes from completedJobs stats, blocks edits/hold/cancel, and finalizes to COMPLETED', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 10, lastYear: yy });

    const param = await Parameter.create({
      s_no: 1,
      name: 'Moisture',
      type: 'Chemical',
      unit: '%',
      nablScope: 'non_nabl'
    });

    const job = await Job.create({
      jobCode: '2612161001',
      sampleSerial: 2612161001,
      status: 'ACTIVE',
      customer: { customer_name: 'Review Client' },
      sample: {
        sample_name: 'Wheat',
        sample_id: '1001',
        sample_quantity: '500 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: null
      },
      parameters: [{
        parameterId: param._id,
        name: 'Moisture',
        type: 'Chemical',
        unit: '%',
        nablScope: 'non_nabl'
      }],
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headChem._id }
      },
      createdBy: officerUser._id
    });

    const inst = await TestInstance.create({
      jobId: job._id,
      testCode: '2612161001-2a',
      deadline: new Date(),
      department: 'chemical',
      assignedTo: analystChem._id,
      status: 'PENDING_HEAD_REVIEW',
      results: [{ parameterId: String(param._id), name: 'Moisture', value: '11.2', unit: '%', isSaved: true }],
      createdBy: headChem._id
    });

    // Head approves -> job moves to REVIEW (not COMPLETED)
    const approveRes = await request(app)
      .put(`/api/tests/instances/${inst._id}/review`)
      .set('Authorization', `Bearer ${headChemToken}`)
      .send({ action: 'APPROVE' });
    expect(approveRes.status).toBe(200);

    const reviewJob = await Job.findById(job._id).lean();
    expect(reviewJob.status).toBe('REVIEW');
    expect(reviewJob.sample.ulr_no).toBe(`TC-12434${yy}00000011`);
    expect(reviewJob.history.some((h) => h.action === 'MOVED_TO_REVIEW' && h.note === 'Testing complete; Awaiting review')).toBe(true);

    // Stats must NOT count REVIEW as completedJobs
    const statsRes = await request(app)
      .get('/api/jobs/stats')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.completedJobs).toBe(0);
    expect(statsRes.body.ongoingJobs).toBe(1);

    // Edit, hold, cancel must be blocked in REVIEW
    const editRes = await request(app)
      .put(`/api/jobs/${job._id}`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ customer: { customer_name: 'Changed' } });
    expect(editRes.status).toBe(400);

    const holdRes = await request(app)
      .put(`/api/jobs/${job._id}/hold`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ holdReason: 'Client asked' });
    expect(holdRes.status).toBe(400);

    const cancelRes = await request(app)
      .put(`/api/jobs/${job._id}/cancel`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(cancelRes.status).toBe(400);

    // Reject non-HEAD/ASSISTANT signatory
    const badSigRes = await request(app)
      .put(`/api/jobs/${job._id}/review-draft`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ reviewer: officerUser._id });
    expect(badSigRes.status).toBe(400);

    // Save draft with global nablScope toggle + valid reviewer/signatory
    const draftRes = await request(app)
      .put(`/api/jobs/${job._id}/review-draft`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        abbreviations: 'UOM: Unit of Measurement; * Client note',
        reviewer: analystChem._id,
        signatories: { chemical: headChem._id },
        paramScopes: [{ parameterId: String(param._id), nablScope: 'nabl' }]
      });
    expect(draftRes.status).toBe(200);
    expect(draftRes.body.job.status).toBe('REVIEW');
    expect(draftRes.body.job.abbreviations).toBe('UOM: Unit of Measurement; * Client note');
    expect(draftRes.body.job.reviewer.name).toBe('Diksha Dwivedi');

    // Verify global Parameter updated
    const updatedGlobalParam = await Parameter.findById(param._id).lean();
    expect(updatedGlobalParam.nablScope).toBe('nabl');

    // Finalize -> COMPLETED
    const finalizeRes = await request(app)
      .put(`/api/jobs/${job._id}/finalize-review`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({});
    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body.job.status).toBe('COMPLETED');

    const statsAfter = await request(app)
      .get('/api/jobs/stats')
      .set('Authorization', `Bearer ${officerToken}`);
    expect(statsAfter.body.completedJobs).toBe(1);
    expect(statsAfter.body.ongoingJobs).toBe(0);
  });

  it('synchronizes Hybrid siblings into REVIEW together, migrates swapped parameters + TestInstances, and handles 0-param conversion', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 20, lastYear: yy });

    const pNabl = await Parameter.create({ s_no: 1, name: 'Lead', type: 'Chemical', unit: 'mg/kg', nablScope: 'nabl' });
    const pNonNabl = await Parameter.create({ s_no: 2, name: 'Total Plate Count', type: 'Micro', unit: 'CFU/g', nablScope: 'non_nabl' });

    const nablJob = await Job.create({
      jobCode: '2612161002',
      sampleSerial: 2612161002,
      status: 'ACTIVE',
      customer: { customer_name: 'Hybrid Client' },
      sample: { sample_name: 'Milk', sample_id: '1002', sample_quantity: '1 L', sample_count: 2, condition_on_receipt: 'Good', received_date: new Date(), nabl_type: 'Nabl', ulr_no: null },
      parameters: [{ parameterId: pNabl._id, name: 'Lead', type: 'Chemical', unit: 'mg/kg', nablScope: 'nabl' }],
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headChem._id }
      },
      createdBy: officerUser._id
    });

    const nonNablJob = await Job.create({
      jobCode: '2612161002-N',
      sampleSerial: 2612161002,
      status: 'ACTIVE',
      siblingJobId: nablJob._id,
      customer: { customer_name: 'Hybrid Client' },
      sample: { sample_name: 'Milk', sample_id: '1002', sample_quantity: '1 L', sample_count: 2, condition_on_receipt: 'Good', received_date: new Date(), nabl_type: 'Non Nabl', ulr_no: null },
      parameters: [{ parameterId: pNonNabl._id, name: 'Total Plate Count', type: 'Micro', unit: 'CFU/g', nablScope: 'non_nabl' }],
      distribution: {
        micro: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headMicro._id },
        chemical: { required: false, status: 'PENDING' }
      },
      createdBy: officerUser._id
    });

    nablJob.siblingJobId = nonNablJob._id;
    await nablJob.save();

    const chemInst = await TestInstance.create({
      jobId: nablJob._id,
      testCode: '2612161002-2a',
      deadline: new Date(),
      department: 'chemical',
      assignedTo: analystChem._id,
      status: 'PENDING_HEAD_REVIEW',
      results: [{ parameterId: String(pNabl._id), name: 'Lead', value: '0.02', unit: 'mg/kg', testMethod: 'AOAC', isSaved: true }],
      createdBy: headChem._id
    });

    const microInst = await TestInstance.create({
      jobId: nonNablJob._id,
      testCode: '2612161002-N-1a',
      deadline: new Date(),
      department: 'micro',
      assignedTo: analystMicro._id,
      status: 'PENDING_HEAD_REVIEW',
      results: [{ parameterId: String(pNonNabl._id), name: 'Total Plate Count', value: '120', unit: 'CFU/g', testMethod: 'IS 5402', isSaved: true }],
      createdBy: headMicro._id
    });

    // 1. Approve Chemical on NABL sibling first -> MUST wait for Non-NABL sibling
    await request(app)
      .put(`/api/tests/instances/${chemInst._id}/review`)
      .set('Authorization', `Bearer ${headChemToken}`)
      .send({ action: 'APPROVE' });

    const nablMid = await Job.findById(nablJob._id).lean();
    expect(nablMid.status).toBe('ACTIVE');
    expect(nablMid.sample.ulr_no).toBeNull();

    // 2. Approve Micro on Non-NABL sibling -> BOTH transition to REVIEW together and NABL gets ULR
    await request(app)
      .put(`/api/tests/instances/${microInst._id}/review`)
      .set('Authorization', `Bearer ${headMicroToken}`)
      .send({ action: 'APPROVE' });

    const nablReady = await Job.findById(nablJob._id).lean();
    const nonNablReady = await Job.findById(nonNablJob._id).lean();
    expect(nablReady.status).toBe('REVIEW');
    expect(nonNablReady.status).toBe('REVIEW');
    expect(nablReady.sample.ulr_no).toBe(`TC-12434${yy}00000021`);

    // 3. Swap all parameters from Non-NABL into NABL without confirmation -> returns 409 warning
    const warnRes = await request(app)
      .put(`/api/jobs/${nablJob._id}/review-draft`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        siblingSwap: {
          nablParamIds: [String(pNabl._id), String(pNonNabl._id)],
          nonNablParamIds: [],
          confirmEmptySiblingConversion: false
        }
      });
    expect(warnRes.status).toBe(409);
    expect(warnRes.body.requiresConversionConfirm).toBe(true);
    expect(warnRes.body.remainingType).toBe('NABL');

    // 4. Confirm conversion -> Non-NABL cancelled, NABL keeps all params + migrated Micro TestInstance, global nablScope untouched
    const swapRes = await request(app)
      .put(`/api/jobs/${nablJob._id}/finalize-review`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        siblingSwap: {
          nablParamIds: [String(pNabl._id), String(pNonNabl._id)],
          nonNablParamIds: [],
          confirmEmptySiblingConversion: true
        }
      });
    expect(swapRes.status).toBe(200);
    expect(swapRes.body.convertedFromHybrid).toBe(true);
    expect(swapRes.body.job.status).toBe('COMPLETED');
    expect(swapRes.body.job.siblingJobId).toBeNull();
    expect(swapRes.body.job.parameters).toHaveLength(2);
    expect(swapRes.body.job.distribution.micro.required).toBe(true);
    expect(swapRes.body.job.distribution.micro.status).toBe('COMPLETED');

    const cancelledNonNabl = await Job.findById(nonNablJob._id).lean();
    expect(cancelledNonNabl.status).toBe('CANCELLED');

    const migratedMicroInst = await TestInstance.findOne({ jobId: nablJob._id, department: 'micro', status: 'COMPLETED' }).lean();
    expect(migratedMicroInst).toBeTruthy();
    expect(migratedMicroInst.results[0].value).toBe('120');

    // Global Parameter nablScope for pNonNabl must NOT have changed automatically from drag-and-drop
    const globalNonNablParam = await Parameter.findById(pNonNabl._id).lean();
    expect(globalNonNablParam.nablScope).toBe('non_nabl');
  });

  it('allows switching legacy COMPLETED jobs created before LEGACY_REVIEW_CUTOFF_DATE to REVIEW and back repeatedly, and rejects post-cutoff jobs', async () => {
    process.env.LEGACY_REVIEW_CUTOFF_DATE = '2026-12-01T00:00:00.000Z';

    const oldJob = await Job.create({
      jobCode: '2611151003',
      sampleSerial: 2611151003,
      status: 'ACTIVE', // legacy completed job
      customer: { customer_name: 'Legacy Client' },
      sample: { sample_name: 'Oil', sample_id: '1003', sample_quantity: '100 ml', sample_count: 1, condition_on_receipt: 'Good', received_date: new Date('2026-11-15'), nabl_type: 'Non Nabl' },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'COMPLETED' }
      },
      createdBy: officerUser._id,
      createdAt: new Date('2026-11-15T10:00:00.000Z')
    });

    const newJob = await Job.create({
      jobCode: '2612151004',
      sampleSerial: 2612151004,
      status: 'COMPLETED',
      customer: { customer_name: 'Recent Client' },
      sample: { sample_name: 'Oil', sample_id: '1004', sample_quantity: '100 ml', sample_count: 1, condition_on_receipt: 'Good', received_date: new Date('2026-12-15'), nabl_type: 'Non Nabl' },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'COMPLETED' }
      },
      createdBy: officerUser._id,
      createdAt: new Date('2026-12-15T10:00:00.000Z')
    });

    // Post-cutoff job must be rejected
    const rejectNew = await request(app)
      .put(`/api/jobs/${newJob._id}/move-to-review`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(rejectNew.status).toBe(400);

    // Pre-cutoff job can move to REVIEW -> COMPLETED -> REVIEW repeatedly
    const toRev1 = await request(app)
      .put(`/api/jobs/${oldJob._id}/move-to-review`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(toRev1.status).toBe(200);
    expect(toRev1.body.job.status).toBe('REVIEW');

    const fin1 = await request(app)
      .put(`/api/jobs/${oldJob._id}/finalize-review`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ abbreviations: 'Edited 1' });
    expect(fin1.status).toBe(200);
    expect(fin1.body.job.status).toBe('COMPLETED');

    const toRev2 = await request(app)
      .put(`/api/jobs/${oldJob._id}/move-to-review`)
      .set('Authorization', `Bearer ${officerToken}`);
    expect(toRev2.status).toBe(200);
    expect(toRev2.body.job.status).toBe('REVIEW');
  });
});
