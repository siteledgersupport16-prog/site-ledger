const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApplication(file = 'index.html') {
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match, 'application script must exist');

  // Exercise the actual inline application code without booting Firebase or
  // touching any real user account / Firestore data.
  const script = match[1].replace(
    /const FIREBASE_CONFIGURED\s*=\s*firebaseConfig\.apiKey\s*!==\s*"YOUR_API_KEY";/,
    'const FIREBASE_CONFIGURED = false;'
  );
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          style: {},
          textContent: '',
          innerHTML: '',
          value: '',
          disabled: false
        });
      }
      return elements.get(id);
    }
  };
  const sandbox = {
    document,
    window: { addEventListener() {} },
    navigator: { onLine: true },
    console,
    alert() {},
    confirm() { return true; },
    TextEncoder,
    Blob,
    URL,
    Date,
    Math,
    JSON,
    Intl,
    Number,
    String,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    Error
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { timeout: 2000 });
  return sandbox;
}

function accounts() {
  return {
    labour: [{ id: 'labour_1', name: 'Mason' }],
    material: [{ id: 'material_1', name: 'Cement' }],
    supplier: [{ id: 'supplier_1', name: 'Supplier One' }],
    client: [{ id: 'client_1', name: 'Client One' }]
  };
}

function transaction(id, section, accountId, subLedger, type, amount, linkGroupId, auto, createdAt, date = '2026-12-25') {
  return {
    id, date, section, accountId, subLedger, type, amount,
    notes: 'test', linkGroupId, auto, createdAt
  };
}

function baseLinkedState() {
  return {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: [
      transaction('primary_1', 'material', 'material_1', null, 'Debit', 41000, 'group_1', false, 1),
      transaction('engineer_1', 'engineer', null, null, 'Debit', 41000, 'group_1', true, 2),
      transaction('client_1', 'client', 'client_1', 'project', 'Debit', 41000, 'group_1', true, 3),
      transaction('supplier_1', 'supplier', 'supplier_1', null, 'Debit', 41000, 'group_1', true, 4)
    ]
  };
}

function withRemoteConcurrentEntry(state) {
  return {
    ...JSON.parse(JSON.stringify(state)),
    transactions: [
      ...JSON.parse(JSON.stringify(state.transactions)),
      transaction('remote_entry', 'client', 'client_1', 'client', 'Credit', 10000, 'remote_group', false, 5, '2026-12-26')
    ]
  };
}

test('paise arithmetic avoids floating-point drift', () => {
  const app = loadApplication();
  const totals = app.totalsFromTransactions([
    { type: 'Credit', amount: 0.10 },
    { type: 'Credit', amount: 0.20 },
    { type: 'Debit', amount: 0.05 }
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(totals)), {
    credit: 0.30, debit: 0.05, balance: 0.25
  });
});

test('credit minus debit produces the correct closing balance', () => {
  const app = loadApplication();
  const totals = app.totalsFromTransactions([
    { type: 'Credit', amount: 300000 },
    { type: 'Debit', amount: 41000 }
  ]);
  assert.equal(totals.balance, 259000);
});

test('selected-date report carries the opening balance forward', () => {
  const app = loadApplication();
  const history = [
    transaction('old_credit', 'engineer', null, null, 'Credit', 300000, 'old_group', false, 1, '2026-12-24'),
    transaction('today_debit', 'engineer', null, null, 'Debit', 41000, 'debit_group', false, 2, '2026-12-25'),
    transaction('today_credit', 'engineer', null, null, 'Credit', 20000, 'credit_group', false, 3, '2026-12-25')
  ];
  const metrics = app.ledgerPeriodMetrics(history, '2026-12-25');
  assert.equal(metrics.opening, 300000);
  assert.equal(metrics.period.balance, -21000);
  assert.equal(metrics.closing, 279000);
});

test('overall business totals exclude automatic mirror rows', () => {
  const app = loadApplication();
  const linked = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(linked), app);
  const totals = app.overallTotals();
  assert.equal(totals.debit, 41000);
  assert.equal(totals.balance, -41000);
});

test('normalization rejects orphaned and mismatched automatic mirrors', () => {
  const app = loadApplication();
  const valid = baseLinkedState();
  const orphan = { ...valid, transactions: [valid.transactions[1]] };
  assert.throws(() => app.normalizeStateShape(orphan), /Orphan linked transaction/);

  const mismatch = JSON.parse(JSON.stringify(valid));
  mismatch.transactions[1].amount = 41001;
  assert.throws(() => app.normalizeStateShape(mismatch), /does not match its original/);
});

test('normalization rejects unsafe imported IDs', () => {
  const app = loadApplication();
  const invalidAccount = baseLinkedState();
  invalidAccount.accounts.material[0].id = 'x"><img src=x>';
  assert.throws(() => app.normalizeStateShape(invalidAccount), /Invalid account ID/);

  const invalidTransaction = baseLinkedState();
  invalidTransaction.transactions[0].id = 'x"><script>';
  assert.throws(() => app.normalizeStateShape(invalidTransaction), /Invalid transaction ID/);

  const invalidGroup = baseLinkedState();
  invalidGroup.transactions[0].linkGroupId = 'x"><script>';
  assert.throws(() => app.normalizeStateShape(invalidGroup), /Invalid transaction link group ID/);
});

test('normalization rejects zero, negative and over-precision amounts', () => {
  const app = loadApplication();
  for (const amount of [0, -1, 1.234]) {
    const invalid = baseLinkedState();
    invalid.transactions[0].amount = amount;
    assert.throws(() => app.normalizeStateShape(invalid));
  }
});

test('concurrent remote entries survive a local deletion of one mirror', () => {
  const app = loadApplication();
  const base = baseLinkedState();
  const local = JSON.parse(JSON.stringify(base));
  local.transactions = local.transactions.filter(t => t.id !== 'supplier_1');
  const remote = withRemoteConcurrentEntry(base);
  const merged = app.mergeLocalChanges(base, local, remote);
  const ids = merged.transactions.map(t => t.id);
  assert.ok(ids.includes('primary_1'));
  assert.ok(ids.includes('engineer_1'));
  assert.ok(ids.includes('client_1'));
  assert.ok(!ids.includes('supplier_1'));
  assert.ok(ids.includes('remote_entry'));
});

test('deleting a primary transaction removes its mirror group but preserves unrelated remote entries', () => {
  const app = loadApplication();
  const base = baseLinkedState();
  const local = JSON.parse(JSON.stringify(base));
  local.transactions = [];
  const remote = withRemoteConcurrentEntry(base);
  const merged = app.mergeLocalChanges(base, local, remote);
  assert.deepEqual(merged.transactions.map(t => t.id), ['remote_entry']);
});

test('concurrent independent transactions are merged instead of overwritten', () => {
  const app = loadApplication();
  const base = {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: []
  };
  const local = {
    ...JSON.parse(JSON.stringify(base)),
    transactions: [transaction('local_entry', 'engineer', null, null, 'Debit', 2000, 'local_group', false, 1)]
  };
  const remote = {
    ...JSON.parse(JSON.stringify(base)),
    transactions: [transaction('remote_entry', 'engineer', null, null, 'Credit', 1000, 'remote_group', false, 2)]
  };
  const merged = app.mergeLocalChanges(base, local, remote);
  assert.deepEqual(merged.transactions.map(t => t.id).sort(), ['local_entry', 'remote_entry']);
});

