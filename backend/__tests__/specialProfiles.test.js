/**
 * Special Profiles Auto-Seeding & Route Fallback Tests (SP-3 P18 / B16)
 */

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const SpecialProfile = require('../models/SpecialProfile');
const User = require('../models/User');
const specialProfileRoutes = require('../routes/specialProfileRoutes');
const { ensureSpecialProfilesSeeded, ensureSpecialProfileByKey } = require('../utils/specialProfileSeeder');
const { invalidateByPrefix } = require('../utils/serverCache');

describe('SP-3 P18: Special Profiles Auto-Seeding & Fallbacks', () => {
  let app;
  let headUser;
  let headToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_special_profiles';
    await mongoose.connect(process.env.MONGO_TEST_URI);

    headUser = await User.create({
      name: 'Special Profile Head',
      email: `sp_head_${Date.now()}@example.com`,
      phone: '9876543219',
      password: 'password123',
      role: 'HEAD',
      department: 'Chemical'
    });

    headToken = jwt.sign(
      { id: headUser._id, role: headUser.role },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    app = express();
    app.use(express.json());
    app.use('/api/special-profiles', specialProfileRoutes);
  });

  afterAll(async () => {
    await User.deleteMany({ _id: headUser._id });
    await SpecialProfile.deleteMany({});
    invalidateByPrefix('specialProfiles');
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await SpecialProfile.deleteMany({});
    invalidateByPrefix('specialProfiles');
  });

  it('seeds all 3 baseline profiles and waterIso10500 full & short variants on an empty DB', async () => {
    const docs = await ensureSpecialProfilesSeeded();
    const keys = docs.map(d => d.key).sort();
    expect(keys).toEqual(['fattyAcids', 'pesticides', 'waterIso10500']);

    const water = docs.find(d => d.key === 'waterIso10500');
    expect(water.parameters.length).toBeGreaterThan(10);
    expect(water.variants.map(v => v.key).sort()).toEqual(['full', 'short']);

    const shortVariant = water.variants.find(v => v.key === 'short');
    expect(shortVariant.parameters.length).toBe(3);
  });

  it('backfills missing full/short variants on an existing legacy waterIso10500 doc without overwriting custom edits on other profiles', async () => {
    await SpecialProfile.create({
      key: 'waterIso10500',
      label: 'Water ISO 10500',
      description: 'Legacy water profile without variants',
      isExclusive: true,
      parameters: [{ name: 'pH', unit: '-', testMethod: 'IS 3025' }],
      variants: []
    });

    await SpecialProfile.create({
      key: 'pesticides',
      label: 'Food Pesticides',
      description: 'Custom edited pesticides',
      isExclusive: false,
      parameters: [],
      variants: [
        {
          key: 'GCMSMS',
          label: 'GCM Panel (GCMSMS)',
          parameters: [{ name: 'Custom Pesticide X', unit: 'mg/kg', specification: '0.01' }]
        },
        {
          key: 'LCMSMS',
          label: 'LCM Panel (LCMSMS)',
          parameters: [{ name: 'Custom Pesticide Y', unit: 'mg/kg', specification: '0.02' }]
        }
      ]
    });

    await ensureSpecialProfilesSeeded();

    const water = await SpecialProfile.findOne({ key: 'waterIso10500' });
    expect(water.variants.map(v => v.key).sort()).toEqual(['full', 'short']);
    expect(water.variants.find(v => v.key === 'short').parameters.length).toBe(3);

    const pest = await SpecialProfile.findOne({ key: 'pesticides' });
    expect(pest.variants.find(v => v.key === 'GCMSMS').parameters[0].name).toBe('Custom Pesticide X');
  });

  it('GET /api/special-profiles auto-seeds an empty DB and does not cache empty array', async () => {
    const res1 = await request(app)
      .get('/api/special-profiles')
      .set('Authorization', `Bearer ${headToken}`);

    expect(res1.status).toBe(200);
    expect(res1.body.length).toBe(3);
    const waterSummary = res1.body.find(p => p.key === 'waterIso10500');
    expect(waterSummary).toBeDefined();
    expect(waterSummary.variants.map(v => v.key).sort()).toEqual(['full', 'short']);

    // Second request (served from cache or DB) should also return 3 items
    const res2 = await request(app)
      .get('/api/special-profiles')
      .set('Authorization', `Bearer ${headToken}`);
    expect(res2.status).toBe(200);
    expect(res2.body.length).toBe(3);
  });

  it('GET /api/special-profiles/waterIso10500 auto-seeds and returns full + short when missing from DB', async () => {
    const res = await request(app)
      .get('/api/special-profiles/waterIso10500')
      .set('Authorization', `Bearer ${headToken}`);

    expect(res.status).toBe(200);
    expect(res.body.key).toBe('waterIso10500');
    expect(res.body.variants.map(v => v.key).sort()).toEqual(['full', 'short']);
  });

  it('GET /api/special-profiles/:key still returns 404 for unknown profile keys', async () => {
    const res = await request(app)
      .get('/api/special-profiles/nonExistentProfileKey')
      .set('Authorization', `Bearer ${headToken}`);

    expect(res.status).toBe(404);
  });

  it('keeps waterIso10500 immutable (403 on PUT) while ensureSpecialProfileByKey seeds on demand', async () => {
    const seeded = await ensureSpecialProfileByKey('waterIso10500');
    expect(seeded).toBeTruthy();
    expect(seeded.variants.map(v => v.key).sort()).toEqual(['full', 'short']);

    const putRes = await request(app)
      .put('/api/special-profiles/waterIso10500/parameters')
      .set('Authorization', `Bearer ${headToken}`)
      .send({ parameters: [] });

    expect(putRes.status).toBe(403);
  });
});
