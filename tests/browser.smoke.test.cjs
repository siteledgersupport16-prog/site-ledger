const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const legacyState = {
  accounts: {
    labour: [{ id: 'labour_1', name: 'Mason' }],
    material: [{ id: 'material_1', name: 'Cement' }],
    supplier: [{ id: 'supplier_1', name: 'Supplier One' }],
    client: [{ id: 'client_1', name: 'Client One' }]
  },
  profile: { name: 'UI Tester', business: 'Test Firm', phone: '', address: '' },
  transactions: [
    {
      id: 'material_primary',
      date: '2026-12-25',
      section: 'material',
      accountId: 'material_1',
      subLedger: null,
      type: 'Debit',
      amount: 41000,
      notes: 'Test purchase',
      linkGroupId: 'material_group',
      auto: false,
      createdAt: 1
    },
    {
      id: 'engineer_mirror',
      date: '2026-12-25',
      section: 'engineer',
      accountId: null,
      subLedger: null,
      type: 'Debit',
      amount: 41000,
      notes: 'Test purchase',
      linkGroupId: 'material_group',
      auto: true,
      createdAt: 2
    }
  ]
};

const fakeFirebase = [
  '(() => {',
  '  const data = ' + JSON.stringify(legacyState) + ';',
  "  const uid = 'playwright-user';",
  '  const snapshot = value => ({',
  '    exists: value !== undefined,',
  '    metadata: { fromCache: false },',
  '    data: () => value === undefined ? undefined : JSON.parse(JSON.stringify(value)),',
  '    ref: { set: () => Promise.resolve() }',
  '  });',
  '  const authApi = {',
  "    onAuthStateChanged(callback) { setTimeout(() => callback({ uid, displayName: 'UI Test User', photoURL: null }), 0); return () => {}; },",
  '    signOut: () => Promise.resolve(),',
  '    signInWithPopup: () => Promise.resolve()',
  '  };',
  '  function collection(name) {',
  '    return { doc(documentId) {',
  "      const value = name === 'siteLedgers' && documentId === uid ? data : undefined;",
  '      const snap = snapshot(value);',
  '      return {',
  '        get: async () => snap,',
  '        onSnapshot(first, second) { const callback = typeof first === "function" ? first : second; setTimeout(() => callback(snap), 0); return () => {}; },',
  '        set: async () => {}',
  '      };',
  '    }};',
  '  }',
  '  const firestoreApi = { enablePersistence: () => Promise.resolve(), collection };',
  '  const authFactory = () => authApi;',
  '  authFactory.GoogleAuthProvider = function GoogleAuthProvider() {};',
  '  window.firebase = { initializeApp() {}, auth: authFactory, firestore: () => firestoreApi };',
  '})();'
].join('\n');

let server;
let browser;