test('invalid calendar dates are rejected', () => {
  const app = loadApplication();
  assert.equal(app.isValidDateString('2026-02-28'), true);
  assert.equal(app.isValidDateString('2026-02-30'), false);
  assert.equal(app.isValidDateString('26-12-2026'), false);
});

test('Firestore size guard rejects a document before the hard service limit', () => {
  const app = loadApplication();
  const belowLimit = { payload: 'x'.repeat(890 * 1024) };
  const aboveLimit = { payload: 'x'.repeat(901 * 1024) };
  assert.ok(app.assertFirestoreDocumentSize(belowLimit) < 900 * 1024);
  assert.throws(
    () => app.assertFirestoreDocumentSize(aboveLimit),
    /approaching the 1 MiB limit/
  );
});


test('expanded Firestore documents reconstruct the exact legacy ledger', () => {
  const app = loadApplication();
  const legacy = baseLinkedState();
  const accountDocuments = [];
  for (const section of ['labour', 'material', 'supplier', 'client']) {
    for (const account of legacy.accounts[section]) {
      accountDocuments.push({ id: account.id, section, name: account.name });
    }
  }
  const transactionDocuments = legacy.transactions.map(tx => ({ ...tx }));
  const rebuilt = app.buildV2StateFromDocuments(
    { profile: legacy.profile, schemaVersion: 2, migrationState: 'complete' },
    accountDocuments,
    transactionDocuments
  );
  assert.equal(app.ledgerStatesEquivalent(legacy, rebuilt), true);
  assert.equal(rebuilt.transactions.length, legacy.transactions.length);
});

test('migration equality is not affected by Firestore document field ordering', () => {
  const app = loadApplication();
  const legacy = baseLinkedState();
  const reordered = JSON.parse(JSON.stringify(legacy));
  reordered.accounts.material[0] = { name: 'Cement', id: 'material_1' };
  reordered.transactions[0] = {
    createdAt: 1,
    auto: false,
    linkGroupId: 'group_1',
    notes: 'test',
    amount: 41000,
    type: 'Debit',
    subLedger: null,
    accountId: 'material_1',
    section: 'material',
    date: '2026-12-25',
    id: 'primary_1'
  };
  assert.equal(app.ledgerStatesEquivalent(legacy, reordered), true);
});

test('linked transaction groups are planned as atomic Firestore write groups', () => {
  const app = loadApplication();
  const remote = baseLinkedState();
  const next = JSON.parse(JSON.stringify(remote));
  next.transactions = [];
  const groups = app.planV2WriteGroups(remote, next);
  const transactionGroups = groups.filter(group => group.some(op => op.collection === 'transactions'));
  assert.equal(transactionGroups.length, 1);
  assert.equal(transactionGroups[0].length, 4);
  assert.equal(
    JSON.stringify(transactionGroups[0].map(op => op.id).sort()),
    JSON.stringify(['client_1', 'engineer_1', 'primary_1', 'supplier_1'])
  );
});

test('removing a single optional mirror does not schedule deletion of its primary', () => {
  const app = loadApplication();
  const remote = baseLinkedState();
  const next = JSON.parse(JSON.stringify(remote));
  next.transactions = next.transactions.filter(tx => tx.id !== 'supplier_1');
  const groups = app.planV2WriteGroups(remote, next);
  const transactionOps = groups.flat().filter(op => op.collection === 'transactions');
  assert.equal(
    JSON.stringify(transactionOps),
    JSON.stringify([{ collection: 'transactions', id: 'supplier_1', type: 'delete' }])
  );
});

test('new account documents are written before transactions that reference them', () => {
  const app = loadApplication();
  const remote = {
    accounts: { labour: [], material: [], supplier: [], client: [] },
    transactions: [],
    profile: { name: '', business: '', phone: '', address: '' }
  };
  const next = JSON.parse(JSON.stringify(remote));
  next.accounts.material.push({ id: 'material_new', name: 'New Cement' });
  next.transactions.push(transaction(
    'new_material_tx', 'material', 'material_new', null, 'Debit', 1500, 'new_group', false, 1
  ));
  const groups = app.planV2WriteGroups(remote, next);
  const accountIndex = groups.findIndex(group => group.some(op => op.collection === 'accounts'));
  const transactionIndex = groups.findIndex(group => group.some(op => op.collection === 'transactions'));
  assert.ok(accountIndex >= 0);
  assert.ok(transactionIndex > accountIndex);
});

test('migration writes each linked group in one group and removes stale records', () => {
  const app = loadApplication();
  const target = baseLinkedState();
  const existingAccounts = [
    { id: 'material_1', section: 'material', name: 'Old Cement' },
    { id: 'stale_account', section: 'labour', name: 'Removed' }
  ];
  const existingTransactions = [
    ...target.transactions.map(tx => ({ ...tx })),
    transaction('stale_tx', 'engineer', null, null, 'Debit', 100, 'stale_group', false, 8)
  ];
  const groups = app.planV2MigrationGroups(target, existingAccounts, existingTransactions);
  const staleTxOps = groups.flat().filter(op => op.collection === 'transactions' && op.id === 'stale_tx');
  const staleAccountOps = groups.flat().filter(op => op.collection === 'accounts' && op.id === 'stale_account');
  assert.equal(
    JSON.stringify(staleTxOps),
    JSON.stringify([{ collection: 'transactions', id: 'stale_tx', type: 'delete' }])
  );
  assert.equal(
    JSON.stringify(staleAccountOps),
    JSON.stringify([{ collection: 'accounts', id: 'stale_account', type: 'delete' }])
  );
  const migratedGroup = groups.find(group => group.length === 4 && group.every(op => op.collection === 'transactions'));
  assert.ok(migratedGroup, 'all transaction mirrors must be copied in one linked group');
});

test('large Firestore histories no longer depend on a single root document', () => {
  const app = loadApplication();
  const large = {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: []
  };
  for (let i = 0; i < 2500; i++) {
    large.transactions.push(transaction(
      'tx_' + i,
      'engineer',
      null,
      null,
      i % 2 ? 'Debit' : 'Credit',
      100 + (i % 50),
      'group_' + i,
      false,
      i + 1,
      '2026-12-25'
    ));
  }
  assert.equal(app.normalizeStateShape(large).transactions.length, 2500);
  assert.equal(app.v2TransactionDocuments(large).length, 2500);
  assert.doesNotThrow(() => app.assertV2DocumentSizes(large));
});


class FakeDocumentSnapshot {
  constructor(id, value, ref = null) {
    this.id = id;
    this.ref = ref;
    this.exists = value !== undefined;
    this._value = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    this.metadata = { fromCache: false };
  }
  data() {
    return this._value === undefined ? undefined : JSON.parse(JSON.stringify(this._value));
  }
}

