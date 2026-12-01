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
const User = require('../models/User');
const SystemLog = require('../models/SystemLog');
const testRoutes = require('../routes/testRoutes');
const { attemptUlrAssignment, rollbackUlrCounterSlot } = require('../utils/ulrService');

describe('Review & ULR Service Hardening', () => {
  let app;
  let headUser;
  let analystUser;
  let headToken;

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

    headToken = jwt.sign(
      { id: headUser._id, role: headUser.role },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    app = express();
    app.use(express.json());
    app.use('/api/tests', testRoutes);
  });

  afterAll(async () => {
    await User.deleteMany({ _id: { $in: [headUser._id, analystUser._id] } });
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await UlrCounter.deleteMany({});
    await SystemLog.deleteMany({});
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Job.deleteMany({});
    await TestInstance.deleteMany({});
    await UlrCounter.deleteMany({});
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
    expect(updatedJob.specialProfiles.waterIso10500).toEqual({ enabled: false, variant: null });
    expect(updatedJob.distribution.chemical.status).toBe('COMPLETED');
    expect(updatedJob.sample.ulr_no).toBe(`TC-12434${yy}00000101`);
    expect(updatedJob.history.map((h) => h.action)).toEqual(['ULR_ASSIGNED', 'COMPLETED']);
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
});
