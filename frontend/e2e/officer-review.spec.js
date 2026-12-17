import { test, expect } from '@playwright/test';
import { loginAs, setupApiMocks } from './helpers/auth.js';
import { mockUsers, mockJobs } from './helpers/mockData.js';

const buildReviewTestJobs = () => [
  {
    _id: 'job-hyb-nabl',
    jobCode: '2612160501',
    clientName: 'Apex Beverages Pvt Ltd',
    sampleName: 'Mineral Water',
    status: 'REVIEW',
    isRetest: false,
    siblingJobId: {
      _id: 'job-hyb-non',
      jobCode: '2612160501-N',
      status: 'REVIEW',
      sample: { nabl_type: 'Non Nabl' },
    },
    sample: {
      sample_id: 'SMP-501',
      sample_name: 'Mineral Water',
      sample_quantity: '2 L',
      condition_on_receipt: 'Sealed',
      received_date: '2026-12-16T00:00:00.000Z',
      nabl_type: 'Nabl',
      ulr_no: 'TC-124342600000501',
      packing_details: 'PET Bottle',
      sample_description: 'Clear odourless liquid',
    },
    customer: {
      customer_name: 'Apex Beverages Pvt Ltd',
      customer_address: 'Indore Industrial Area',
      contact_person: 'Mr. Rohit Verma',
      mobile_number: '9988776655',
      email: 'rohit@apexbev.test',
    },
    compliance: { standard_specification: 'IS 10500:2012' },
    distribution: {
      chemical: { required: true, status: 'COMPLETED', assignedHead: mockUsers[3] },
      micro: { required: false, status: 'COMPLETED' },
    },
    parameters: [
      {
        parameterId: { _id: 'p-10', name: 'pH Value', type: 'Chemical', unit: '-', nablScope: 'nabl' },
        name: 'pH Value',
        type: 'Chemical',
        unit: '-',
        nablScope: 'nabl',
      },
    ],
    testInstances: [
      {
        _id: 'inst-hyb-nabl',
        status: 'COMPLETED',
        testingPeriod: {
          startDate: '2026-12-16T00:00:00.000Z',
          endDate: '2026-12-17T00:00:00.000Z',
        },
        results: [
          { parameterId: 'p-10', name: 'pH Value', unit: '-', value: '7.2', testMethod: 'IS 3025' },
        ],
      },
    ],
    history: [{ action: 'MOVED_TO_REVIEW', note: 'Testing complete; Awaiting review', timestamp: '2026-12-17T10:00:00.000Z' }],
    createdAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
  },
  {
    _id: 'job-hyb-non',
    jobCode: '2612160501-N',
    clientName: 'Apex Beverages Pvt Ltd',
    sampleName: 'Mineral Water',
    status: 'REVIEW',
    isRetest: false,
    siblingJobId: {
      _id: 'job-hyb-nabl',
      jobCode: '2612160501',
      status: 'REVIEW',
      sample: { nabl_type: 'Nabl', ulr_no: 'TC-124342600000501' },
    },
    sample: {
      sample_id: 'SMP-501',
      sample_name: 'Mineral Water',
      sample_quantity: '2 L',
      condition_on_receipt: 'Sealed',
      received_date: '2026-12-16T00:00:00.000Z',
      nabl_type: 'Non Nabl',
    },
    customer: {
      customer_name: 'Apex Beverages Pvt Ltd',
      customer_address: 'Indore Industrial Area',
    },
    distribution: {
      chemical: { required: false, status: 'COMPLETED' },
      micro: { required: true, status: 'COMPLETED', assignedHead: mockUsers[2] },
    },
    parameters: [
      {
        parameterId: { _id: 'p-11', name: 'E. coli', type: 'Micro', unit: 'CFU/ml', nablScope: 'non_nabl' },
        name: 'E. coli',
        type: 'Micro',
        unit: 'CFU/ml',
        nablScope: 'non_nabl',
      },
    ],
    testInstances: [
      {
        _id: 'inst-hyb-non',
        status: 'COMPLETED',
        results: [
          { parameterId: 'p-11', name: 'E. coli', unit: 'CFU/ml', value: 'Absent', testMethod: 'IS 15185' },
        ],
      },
    ],
    history: [{ action: 'MOVED_TO_REVIEW', note: 'Testing complete; Awaiting review', timestamp: '2026-12-17T10:00:00.000Z' }],
    createdAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
  },
  {
    ...mockJobs[1],
    _id: 'job-post-cutoff',
    jobCode: '2612250001',
    clientName: 'Modern Post Cutoff Foods',
    status: 'COMPLETED',
    createdAt: '2026-12-25T10:00:00.000Z',
    history: [{ action: 'CREATED', timestamp: '2026-12-25T10:00:00.000Z' }],
  },
];