class FakeCollectionSnapshot {
  constructor(docs) {
    this.docs = docs;
    this.metadata = { fromCache: false };
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(callback) {
    this.docs.forEach(callback);
  }
}

class FakeDocumentReference {
  constructor(database, path) {
    this.database = database;
    this.path = path;
    this.id = path.split('/').pop();
  }
  collection(name) {
    return new FakeCollectionReference(this.database, this.path + '/' + name);
  }
  async get() {
    if (this.database.onDocumentGet) await this.database.onDocumentGet(this.path);
    return new FakeDocumentSnapshot(this.id, this.database.documents.get(this.path));
  }
  onSnapshot() {
    return () => {};
  }
  async set(value, options = {}) {
    const next = options.merge
      ? { ...(this.database.documents.get(this.path) || {}), ...JSON.parse(JSON.stringify(value)) }
      : JSON.parse(JSON.stringify(value));
    this.database.documents.set(this.path, next);
  }
  async delete() {
    this.database.documents.delete(this.path);
  }
}

class FakeCollectionReference {
  constructor(database, path) {
    this.database = database;
    this.path = path;
  }
  doc(id) {
    return new FakeDocumentReference(this.database, this.path + '/' + id);
  }
  async get() {
    const prefix = this.path + '/';
    const docs = [];
    for (const [path, value] of this.database.documents.entries()) {
      if (!path.startsWith(prefix)) continue;
      const remainder = path.slice(prefix.length);
      if (!remainder || remainder.includes('/')) continue;
      docs.push(new FakeDocumentSnapshot(
        remainder,
        value,
        new FakeDocumentReference(this.database, this.path + '/' + remainder)
      ));
    }
    return new FakeCollectionSnapshot(docs);
  }
  onSnapshot() {
    return () => {};
  }
}

class FakeWriteBatch {
  constructor(database) {
    this.database = database;
    this.operations = [];
  }
  set(reference, value) {
    this.operations.push({ type: 'set', path: reference.path, value: JSON.parse(JSON.stringify(value)) });
    return this;
  }
  delete(reference) {
    this.operations.push({ type: 'delete', path: reference.path });
    return this;
  }
  async commit() {
    if (this.database.failNextBatch) {
      this.database.failNextBatch = false;
      throw new Error('Simulated batch interruption');
    }
    // Apply the batch atomically after all operations have been staged.
    const next = new Map(this.database.documents);
    for (const operation of this.operations) {
      if (operation.type === 'delete') next.delete(operation.path);
      else next.set(operation.path, operation.value);
    }
    this.database.documents = next;
    this.database.batchCommitCount++;
    return [];
  }
}

class FakeFirestoreTransaction {
  constructor(database) {
    this.database = database;
    this.operations = [];
  }
  async get(reference) {
    if (!(reference instanceof FakeDocumentReference)) {
      throw new TypeError('Transactions can only read DocumentReference objects.');
    }
    return reference.get();
  }
  set(reference, value, options = {}) {
    this.operations.push({
      type: 'set',
      path: reference.path,
      value: options.merge
        ? { ...(this.database.documents.get(reference.path) || {}), ...JSON.parse(JSON.stringify(value)) }
        : JSON.parse(JSON.stringify(value))
    });
    return this;
  }
  delete(reference) {
    this.operations.push({ type: 'delete', path: reference.path });
    return this;
  }
  async commit() {
    const next = new Map(this.database.documents);
    for (const operation of this.operations) {
      if (operation.type === 'delete') next.delete(operation.path);
      else next.set(operation.path, operation.value);
    }
    this.database.documents = next;
  }
}

class FakeFirestore {
  constructor() {
    this.documents = new Map();
    this.batchCommitCount = 0;
    this.transactionCommitCount = 0;
    this.failNextBatch = false;
    this.failNextTransaction = false;
  }
  async runTransaction(callback) {
    const transaction = new FakeFirestoreTransaction(this);
    const result = await callback(transaction);
    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new Error('Simulated transaction commit failure');
    }
    await transaction.commit();
    this.transactionCommitCount++;
    return result;
  }
  collection(name) {
    return new FakeCollectionReference(this, name);
  }
  batch() {
    return new FakeWriteBatch(this);
  }
  seed(path, value) {
    this.documents.set(path, JSON.parse(JSON.stringify(value)));
  }
  read(path) {
    const value = this.documents.get(path);
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }
}

function installFakeDatabase(app, database) {
  app.__fakeDatabase = database;
  vm.runInContext('db = __fakeDatabase', app);
}

test('Firestore migration copies, verifies and preserves the original legacy document', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'migration_user';
  const legacy = baseLinkedState();
  legacy.profile = { name: 'Engineer', business: 'Test Firm', phone: '123', address: 'Test Address' };
  database.seed('siteLedgers/' + uid, legacy);
  installFakeDatabase(app, database);

  const migrated = await app.initializeV2Ledger(uid, legacy);
  const active = await app.readV2State(uid, 'server');

  assert.equal(active.rootData.schemaVersion, 2);
  assert.equal(active.rootData.migrationState, 'complete');
  assert.equal(app.ledgerStatesEquivalent(legacy, migrated), true);
  assert.equal(app.ledgerStatesEquivalent(legacy, active.state), true);
  assert.equal(app.ledgerStatesEquivalent(legacy, database.read('siteLedgers/' + uid)), true);
  assert.equal(database.read('siteLedgerV2/' + uid).transactionCount, legacy.transactions.length);
});

test('fresh V2 initialization is not labelled as a legacy migration', async () => {
  const app = loadApplication('staging/index.html');
  const database = new FakeFirestore();
  const uid = 'fresh_ledger_user';
  const fresh = {
    accounts: app.defaultAccounts(),
    transactions: [],
    profile: { name: '', business: '', phone: '', address: '' }
  };
  installFakeDatabase(app, database);

  const initialized = await app.initializeV2Ledger(uid, fresh, { origin: 'fresh' });
  const root = database.read('siteLedgerV2/' + uid);
  const active = await app.readV2State(uid, 'server');

  assert.equal(root.migrationState, 'complete');
  assert.equal(root.ledgerOrigin, 'fresh');
  assert.equal(Object.hasOwn(root, 'legacyBackupPath'), false);
  assert.equal(root.accountCount, app.v2AccountDocuments(fresh).length);
  assert.equal(root.transactionCount, 0);
  assert.equal(app.ledgerStatesEquivalent(fresh, initialized), true);
  assert.equal(app.ledgerStatesEquivalent(fresh, active.state), true);
  assert.equal(database.read('siteLedgers/' + uid), undefined);
});

test('an interrupted migration resumes without modifying the legacy backup', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'resume_user';
  const legacy = baseLinkedState();
  database.seed('siteLedgers/' + uid, legacy);
  database.failNextBatch = true;
  installFakeDatabase(app, database);

  await assert.rejects(
    app.initializeV2Ledger(uid, legacy),
    /Simulated batch interruption/
  );
  assert.equal(database.read('siteLedgerV2/' + uid).migrationState, 'copying');
  assert.equal(app.ledgerStatesEquivalent(legacy, database.read('siteLedgers/' + uid)), true);

  const resumed = await app.initializeV2Ledger(uid, legacy);
  const active = await app.readV2State(uid, 'server');
  assert.equal(active.rootData.migrationState, 'complete');
  assert.equal(app.ledgerStatesEquivalent(legacy, resumed), true);
  assert.equal(app.ledgerStatesEquivalent(legacy, active.state), true);
  assert.equal(app.ledgerStatesEquivalent(legacy, database.read('siteLedgers/' + uid)), true);
});

