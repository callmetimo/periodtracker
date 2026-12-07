// Automated unit tests for PeriodModel and DataStore (run with: node --test tests.js)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness({ initialPeriods = null, initialSpreadsheetId = 'ss-1', initialLastSynced = null, sheetRows = null } = {}) {
  const store = new Map();
  if (initialPeriods !== null) store.set('periodTrackerPeriods', JSON.stringify(initialPeriods));
  if (initialSpreadsheetId !== null) store.set('periodTracker_spreadsheetId', initialSpreadsheetId);
  if (initialLastSynced !== null) store.set('periodTracker_lastSyncedRows', JSON.stringify(initialLastSynced));

  let currentSheetRows = sheetRows ? sheetRows.map(r => r.slice()) : [];
  const apiCalls = [];

  const mockSheetsClient = {
    async getValues() {
      apiCalls.push({ op: 'getValues' });
      return { values: currentSheetRows.map(r => r.slice()) };
    },
    async updateValues(_id, range, values) {
      apiCalls.push({ op: 'updateValues', range, values: values.map(r => r.slice()) });
      currentSheetRows = values.map(r => r.slice());
      return {};
    },
    async clearValues(_id, range) {
      apiCalls.push({ op: 'clearValues', range });
      const match = /^Data!A(\d+):/.exec(range);
      const startRow = match ? parseInt(match[1], 10) : 1;
      currentSheetRows = currentSheetRows.slice(0, startRow - 1);
      return {};
    },
  };

  const context = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
    SheetsClient: mockSheetsClient,
    crypto: globalThis.crypto,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Number,
    String,
    Error,
    Promise,
  };
  vm.createContext(context);

  for (const file of ['date-utils.js', 'period-model.js', 'data-store.js']) {
    const code = fs.readFileSync(path.join(__dirname, file), 'utf8');
    // Expose top-level `const X = ...` onto the VM global object.
    vm.runInContext(code.replace(/^const (DateUtils|PeriodModel|DataStore)\b/m, 'var $1'), context, { filename: file });
  }

  const toHost = (x) => JSON.parse(JSON.stringify(x));

  return {
    PeriodModel: context.PeriodModel,
    DataStore: context.DataStore,
    SheetsClient: mockSheetsClient,
    apiCalls,
    getSheetRows: () => toHost(currentSheetRows),
    setSheetRows: (rows) => { currentSheetRows = rows.map(r => r.slice()); },
    getStore: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
    toHost,
  };
}

test('PeriodModel merges overlapping/adjacent periods and preserves earlier id', () => {
  const { PeriodModel } = createHarness({ initialPeriods: [] });
  let periods = [{ id: 'id-1', startDate: '2026-01-01', periodDayCount: 5 }];
  periods = PeriodModel.addPeriodTo(periods, '2026-01-06', 4, 'id-2'); // adjacent
  assert.equal(periods.length, 1);
  assert.equal(periods[0].id, 'id-1');
  assert.equal(periods[0].startDate, '2026-01-01');
  assert.equal(periods[0].periodDayCount, 9);
});

test('PeriodModel.computeCycles computes lengths, ovulation, and predicted latest cycle', () => {
  const { PeriodModel } = createHarness({ initialPeriods: [] });
  const cycles = PeriodModel.computeCycles([
    { id: 'c1', startDate: '2026-01-01', periodDayCount: 5 },
    { id: 'c2', startDate: '2026-01-31', periodDayCount: 5 }, // 30d
    { id: 'c3', startDate: '2026-02-28', periodDayCount: 4 }, // 28d -> weighted avg: (30*1 + 28*2)/3 = 29
  ]);
  assert.equal(cycles.length, 3);
  assert.equal(cycles[0].cycleLength, 30);
  assert.equal(cycles[0].predicted, false);
  assert.equal(cycles[0].ovulationDayNumber, 16);
  assert.equal(cycles[1].cycleLength, 28);
  assert.equal(cycles[2].cycleLength, 29);
  assert.equal(cycles[2].predicted, true);
});

test('DataStore.syncReconcile adopts cloud row, keeps local row, and respects sheet edit', async () => {
  const header = ['Start Date', 'End Date', 'Cycle Length (days)', 'Period Days', 'Ovulation Day (day # in cycle)', 'ID'];
  const { DataStore, PeriodModel } = createHarness({
    initialPeriods: [
      { id: 'id-1', startDate: '2026-01-01', periodDayCount: 5 },
      { id: 'id-local', startDate: '2026-03-01', periodDayCount: 5 },
    ],
    initialLastSynced: {
      'id-1': { startDate: '2026-01-01', periodDayCount: 5 },
    },
    sheetRows: [
      header,
      ['2026-01-01', '2026-01-29', 29, 3, 15, 'id-1'], // edited in sheet: 5 -> 3
      ['2026-02-01', '2026-02-28', 28, 5, 14, 'id-cloud'], // added in sheet
    ],
  });

  await DataStore.syncReconcile();
  const merged = PeriodModel.getPeriods();
  assert.deepEqual(
    merged.map(p => ({ id: p.id, startDate: p.startDate, periodDayCount: p.periodDayCount })),
    [
      { id: 'id-1', startDate: '2026-01-01', periodDayCount: 3 },
      { id: 'id-cloud', startDate: '2026-02-01', periodDayCount: 5 },
      { id: 'id-local', startDate: '2026-03-01', periodDayCount: 5 },
    ]
  );
});

