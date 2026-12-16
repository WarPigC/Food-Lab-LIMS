/**
 * Parameter NABL Scope & Migration Tests (SP-3 P19 Phase 1)
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const Parameter = require('../models/Parameter');
const ParameterGroup = require('../models/ParameterGroup');
const Job = require('../models/Job');
const SampleCounter = require('../models/SampleCounter');
const User = require('../models/User');
const parameterRoutes = require('../routes/parameterRoutes');
const dataSettingsRoutes = require('../routes/dataSettingsRoutes');
const jobRoutes = require('../routes/jobRoutes');
const { setAllParamsNonNabl } = require('../scripts/setAllParamsNonNabl');

describe('SP-3 P19 Phase 1: Parameter nablScope & Migration', () => {
  let app;
  let officerUser;
  let officerToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_nabl_scope';
    await mongoose.connect(process.env.MONGO_TEST_URI);

    officerUser = await User.create({
      name: 'Officer NABL',
      email: `officer_nabl_${Date.now()}@example.com`,
      phone: '9876543219',
      password: 'password123',
      role: 'ADMIN_OFFICER'
    });

    officerToken = jwt.sign(
      { id: officerUser._id, role: officerUser.role },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    app = express();
    app.use(express.json());
    app.use('/api/parameters', parameterRoutes);
    app.use('/api/data-settings', dataSettingsRoutes);
    app.use('/api/jobs', jobRoutes);
  });

  afterAll(async () => {
    await User.deleteMany({ _id: officerUser._id });
    await Parameter.deleteMany({});
    await ParameterGroup.deleteMany({});
    await Job.deleteMany({});
    await SampleCounter.deleteMany({});
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Parameter.deleteMany({});
    await ParameterGroup.deleteMany({});
    await Job.deleteMany({});
    await SampleCounter.deleteMany({});
  });

  it('defaults Parameter.nablScope to non_nabl and validates updates', async () => {
    const createDefault = await request(app)
      .post('/api/parameters')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: 'Moisture', type: 'Chemical', unit: '%' });

    expect(createDefault.status).toBe(201);
    expect(createDefault.body.nablScope).toBe('non_nabl');

    const createBad = await request(app)
      .post('/api/parameters')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: 'Ash', type: 'Chemical', unit: '%', nablScope: 'invalid' });

    expect(createBad.status).toBe(400);

    const updateValid = await request(app)
      .put(`/api/parameters/${createDefault.body._id}`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ nablScope: 'nabl' });

    expect(updateValid.status).toBe(200);
    expect(updateValid.body.nablScope).toBe('nabl');

    const updateBad = await request(app)
      .put(`/api/parameters/${createDefault.body._id}`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ nablScope: 'something_else' });

    expect(updateBad.status).toBe(400);
  });

  it('supports nablScope on subgroup parameter creation', async () => {
    const sg = await ParameterGroup.create({
      group: 'Food',
      subGroup: 'Dairy',
      productCategories: [],
      parameters: []
    });

    const res = await request(app)
      .post(`/api/data-settings/subgroups/${sg._id}/parameters`)
      .set('Authorization', `Bearer ${officerToken}`)
      .send({ name: 'Fat Content', type: 'Chemical', unit: '%', nablScope: 'nabl' });

    expect(res.status).toBe(201);
    expect(res.body.parameter.nablScope).toBe('nabl');
  });

  it('hydrates Job.parameters[].nablScope from global Parameter documents on job creation', async () => {
    const nablParam = await Parameter.create({
      s_no: 1,
      name: 'Lead',
      type: 'Chemical',
      unit: 'mg/kg',
      nablScope: 'nabl'
    });
    const nonNablParam = await Parameter.create({
      s_no: 2,
      name: 'Total Ash',
      type: 'Chemical',
      unit: '%',
      nablScope: 'non_nabl'
    });

    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${officerToken}`)
      .send({
        nablMode: 'nabl',
        customer: { customer_name: 'Scope Client' },
        sample: {
          sample_name: 'Tea',
          sample_quantity: '250 gm',
          sample_count: 1,
          condition_on_receipt: 'Good',
          received_date: new Date().toISOString()
        },
        parameters: [
          { parameterId: nablParam._id, name: 'Lead', type: 'Chemical', unit: 'mg/kg' },
          { parameterId: nonNablParam._id, name: 'Total Ash', type: 'Chemical', unit: '%' }
        ]
      });

    expect(res.status).toBe(201);
    expect(res.body.parameters).toHaveLength(2);
    expect(res.body.parameters[0].nablScope).toBe('nabl');
    expect(res.body.parameters[1].nablScope).toBe('non_nabl');
  });

  it('migration script sets all existing parameters to non_nabl only when apply is true', async () => {
    await mongoose.connection.db.collection('parameters').insertMany([
      { s_no: 10, name: 'Legacy No Scope', type: 'Chemical', unit: '%' },
      { s_no: 11, name: 'Legacy NABL', type: 'Micro', unit: 'CFU/g', nablScope: 'nabl' },
      { s_no: 12, name: 'Already Non NABL', type: 'Chemical', unit: 'mg/L', nablScope: 'non_nabl' }
    ]);

    const dryResult = await setAllParamsNonNabl({ apply: false });
    expect(dryResult.totalCount).toBe(3);
    expect(dryResult.toUpdateCount).toBe(2);
    expect(dryResult.applied).toBe(false);

    const beforeApply = await Parameter.findOne({ name: 'Legacy NABL' }).lean();
    expect(beforeApply.nablScope).toBe('nabl');

    const applyResult = await setAllParamsNonNabl({ apply: true });
    expect(applyResult.applied).toBe(true);
    expect(applyResult.modifiedCount).toBe(2);

    const allParams = await Parameter.find({}).lean();
    expect(allParams.every((p) => p.nablScope === 'non_nabl')).toBe(true);
  });
});