test('offline pending sync freezes the legacy ledger before reading its migration snapshot', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'offline_migration_user';
  const legacy = baseLinkedState();
  const local = JSON.parse(JSON.stringify(legacy));
  local.transactions.push(transaction(
    'offline_pending_entry', 'engineer', null, null, 'Debit', 2500,
    'offline_pending_group', false, 9
  ));
  database.seed('siteLedgers/' + uid, legacy);

  const storage = new Map();
  storage.set('siteLedger.pending.v1.' + uid, JSON.stringify({
    base: legacy,
    local,
    mode: 'merge',
    storageMode: 'legacy',
    savedAt: 1
  }));
  app.localStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); }
  };
  app.render = () => {};
  app.setSyncStatus = () => {};

  let legacyReads = 0;
  database.onDocumentGet = async path => {
    if (path === 'siteLedgers/' + uid) {
      legacyReads++;
      assert.equal(
        database.read('siteLedgerV2/' + uid)?.migrationState,
        'copying',
        'legacy writes must be frozen before reading the source snapshot'
      );
    }
  };

  installFakeDatabase(app, database);
  vm.runInContext('currentUser = { uid: "offline_migration_user" }', app);

  assert.equal(await app.flushOfflinePending(uid), true);
  assert.equal(legacyReads, 1);
  assert.equal(database.read('siteLedgerV2/' + uid).migrationState, 'complete');
  const active = await app.readV2State(uid, 'server');
  assert.equal(
    active.state.transactions.some(tx => tx.id === 'offline_pending_entry'),
    true
  );
  assert.equal(
    app.ledgerStatesEquivalent(legacy, database.read('siteLedgers/' + uid)),
    true,
    'the legacy recovery copy must remain unchanged'
  );
  assert.equal(storage.has('siteLedger.pending.v1.' + uid), false);
});

test('a large migration is split into bounded Firestore batches and verified', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'large_migration_user';
  const legacy = {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: []
  };
  for (let i = 0; i < 405; i++) {
    legacy.transactions.push(transaction(
      'large_tx_' + i,
      'engineer',
      null,
      null,
      i % 2 ? 'Debit' : 'Credit',
      125.50,
      'large_group_' + i,
      false,
      i + 1
    ));
  }
  database.seed('siteLedgers/' + uid, legacy);
  installFakeDatabase(app, database);

  const migrated = await app.initializeV2Ledger(uid, legacy);
  const active = await app.readV2State(uid, 'server');
  assert.equal(migrated.transactions.length, 405);
  assert.equal(active.state.transactions.length, 405);
  assert.equal(app.ledgerStatesEquivalent(legacy, active.state), true);
  assert.ok(database.batchCommitCount >= 2, '405 transaction documents must require multiple bounded batches');
  assert.equal(app.ledgerStatesEquivalent(legacy, database.read('siteLedgers/' + uid)), true);
});


test('V2 save merges a concurrent remote entry and commits the change atomically', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'v2_save_user';
  const base = {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: []
  };
  const remote = JSON.parse(JSON.stringify(base));
  remote.transactions.push(transaction(
    'remote_entry', 'engineer', null, null, 'Credit', 5000, 'remote_group', false, 2
  ));
  database.seed('siteLedgerV2/' + uid, {
    schemaVersion: 2,
    migrationState: 'complete',
    profile: base.profile,
    revision: 3
  });
  for (const account of app.v2AccountDocuments(base)) {
    database.seed('siteLedgerV2/' + uid + '/accounts/' + account.id, account);
  }
  for (const tx of remote.transactions) {
    database.seed('siteLedgerV2/' + uid + '/transactions/' + tx.id, tx);
  }
  installFakeDatabase(app, database);

  const local = JSON.parse(JSON.stringify(base));
  local.transactions.push(transaction(
    'local_entry', 'engineer', null, null, 'Debit', 1200, 'local_group', false, 3
  ));
  const saved = await app.saveV2State(uid, base, local);
  const stored = await app.readV2State(uid, 'server');

  assert.deepEqual(
    JSON.parse(JSON.stringify(saved.transactions.map(tx => tx.id).sort())),
    ['local_entry', 'remote_entry']
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(stored.state.transactions.map(tx => tx.id).sort())),
    ['local_entry', 'remote_entry']
  );
  assert.equal(database.transactionCommitCount, 1);
  assert.equal(database.read('siteLedgerV2/' + uid).revision, 4);
});

test('V2 save refuses oversized write sets before committing any partial changes', async () => {
  const app = loadApplication();
  const database = new FakeFirestore();
  const uid = 'v2_write_limit_user';
  const base = {
    accounts: accounts(),
    profile: { name: '', business: '', phone: '', address: '' },
    transactions: []
  };
  database.seed('siteLedgerV2/' + uid, {
    schemaVersion: 2,
    migrationState: 'complete',
    profile: base.profile,
    revision: 1
  });
  for (const account of app.v2AccountDocuments(base)) {
    database.seed('siteLedgerV2/' + uid + '/accounts/' + account.id, account);
  }
  installFakeDatabase(app, database);
  const local = JSON.parse(JSON.stringify(base));
  for (let i = 0; i < 450; i++) {
    local.transactions.push(transaction(
      'oversize_' + i, 'engineer', null, null, 'Debit', 1,
      'oversize_group_' + i, false, i + 1
    ));
  }

  await assert.rejects(
    app.saveV2State(uid, base, local),
    /more than 449 records/
  );
  assert.equal(database.transactionCommitCount, 0);
  assert.equal((await app.readV2State(uid, 'server')).state.transactions.length, 0);
});


function prepareDailyEntry(app, selectedSections, type) {
  const values = {
    de_date: '2026-12-26',
    de_client_account: selectedSections.includes('client') ? 'client_1:project' : '',
    de_client_amount: selectedSections.includes('client') ? '100.00' : '',
    de_client_notes: 'generated client case',
    de_labour_account: selectedSections.includes('labour') ? 'labour_1' : '',
    de_labour_amount: selectedSections.includes('labour') ? '100.00' : '',
    de_labour_notes: 'generated labour case',
    de_material_account: selectedSections.includes('material') ? 'material_1' : '',
    de_material_amount: selectedSections.includes('material') ? '100.00' : '',
    de_material_notes: 'generated material case',
    de_material_link_supplier: '',
    de_supplier_account: selectedSections.includes('supplier') ? 'supplier_1' : '',
    de_supplier_amount: selectedSections.includes('supplier') ? '100.00' : '',
    de_supplier_notes: 'generated supplier case',
    de_engineer_amount: selectedSections.includes('engineer') ? '100.00' : '',
    de_engineer_notes: 'generated engineer case',
    saveEntriesBtn: ''
  };
  for (const [id, value] of Object.entries(values)) {
    app.document.getElementById(id).value = value;
  }
  app.alert = message => { app.__alerts.push(String(message)); };
  app.__alerts = [];
  vm.runInContext(`
    state = {
      accounts: {
        labour: [{id:'labour_1',name:'Mason'}],
        material: [{id:'material_1',name:'Cement'}],
        supplier: [{id:'supplier_1',name:'Supplier One'}],
        client: [{id:'client_1',name:'Client One'}]
      },
      profile: {name:'',business:'',phone:'',address:''},
      transactions: []
    };
    pendingClientType = pendingLabourType = pendingMaterialType =
      pendingSupplierType = pendingEngineerType = ${JSON.stringify(type)};
    render = () => {};
    saveState = async () => true;
  `, app);
}