test('DataStore.syncReconcile does not resurrect locally merged/deleted period when sheet matches baseline', async () => {
  const header = ['Start Date', 'End Date', 'Cycle Length (days)', 'Period Days', 'Ovulation Day (day # in cycle)', 'ID'];
  const { DataStore, PeriodModel } = createHarness({
    initialPeriods: [{ id: 'id-1', startDate: '2026-01-01', periodDayCount: 6 }],
    initialLastSynced: {
      'id-1': { startDate: '2026-01-01', periodDayCount: 5 },
      'id-2': { startDate: '2026-01-04', periodDayCount: 3 },
    },
    sheetRows: [
      header,
      ['2026-01-01', '', '', 5, '', 'id-1'],
      ['2026-01-04', '', '', 3, '', 'id-2'],
    ],
  });

  await DataStore.syncReconcile();
  const merged = PeriodModel.getPeriods();
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'id-1');
  assert.equal(merged[0].periodDayCount, 6);
});

test('DataStore.syncReconcile handles deleting the last period cleanly', async () => {
  const header = ['Start Date', 'End Date', 'Cycle Length (days)', 'Period Days', 'Ovulation Day (day # in cycle)', 'ID'];
  const { DataStore, PeriodModel, getSheetRows, getStore, apiCalls, toHost } = createHarness({
    initialPeriods: [],
    initialLastSynced: { 'id-1': { startDate: '2026-01-01', periodDayCount: 5 } },
    sheetRows: [header, ['2026-01-01', '', '', 5, '', 'id-1']],
  });

  await DataStore.syncReconcile();
  assert.deepEqual(toHost(PeriodModel.getPeriods()), []);
  assert.deepEqual(getSheetRows(), [header]);
  assert.deepEqual(getStore('periodTracker_lastSyncedRows'), {});
  assert.equal(apiCalls[1].op, 'updateValues');
  assert.equal(apiCalls[2].op, 'clearValues');
  assert.equal(apiCalls[2].range, 'Data!A2:Z1000');
});

test('DataStore.saveData leaves sheet intact when updateValues fails', async () => {
  const header = ['Start Date', 'End Date', 'Cycle Length (days)', 'Period Days', 'Ovulation Day (day # in cycle)', 'ID'];
  const { DataStore, SheetsClient, getSheetRows } = createHarness({
    initialPeriods: [{ id: 'id-1', startDate: '2026-01-01', periodDayCount: 5 }],
    sheetRows: [header, ['2026-01-01', '', '', 5, '', 'id-1']],
  });

  SheetsClient.updateValues = async () => { throw new Error('network down'); };
  await assert.rejects(() => DataStore.saveData(), /network down/);
  assert.equal(getSheetRows().length, 2);
});

test('DataStore.syncReconcile aborts without wiping local data when loadData fails', async () => {
  const { DataStore, SheetsClient, PeriodModel } = createHarness({
    initialPeriods: [{ id: 'id-1', startDate: '2026-01-01', periodDayCount: 5 }],
  });

  SheetsClient.getValues = async () => { throw new Error('offline'); };
  await assert.rejects(() => DataStore.syncReconcile(), /sync aborted/);
  assert.equal(PeriodModel.getPeriods().length, 1);
});

test('DataStore.syncReconcile serializes concurrent calls', async () => {
  const header = ['Start Date', 'End Date', 'Cycle Length (days)', 'Period Days', 'Ovulation Day (day # in cycle)', 'ID'];
  const { DataStore, PeriodModel, SheetsClient } = createHarness({
    initialPeriods: [{ id: 'id-1', startDate: '2026-01-01', periodDayCount: 5 }],
    initialLastSynced: { 'id-1': { startDate: '2026-01-01', periodDayCount: 5 } },
    sheetRows: [header, ['2026-01-01', '', '', 5, '', 'id-1']],
  });

  let releaseFirstRead;
  const origGetValues = SheetsClient.getValues;
  let callNum = 0;
  SheetsClient.getValues = async (...args) => {
    callNum++;
    if (callNum === 1) {
      await new Promise(res => { releaseFirstRead = res; });
    }
    return origGetValues(...args);
  };

  const p1 = DataStore.syncReconcile();
  await new Promise(r => setTimeout(r, 10));
  // User logs a second period while p1 is still waiting on network.
  PeriodModel.addPeriod('2026-02-01', 5);
  const p2 = DataStore.syncReconcile();
  releaseFirstRead();
  await Promise.all([p1, p2]);

  assert.equal(PeriodModel.getPeriods().length, 2);
});