test('Site Ledger renders safely and remains usable across mobile, tablet and desktop widths', {
  timeout: 90000
}, async t => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname !== '/' && pathname !== '/index.html') {
      response.writeHead(404);
      response.end('Not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serverUrl = 'http://127.0.0.1:' + server.address().port;

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.route('https://cdnjs.cloudflare.com/ajax/libs/firebase/9.23.0/firebase-app-compat.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: fakeFirebase })
  );
  await page.route('https://cdnjs.cloudflare.com/ajax/libs/firebase/9.23.0/firebase-auth-compat.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  );
  await page.route('https://cdnjs.cloudflare.com/ajax/libs/firebase/9.23.0/firebase-firestore-compat.js', route =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  );
  await page.route('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: [
        'window.__xlsxExports = [];',
        'window.XLSX = {',
        '  utils: {',
        '    book_new: () => ({ SheetNames: [], Sheets: {} }),',
        '    aoa_to_sheet: rows => ({ rows }),',
        '    book_append_sheet: (book, sheet, name) => { book.SheetNames.push(name); book.Sheets[name] = sheet; }',
        '  },',
        '  writeFile: (book, filename) => window.__xlsxExports.push({ filename, book: JSON.parse(JSON.stringify(book)) })',
        '};'
      ].join('\n')
    })
  );
  await page.route('https://fonts.googleapis.com/**', route => route.abort());
  await page.route('https://fonts.gstatic.com/**', route => route.abort());

  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#signInGate').waitFor({ state: 'hidden' });
  await page.getByText('Database migration required', { exact: true }).waitFor();

  assert.equal(await page.locator('#appRoot').isVisible(), true);
  assert.equal(await page.locator('#legacyReadOnlyContent').getAttribute('inert'), '');
  assert.equal(await page.locator('#sidebar').getAttribute('inert'), '');
  assert.equal(await page.getByRole('button', { name: 'Back up & migrate database' }).isEnabled(), true);

  for (const width of [320, 360, 375, 430, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(40);
    const metrics = await page.evaluate(() => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      main: document.getElementById('mainContent').clientWidth
    }));
    assert.ok(
      metrics.document <= metrics.viewport + 1,
      'unexpected page-level horizontal overflow at ' + width + 'px: ' + JSON.stringify(metrics)
    );
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#ribbonSummary').click();
  await page.getByText('Database migration required', { exact: true }).waitFor();
  assert.ok((await page.locator('#mainContent').innerText()).length > 80);

  await page.locator('#ribbonAll').click();
  await page.getByText('Database migration required', { exact: true }).waitFor();
  assert.ok((await page.locator('#mainContent').innerText()).includes('All Entries'));

  await page.locator('#ribbonProfile').click();
  await page.getByText('Database migration required', { exact: true }).waitFor();
  assert.ok((await page.locator('#mainContent').innerText()).includes('My Profile'));


  // Move the already-booted page into a disposable in-memory V2 ledger.
  // This exercises the real Daily Entry DOM and handlers without Firebase writes.
  await page.evaluate(() => {
    state = {
      accounts: {
        labour: [{ id: 'labour_1', name: 'Mason' }],
        material: [{ id: 'material_1', name: 'Cement' }],
        supplier: [{ id: 'supplier_1', name: 'Supplier One' }],
        client: [{ id: 'client_1', name: 'Client One' }]
      },
      profile: { name: 'UI Tester', business: 'Test Firm', phone: '', address: '' },
      transactions: []
    };
    loaded = true;
    storageMode = 'v2';
    dataIntegrityBlocked = false;
    activeView = 'entry';
    dateFilter = '2026-12-26';
    pendingClientType = 'Credit';
    pendingLabourType = 'Credit';
    pendingMaterialType = 'Credit';
    pendingSupplierType = 'Credit';
    pendingEngineerType = 'Credit';
    saveState = async () => true;
    window.__alerts = [];
    window.alert = message => window.__alerts.push(String(message));
    window.confirm = () => true;
    render();
  });

  // Changing Credit/Debit calls setEntryType(), which re-renders the form.
  // Set the intended types before entering values so the re-render cannot clear them.
  for (const sectionIndex of [1, 2, 3, 4]) {
    const debitButton = page.locator('.type-toggle').nth(sectionIndex).getByRole('button', { name: 'Debit' });
    try {
      await debitButton.click();
    } catch (error) {
      const layout = await debitButton.evaluate(element => {
        const ancestors = [];
        let node = element;
        while (node && ancestors.length < 12) {
          const style = getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          ancestors.push({
            tag: node.tagName,
            id: node.id || '',
            className: typeof node.className === 'string' ? node.className : '',
            position: style.position,
            display: style.display,
            overflowX: style.overflowX,
            overflowY: style.overflowY,
            height: Math.round(rect.height),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            clientHeight: node.clientHeight,
            scrollHeight: node.scrollHeight,
            scrollTop: node.scrollTop
          });
          node = node.parentElement;
        }
        return {
          viewport: { width: innerWidth, height: innerHeight, scrollY },
          document: {
            clientHeight: document.documentElement.clientHeight,
            scrollHeight: document.documentElement.scrollHeight,
            bodyScrollHeight: document.body.scrollHeight
          },
          ancestors
        };
      });
      throw new Error(error.message + '\\nSupplier Debit layout diagnostics: ' + JSON.stringify(layout));
    }
  }
  await page.locator('#de_date').fill('2026-12-26');
  await page.locator('#de_client_account').selectOption('client_1:project');
  await page.locator('#de_client_amount').fill('10');
  await page.locator('#de_labour_account').selectOption('labour_1');
  await page.locator('#de_labour_amount').fill('10');
  await page.locator('#de_material_account').selectOption('material_1');
  await page.locator('#de_material_amount').fill('10');
  await page.locator('#de_supplier_account').selectOption('supplier_1');
  await page.locator('#de_supplier_amount').fill('10');
  await page.locator('#de_engineer_amount').fill('10');
  await page.getByRole('button', { name: 'Save entries' }).click();

  const savedLedger = await page.evaluate(() => ({
    transactions: state.transactions,
    totals: overallTotals(),
    alerts: window.__alerts
  }));
  assert.equal(savedLedger.transactions.filter(tx => !tx.auto).length, 5, JSON.stringify(savedLedger));
  assert.equal(savedLedger.transactions.filter(tx => tx.auto).length, 8);
  assert.equal(savedLedger.totals.credit, 10);
  assert.equal(savedLedger.totals.debit, 40);
  assert.equal(savedLedger.totals.balance, -30);

  // Deleting a linked primary through the rendered All Entries table must
  // remove its Engineer and client-project mirrors as one linked group.
  await page.evaluate(() => { goTo('all'); setDateFilter('all'); });
  const labourRow = page.locator('tr').filter({ hasText: 'Mason' }).first();
  await labourRow.getByRole('button', { name: 'Edit' }).click();
  await page.locator('#editTxAmount').fill('12');
  await page.locator('#editTxNotes').fill('Edited browser QA labour');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForFunction(() => !document.getElementById('transactionEditModal')?.classList.contains('open') && state.transactions.some(tx => tx.section === 'labour' && !tx.auto && tx.amount === 12 && tx.notes === 'Edited browser QA labour'));
  const editedGroup = await page.evaluate(() => state.transactions.filter(tx => tx.linkGroupId && state.transactions.some(primary => primary.id === tx.id && !primary.auto)));
  const labourPrimary = editedGroup.find(tx => tx.section === 'labour' && !tx.auto);
  assert.equal(labourPrimary.amount, 12);
  assert.equal(labourPrimary.notes, 'Edited browser QA labour');
  assert.ok(editedGroup.filter(tx => tx.linkGroupId === labourPrimary.linkGroupId).every(tx => tx.amount === 12));

  // Deleting the edited linked primary must still remove the complete group.
  const editedLabourRow = page.locator('tr').filter({ hasText: 'Mason' }).first();
  await editedLabourRow.locator('.del-btn').click();
  const afterDelete = await page.evaluate(() => ({
    transactions: state.transactions,
    totals: overallTotals()
  }));
  assert.equal(afterDelete.transactions.some(tx => tx.section === 'labour'), false);
  assert.equal(afterDelete.transactions.some(tx => tx.auto && tx.section === 'engineer' && tx.notes.includes('Labour:')), false);
  assert.equal(afterDelete.transactions.filter(tx => !tx.auto).length, 4);
  assert.equal(afterDelete.totals.credit, 10);
  assert.equal(afterDelete.totals.debit, 30);
  assert.equal(afterDelete.totals.balance, -20);

  // Summary must show the client split and count only primary transactions in business totals.
  await page.locator('#ribbonSummary').click();
  await page.getByText('Business totals — real transactions', { exact: true }).waitFor();
  assert.ok((await page.locator('#mainContent').innerText()).includes('Client One'));
  const summaryState = await page.evaluate(() => ({
    totals: overallTotals(),
    clientClient: totalsFor('client', 'client_1', 'client'),
    clientProject: totalsFor('client', 'client_1', 'project')
  }));
  assert.equal(summaryState.totals.credit, 10);
  assert.equal(summaryState.totals.debit, 30);
  // The form selected the Client's project sub-ledger, not the client sub-ledger.
  assert.equal(summaryState.clientClient.credit, 0);
  assert.equal(summaryState.clientProject.credit, 10);
  assert.equal(summaryState.clientProject.debit, 30);

  // Account creation rejects duplicate names without adding a second account.
  await page.evaluate(() => { document.getElementById('add_labour').closest('details').open = true; });
  await page.locator('#add_labour').fill('QA Labour Account');
  await page.locator('#sidebar .section-group').filter({ has: page.locator('#add_labour') }).getByRole('button').click();
  await page.waitForFunction(() => state.accounts.labour.some(account => account.name === 'QA Labour Account'));
  assert.equal(await page.evaluate(() => state.accounts.labour.filter(account => account.name === 'QA Labour Account').length), 1);
  await page.locator('#add_labour').fill('QA Labour Account');
  await page.locator('#sidebar .section-group').filter({ has: page.locator('#add_labour') }).getByRole('button').click();
  assert.equal(await page.evaluate(() => state.accounts.labour.filter(account => account.name === 'QA Labour Account').length), 1);
  assert.ok(await page.evaluate(() => window.__alerts.some(message => message.includes('already exists'))));

  // Excel export should include one row per real transaction, not duplicate mirror rows.
  await page.locator('#ribbonSummary').click();
  await page.getByRole('button', { name: 'Export Excel (.xlsx)' }).click();
  const exported = await page.evaluate(() => window.__xlsxExports[0]);
  assert.ok(exported.filename.endsWith('.xlsx'));
  assert.ok(exported.book.SheetNames.includes('All Entries'));
  assert.ok(exported.book.SheetNames.includes('Summary'));
  assert.equal(exported.book.Sheets['All Entries'].rows.length, 5);
  assert.equal(exported.book.Sheets['Summary'].rows.at(-1)[0], 'BUSINESS TOTAL');
  assert.equal(exported.book.Sheets['Summary'].rows.at(-1)[2], 10);
  assert.equal(exported.book.Sheets['Summary'].rows.at(-1)[3], 30);

  // Profile edits are persisted through the normal UI handler.
  await page.locator('#ribbonProfile').click();
  await page.locator('#p_name').fill('Browser QA Engineer');
  await page.locator('#p_business').fill('Site Ledger Test Firm');
  await page.locator('#p_phone').fill('9000000000');
  await page.locator('#p_address').fill('Staging Test Address');
  await page.getByRole('button', { name: 'Save profile' }).click();
  const savedProfile = await page.evaluate(() => state.profile);
  assert.deepEqual(savedProfile, {
    name: 'Browser QA Engineer',
    business: 'Site Ledger Test Firm',
    phone: '9000000000',
    address: 'Staging Test Address'
  });

  assert.deepEqual(pageErrors, [], 'the browser must not report uncaught application errors');
  await page.close();
});

test.after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});