test('generated Daily Entry combinations save every selected section and mirror linked costs exactly once', async () => {
  const sections = ['client', 'labour', 'material', 'supplier', 'engineer'];
  let combinations = 0;
  for (let mask = 1; mask < (1 << sections.length); mask++) {
    const selected = sections.filter((section, index) => mask & (1 << index));
    for (const type of ['Credit', 'Debit']) {
      const app = loadApplication('staging/index.html');
      prepareDailyEntry(app, selected, type);
      await app.saveDailyEntry();
      const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
      const primary = saved.filter(tx => !tx.auto);
      const mirrors = saved.filter(tx => tx.auto);
      assert.equal(primary.length, selected.length, 'one primary per selected section: ' + selected.join(','));
      assert.equal(primary.every(tx => tx.type === type && tx.date === '2026-12-26' && tx.amount === 100), true);
      assert.equal(new Set(saved.map(tx => tx.id)).size, saved.length, 'transaction IDs must be unique');
      assert.equal(new Set(saved.map(tx => tx.linkGroupId)).size, selected.length, 'each entry gets its own link group');
      const expectedEngineerMirrors =
        (selected.includes('labour') ? 1 : 0) +
        (type === 'Debit' && selected.includes('material') ? 1 : 0) +
        (type === 'Debit' && selected.includes('supplier') ? 1 : 0) +
        (selected.includes('client') ? 1 : 0);
      const expectedClientMirrors = selected.includes('client')
        ? (selected.includes('labour') ? 1 : 0) +
          (type === 'Debit' ? ['material', 'supplier'].filter(section => selected.includes(section)).length : 0) +
          (selected.includes('engineer') ? 1 : 0)
        : 0;
      assert.equal(mirrors.filter(tx => tx.section === 'engineer').length, expectedEngineerMirrors);
      assert.equal(mirrors.filter(tx => tx.section === 'client').length, expectedClientMirrors);
      assert.equal(mirrors.length, expectedEngineerMirrors + expectedClientMirrors);
      assert.equal(saved.filter(tx => tx.section === 'engineer' && !tx.auto).length, selected.includes('engineer') ? 1 : 0);
      assert.equal(saved.filter(tx => tx.section === 'client' && tx.subLedger === 'project' && tx.auto).length, expectedClientMirrors);
      const totals = app.overallTotals();
      const includedCount = selected.length - (type === 'Credit' ? ['material', 'supplier'].filter(section => selected.includes(section)).length : 0);
      assert.equal(totals[type.toLowerCase()], includedCount * 100);
      assert.equal(totals[type === 'Credit' ? 'debit' : 'credit'], 0);
      assert.equal(totals.balance, type === 'Credit' ? includedCount * 100 : -includedCount * 100);
      assert.equal(app.__alerts.some(message => /saved/.test(message)), true);
      combinations++;
    }
  }
  assert.equal(combinations, 62);
});


test('Client credits create a linked main Engineer receipt with source identification', async () => {
  const app = loadApplication('staging/index.html');
  prepareDailyEntry(app, ['client'], 'Credit');
  await app.saveDailyEntry();

  let saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 2);
  const client = saved.find(tx => tx.section === 'client' && !tx.auto);
  const engineerMirror = saved.find(tx => tx.section === 'engineer' && tx.auto);
  assert.ok(client);
  assert.ok(engineerMirror);
  assert.equal(engineerMirror.type, 'Credit');
  assert.equal(engineerMirror.amount, 100);
  assert.equal(engineerMirror.date, client.date);
  assert.equal(engineerMirror.linkGroupId, client.linkGroupId);
  assert.equal(engineerMirror.notes, 'generated client case', 'the Engineer mirror preserves the entered note');
  assert.equal(app.overallTotals().credit, 100, 'business totals count the Client receipt once');

  const engineerSource = vm.runInContext('primarySiblingLabelFor(state.transactions.find(tx => tx.section === "engineer"))', app);
  assert.match(engineerSource, /Client One/);

  await app.applyTransactionEdit(engineerMirror.id, {
    date: '2026-12-27', type: 'Credit', amount: '125', notes: 'Edited client receipt'
  });
  saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.ok(saved.every(tx => tx.date === '2026-12-27' && tx.type === 'Credit' && tx.amount === 125));
  assert.equal(app.overallTotals().credit, 125);

  await app.deleteTransaction(engineerMirror.id);
  saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 0, 'deleting the Engineer mirror removes its Client primary');
});

test('Client debits create a linked Engineer debit with source identification', async () => {
  const app = loadApplication('staging/index.html');
  prepareDailyEntry(app, ['client'], 'Debit');
  await app.saveDailyEntry();

  let saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 2);
  const client = saved.find(tx => tx.section === 'client' && !tx.auto);
  const engineerMirror = saved.find(tx => tx.section === 'engineer' && tx.auto);
  assert.ok(client);
  assert.ok(engineerMirror);
  assert.equal(engineerMirror.type, 'Debit');
  assert.equal(engineerMirror.amount, 100);
  assert.equal(engineerMirror.date, client.date);
  assert.equal(engineerMirror.linkGroupId, client.linkGroupId);
  assert.equal(engineerMirror.notes, 'generated client case');
  assert.equal(app.overallTotals().debit, 100, 'business totals count the Client debit once');

  const engineerSource = vm.runInContext('primarySiblingLabelFor(state.transactions.find(tx => tx.section === "engineer"))', app);
  assert.match(engineerSource, /Client One/);

  await app.applyTransactionEdit(engineerMirror.id, {
    date: '2026-12-27', type: 'Debit', amount: '125', notes: 'Edited client expense'
  });
  saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.ok(saved.every(tx => tx.date === '2026-12-27' && tx.type === 'Debit' && tx.amount === 125));
  assert.equal(app.overallTotals().debit, 125);

  await app.deleteTransaction(engineerMirror.id);
  saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 0, 'deleting the Engineer mirror removes its Client primary');
});

test('Engineer receipts and expenses link to the selected client Engineer Selavu ledger', async () => {
  for (const type of ['Credit', 'Debit']) {
    const app = loadApplication('staging/index.html');
    prepareDailyEntry(app, ['engineer'], type);
    app.document.getElementById('de_client_account').value = 'client_1:project';
    await app.saveDailyEntry();

    let saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 2);
    const engineer = saved.find(tx => tx.section === 'engineer' && !tx.auto);
    const clientMirror = saved.find(tx => tx.section === 'client' && tx.auto);
    assert.ok(engineer);
    assert.ok(clientMirror);
    assert.equal(clientMirror.subLedger, 'project');
    assert.equal(clientMirror.accountId, 'client_1');
    assert.equal(clientMirror.type, type);
    assert.equal(clientMirror.amount, 100);
    assert.equal(clientMirror.linkGroupId, engineer.linkGroupId);
    assert.equal(app.overallTotals()[type.toLowerCase()], 100, 'business totals count the real Engineer entry once');

    await app.applyTransactionEdit(clientMirror.id, {
      date: '2026-12-27',
      type: 'Debit',
      amount: '125',
      notes: 'Edited Engineer payment'
    });
    saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 2);
    assert.ok(saved.every(tx => tx.date === '2026-12-27' && tx.type === 'Debit' && tx.amount === 125));
    assert.equal(app.overallTotals().debit, 125, 'linked mirror is excluded from business totals');

    await app.deleteTransaction(clientMirror.id);
    saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 0, 'deleting from the Client side removes the linked Engineer transaction too');
  }
});

