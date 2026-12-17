/**
 * Review & ULR Hardening Tests
 *
 * Verifies:
 * 1. PUT /api/tests/instances/:id/review handles legacy boolean `specialProfiles.waterIso10500`
 *    without failing on MongoDB nested-field updates.
 * 2. When `job.save()` throws during APPROVE, `TestInstance` is rolled back to
 *    `PENDING_HEAD_REVIEW` and `UlrCounter` is conditionally reverted so no ULR slot leaks.
 * 3. Unexpected 500 errors in `/review` write full error + stack trace entries to `SystemLog`.
 * 4. Invalid `:id` returns 400 rather than 500.
 * 5. `attemptUlrAssignment` detects duplicate ULRs on reserved slots.
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const Job = require('../models/Job');
const TestInstance = require('../models/TestInstance');
const UlrCounter = require('../models/UlrCounter');
const SampleCounter = require('../models/SampleCounter');
const User = require('../models/User');
const SystemLog = require('../models/SystemLog');
const testRoutes = require('../routes/testRoutes');
const jobRoutes = require('../routes/jobRoutes');
const JSZip = require('jszip');
const { getNextUlr } = require('../utils/serialUtils');
const { attemptUlrAssignment, rollbackUlrCounterSlot } = require('../utils/ulrService');
const { generateReport } = require('../services/reportGenerator');

describe('Review & ULR Service Hardening', () => {
  let app;
  let headUser;
  let analystUser;
  let adminUser;
  let headToken;
  let adminToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_hardening';
    await mongoose.connect(process.env.MONGO_TEST_URI);

    headUser = await User.create({
      name: 'Chem Head',
      email: `chem_head_hardening_${Date.now()}@example.com`,
      phone: '9876543291',
      password: 'password123',
      role: 'HEAD',
      department: 'Chemical'
    });

    analystUser = await User.create({
      name: 'Chem Analyst',
      email: `chem_analyst_hardening_${Date.now()}@example.com`,
      phone: '9876543292',
      password: 'password123',
      role: 'ASSISTANT',
      department: 'Chemical'
    });

    adminUser = await User.create({
      name: 'Admin Officer',
      email: `admin_hardening_${Date.now()}@example.com`,
      phone: '9876543293',
      password: 'password123',
      role: 'ADMIN_OFFICER'
    });

    headToken = jwt.sign(
      { id: headUser._id, role: headUser.role },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    adminToken = jwt.sign(
      { id: adminUser._id, role: adminUser.role },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    app = express();
    app.use(express.json());
    app.use('/api/tests', testRoutes);
    app.use('/api/jobs', jobRoutes);
  });

  afterAll(async () => {
    await User.deleteMany({ _id: { $in: [headUser._id, analystUser._id, adminUser._id] } });
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await UlrCounter.deleteMany({});
    await SampleCounter.deleteMany({});
    await SystemLog.deleteMany({});
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await UlrCounter.deleteMany({});
    await SampleCounter.deleteMany({});
    await SystemLog.deleteMany({});
    jest.restoreAllMocks();
  });

  it('normalizes legacy boolean specialProfiles.waterIso10500 during APPROVE', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 100, lastYear: yy });

    const jobId = new mongoose.Types.ObjectId();
    await mongoose.connection.db.collection('jobs').insertOne({
      _id: jobId,
      jobCode: '2611029001',
      sampleSerial: 2611029001,
      status: 'ACTIVE',
      specialProfiles: {
        waterIso10500: false,
        pesticides: false,
        fattyAcids: { enabled: false, variant: null }
      },
      pendingParamAmendments: { status: 'NONE', parameters: [] },
      customer: { customer_name: 'Legacy Client' },
      sample: {
        sample_name: 'Sample',
        sample_id: '9001',
        sample_quantity: '5 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headUser._id }
      },
      createdBy: headUser._id,
      history: []
    });

    const inst = await TestInstance.create({
      jobId,
      testCode: '2611029001-2',
      deadline: new Date(),
      department: 'chemical',
      assignedTo: analystUser._id,
      status: 'PENDING_HEAD_REVIEW',
      results: [{ parameterId: 'p1', name: 'pH', value: '7.1', isSaved: true }],
      createdBy: headUser._id
    });

    const res = await request(app)
      .put(`/api/tests/instances/${inst._id}/review`)
      .set('Authorization', `Bearer ${headToken}`)
      .send({ action: 'APPROVE' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('COMPLETED');

    const updatedJob = await Job.findById(jobId).lean();
    expect(updatedJob.status).toBe('REVIEW');
    expect(updatedJob.specialProfiles.waterIso10500).toEqual({ enabled: false, variant: null });
    expect(updatedJob.distribution.chemical.status).toBe('COMPLETED');
    expect(updatedJob.sample.ulr_no).toBe(`TC-12434${yy}00000101`);
    expect(updatedJob.history.map((h) => h.action)).toEqual(['ULR_ASSIGNED', 'MOVED_TO_REVIEW']);
  });

  it('rolls back TestInstance and UlrCounter, and logs stack trace to SystemLog when job.save() fails', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 200, lastYear: yy });

    const job = await Job.create({
      jobCode: '2612019002',
      sampleSerial: 2612019002,
      status: 'ACTIVE',
      customer: { customer_name: 'Rollback Client' },
      sample: {
        sample_name: 'Water',
        sample_id: '9002',
        sample_quantity: '1 L',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headUser._id }
      },
      createdBy: headUser._id
    });

    const inst = await TestInstance.create({
      jobId: job._id,
      testCode: '2612019002-2',
      deadline: new Date(),
      department: 'chemical',
      assignedTo: analystUser._id,
      status: 'PENDING_HEAD_REVIEW',
      retestOnly: ['p1'],
      results: [{ parameterId: 'p1', name: 'TDS', value: '120', isSaved: true }],
      createdBy: headUser._id
    });

    jest.spyOn(Job.prototype, 'save').mockRejectedValueOnce(new Error('Simulated DB write failure'));

    const res = await request(app)
      .put(`/api/tests/instances/${inst._id}/review`)
      .set('Authorization', `Bearer ${headToken}`)
      .send({ action: 'APPROVE' });

    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Error processing review');
    expect(res.body.error).toBe('Simulated DB write failure');

    // TestInstance must be rolled back so HEAD can retry without 400
    const instAfter = await TestInstance.findById(inst._id).lean();
    expect(instAfter.status).toBe('PENDING_HEAD_REVIEW');
    expect(instAfter.completedAt).toBeNull();
    expect(instAfter.retestOnly).toEqual(['p1']);
    expect(instAfter.reviewHistory).toHaveLength(0);

    // UlrCounter must be reverted back to 200
    const counterAfter = await UlrCounter.findOne({}).lean();
    expect(counterAfter.currentValue).toBe(200);

    // Wait briefly for fire-and-forget SystemLog write
    await new Promise((r) => setTimeout(r, 200));
    const errLog = await SystemLog.findOne({ level: 'error', event: 'API_ERROR' }).lean();
    expect(errLog).toBeTruthy();
    expect(errLog.error.message).toContain('Simulated DB write failure');
    expect(errLog.error.stack).toBeTruthy();
  });

  it('does not decrement UlrCounter if another job already incremented past the rolled-back slot', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 302, lastYear: yy });

    const reverted = await rollbackUlrCounterSlot(`TC-12434${yy}00000301`, 'TC-12434');
    expect(reverted).toBe(false);

    const counter = await UlrCounter.findOne({}).lean();
    expect(counter.currentValue).toBe(302);
  });

  it('returns 400 for malformed instance id', async () => {
    const res = await request(app)
      .put('/api/tests/instances/not-a-valid-objectid/review')
      .set('Authorization', `Bearer ${headToken}`)
      .send({ action: 'APPROVE' });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid test instance ID');
  });

  it('throws when reserved ULR slot collides with an already assigned job ULR', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 50, lastYear: yy });

    await Job.create({
      jobCode: '2612019003',
      sampleSerial: 2612019003,
      status: 'ACTIVE',
      customer: { customer_name: 'Existing ULR Owner' },
      sample: {
        sample_name: 'Water',
        sample_id: '9003',
        sample_quantity: '1 L',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: `TC-12434${yy}00000050`
      },
      createdBy: headUser._id
    });

    const jobWithDupReservation = await Job.create({
      jobCode: '2612019004',
      sampleSerial: 2612019004,
      status: 'ACTIVE',
      customer: { customer_name: 'Duplicate Reservation' },
      sample: {
        sample_name: 'Water',
        sample_id: '9004',
        sample_quantity: '1 L',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Non Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'COMPLETED', assignedHead: headUser._id }
      },
      reservedUlrSlot: 50,
      reservedUlrYear: yy,
      createdBy: headUser._id
    });

    await expect(attemptUlrAssignment(jobWithDupReservation, headUser))
      .rejects.toThrow(`Reserved ULR TC-12434${yy}00000050 is already assigned to another job`);
  });

  it('upgrades Non Nabl opt-in job to Nabl when attemptUlrAssignment assigns its ULR', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 120, lastYear: yy });

    const optInJob = await Job.create({
      jobCode: '2612019005',
      sampleSerial: 2612019005,
      status: 'ACTIVE',
      customer: { customer_name: 'OptIn Client' },
      sample: {
        sample_name: 'Tea',
        sample_id: '9005',
        sample_quantity: '200 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Non Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'COMPLETED', assignedHead: headUser._id }
      },
      reservedUlrSlot: 118,
      reservedUlrYear: yy,
      createdBy: adminUser._id
    });

    const assigned = await attemptUlrAssignment(optInJob, headUser);
    expect(assigned).toBe(true);
    expect(optInJob.sample.ulr_no).toBe(`TC-12434${yy}00000118`);
    expect(optInJob.sample.nabl_type).toBe('Nabl');
    expect(optInJob.reservedUlrSlot).toBeNull();
    expect(optInJob.reservedUlrYear).toBeNull();
  });

  it('getNextUlr skips already-assigned and reserved ULR slots without collision', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 340, lastYear: yy });

    await Job.create({
      jobCode: '2612019006',
      sampleSerial: 2612019006,
      status: 'ACTIVE',
      customer: { customer_name: 'Existing 341' },
      sample: {
        sample_name: 'Water',
        sample_id: '9006',
        sample_quantity: '1 L',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: `TC-12434${yy}00000341`
      },
      createdBy: adminUser._id
    });

    await Job.create({
      jobCode: '2612019007',
      sampleSerial: 2612019007,
      status: 'ACTIVE',
      customer: { customer_name: 'Reserved 342' },
      sample: {
        sample_name: 'Water',
        sample_id: '9007',
        sample_quantity: '1 L',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Non Nabl',
        ulr_no: null
      },
      reservedUlrSlot: 342,
      reservedUlrYear: yy,
      createdBy: adminUser._id
    });

    const allocated = await getNextUlr();
    expect(allocated).toBe(`TC-12434${yy}00000343`);

    const counter = await UlrCounter.findOne({}).lean();
    expect(counter.currentValue).toBe(343);
  });

  it('rejects out-of-sequence and duplicate customUlrNumber on POST and PUT, and rolls back counter on save failure', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 325, lastYear: yy });

    await Job.create({
      jobCode: '2612019008',
      sampleSerial: 2612019008,
      status: 'ACTIVE',
      customer: { customer_name: 'Owner 320' },
      sample: {
        sample_name: 'Spices',
        sample_id: '9008',
        sample_quantity: '100 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Nabl',
        ulr_no: `TC-12434${yy}00000320`
      },
      createdBy: adminUser._id
    });

    // POST with out-of-sequence custom ULR (347 when max is 325) must fail with 400
    const postOutOfSeq = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        nablMode: 'non_nabl',
        assignUlrToNonNabl: true,
        customUlrNumber: 347,
        customer: { customer_name: 'Bad Seq Client' },
        sample: {
          sample_name: 'Milk',
          sample_quantity: '500 ml',
          sample_count: 1,
          condition_on_receipt: 'Good',
          received_date: new Date().toISOString()
        },
        parameters: [{ name: 'Fat', type: 'Chemical', unit: '%' }]
      });
    expect(postOutOfSeq.status).toBe(400);
    expect(postOutOfSeq.body.message).toMatch(/sequence/i);

    // PUT on existing Non-NABL job with duplicate custom ULR (320) must fail with 400
    const targetJob = await Job.create({
      jobCode: '2612019009',
      sampleSerial: 2612019009,
      status: 'ACTIVE',
      customer: { customer_name: 'Target Client' },
      sample: {
        sample_name: 'Grain',
        sample_id: '9009',
        sample_quantity: '500 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Non Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headUser._id }
      },
      createdBy: adminUser._id
    });

    const putDup = await request(app)
      .put(`/api/jobs/${targetJob._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        assignUlrToNonNabl: true,
        customUlrNumber: 320
      });
    expect(putDup.status).toBe(400);
    expect(putDup.body.message).toMatch(/already assigned/i);

    // PUT with valid next slot (326) rolls back UlrCounter if job.save() throws
    jest.spyOn(Job.prototype, 'save').mockRejectedValueOnce(new Error('Simulated update failure'));
    const putFail = await request(app)
      .put(`/api/jobs/${targetJob._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        assignUlrToNonNabl: true,
        customUlrNumber: 326
      });
    expect(putFail.status).toBe(500);

    const counterAfterFail = await UlrCounter.findOne({}).lean();
    expect(counterAfterFail.currentValue).toBe(325);
  });

  it('upgrades Non Nabl job to Nabl and prevents out-of-sequence override in PUT /:id', async () => {
    const yy = String(new Date().getFullYear()).slice(2);
    await UlrCounter.create({ prefix: 'TC-12434', currentValue: 325, lastYear: yy });

    const job = await Job.create({
      jobCode: '2612019010',
      sampleSerial: 2612019010,
      status: 'ACTIVE',
      customer: { customer_name: 'Override Client' },
      sample: {
        sample_name: 'Tea',
        sample_id: '9010',
        sample_quantity: '100 gm',
        sample_count: 1,
        condition_on_receipt: 'Good',
        received_date: new Date(),
        nabl_type: 'Non Nabl',
        ulr_no: null
      },
      distribution: {
        micro: { required: false, status: 'PENDING' },
        chemical: { required: true, status: 'ASSIGNED_TO_ASSISTANT', assignedHead: headUser._id }
      },
      createdBy: adminUser._id
    });

    const badOverride = await request(app)
      .put(`/api/jobs/${job._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sample: {
          ...job.sample.toObject(),
          ulr_no: `TC-12434${yy}00000342`
        }
      });
    expect(badOverride.status).toBe(400);

    const goodOverride = await request(app)
      .put(`/api/jobs/${job._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sample: {
          ...job.sample.toObject(),
          ulr_no: `TC-12434${yy}00000326`
        }
      });
    expect(goodOverride.status).toBe(200);
    expect(goodOverride.body.sample.ulr_no).toBe(`TC-12434${yy}00000326`);
    expect(goodOverride.body.sample.nabl_type).toBe('Nabl');
  });

  it('generateReport treats non-Hybrid job with sample.ulr_no as NABL even when reportType is non_nabl', async () => {
    const mockJob = {
      _id: 'report-ulr-upgrade-test',
      jobCode: '2610271878',
      customer: {
        customer_name: 'Scientech Technologies',
        customer_address: 'Indore',
        contact_person: 'Mr. Bharat'
      },
      sample: {
        sample_name: 'CTC Tea',
        sample_id: '779',
        sample_quantity: '200 gm',
        received_date: new Date('2026-10-27'),
        packing_details: 'Plastic polythene',
        condition_on_receipt: 'Satisfactory',
        nabl_type: 'Non Nabl',
        ulr_no: 'TC-124342600000342'
      },
      parameters: [
        { name: 'Lead (as Pb)', type: 'Chemical', unit: 'mg/kg', value: '1.39', testMethod: 'FSSAI' }
      ],
      testingPeriod: { startDate: new Date('2026-10-29'), endDate: new Date('2026-11-30') },
      completedAt: new Date('2026-11-02')
    };

    const buf = await generateReport(mockJob, 'non_nabl');
    const zip = await JSZip.loadAsync(buf);
    const headerFiles = Object.keys(zip.files).filter((k) => k.includes('header'));
    let combinedXml = await zip.file('word/document.xml').async('string');
    for (const h of headerFiles) {
      combinedXml += await zip.file(h).async('string');
    }
    expect(combinedXml).toContain('TC-124342600000342');
  });
});