test.describe('Admin Officer Review Queue & Lifecycle', () => {
  test('renders Review sidebar link without badge, opens paired Hybrid Review modal, swaps params without flipping NABL scope, stacks ReportModal, and finalizes', async ({ page }) => {
    const seededJobs = buildReviewTestJobs();
    let lastDraftPayload = null;
    let lastFinalizePayload = null;

    await setupApiMocks(page, {
      '/api/jobs/review-draft': async (route) => {
        lastDraftPayload = route.request().postDataJSON();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            message: 'Review draft saved',
            job: seededJobs[0],
            sibling: seededJobs[1],
            convertedFromHybrid: false,
          }),
        });
      },
      '/api/jobs/finalize-review': async (route) => {
        lastFinalizePayload = route.request().postDataJSON();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            message: 'Job finalized successfully',
            job: { ...seededJobs[0], status: 'COMPLETED' },
            sibling: { ...seededJobs[1], status: 'COMPLETED' },
            convertedFromHybrid: false,
          }),
        });
      },
      '/api/export/report': async (route) => {
        if (route.request().url().includes('/status')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ isCustom: false }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          body: globalThis.Buffer.from('PK\x03\x04mock-docx'),
        });
      },
      '/api/jobs': async (route) => {
        const url = route.request().url();
        if (url.includes('/api/jobs/review-config')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ legacyCutoffDate: '2026-12-20T00:00:00.000Z' }),
          });
        }
        if (url.includes('/finalize-review')) {
          lastFinalizePayload = route.request().postDataJSON();
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              message: 'Job finalized successfully',
              job: { ...seededJobs[0], status: 'COMPLETED' },
              sibling: { ...seededJobs[1], status: 'COMPLETED' },
            }),
          });
        }
        if (url.includes('/review-draft')) {
          lastDraftPayload = route.request().postDataJSON();
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              message: 'Review draft saved',
              job: seededJobs[0],
              sibling: seededJobs[1],
            }),
          });
        }
        const reviewOnly = url.includes('status=REVIEW');
        const list = reviewOnly ? seededJobs.filter((j) => j.status === 'REVIEW') : seededJobs;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jobs: list, hasMore: false, nextCursor: null }),
        });
      },
    });

    await loginAs(page, 'ADMIN_OFFICER');
    await page.goto('/admin-officer');

    const reviewLink = page.getByRole('link', { name: 'Review', exact: true });
    await expect(reviewLink).toBeVisible();
    await reviewLink.click();

    await expect(page.getByRole('heading', { name: 'Final Review Queue' })).toBeVisible();
    await expect(page.getByText('Hybrid Pair')).toBeVisible();
    await expect(page.getByText('Legacy Switch')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Open Review/i })).toHaveCount(0);
    await expect(page.getByText('Apex Beverages Pvt Ltd')).toBeVisible();

    const hybridCard = page.getByTestId('review-entry-2612160501');
    await expect(hybridCard).toContainText('2612160501');
    await expect(hybridCard).toContainText('|');
    await expect(hybridCard).toContainText('2612160501-N');
    await hybridCard.click();

    const nablDropzone = page.getByTestId('hybrid-dropzone-nabl');
    const nonNablDropzone = page.getByTestId('hybrid-dropzone-non-nabl');
    await expect(nablDropzone.getByText('pH Value', { exact: true })).toBeVisible();
    await expect(nonNablDropzone.getByText('E. coli', { exact: true })).toBeVisible();

    // Swap E. coli from Non-NABL sibling into NABL sibling WITHOUT flipping its Non-NABL scope
    await nonNablDropzone.getByRole('button', { name: /Move to NABL/i }).click();
    await expect(nablDropzone.getByText('E. coli', { exact: true })).toBeVisible();
    const scopeSelect = page.getByLabel('NABL status for E. coli');
    await expect(scopeSelect).toHaveValue('non_nabl');

    // Explicitly toggle E. coli NABL dropdown and rename E. coli via the explicit Edit button
    await scopeSelect.selectOption('nabl');
    await expect(scopeSelect).toHaveValue('nabl');
    await page.getByRole('button', { name: 'Edit name for E. coli' }).click();
    await page.getByLabel('Parameter name for E. coli').fill('E. coli *');
    await page.getByRole('button', { name: 'Save name for E. coli' }).click();
    await expect(nablDropzone.getByText('E. coli *', { exact: true })).toBeVisible();

    // Head signatory dropdowns are omitted; separate NABL & Non-NABL Reviewer + Abbreviations + Notes exist
    await expect(page.getByLabel(/Chemical Signatory/i)).toHaveCount(0);
    await expect(page.getByLabel(/Microbiology Signatory/i)).toHaveCount(0);

    const nablReviewerOptions = await page.locator('#review-nabl-reviewer-select option').allTextContents();
    expect(nablReviewerOptions.some((o) => o.includes('Analyst Alex'))).toBe(true);
    expect(nablReviewerOptions.some((o) => o.includes('Dr. Head Chemical'))).toBe(true);
    expect(nablReviewerOptions.some((o) => o.includes('Super Admin'))).toBe(false);
    expect(nablReviewerOptions.some((o) => o.includes('Officer Jane'))).toBe(false);

    await page.locator('#review-nabl-reviewer-select').selectOption('u-asst-1');
    await page.locator('#review-non-nabl-reviewer-select').selectOption('u-head-1');
    await page.locator('#review-nabl-abbreviations-input').fill('UOM: Unit of Measurement; QA: Quality Verified');
    await page.locator('#review-nabl-notes-input').fill('1) Custom NABL note.');
    await page.locator('#review-non-nabl-abbreviations-input').fill('UOM: Unit of Measurement; NN: Non NABL');
    await page.locator('#review-non-nabl-notes-input').fill('1) Custom Non-NABL note.');

    // Open stacked ReportModal from inside Review modal
    await page.getByRole('button', { name: 'Preview NABL Report' }).click();
    await expect(page.getByText(/Report: 2612160501/)).toBeVisible();
    expect(lastDraftPayload).toBeTruthy();
    expect(lastDraftPayload.siblingSwap.nablParamIds).toEqual(expect.arrayContaining(['p-10', 'p-11']));
    expect(lastDraftPayload.paramNames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ oldName: 'E. coli', name: 'E. coli *' }),
      ])
    );
    await page.getByRole('button', { name: 'Close report' }).click();

    // Finalize Review
    await page.getByRole('button', { name: /Finalize & Complete/i }).click();
    await page.getByRole('button', { name: 'Confirm Finalize' }).click();
    expect(lastFinalizePayload).toBeTruthy();
    expect(lastFinalizePayload.reviewer.userId).toBe('u-asst-1');
    expect(lastFinalizePayload.abbreviations).toContain('QA: Quality Verified');
    expect(lastFinalizePayload.notes).toContain('Custom NABL note.');
    expect(lastFinalizePayload.siblingDraft.reviewer.userId).toBe('u-head-1');
    expect(lastFinalizePayload.siblingDraft.notes).toContain('Custom Non-NABL note.');
  });

  test('enforces REVIEW action locks and pre-cutoff Move to Review eligibility in JobLogTable', async ({ page }) => {
    const tableJobs = [
      ...buildReviewTestJobs(),
      {
        ...mockJobs[1],
        _id: 'job-legacy-pre',
        jobCode: '2604230002',
        clientName: 'Legacy Pre Cutoff Dairy',
        status: 'COMPLETED',
        createdAt: '2026-04-21T10:00:00.000Z',
        history: [{ action: 'CREATED', timestamp: '2026-04-21T10:00:00.000Z' }],
      },
    ];

    let movedJobId = null;

    await setupApiMocks(page, {
      '/api/jobs': async (route) => {
        const url = route.request().url();
        if (url.includes('/api/jobs/review-config')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ legacyCutoffDate: '2026-12-20T00:00:00.000Z' }),
          });
        }
        if (url.includes('/move-to-review')) {
          movedJobId = 'job-legacy-pre';
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Job moved to review' }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jobs: tableJobs, hasMore: false, nextCursor: null }),
        });
      },
    });

    await loginAs(page, 'ADMIN_OFFICER');
    await page.goto('/admin-officer/jobs');

    // REVIEW job shows Review pill + Report button, hides Edit/Hold/Cancel while keeping Job History & Group Jobs
    await page.getByPlaceholder('Search Client or Code...').fill('Apex Beverages');
    await expect(page.getByText('Review', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Report' }).first()).toBeVisible();
    await page.getByTitle('Show Actions').first().click();
    const reviewMenu = page.locator('.action-dropdown-menu');
    await expect(reviewMenu.getByText('Job History')).toBeVisible();
    await expect(reviewMenu.getByText('Group Jobs')).toBeVisible();
    await expect(reviewMenu.getByText('Edit Job')).not.toBeVisible();
    await expect(reviewMenu.getByText('Place on Hold')).not.toBeVisible();
    await expect(reviewMenu.getByText('Cancel Job')).not.toBeVisible();
    await page.keyboard.press('Escape');

    // Post-cutoff COMPLETED job does NOT show Move to Review
    await page.getByPlaceholder('Search Client or Code...').fill('Modern Post Cutoff');
    await page.getByTitle('Show Actions').first().click();
    await expect(page.locator('.action-dropdown-menu').getByText('Move to Review')).not.toBeVisible();
    await page.keyboard.press('Escape');

    // Pre-cutoff COMPLETED job shows Move to Review and calls PUT /api/jobs/:id/move-to-review
    await page.getByPlaceholder('Search Client or Code...').fill('Legacy Pre Cutoff');
    await page.getByTitle('Show Actions').first().click();
    await page.locator('.action-dropdown-menu').getByText('Move to Review').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move to Review' }).click();
    expect(movedJobId).toBe('job-legacy-pre');
  });

  test('supports cursor-based InfiniteScroll pagination on Final Review Queue', async ({ page }) => {
    const page1Jobs = [
      ...buildReviewTestJobs().slice(0, 2),
      ...Array.from({ length: 12 }, (_, idx) => ({
        _id: `job-rev-p1-${idx}`,
        jobCode: `2612170${String(idx + 10).padStart(3, '0')}`,
        clientName: `Page One Client ${idx + 1}`,
        sampleName: 'Water',
        status: 'REVIEW',
        isRetest: false,
        sample: { sample_name: 'Water', nabl_type: 'Non Nabl' },
        customer: { customer_name: `Page One Client ${idx + 1}` },
        parameters: [],
        createdAt: '2026-12-17T08:00:00.000Z',
        updatedAt: '2026-12-17T09:00:00.000Z',
      })),
    ];
    const page2Job = {
      _id: 'job-rev-p2-1',
      jobCode: '2612170999',
      clientName: 'Infinite Scroll Second Page Client',
      sampleName: 'Milk',
      status: 'REVIEW',
      isRetest: false,
      sample: { sample_name: 'Milk', nabl_type: 'Nabl', ulr_no: 'TC-124342600000999' },
      customer: { customer_name: 'Infinite Scroll Second Page Client' },
      parameters: [],
      createdAt: '2026-12-16T07:00:00.000Z',
      updatedAt: '2026-12-16T08:00:00.000Z',
    };

    await setupApiMocks(page, {
      '/api/jobs': async (route) => {
        const url = route.request().url();
        if (url.includes('cursor=rev-cursor-1')) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ jobs: [page2Job], hasMore: false, nextCursor: null }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jobs: page1Jobs, hasMore: true, nextCursor: 'rev-cursor-1' }),
        });
      },
    });

    await loginAs(page, 'ADMIN_OFFICER');
    await page.goto('/admin-officer/review');

    await expect(page.getByText(/Page One Client 1\s*\|/).first()).toBeVisible();
    await page.locator('.layout-content').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(page.getByText(/Infinite Scroll Second Page Client/)).toBeVisible();
  });
});