test('generated Daily Entry invalid amounts are rejected without partial ledger mutation', async () => {
  for (const [section, amount] of [
    ['client', '0'], ['labour', '-5'], ['material', '1.239'],
    ['supplier', 'not-a-number'], ['engineer', 'Infinity']
  ]) {
    const app = loadApplication('staging/index.html');
    prepareDailyEntry(app, [section], 'Debit');
    const inputId = 'de_' + section + '_amount';
    app.document.getElementById(inputId).value = amount;
    await app.saveDailyEntry();
    const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 0, section + ' invalid amount must not partially save');
    assert.equal(app.__alerts.some(message => /(valid number greater than zero|Money amounts must have at most two decimal places|Invalid money amount)/.test(message)), true);
  }
});

test('generated Daily Entry missing-account checks reject all four account-backed sections', async () => {
  for (const section of ['client', 'labour', 'material', 'supplier']) {
    const app = loadApplication('staging/index.html');
    prepareDailyEntry(app, [section], 'Debit');
    app.document.getElementById('de_' + section + '_account').value = '';
    await app.saveDailyEntry();
    const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 0, section + ' missing account must block the entire save');
    assert.equal(app.__alerts.some(message => new RegExp('Select a ' + section + ' account').test(message)), true);
  }
});

test('deleting an account that owns a primary entry removes its complete linked group', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  initial.transactions.push(transaction(
    'unrelated_entry', 'engineer', null, null, 'Credit', 9000,
    'unrelated_group', false, 10
  ));
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {}; confirm = () => true;', app);

  await app.deleteAccount('material', 'material_1');
  const after = JSON.parse(vm.runInContext('JSON.stringify(state)', app));

  assert.equal(after.accounts.material.some(account => account.id === 'material_1'), false);
  assert.equal(after.transactions.some(tx => tx.linkGroupId === 'group_1'), false);
  assert.deepEqual(after.transactions.map(tx => tx.id), ['unrelated_entry']);
});

test('deleting a client account removes its incoming mirror but preserves the source transaction', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {}; confirm = () => true;', app);

  await app.deleteAccount('client', 'client_1');
  const after = JSON.parse(vm.runInContext('JSON.stringify(state)', app));

  assert.equal(after.accounts.client.some(account => account.id === 'client_1'), false);
  assert.deepEqual(
    after.transactions.map(tx => tx.id).sort(),
    ['engineer_1', 'primary_1', 'supplier_1']
  );
  assert.equal(after.transactions.some(tx => tx.auto === false), true);
});

test('failed account deletion sync restores the complete previous ledger', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => false; render = () => {}; confirm = () => true;', app);

  await app.deleteAccount('material', 'material_1');
  const after = JSON.parse(vm.runInContext('JSON.stringify(state)', app));

  assert.deepEqual(after, initial);
});

test('deleting a primary transaction through the UI handler removes every linked mirror', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {}; confirm = () => true;', app);

  await app.deleteTransaction('primary_1');
  const after = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));

  assert.equal(after.some(tx => tx.linkGroupId === 'group_1'), false);
  assert.deepEqual(after, []);
});

test('cancelling primary transaction deletion leaves the ledger unchanged', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {}; confirm = () => false;', app);

  await app.deleteTransaction('primary_1');
  const after = JSON.parse(vm.runInContext('JSON.stringify(state)', app));

  assert.deepEqual(after, initial);
});

test('editing a standalone transaction updates its values and keeps its identity', async () => {
  const app = loadApplication();
  const initial = {
    accounts: { labour:[], material:[], supplier:[], client:[{id:'client_1',name:'QA Client'}] },
    profile: { name:'', business:'', phone:'', address:'' },
    transactions: [{
      id:'credit_1', date:'2026-12-27', section:'client', accountId:'client_1',
      subLedger:'project', type:'Credit', amount:1000, notes:'before',
      linkGroupId:'group_credit', auto:false, createdAt:10
    }]
  };
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {};', app);

  await app.applyTransactionEdit('credit_1', {
    date:'2026-12-28', type:'Debit', amount:'300.50', notes:'corrected note'
  });
  const after = JSON.parse(vm.runInContext('JSON.stringify(state)', app));
  assert.deepEqual(after.transactions[0], {
    ...initial.transactions[0], date:'2026-12-28', type:'Debit',
    amount:300.5, notes:'corrected note'
  });
});

test('editing a linked primary updates every mirror atomically and preserves mirror notes', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {};', app);

  await app.applyTransactionEdit('primary_1', {
    date:'2026-12-28', type:'Credit', amount:'125.75', notes:'edited primary'
  });
  const after = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(after.length, 4);
  after.forEach(tx => {
    assert.equal(tx.date, '2026-12-28');
    assert.equal(tx.type, 'Credit');
    assert.equal(tx.amount, 125.75);
  });
  assert.equal(after.find(tx => tx.id === 'primary_1').notes, 'edited primary');
  assert.equal(after.find(tx => tx.id === 'engineer_1').notes, initial.transactions.find(tx => tx.id === 'engineer_1').notes);
  assert.equal(after.find(tx => tx.id === 'supplier_1').notes, initial.transactions.find(tx => tx.id === 'supplier_1').notes);
  assert.equal(new Set(after.map(tx => tx.id)).size, 4);
});

test('editing from an automatic mirror resolves and updates its original transaction group', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {};', app);

  await app.applyTransactionEdit('engineer_1', {
    date:'2026-12-29', type:'Debit', amount:'90', notes:'updated from mirror'
  });
  const after = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.ok(after.every(tx => tx.date === '2026-12-29' && tx.type === 'Debit' && tx.amount === 90));
  assert.equal(after.find(tx => tx.id === 'primary_1').notes, 'updated from mirror');
});

test('invalid transaction edits are rejected without changing the ledger', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {};', app);

  await assert.rejects(
    app.applyTransactionEdit('primary_1', {date:'2026-02-30', type:'Debit', amount:'0', notes:'bad'}),
    /valid transaction date/
  );
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state)', app)), initial);
});

test('failed transaction edit sync restores the complete previous linked group', async () => {
  const app = loadApplication();
  const initial = baseLinkedState();
  vm.runInContext('state = ' + JSON.stringify(initial) + '; saveState = async () => false; render = () => {};', app);

  await assert.rejects(
    app.applyTransactionEdit('primary_1', {date:'2026-12-28', type:'Debit', amount:'125', notes:'should roll back'}),
    /could not be synchronized/
  );
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state)', app)), initial);
});

test('linked transaction edit survives a real mocked Firestore failure with full rollback and retry', async () => {
  const app = loadApplication('staging/index.html');
  const database = new FakeFirestore();
  const uid = 'linked_edit_failure_user';
  const initial = baseLinkedState();
  database.seed('siteLedgerV2/' + uid, {
    schemaVersion: 2,
    migrationState: 'complete',
    profile: initial.profile,
    revision: 1,
    transactionCount: initial.transactions.length,
    accountCount: app.v2AccountDocuments(initial).length
  });
  for (const account of app.v2AccountDocuments(initial)) {
    database.seed('siteLedgerV2/' + uid + '/accounts/' + account.id, account);
  }
  for (const tx of initial.transactions) {
    database.seed('siteLedgerV2/' + uid + '/transactions/' + tx.id, tx);
  }
  installFakeDatabase(app, database);

  const storage = new Map();
  vm.runInContext(
    'localStorage = __testStorage; state = ' + JSON.stringify(initial) +
    '; lastSyncedState = ' + JSON.stringify(initial) +
    '; currentUser = {uid:' + JSON.stringify(uid) + '}; storageMode = "v2";' +
    'navigator.onLine = true; render = () => {}; setSyncStatus = () => {};',
    Object.assign(app, { __testStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); }
    }})
  );

  database.failNextTransaction = true;
  await assert.rejects(
    app.applyTransactionEdit('primary_1', {
      date: '2026-12-28', type: 'Credit', amount: '125', notes: 'must roll back'
    }),
    /could not be synchronized/
  );

  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state)', app)), initial);
  const afterFailure = await app.readV2State(uid, 'server');
  assert.deepEqual(
    JSON.parse(JSON.stringify(afterFailure.state)),
    initial,
    'Firestore must retain every original transaction and mirror after the failed commit'
  );
  assert.equal(database.read('siteLedgerV2/' + uid).revision, 1);
  assert.equal(database.transactionCommitCount, 0);

  const expected = JSON.parse(JSON.stringify(initial));
  expected.transactions.forEach(tx => {
    tx.date = '2026-12-28';
    tx.type = 'Credit';
    tx.amount = 125;
  });
  expected.transactions.find(tx => tx.id === 'primary_1').notes = 'successful retry';

  // Retry the same atomic persistence operation directly. This isolates the
  // Firestore transaction retry from the UI save queue and proves the database
  // accepts a subsequent valid linked-group write after the injected failure.
  const retryResult = await app.saveV2State(uid, initial, expected);
  assert.deepEqual(JSON.parse(JSON.stringify(retryResult)), expected);

  const afterRetry = await app.readV2State(uid, 'server');
  assert.deepEqual(JSON.parse(JSON.stringify(afterRetry.state)), expected);
  assert.equal(database.read('siteLedgerV2/' + uid).revision, 2);
  assert.equal(database.transactionCommitCount, 1);
});

test('duplicate Daily Entry submissions while the first save is pending create only one linked group', async () => {
  const app = loadApplication('staging/index.html');
  prepareDailyEntry(app, ['labour'], 'Debit');
  let finishSave;
  let saveCalls = 0;
  const pendingSave = new Promise(resolve => { finishSave = resolve; });
  app.__pendingSave = () => {
    saveCalls++;
    return pendingSave;
  };
  vm.runInContext('saveState = __pendingSave', app);

  const firstSubmission = app.saveDailyEntry();
  const duplicateSubmission = app.saveDailyEntry();
  await duplicateSubmission;

  const whilePending = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saveCalls, 1, 'the in-progress guard must allow only one persistence call');
  assert.equal(whilePending.length, 2, 'one labour entry and its engineer mirror must be created once');
  assert.equal(new Set(whilePending.map(tx => tx.linkGroupId)).size, 1);

  finishSave(true);
  await firstSubmission;
  const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 2);
  assert.equal(saveCalls, 1);
});

test('failed Daily Entry persistence rolls back completely and a retry saves exactly one linked group', async () => {
  const app = loadApplication('staging/index.html');
  prepareDailyEntry(app, ['labour'], 'Credit');
  let saveCalls = 0;
  app.__retrySave = async () => ++saveCalls > 1;
  vm.runInContext('saveState = __retrySave', app);

  await app.saveDailyEntry();
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app)), []);
  assert.equal(saveCalls, 1);

  await app.saveDailyEntry();
  const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saveCalls, 2);
  assert.equal(saved.length, 2);
  assert.equal(saved.filter(tx => !tx.auto).length, 1);
  assert.equal(saved.filter(tx => tx.auto && tx.section === 'engineer').length, 1);
  assert.equal(new Set(saved.map(tx => tx.linkGroupId)).size, 1);
});

test('invalid transaction edit values never partially change a linked group', async () => {
  const invalidValues = [
    { date: '2026-12-28', type: 'Debit', amount: '0', notes: 'invalid' },
    { date: '2026-12-28', type: 'Debit', amount: '-1', notes: 'invalid' },
    { date: '2026-12-28', type: 'Debit', amount: '1.239', notes: 'invalid' },
    { date: '2026-12-28', type: 'Transfer', amount: '10', notes: 'invalid' },
    { date: '2026-12-28', type: 'Debit', amount: '10', notes: 'x'.repeat(501) }
  ];

  for (const values of invalidValues) {
    const app = loadApplication();
    const initial = baseLinkedState();
    vm.runInContext(
      'state = ' + JSON.stringify(initial) + '; saveState = async () => true; render = () => {};',
      app
    );
    await assert.rejects(app.applyTransactionEdit('primary_1', values));
    assert.deepEqual(
      JSON.parse(vm.runInContext('JSON.stringify(state)', app)),
      initial,
      'invalid edit must leave all linked transaction copies unchanged'
    );
  }
});

test('concurrent remote entry is preserved while a local linked transaction edit is merged', () => {
  const app = loadApplication();
  const base = baseLinkedState();
  const local = JSON.parse(JSON.stringify(base));
  local.transactions.forEach(tx => {
    tx.date = '2026-12-28';
    tx.type = 'Credit';
    tx.amount = 125;
  });
  local.transactions.find(tx => tx.id === 'primary_1').notes = 'edited primary';
  const remote = withRemoteConcurrentEntry(base);

  const merged = app.mergeLocalChanges(base, local, remote);
  const editedGroup = merged.transactions.filter(tx => tx.linkGroupId === 'group_1');
  assert.equal(editedGroup.length, 4);
  assert.ok(editedGroup.every(tx =>
    tx.date === '2026-12-28' && tx.type === 'Credit' && tx.amount === 125
  ));
  assert.equal(editedGroup.find(tx => tx.id === 'primary_1').notes, 'edited primary');
  assert.ok(merged.transactions.some(tx => tx.id === 'remote_entry'));
});



test('Client selector names both ledgers explicitly and toggles Client Selavu-only form mode', () => {
  const app = loadApplication('staging/index.html');
  vm.runInContext(`
    state = {
      accounts: { labour:[], material:[], supplier:[], client:[{id:'client_1',name:'Vijaya'}] },
      profile: {name:'',business:'',phone:'',address:''},
      transactions: []
    };
  `, app);
  const options = JSON.parse(vm.runInContext('JSON.stringify(flattenedClientList())', app));
  assert.deepEqual(options, [
    { value:'client_1:project', label:'Vijaya — Engineer Selavu' },
    { value:'client_1:client', label:'Vijaya — Client Selavu' }
  ]);

  const nonClient = app.document.getElementById('nonClientEntrySections');
  const help = app.document.getElementById('clientLinkHelp');
  const selector = app.document.getElementById('de_client_account');
  selector.value = 'client_1:client';
  app.handleClientLedgerSelection();
  assert.equal(nonClient.style.display, 'none');
  assert.equal(help.style.display, 'none');

  selector.value = 'client_1:project';
  app.handleClientLedgerSelection();
  assert.equal(nonClient.style.display, '');
  assert.equal(help.style.display, '');
});

test('Client Selavu credits and debits are mirrored to the main Engineer ledger', async () => {
  for (const type of ['Credit', 'Debit']) {
    const app = loadApplication('staging/index.html');
    prepareDailyEntry(app, ['client'], type);
    app.document.getElementById('de_client_account').value = 'client_1:client';
    await app.saveDailyEntry();

    const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 2, 'Client Selavu creates a primary entry and one Engineer mirror');
    const primary = saved.find(tx => tx.section === 'client');
    const mirror = saved.find(tx => tx.section === 'engineer');
    assert.ok(primary && mirror);
    assert.equal(primary.accountId, 'client_1');
    assert.equal(primary.subLedger, 'client');
    assert.equal(primary.type, type);
    assert.equal(primary.amount, 100);
    assert.equal(primary.notes, 'generated client case');
    assert.equal(primary.auto, false);
    assert.equal(mirror.type, type);
    assert.equal(mirror.amount, 100);
    assert.equal(mirror.auto, true);
    assert.equal(mirror.linkGroupId, primary.linkGroupId);
    assert.equal(mirror.notes, 'generated client case');
    assert.equal(app.overallTotals()[type.toLowerCase()], 100, 'linked mirror must not double-count business totals');
    assert.equal(app.totalsFor('client', 'client_1', 'client')[type.toLowerCase()], 100);
    assert.equal(app.totalsFor('client', 'client_1', 'project').credit, 0);
    assert.equal(app.totalsFor('client', 'client_1', 'project').debit, 0);
    assert.equal(app.totalsFor('engineer', null, null)[type.toLowerCase()], 100);
  }
});

test('Client Selavu mode ignores unrelated section values and saves only its primary entry plus Engineer mirror', async () => {
  const app = loadApplication('staging/index.html');
  prepareDailyEntry(app, ['client', 'labour', 'material', 'supplier', 'engineer'], 'Debit');
  app.document.getElementById('de_client_account').value = 'client_1:client';
  await app.saveDailyEntry();

  const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
  assert.equal(saved.length, 2, 'Client Selavu should save one primary and one linked Engineer mirror');
  const primary = saved.find(tx => tx.section === 'client');
  const mirror = saved.find(tx => tx.section === 'engineer');
  assert.ok(primary && mirror);
  assert.equal(primary.subLedger, 'client');
  assert.equal(primary.type, 'Debit');
  assert.equal(primary.amount, 100);
  assert.equal(primary.auto, false);
  assert.equal(mirror.type, 'Debit');
  assert.equal(mirror.amount, 100);
  assert.equal(mirror.auto, true);
  assert.equal(mirror.linkGroupId, primary.linkGroupId);
  assert.equal(app.overallTotals().debit, 100, 'linked Engineer mirror must not double-count business-wide totals');
});


test('Production Client selector clearly labels both ledgers and switches to Client Selavu-only form mode', () => {
  const app = loadApplication('index.html');
  vm.runInContext(`
    state = {
      accounts: { labour:[], material:[], supplier:[], client:[{id:'client_1',name:'Vijaya'}] },
      profile: {name:'',business:'',phone:'',address:''},
      transactions: []
    };
  `, app);
  const options = JSON.parse(vm.runInContext('JSON.stringify(flattenedClientList())', app));
  assert.deepEqual(options, [
    { value:'client_1:project', label:'Vijaya — Engineer Selavu' },
    { value:'client_1:client', label:'Vijaya — Client Selavu' }
  ]);

  const nonClient = app.document.getElementById('nonClientEntrySections');
  const help = app.document.getElementById('clientLinkHelp');
  const selector = app.document.getElementById('de_client_account');
  selector.value = 'client_1:client';
  app.handleClientLedgerSelection();
  assert.equal(nonClient.style.display, 'none');
  assert.equal(help.style.display, 'none');

  selector.value = 'client_1:project';
  app.handleClientLedgerSelection();
  assert.equal(nonClient.style.display, '');
  assert.equal(help.style.display, '');
});

test('Production Client Selavu Credit and Debit entries create linked Engineer mirrors', async () => {
  for (const type of ['Credit', 'Debit']) {
    const app = loadApplication('index.html');
    prepareDailyEntry(app, ['client', 'labour', 'material', 'supplier', 'engineer'], type);
    app.document.getElementById('de_client_account').value = 'client_1:client';
    await app.saveDailyEntry();

    const saved = JSON.parse(vm.runInContext('JSON.stringify(state.transactions)', app));
    assert.equal(saved.length, 2, 'Client Selavu creates one primary entry and one Engineer mirror');
    const primary = saved.find(tx => tx.section === 'client');
    const mirror = saved.find(tx => tx.section === 'engineer');
    assert.ok(primary && mirror);
    assert.equal(primary.accountId, 'client_1');
    assert.equal(primary.subLedger, 'client');
    assert.equal(primary.type, type);
    assert.equal(primary.amount, 100);
    assert.equal(primary.auto, false);
    assert.equal(mirror.type, type);
    assert.equal(mirror.amount, 100);
    assert.equal(mirror.auto, true);
    assert.equal(mirror.linkGroupId, primary.linkGroupId);
    assert.equal(app.totalsFor('client', 'client_1', 'client')[type.toLowerCase()], 100);
    assert.equal(app.totalsFor('client', 'client_1', 'project').credit, 0);
    assert.equal(app.totalsFor('client', 'client_1', 'project').debit, 0);
    assert.equal(app.totalsFor('engineer', null, null)[type.toLowerCase()], 100);
  }
});

test('Selectable colour themes are available without changing ledger state', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const app = loadApplication('index.html');
  const themes = vm.runInContext("['green','blue','purple'].filter(t => SITE_LEDGER_THEMES.includes(t))", app);
  assert.deepEqual(Array.from(themes), ['green', 'blue', 'purple']);
  assert.doesNotThrow(() => app.setAppTheme('blue'));
  assert.doesNotThrow(() => app.setAppTheme('purple'));
  assert.doesNotThrow(() => app.setAppTheme('green'));
  assert.match(source, /Appearance &amp; colour theme/);
  assert.match(source, /data-theme-choice="green"/);
  assert.match(source, /data-theme-choice="blue"/);
  assert.match(source, /data-theme-choice="purple"/);
  assert.match(source, /siteLedgerThemeV1:/);
  assert.match(source, /readSavedTheme\(user\.uid\)/);
  assert.match(source, /body\[data-theme="blue"\]/);
  assert.match(source, /body\[data-theme="purple"\]/);
});
