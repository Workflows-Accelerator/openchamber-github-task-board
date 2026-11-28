// The page, not the renderer.
//
// `npm test` asserts strings produced by the template literals. This file
// asserts the thing the reader clicks: it loads a real page in a real browser
// over `file://`, clicks a container's counts button, opens and closes the
// panel, enters a scope through the hash, and checks that a page whose data
// block is gone says so while keeping the no-JS tree. A second test loads a
// hash URL as the first document, the way a pasted deep link does.
//
// Obscura is the CDP server; no package is added to the project. The test
// fails, rather than skips, when it is not on PATH.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildTree } from '../engine-board/model.ts';
import { laneOf } from '../engine-board/rollup.ts';
import {
  renderBoardPage,
  renderListPage,
} from '../engine-board/board-render.ts';
import {
  loadFixtureSnapshot,
  readFixtureMeta,
} from './fixtures-source.ts';
import { startBoardStub } from './board-stub-server.mjs';

const ARCHIVED_AT = '2026-11-01T00:00:00Z';

function snapshot() {
  return {
    provenance: {
      source_kind: 'live',
      read_at: '2026-01-01T00:00:00Z',
      engine_commit: 'page-test',
      schema_revision: 7,
      operations: ['task graph --tree --json', 'task status --json'],
      port_only_steps: [],
      unobserved_states: [],
    },
    project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
    runners: [],
    runners_available: false,
    graph: {
      nodes: [
        // The tree's container row; buildTree removes it, so the top scope is
        // its children, the way a live `--tree` read looks.
        { task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null },
        { task_id: 'box', node_key: 'box', rest_state: 'ready', parent_task_id: 'root', title: 'Box of work' },
        { task_id: 'a', node_key: 'box/a', rest_state: 'done', parent_task_id: 'box', title: 'Alpha' },
        { task_id: 'b', node_key: 'box/b', rest_state: 'skipped', parent_task_id: 'box', title: 'Beta' },
        { task_id: 'old1', node_key: 'box/old-1', rest_state: 'done', parent_task_id: 'box', title: 'Old one', archived_at: ARCHIVED_AT },
        { task_id: 'old2', node_key: 'box/old-2', rest_state: 'done', parent_task_id: 'box', title: 'Old two', archived_at: ARCHIVED_AT },
        { task_id: 'plain', node_key: 'plain', rest_state: 'ready', parent_task_id: 'root', title: null },
        { task_id: 'empty', node_key: 'empty', rest_state: 'ready', parent_task_id: 'root', title: 'Empty box' },
        { task_id: 'e1', node_key: 'empty/old-1', rest_state: 'done', parent_task_id: 'empty', title: 'Empty old one', archived_at: ARCHIVED_AT },
        { task_id: 'e2', node_key: 'empty/old-2', rest_state: 'done', parent_task_id: 'empty', title: 'Empty old two', archived_at: ARCHIVED_AT },
      ],
      edges: [
        { from: 'a', to: 'b', kind: 'blocked_by' },
        // A boundary edge: `box` owns the level, it is not drawn in it.
        { from: 'box', to: 'a', kind: 'blocked_by' },
      ],
    },
    statuses: [
      {
        task_id: 'a',
        rest_state: 'done',
        phase: 'ended',
        slot: 0,
        title: 'Alpha',
        body:
          'Alpha opens with a sentence someone wrote.\n\nAlpha closes with a second paragraph.\n\nA <b>bold</b> claim, a </script> tag, and one long word: ' +
          'x'.repeat(160) +
          '.',
        conditions: [
          { kind: 'check', name: 'alpha-check' },
          { kind: 'verdict' },
          { kind: 'answer', field: 'ok', equals: true },
          { kind: 'child', settle: 'all_done' },
        ],
        mirror: 'issue #7',
        attempts: [
          {
            attempt_id: 'att_a1',
            ordinal: 1,
            phase: 'ended',
            end_reason: 'ok',
            outcome: 'ok',
            attested_by: 'person:local',
          },
        ],
        handoff_revision: 1,
      },
      {
        task_id: 'b',
        rest_state: 'skipped',
        phase: null,
        slot: null,
        title: 'Beta',
        body: '',
        conditions: [],
        handoff_revision: 1,
      },
    ],
    tree_key: 'tree',
    root_task_id: 'root',
  };
}

// A small served board: one task a person can start, one waiting for a
// person's verdict, one blocked by the first.
function authoringSnapshot() {
  return {
    provenance: {
      source_kind: 'fixture',
      read_at: '2026-01-01T00:00:00Z',
      engine_commit: 'page-test',
      schema_revision: 8,
      operations: ['task graph --json'],
      port_only_steps: [],
      unobserved_states: [],
    },
    project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
    runners: [],
    runners_available: false,
    graph: {
      nodes: [
        { task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null },
        {
          task_id: 'ready',
          node_key: 'write',
          rest_state: 'ready',
          parent_task_id: 'root',
          title: 'Write the plan',
          actions: [
            {
              verb: 'start',
              label: 'Start now',
              path: '/api/tasks/ready/start',
              fields: {},
            },
          ],
        },
        {
          task_id: 'waiting',
          node_key: 'sign',
          rest_state: 'waiting',
          parent_task_id: 'root',
          title: 'Sign off the plan',
          actions: [
            {
              verb: 'complete',
              label: 'Mark done',
              path: '/api/tasks/waiting/complete',
              fields: { outcome: 'approve' },
            },
          ],
        },
        { task_id: 'blocked', node_key: 'ship', rest_state: 'blocked', parent_task_id: 'root', title: 'Ship the plan' },
      ],
      edges: [
        { from: 'ready', to: 'blocked', kind: 'blocked_by', satisfied_by: ['done'] },
      ],
    },
    statuses: [
      { task_id: 'ready', rest_state: 'ready', phase: null, slot: null, wait: null, hold: null, handoff_revision: 1, title: 'Write the plan' },
      {
        task_id: 'waiting',
        rest_state: 'waiting',
        phase: null,
        slot: null,
        wait: { reason: 'review', cause: 'none', owner: 'person:local', opened_at: '2026-01-01T00:00:00Z' },
        hold: null,
        handoff_revision: 1,
        title: 'Sign off the plan',
      },
      { task_id: 'blocked', rest_state: 'blocked', phase: null, slot: null, wait: null, hold: null, handoff_revision: 1, title: 'Ship the plan' },
    ],
    tree_key: 'tree',
    root_task_id: 'root',
  };
}

// A scripting-disabled parser runs no script element. Serving the page with
// its script blocks removed gives the browser exactly that document; Obscura
// 0.2.7 accepts `Emulation.setScriptExecutionDisabled` and ignores it, so this
// is the honest way to exercise the scriptless floor in a real browser.
function withoutScripts(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, '');
}

async function untilTrue(predicate, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function freePort() {  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForJson(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function connect(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 0;

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }
    for (const listener of listeners.get(message.method) ?? []) {
      listener(message.params, message.sessionId);
    }
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const on = (method, listener) => {
    const set = listeners.get(method) ?? new Set();
    set.add(listener);
    listeners.set(method, set);
    return () => set.delete(listener);
  };

  const open = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')));
  });

  return { open, send, on, close: () => socket.close() };
}

async function openPage(browser, url) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source:
      'window.__pageErrors = [];' +
      'window.addEventListener("error", function (event) {' +
      '  window.__pageErrors.push(String(event.message));' +
      '});' +
      'window.addEventListener("unhandledrejection", function (event) {' +
      '  window.__pageErrors.push(String(event.reason));' +
      '});',
  });

  const failedRequests = [];
  browser.on('Network.loadingFailed', (params, eventSession) => {
    if (eventSession === sessionId) failedRequests.push(params.errorText);
  });
  const exceptions = [];
  browser.on('Runtime.exceptionThrown', (params, eventSession) => {
    if (eventSession === sessionId) {
      exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    }
  });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    }
    return result.result.value;
  };

  const navigate = async (target) => {
    const loaded = new Promise((resolve) => {
      const off = browser.on('Page.loadEventFired', (params, eventSession) => {
        if (eventSession !== sessionId) return;
        off();
        resolve();
      });
    });
    await send('Page.navigate', { url: target });
    await loaded;
  };

  return { send, evaluate, navigate, failedRequests, exceptions };
}

// The page test fails, loudly, when the browser it needs is not installed. A
// skip here would be green on every machine without Obscura and would prove
// nothing.
function requireObscura() {
  const probe = spawnSync('obscura', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      'npm run test:page needs obscura on PATH; this test fails rather than skips. ' +
        (probe.error
          ? probe.error.message
          : `obscura --version exited ${probe.status}`),
    );
  }
}

// Every wait is a condition, not a pause: the page ends it by becoming what
// the next assertion reads, and the timeout names the claim that never held.
async function until(page, expression, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await page.evaluate(expression)) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Obscura exposes SVG paths without getPointAtLength, so the test walks the
// commands the renderer writes (M, H, V, Q, C) and returns the real first and
// last point of the stroke.
const PATH_ENDPOINTS = `function pathEndpoints(d) {
  var tokens = d.split(' ');
  var x = 0;
  var y = 0;
  var cmd = '';
  var start = null;
  var end = null;
  for (var i = 0; i < tokens.length; i += 1) {
    var token = tokens[i];
    if (!token) continue;
    if (token === 'M' || token === 'H' || token === 'V' || token === 'Q' || token === 'C') {
      cmd = token;
      continue;
    }
    var n = Number(token);
    if (cmd === 'M') {
      x = n;
      y = Number(tokens[i + 1]);
      i += 1;
    } else if (cmd === 'H') {
      x = n;
    } else if (cmd === 'V') {
      y = n;
    } else if (cmd === 'Q') {
      i += 2;
      x = Number(tokens[i]);
      y = Number(tokens[i + 1]);
      i += 1;
    } else if (cmd === 'C') {
      i += 4;
      x = Number(tokens[i]);
      y = Number(tokens[i + 1]);
      i += 1;
    }
    if (start === null) start = { x: x, y: y };
    end = { x: x, y: y };
  }
  return { start: start, end: end };
}`;

// The same walk, sampled, so a test can ask where a stroke actually goes:
// alongside an unrelated card edge, through a card, or around one.
const PATH_SAMPLES = `function pathPoints(d) {
  var tokens = d.split(' ');
  var points = [];
  var x = 0;
  var y = 0;
  var cmd = '';
  function stepsFor(length) {
    return Math.max(1, Math.ceil(length / 4));
  }
  function line(nx, ny) {
    var steps = stepsFor(Math.sqrt((nx - x) * (nx - x) + (ny - y) * (ny - y)));
    for (var s = 1; s <= steps; s += 1) {
      points.push({ x: x + ((nx - x) * s) / steps, y: y + ((ny - y) * s) / steps });
    }
    x = nx;
    y = ny;
  }
  for (var i = 0; i < tokens.length; i += 1) {
    var token = tokens[i];
    if (!token) continue;
    if (token === 'M' || token === 'H' || token === 'V' || token === 'Q' || token === 'C') {
      cmd = token;
      continue;
    }
    var n = Number(token);
    if (cmd === 'M') {
      x = n;
      y = Number(tokens[i + 1]);
      i += 1;
      points.push({ x: x, y: y });
    } else if (cmd === 'H') {
      line(n, y);
    } else if (cmd === 'V') {
      line(x, n);
    } else if (cmd === 'Q') {
      var cx = n;
      var cy = Number(tokens[i + 1]);
      var ex = Number(tokens[i + 2]);
      var ey = Number(tokens[i + 3]);
      i += 3;
      var x0 = x;
      var y0 = y;
      var qSteps = stepsFor(
        Math.sqrt((cx - x0) * (cx - x0) + (cy - y0) * (cy - y0)) +
          Math.sqrt((ex - cx) * (ex - cx) + (ey - cy) * (ey - cy)),
      );
      for (var s = 1; s <= qSteps; s += 1) {
        var q = s / qSteps;
        var mq = 1 - q;
        points.push({
          x: mq * mq * x0 + 2 * mq * q * cx + q * q * ex,
          y: mq * mq * y0 + 2 * mq * q * cy + q * q * ey,
        });
      }
      x = ex;
      y = ey;
    } else if (cmd === 'C') {
      var c1x = n;
      var c1y = Number(tokens[i + 1]);
      var c2x = Number(tokens[i + 2]);
      var c2y = Number(tokens[i + 3]);
      var cx2 = Number(tokens[i + 4]);
      var cy2 = Number(tokens[i + 5]);
      i += 5;
      var bx = x;
      var by = y;
      var cSteps = stepsFor(
        Math.sqrt((c1x - bx) * (c1x - bx) + (c1y - by) * (c1y - by)) +
          Math.sqrt((c2x - c1x) * (c2x - c1x) + (c2y - c1y) * (c2y - c1y)) +
          Math.sqrt((cx2 - c2x) * (cx2 - c2x) + (cy2 - c2y) * (cy2 - c2y)),
      );
      for (var s = 1; s <= cSteps; s += 1) {
        var c = s / cSteps;
        var mc = 1 - c;
        points.push({
          x: mc * mc * mc * bx + 3 * mc * mc * c * c1x + 3 * mc * c * c * c2x + c * c * c * cx2,
          y: mc * mc * mc * by + 3 * mc * mc * c * c1y + 3 * mc * c * c * c2y + c * c * c * cy2,
        });
      }
      x = cx2;
      y = cy2;
    }
  }
  return points;
}`;

// Obscura occasionally updates the URL for a hash assignment without
// delivering `hashchange`. The page follows the event, so deliver it once the
// URL has moved; the cold deep-link test still proves a real load at a hashed
// URL, and the first test proves a real link click.
async function goToHash(page, hash) {
  const wanted = JSON.stringify(hash);
  await page.evaluate(`location.hash = ${wanted}`);
  await page.evaluate(`(function () {
    if (location.hash === ${wanted}) {
      window.dispatchEvent(new Event('hashchange'));
    }
  })()`);
}

test(
  'the Board works from file://: counts open the panel, Escape closes it, a scope restores Here',
  { timeout: 60000 },
  async (t) => {
    requireObscura();
    const model = buildTree(snapshot());
    const dir = mkdtempSync(join(tmpdir(), 'engine-board-page-'));
    const boardFile = join(dir, 'index.html');
    const listFile = join(dir, 'list.html');
    writeFileSync(boardFile, renderBoardPage(model));
    writeFileSync(listFile, renderListPage(model));

    const rendered = renderBoardPage(model);
    const dataBlock = /<script type="application\/json" id="board-data">[\s\S]*?<\/script>/;
    assert.match(rendered, dataBlock, 'the Board page carries a data block');
    writeFileSync(
      join(dir, 'broken.html'),
      rendered.replace(
        dataBlock,
        '<script type="application/json" id="board-data">{not json</script>',
      ),
    );
    writeFileSync(join(dir, 'missing.html'), rendered.replace(dataBlock, ''));

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, pathToFileURL(boardFile).href);

    // ---- the default Board view -------------------------------------------
    await page.navigate(pathToFileURL(boardFile).href);
    const loaded = await page.evaluate(`(function () {
      return {
        cards: document.querySelectorAll('#board-root .card').length,
        rootChips: document.querySelectorAll('#board-root .scope-head .chip').length,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
        edges: document.querySelectorAll('#board-root .edge-layer path').length,
        home: (function () {
          var link = document.querySelector('a.brand');
          return link
            ? {
                text: link.textContent,
                href: link.getAttribute('href'),
                underline: getComputedStyle(link).borderBottomWidth,
              }
            : null;
        })(),
        title: document.title,
      };
    })()`);
    assert.equal(loaded.cards, 3, 'one card per top-level child');
    // 1a: the root chip is gone; the level line names both classes.
    assert.equal(loaded.rootChips, 0, 'no root task count chip');
    assert.equal(loaded.level, '3 tasks');
    assert.equal(loaded.progress, '0 of 3 done');
    // Slice 8: the top level draws no line, and the word at top left is home.
    assert.equal(loaded.edges, 0, 'no in-level edge at the top');
    assert.deepEqual(loaded.home, { text: 'Engine board', href: 'index.html#board', underline: '1px' });
    assert.equal(loaded.title, 'All tasks · Engine board');

    // Slice 6: the reading surface is human, the machine record is folded.
    // Slice 7: the lanes and the header speak the reader's vocabulary.
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const skin = await page.evaluate(`(function () {
      var provenance = document.querySelector('details.provenance');
      var laneCount = function (lane) {
        var node = document.querySelector('#board-root .lane[data-lane="' + lane + '"]');
        return node ? node.querySelectorAll('.card').length : 0;
      };
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      return {
        provenanceOpen: provenance ? provenance.open : null,
        provenanceSummary: provenance
          ? provenance.querySelector('summary').textContent
          : null,
        text: document.body.innerText,
        lanes: {
          canStart: laneCount('can-start'),
          inProgress: laneCount('in-progress'),
          waiting:
            laneCount('waiting-for-someone') + laneCount('waiting-for-other-work'),
          total: cards.length,
        },
        cards: cards.map(function (card) {
          return {
            state: card.getAttribute('data-state'),
            phase: card.getAttribute('data-phase') || null,
            lane: card.getAttribute('data-lane'),
          };
        }),
        cardStatesHidden: cards.every(function (card) {
          var line = card.querySelector('.card-state');
          return !line || getComputedStyle(line).display === 'none';
        }),
      };
    })()`);
    assert.equal(skin.provenanceOpen, false, 'provenance is closed by default');
    assert.equal(skin.provenanceSummary, 'Where this page came from');
    assert.equal(/\d{4}-\d\d-\d\dT/.test(skin.text), false, 'no ISO on the surface');
    // Every card sits in the lane its own state maps to, and the map is not
    // re-implemented in the page.
    for (const card of skin.cards) {
      assert.equal(
        card.lane,
        laneOf(card.state, card.phase),
        `${card.state}/${card.phase} maps to ${card.lane}`,
      );
    }
    // At 1280 the lane head names the lane; no card repeats it.
    assert.equal(
      skin.cardStatesHidden,
      true,
      'no card prints its lane word at 1280',
    );
    assert.equal(skin.lanes.total, loaded.cards, 'every card sits in exactly one lane');

    const facts = await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      function card(title) {
        return cards.filter(function (item) {
          return item.querySelector('.card-title').textContent.indexOf(title) !== -1;
        })[0];
      }
      var box = card('Box of work');
      var empty = card('Empty box');
      var plain = card('plain');
      var counts = box.querySelector('.row-count');
      return {
        boxCounts: counts.textContent,
        boxLabel: counts.getAttribute('aria-label'),
        boxTag: counts.tagName,
        nestedInLink: counts.closest('a') !== null,
        emptyCounts: empty.querySelector('.row-count').textContent,
        titleMissing: plain.querySelector('.title-missing')
          ? plain.querySelector('.title-missing').textContent
          : null,
      };
    })()`);
    // 1c + 6: the counts line is the container's facts button.
    assert.equal(facts.boxTag, 'BUTTON');
    assert.equal(facts.nestedInLink, false, 'the button is not inside the title link');
    assert.equal(facts.boxCounts, '2 tasks · 1 done · 2 archived');
    assert.equal(
      facts.boxLabel,
      'Facts for Box of work, 2 tasks · 1 done · 2 archived',
    );
    assert.equal(facts.emptyCounts, '2 archived · no live work');
    // 7: the title-missing branch runs in the page, from the data block.
    assert.equal(facts.titleMissing, 'title not read');

    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var box = cards.filter(function (item) {
        return item.textContent.indexOf('Box of work') !== -1;
      })[0];
      box.querySelector('.row-count').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the counts button opens the panel',
    );
    const opened = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      if (!sheet) return null;
      var primary = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        var dd = dt.nextElementSibling;
        primary[dt.textContent] = dd ? dd.textContent : null;
      });
      var more = sheet.querySelector('details.sheet-more');
      return {
        labels: Object.keys(primary),
        facts: primary,
        firstText: sheet.querySelector('.sheet-inner').innerText,
        moreOpen: more ? more.open : null,
        moreSummary: more ? more.querySelector('summary').textContent : null,
        // The count is the structural tripwire: a later section that forgets
        // its own guard still must not draw an empty one.
        sectionCount: sheet.querySelectorAll('section').length,
        sections: {
          description: !!sheet.querySelector('.sheet-description'),
          conditions: !!sheet.querySelector('.sheet-conditions'),
          history: !!sheet.querySelector('.sheet-history'),
          conversation: !!sheet.querySelector('.sheet-conversation'),
          primary: !!sheet.querySelector('.facts-primary'),
        },
      };
    })()`);
    assert.ok(opened, 'the counts button opens a dialog');
    // Slice 6: the first screen is plain, the machine record is one fold down.
    // Ruling 1: the boundary edge that is not drawn also means the container
    // holds Alpha up, so that fact leads beside its own counts.
    assert.deepEqual(opened.labels, ['Holds up', 'Contains']);
    assert.equal(opened.facts['Holds up'], '1 task: Alpha.');
    assert.equal(opened.facts.Contains, '2 tasks · 1 done · 2 archived');
    // Ruling 2: the container's status was not read, so its description,
    // contract, history and conversation are not four empty sections.
    assert.deepEqual(opened.sections, {
      description: false,
      conditions: false,
      history: false,
      conversation: false,
      primary: true,
    });
    assert.equal(
      opened.sectionCount,
      0,
      'no section is drawn without content, not only the four named here',
    );
    assert.equal(/tsk_|rest_state|\bslot \d/.test(opened.firstText), false);
    assert.equal(/\d{4}-\d\d-\d\dT/.test(opened.firstText), false);
    assert.equal(opened.moreOpen, false, 'More is closed on open');
    assert.equal(opened.moreSummary, 'More');
    assert.ok(opened.firstText.includes('No status row came back for this task.'));

    await page.evaluate(`document.querySelector('dialog.sheet[open] details.sheet-more summary').click()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open] details.sheet-more').open === true",
      'More opens',
    );
    const more = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      Array.prototype.forEach.call(sheet.querySelectorAll('details.sheet-more dt'), function (dt) {
        var dd = dt.nextElementSibling;
        facts[dt.textContent] = dd ? dd.textContent : null;
      });
      return { labels: Object.keys(facts), facts: facts };
    })()`);
    // More is human: a state word, no id, no key, no engine enum, no ISO.
    assert.ok(more.labels.includes('State'));
    assert.equal(more.facts.State, 'Can start now');
    assert.equal(more.labels.includes('Task id'), false);
    assert.equal(more.labels.includes('Node key'), false);
    assert.equal(/\btsk_|rest_state|ready\b/.test(Object.values(more.facts).join(' ')), false);
    assert.equal(/\d{4}-\d\d-\d\dT/.test(Object.values(more.facts).join(' ')), false);

    await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'Escape closes the panel',
    );

    // ---- entering a scope -------------------------------------------------
    // Click the container's own title, the way a reader does, rather than
    // assigning `location.hash` from the test harness.
    await page.evaluate(`document.querySelector(
      '#board-root .card[data-task="box"] .card-title .enter',
    ).click()`);
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'box'",
      'the #board/box scope renders',
    );
    const scope = await page.evaluate(`(function () {
      return {
        cards: document.querySelectorAll('#board-root .card').length,
        level: document.querySelector('#board-root .level').textContent,
        chip: (document.querySelector('#board-root .scope-head .chip') || {}).textContent,
        details: !!document.querySelector('#board-root .details'),
        here: (function () {
          var tag = document.querySelector('.here-tag:not([hidden])');
          return tag ? tag.closest('li').getAttribute('data-key') : null;
        })(),
      };
    })()`);
    assert.equal(scope.cards, 4, 'the container scope shows its four children');
    // The level line counts what is drawn and names archived work; it never
    // counts empty lanes.
    assert.equal(scope.level, '4 tasks · 2 archived');
    assert.equal(scope.chip, '2 tasks · 1 done · 2 archived');
    assert.equal(scope.details, true, 'the scope header still has Details');
    // On the Board the Here marker lives in the hidden list tree; it is set
    // there for the row the List view will show when it is opened.
    assert.equal(scope.here, 'box');

    // Ruling 1: the breadcrumb is a named navigation directly above the level
    // title, with a keyboard-reachable link for the ancestor and the current
    // level as text.
    const crumb = await page.evaluate(`(function () {
      var nav = document.querySelector('#board-root nav.crumbs');
      if (!nav) return null;
      var heading = document.querySelector('#board-root .scope-head h1');
      var current = nav.querySelector('[aria-current="page"]');
      var links = Array.prototype.slice.call(nav.querySelectorAll('a'));
      var first = links[0];
      var reachable = false;
      if (first) {
        first.focus();
        reachable = document.activeElement === first;
      }
      return {
        name: nav.getAttribute('aria-label'),
        before: !!(heading && (nav.compareDocumentPosition(heading) & 4)),
        current: current ? current.textContent : null,
        currentWeight: current ? getComputedStyle(current).fontWeight : null,
        size: nav ? parseFloat(getComputedStyle(nav).fontSize) : null,
        links: links.map(function (link) { return link.textContent; }),
        href: first ? first.getAttribute('href') : null,
        reachable: reachable,
      };
    })()`);
    assert.ok(crumb, 'the breadcrumb is rendered');
    assert.equal(crumb.name, 'Breadcrumb');
    assert.equal(crumb.before, true, 'the trail precedes the level title');
    assert.equal(crumb.current, 'Box of work');
    assert.equal(crumb.currentWeight, '400', 'the current level is normal weight');
    assert.ok(crumb.size >= 14, `the trail is reading size (${crumb.size}px)`);
    assert.deepEqual(crumb.links, ['All tasks']);
    assert.equal(crumb.href, '#board');
    assert.equal(crumb.reachable, true, 'the ancestor link takes focus');
    assert.equal(
      await page.evaluate('document.title'),
      'Box of work · Engine board',
      'the browser title follows the scope',
    );

    // Ruling 3: one in-level edge is drawn; the boundary edge is not.
    const lines = await page.evaluate(`(function () {
      var layer = document.querySelector('#board-root .edge-layer');
      var paths = layer ? Array.prototype.slice.call(layer.querySelectorAll('path')) : [];
      return {
        count: paths.length,
        from: paths[0] ? paths[0].getAttribute('data-from') : null,
        to: paths[0] ? paths[0].getAttribute('data-to') : null,
      };
    })()`);
    assert.equal(lines.count, 1, 'only the edge whose ends are both in the level');
    assert.equal(lines.from, 'a');
    assert.equal(lines.to, 'b');

    // Ruling 4-7: a real task's panel leads with its body and conditions, then
    // its history and where the conversation lives.
    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var alpha = cards.filter(function (card) {
        return card.textContent.indexOf('Alpha') !== -1;
      })[0];
      alpha.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the Alpha panel opens',
    );
    const reading = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      function texts(selector) {
        return Array.prototype.map.call(
          sheet.querySelectorAll(selector),
          function (node) { return node.textContent; },
        );
      }
      return {
        paragraphs: texts('.sheet-description .sheet-paragraph'),
        conditions: texts('.sheet-conditions .sheet-list li'),
        history: texts('.sheet-history .sheet-history-line'),
        conversation: (sheet.querySelector('.sheet-conversation') || {}).textContent || '',
        hasCommentBox: !!sheet.querySelector('textarea, input[type="text"]'),
        tags: sheet.querySelectorAll('.sheet-description b, .sheet-description script').length,
        listStyle: (function () {
          var list = sheet.querySelector('.sheet-conditions .sheet-list');
          return list ? getComputedStyle(list).listStyleType : null;
        })(),
        marker: (function () {
          var item = sheet.querySelector('.sheet-conditions .sheet-list li');
          if (!item) return null;
          var style = getComputedStyle(item, '::before');
          return { content: style.content, width: style.width };
        })(),
      };
    })()`);
    assert.deepEqual(reading.paragraphs, [
      'Alpha opens with a sentence someone wrote.',
      'Alpha closes with a second paragraph.',
      'A <b>bold</b> claim, a </script> tag, and one long word: ' +
        'x'.repeat(160) +
        '.',
    ]);
    assert.equal(reading.tags, 0, 'a body is text, never markup');
    // A list marker is drawn, not a font glyph: the default disc at 12 px
    // antialiases into a stray asterisk and reads as markdown on the page.
    assert.equal(reading.listStyle, 'none', 'no font-glyph list marker');
    assert.notEqual(reading.marker.content, 'none', 'the condition has a drawn dot');
    assert.ok(parseFloat(reading.marker.width) > 0, reading.marker.width);
    assert.deepEqual(reading.conditions, [
      'A check passes: alpha-check',
      'A person approves it',
      'An answer is recorded for ok (true)',
      'All of its child tasks are done',
    ]);
    assert.equal(reading.history[0], 'Attempted once.');
    assert.ok(reading.history.includes('The last attempt ended well.'));
    assert.ok(reading.history.includes('The last attempt was attested by a person.'));
    assert.equal(reading.history.some((line) => line.includes('person:')), false);
    assert.ok(reading.conversation.includes('issue #7'), reading.conversation);
    assert.equal(reading.hasCommentBox, false, 'no comment box is invented');

    // R4: a single unbroken paragraph wraps at phone width rather than
    // pushing the panel sideways.
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    const narrow = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var desc = sheet.querySelector('.sheet-description');
      var rect = sheet.getBoundingClientRect();
      return {
        view: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        descScroll: desc.scrollWidth,
        descClient: desc.clientWidth,
        sheetScroll: sheet.scrollWidth,
        sheetClient: sheet.clientWidth,
        sheetRight: rect.right,
      };
    })()`);
    assert.ok(
      narrow.descScroll <= narrow.descClient + 1,
      `the long word wraps (${narrow.descScroll} vs ${narrow.descClient})`,
    );
    assert.ok(narrow.sheetScroll <= narrow.sheetClient + 1, 'the panel does not scroll sideways');
    assert.ok(narrow.sheetRight <= narrow.view + 1, 'the panel stays inside the viewport');
    assert.ok(narrow.doc <= narrow.view + 1, 'the page does not scroll sideways');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await until(page, 'window.innerWidth === 1280', 'the desktop viewport returns');

    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the Alpha panel closes',
    );

    // The empty body is a sentence, not an empty space.
    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var beta = cards.filter(function (card) {
        return card.textContent.indexOf('Beta') !== -1;
      })[0];
      beta.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the Beta panel opens',
    );
    const beta = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      Array.prototype.forEach.call(
        sheet.querySelectorAll('dt'),
        function (dt) {
          facts[dt.textContent] = dt.nextElementSibling
            ? dt.nextElementSibling.textContent
            : null;
        },
      );
      return {
        firstText: sheet.querySelector('.sheet-inner').innerText,
        sectionCount: sheet.querySelectorAll('section').length,
        sections: {
          description: !!sheet.querySelector('.sheet-description'),
          conditions: !!sheet.querySelector('.sheet-conditions'),
          history: !!sheet.querySelector('.sheet-history'),
          conversation: !!sheet.querySelector('.sheet-conversation'),
          primary: !!sheet.querySelector('.facts-primary'),
        },
        facts: facts,
      };
    })()`);
    // Ruling 2: Beta's body is empty, its contract pins no conditions, it has
    // no attempt and no mirror. None of those four is drawn, and no `not
    // reported` row replaces them. Ruling 1: Beta waits for Alpha, and the
    // edge carries no `satisfied_by`, so that is not claimed as satisfied.
    assert.deepEqual(beta.sections, {
      description: false,
      conditions: false,
      history: false,
      conversation: false,
      primary: true,
    });
    assert.equal(
      beta.sectionCount,
      0,
      'no section is drawn without content, not only the four named here',
    );
    assert.equal(beta.facts['Waits for'], 'Alpha.');
    assert.equal(beta.facts.Contract, "This task's contract pins no conditions.");
    assert.equal(beta.facts.Attempts, 'Not attempted');
    assert.equal('Description' in beta.facts, false);
    assert.equal(
      /Done when|No description yet|Not attempted yet|No conversation/.test(
        beta.firstText,
      ),
      false,
      'no empty heading or empty-state sentence on the first screen',
    );
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the Beta panel closes',
    );

    await page.evaluate(`document.querySelector('#board-root .details').click()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the scope Details button opens the panel',
    );
    const detailsPanel = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      if (!sheet) return null;
      var title = sheet.querySelector('h2');
      var taskIdShown = false;
      Array.prototype.forEach.call(sheet.querySelectorAll('dt'), function (dt) {
        if (dt.textContent === 'Task id' || dt.textContent === 'Node key') taskIdShown = true;
      });
      return {
        title: title ? title.textContent : null,
        taskIdShown: taskIdShown,
        hasId: /\\btsk_/.test(sheet.textContent),
      };
    })()`);
    assert.ok(detailsPanel, 'the scope header Details button opens the panel');
    assert.equal(detailsPanel.title, 'Box of work');
    assert.equal(detailsPanel.taskIdShown, false, 'no task id field in the sheet');
    assert.equal(detailsPanel.hasId, false, 'no id anywhere in the sheet');
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the panel closes',
    );

    // ---- back to All tasks ------------------------------------------------
    await page.evaluate(`document.querySelector('#board-root .crumbs a').click()`);
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === '' && document.querySelectorAll('#board-root .card').length === 3",
      'All tasks renders',
    );
    assert.equal(
      await page.evaluate(`document.querySelectorAll('#board-root .card').length`),
      3,
    );
    assert.equal(
      await page.evaluate(`document.querySelector('.here-tag:not([hidden])') === null`),
      true,
      'leaving the scope clears Here',
    );

    // ---- the List keeps its own Here marker --------------------------------
    await page.navigate(pathToFileURL(listFile).href + '#list/box');
    await until(
      page,
      "document.querySelector('.here-tag:not([hidden])') !== null",
      'the List restores Here',
    );
    const list = await page.evaluate(`(function () {
      var tag = document.querySelector('.here-tag:not([hidden])');
      return {
        page: document.body.getAttribute('data-page'),
        here: tag ? tag.closest('li').getAttribute('data-key') : null,
        bar: document.querySelector('.list-bar'),
        progress: document.querySelector('.progress-line').textContent,
      };
    })()`);
    assert.equal(list.page, 'list');
    assert.equal(list.here, 'box');
    assert.equal(list.bar, null, 'the List prints its count once, not under the heading too');
    // The List draws every live row, so its line counts every live row.
    assert.equal(list.progress, '1 of 5 done · 1 set aside · 4 archived');

    // ---- no errors on a page that works ------------------------------------
    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);

    // ---- R4: a page that cannot read its data says so ----------------------
    for (const [file, reason] of [
      ['broken.html', 'the data block could not be read'],
      ['missing.html', 'the data block is missing'],
    ]) {
      await page.navigate(pathToFileURL(join(dir, file)).href);
      await until(
        page,
        "document.getElementById('board-failure') && document.getElementById('board-failure').hidden === false",
        `${file} shows the failure line`,
      );
      const degraded = await page.evaluate(`(function () {
        var line = document.getElementById('board-failure');
        var tree = document.querySelector('.nojs-tree');
        var board = document.getElementById('board-root');
        return {
          hidden: line.hidden,
          text: line.textContent,
          js: document.documentElement.classList.contains('js'),
          treeDisplay: tree ? getComputedStyle(tree).display : null,
          boardDisplay: board ? getComputedStyle(board).display : null,
        };
      })()`);
      assert.equal(degraded.hidden, false, `${file} shows the failure line`);
      assert.equal(
        degraded.text,
        `The interactive board could not start: ${reason}. The full list is shown instead.`,
      );
      assert.equal(degraded.js, false, `${file} leaves the no-JS tree on`);
      assert.notEqual(degraded.treeDisplay, 'none', `${file} keeps the tree visible`);
      assert.equal(degraded.boardDisplay, 'none', `${file} does not draw an empty board`);
    }
  },
);

test(
  'a typed deep link renders on a cold load, before any click',
  { timeout: 60000 },
  async (t) => {
    requireObscura();
    const model = buildTree(snapshot());
    const dir = mkdtempSync(join(tmpdir(), 'engine-board-deep-'));
    const boardFile = join(dir, 'index.html');
    writeFileSync(boardFile, renderBoardPage(model));

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, 'about:blank');

    // The first document the page ever loads already carries the scope. No
    // prior board render, no click, no hashchange: this is the address bar.
    const url = pathToFileURL(boardFile).href + '#board/box';
    await page.navigate(url);
    const cold = await page.evaluate(`(function () {
      var tag = document.querySelector('.here-tag:not([hidden])');
      return {
        hash: location.hash,
        scope: document.getElementById('board-root').getAttribute('data-scope'),
        cards: document.querySelectorAll('#board-root .card').length,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
        here: tag ? tag.closest('li').getAttribute('data-key') : null,
        title: document.title,
      };
    })()`);
    assert.equal(cold.hash, '#board/box');
    assert.equal(cold.scope, 'box');
    assert.equal(cold.cards, 4);
    assert.equal(cold.level, '4 tasks · 2 archived');
    assert.equal(cold.progress, '1 of 2 done · 1 set aside · 2 archived');
    assert.equal(cold.here, 'box');
    assert.equal(cold.title, 'Box of work · Engine board');
    const coldSkin = await page.evaluate(`(function () {
      var provenance = document.querySelector('details.provenance');
      return {
        provenanceOpen: provenance ? provenance.open : null,
        isoText: /\d{4}-\d\d-\d\dT/.test(document.body.innerText),
      };
    })()`);
    assert.equal(coldSkin.provenanceOpen, false);
    assert.equal(coldSkin.isoText, false);
    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);


test(
  'the demo tree renders its nested board, fan and after edge',
  { timeout: 60000 },
  async (t) => {
    requireObscura();
    // The committed page now carries the real incident tree, which is flat.
    // The nested shapes this test proves — scopes, a six-way fan, a dashed
    // `after` line — are drawn from the committed demo capture instead, so the
    // renderer keeps its coverage without inventing tasks in the live page.
    const demoDir = join(process.cwd(), 'engine-board', 'fixtures', 'demo');
    const demo = buildTree(
      loadFixtureSnapshot(demoDir, readFixtureMeta(demoDir)),
    );
    const dir = mkdtempSync(join(tmpdir(), 'engine-board-demo-page-'));
    const demoFile = join(dir, 'index.html');
    writeFileSync(demoFile, renderBoardPage(demo));
    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, pathToFileURL(demoFile).href);
    await page.navigate(pathToFileURL(demoFile).href);

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const board = await page.evaluate(`(function () {
      var laneCount = function (id) {
        var lane = document.querySelector('#board-root .lane[data-lane="' + id + '"]');
        return lane ? lane.querySelectorAll('.card').length : 0;
      };
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      return {
        cards: cards.length,
        containers: cards.filter(function (card) {
          return card.querySelector('.row-count') !== null;
        }).length,
        live: Number(document.querySelector('#board-root .level strong').textContent),
        lanes: {
          canStart: laneCount('can-start'),
          inProgress: laneCount('in-progress'),
          waiting:
            laneCount('waiting-for-someone') + laneCount('waiting-for-other-work'),
        },
        provenanceOpen: document.querySelector('details.provenance').open,
        isoText: /\d{4}-\d\d-\d\dT/.test(document.body.innerText),
        cardStatesHidden: cards.every(function (card) {
          var line = card.querySelector('.card-state');
          return !line || getComputedStyle(line).display === 'none';
        }),
        cardLanes: cards.map(function (card) {
          return {
            state: card.getAttribute('data-state'),
            phase: card.getAttribute('data-phase') || null,
            lane: card.getAttribute('data-lane'),
          };
        }),
      };
    })()`);
    // R5: the top level is the portfolio, not a field of loose tasks.
    assert.equal(board.cards, 5, 'five processes at the top');
    assert.equal(board.containers, 5, 'each process carries its own counts');
    assert.equal(board.lanes.canStart, 1, 'Build can start now');
    assert.equal(board.lanes.inProgress, 0, 'nothing runs at the process level');
    assert.equal(board.lanes.waiting, 2, 'Release and Operations wait');
    assert.equal(board.live, board.cards);
    assert.equal(board.provenanceOpen, false);
    assert.equal(board.isoText, false);
    assert.equal(board.cardStatesHidden, true, 'no card repeats its lane at 1280');
    for (const card of board.cardLanes) {
      assert.equal(card.lane, laneOf(card.state, card.phase));
    }

    // Enter Build: the crowded workstream, twelve startable cards in one lane
    // and the two running rows in their own lane instead of in Can start now.
    await goToHash(page, '#board/build');
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'build'",
      'the Build workstream renders',
    );
    const crowded = await page.evaluate(`(function () {
      var laneCount = function (id) {
        var lane = document.querySelector('#board-root .lane[data-lane="' + id + '"]');
        return lane ? lane.querySelectorAll('.card').length : 0;
      };
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      return {
        cards: cards.length,
        live: Number(document.querySelector('#board-root .level strong').textContent),
        lanes: {
          canStart: laneCount('can-start'),
          inProgress: laneCount('in-progress'),
          waitingOther: laneCount('waiting-for-other-work'),
          done: laneCount('done'),
        },
        runningInCanStart: document.querySelectorAll(
          '#board-root .lane[data-lane="can-start"] .card[data-phase="live"]',
        ).length,
        edge: (function () {
          var layer = document.querySelector('#board-root .edge-layer');
          var paths = layer ? layer.querySelectorAll('path') : [];
          var path = paths[0];
          function cardTitle(id) {
            var card = id
              ? document.querySelector('#board-root .card[data-task="' + id + '"]')
              : null;
            var title = card ? card.querySelector('.card-title') : null;
            return title ? title.textContent : null;
          }
          var geometry = null;
          if (path) {
            var wrap = document.querySelector('#board-root .lanes');
            var box = wrap.getBoundingClientRect();
            var fromCard = document.querySelector(
              '#board-root .card[data-task="' + path.getAttribute('data-from') + '"]',
            );
            var toCard = document.querySelector(
              '#board-root .card[data-task="' + path.getAttribute('data-to') + '"]',
            );
            var f = fromCard.getBoundingClientRect();
            var t = toCard.getBoundingClientRect();
            // Read the drawn geometry, not the string that describes it: a
            // route is a complete connector only if its first point is on the
            // blocker's own edge and its last point is on the blocked card.
            ${PATH_ENDPOINTS}
            var points = pathEndpoints(path.getAttribute('d'));
            var start = points.start;
            var end = points.end;
            geometry = {
              startX: start.x,
              startY: start.y,
              endX: end.x,
              endY: end.y,
              fromLeft: f.left - box.left,
              fromRight: f.right - box.left,
              fromTop: f.top - box.top,
              fromBottom: f.bottom - box.top,
              toLeft: t.left - box.left,
              toRight: t.right - box.left,
              toTop: t.top - box.top,
              toBottom: t.bottom - box.top,
            };
          }
          return {
            count: paths.length,
            from: path ? path.getAttribute('data-from') : null,
            to: path ? path.getAttribute('data-to') : null,
            fromTitle: path ? cardTitle(path.getAttribute('data-from')) : null,
            toTitle: path ? cardTitle(path.getAttribute('data-to')) : null,
            d: path ? path.getAttribute('d') : '',
            geometry: geometry,
            height: layer ? Number(layer.getAttribute('height')) : 0,
            laneHeight: (function () {
              var lane = document.querySelector(
                '#board-root .lane[data-lane="can-start"]',
              );
              return lane ? lane.offsetHeight : 0;
            })(),
          };
        })(),
        cardLanes: cards.map(function (card) {
          return {
            state: card.getAttribute('data-state'),
            phase: card.getAttribute('data-phase') || null,
            lane: card.getAttribute('data-lane'),
          };
        }),
        cardStatesHidden: Array.prototype.every.call(
          document.querySelectorAll('#board-root .card .card-state'),
          function (line) { return getComputedStyle(line).display === 'none'; },
        ),
      };
    })()`);
    assert.equal(crowded.cards, 16, 'Build holds sixteen cards at this level');
    assert.equal(crowded.lanes.canStart, 12, 'the crowded lane has twelve cards');
    assert.equal(crowded.lanes.inProgress, 2, 'the two running rows have their own lane');
    assert.equal(crowded.lanes.waitingOther, 1);
    assert.equal(crowded.lanes.done, 1);
    assert.equal(crowded.runningInCanStart, 0, 'a running row is never in Can start now');
    assert.equal(crowded.live, crowded.cards);
    // R3: the line survives the twelve-card lane: it is drawn from the card in
    // that lane to the waiting card, over the lane's full height, with no NaN
    // coordinate from a zero-size measurement.
    assert.equal(crowded.edge.count, 1);
    assert.equal(crowded.edge.fromTitle, 'Render the tree from the read');
    assert.equal(crowded.edge.toTitle, 'Prove it in a real browser');
    assert.equal(/NaN/.test(crowded.edge.d), false);
    // The line leaves the blocker's own edge and arrives on the blocked
    // card's own edge, at a point inside its height.
    assert.ok(
      Math.abs(crowded.edge.geometry.startX - crowded.edge.geometry.fromRight) <= 1,
      `starts on the blocker (${crowded.edge.geometry.startX} vs ${crowded.edge.geometry.fromRight})`,
    );
    assert.ok(
      crowded.edge.geometry.startY >= crowded.edge.geometry.fromTop - 1 &&
        crowded.edge.geometry.startY <= crowded.edge.geometry.fromBottom + 1,
      'the start point is inside the blocker',
    );
    assert.ok(
      Math.abs(crowded.edge.geometry.endX - crowded.edge.geometry.toLeft) <= 1,
      `ends on the blocked card (${crowded.edge.geometry.endX} vs ${crowded.edge.geometry.toLeft})`,
    );
    assert.ok(
      crowded.edge.geometry.endY >= crowded.edge.geometry.toTop - 1 &&
        crowded.edge.geometry.endY <= crowded.edge.geometry.toBottom + 1,
      'the end point is inside the blocked card',
    );
    assert.ok(
      crowded.edge.height >= crowded.edge.laneHeight - 2,
      `the layer spans the twelve-card lane (height ${crowded.edge.height}, lane ${crowded.edge.laneHeight})`,
    );
    assert.ok(crowded.edge.laneHeight > 0, 'the crowded lane has real height');
    assert.equal(crowded.cardStatesHidden, true);
    for (const card of crowded.cardLanes) {
      assert.equal(card.lane, laneOf(card.state, card.phase));
    }

    // Release: open the blocked chain's panel. The first screen names the lane
    // and the blocker; the raw engine state is one fold down.
    await goToHash(page, '#board/release');
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'release'",
      'the Release workstream renders',
    );
    // The six-way fan: one blocker, six dependents, in adjacent lanes. A
    // curve between ports 18 px apart reads as a stripe on the lane edge, so
    // the fan must leave one port, run one trunk, and branch into each card.
    const fan = await page.evaluate(`(function () {
      var wrap = document.querySelector('#board-root .lanes');
      var box = wrap.getBoundingClientRect();
      var layer = document.querySelector('#board-root .edge-layer');
      var paths = Array.prototype.slice.call(
        layer ? layer.querySelectorAll('path') : [],
      );
      var groups = {};
      paths.forEach(function (path) {
        var from = path.getAttribute('data-from');
        (groups[from] = groups[from] || []).push(path);
      });
      var group = null;
      Object.keys(groups).forEach(function (key) {
        if (groups[key].length === 6) group = groups[key];
      });
      if (!group) return null;
      return {
        count: group.length,
        starts: group.map(function (path) {
          return path.getAttribute('d').match(/^M [^ ]+ [^ ]+/)[0];
        }),
        routes: group.map(function (path) {
          var d = path.getAttribute('d');
          var card = document.querySelector(
            '#board-root .card[data-task="' + path.getAttribute('data-to') + '"]',
          );
          var rect = card.getBoundingClientRect();
          var end = d.match(/H ([\\d.]+)$/);
          return {
            hasH: d.indexOf(' H ') !== -1,
            hasV: d.indexOf(' V ') !== -1,
            endX: end ? Number(end[1]) : null,
            cardLeft: rect.left - box.left,
          };
        }),
      };
    })()`);
    assert.ok(fan, 'the six-way fan is drawn');
    assert.equal(fan.count, 6);
    assert.equal(new Set(fan.starts).size, 1, 'one blocker leaves from one port');
    for (const route of fan.routes) {
      assert.equal(route.hasH && route.hasV, true, 'the narrow gutter is routed');
      assert.ok(
        Math.abs(route.endX - route.cardLeft) <= 1,
        `the branch ends on the card edge (${route.endX} vs ${route.cardLeft})`,
      );
    }

    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var chain = cards.filter(function (card) {
        return card.textContent.indexOf('Ship the pricing page') !== -1;
      })[0];
      chain.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the blocked card opens its panel',
    );
    const blocked = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        facts[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return {
        title: sheet.querySelector('h2').textContent,
        lane: sheet.querySelector('.sheet-state').textContent.trim(),
        facts: facts,
        firstText: sheet.querySelector('.facts-primary').innerText,
        moreOpen: sheet.querySelector('details.sheet-more').open,
      };
    })()`);
    assert.equal(blocked.title, 'Ship the pricing page');
    assert.equal(blocked.lane, 'Waiting for other work', 'the panel speaks the lane word');
    // Ruling 1: the first screen says what the task waits for; the edge is on
    // a blocked task, so it is not claimed satisfied.
    assert.equal(
      blocked.facts['Waits for'],
      'Approve the pricing copy.',
    );
    assert.equal('Waiting for' in blocked.facts, false, 'the old field is gone');
    assert.equal(/tsk_|rest_state/.test(blocked.firstText), false);
    assert.equal(blocked.moreOpen, false);

    await page.evaluate(
      `document.querySelector('dialog.sheet[open] details.sheet-more summary').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open] details.sheet-more').open === true",
      'More opens',
    );
    const raw = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      Array.prototype.forEach.call(
        sheet.querySelectorAll('details.sheet-more dt'),
        function (dt) {
          facts[dt.textContent] = dt.nextElementSibling
            ? dt.nextElementSibling.textContent
            : null;
        },
      );
      return facts;
    })()`);
    assert.equal(raw.State, 'Waiting for other work', 'the state word is human');
    assert.equal('Engine state' in raw, false, 'no engine enum field');

    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the Release panel closes',
    );

    // Ruling 1 across levels: `Write the page contract` lives under Build, so
    // this panel names a blocker the Release level does not contain.
    assert.equal(
      await page.evaluate(`(function () {
        var titles = Array.prototype.slice.call(
          document.querySelectorAll('#board-root .card .card-title'),
        );
        return titles.some(function (title) {
          return title.textContent.indexOf('Write the page contract') !== -1;
        });
      })()`),
      false,
      'the blocker is not a card in this level',
    );
    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var signoff = cards.filter(function (card) {
        return card.textContent.indexOf('Sign off the pricing claims') !== -1;
      })[0];
      signoff.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the sign-off panel opens',
    );
    const signoff = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        facts[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return { facts: facts, text: sheet.innerText };
    })()`);
    assert.equal(
      signoff.facts['Waits for'],
      'Write the page contract (done) and Check the release notes.',
      'the satisfied blocker reads as done in the same breath',
    );
    assert.equal(
      signoff.facts['Holds up'],
      '1 task: Announce the release.',
    );
    assert.notEqual(
      signoff.text.indexOf('Write the page contract'),
      -1,
      'the panel names the task the level cannot show',
    );
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the sign-off panel closes',
    );

    // The one `after` edge in the demo: dashed above 640 px, dropped below it
    // with the card carrying the same fact.
    await goToHash(page, '#board/research');
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'research'",
      'the Research workstream renders',
    );
    const readResearch = `(function () {
      var layer = document.querySelector('#board-root .edge-layer');
      var paths = Array.prototype.slice.call(
        layer ? layer.querySelectorAll('path') : [],
      );
      var plan = JSON.parse(
        document.getElementById('board-data').textContent,
      ).scopes.research;
      function sentence(id) {
        var card = document.querySelector(
          '#board-root .card[data-task="' + id + '"]',
        );
        if (!card) return null;
        var wait = card.querySelector('.card-wait');
        var after = card.querySelector('.card-after');
        return wait ? wait.textContent : after ? after.textContent : null;
      }
      return {
        paths: paths.length,
        kinds: paths.map(function (path) {
          return path.getAttribute('data-kind');
        }),
        dashed: paths[0] ? getComputedStyle(paths[0]).strokeDasharray : null,
        sentences: plan.edges.map(function (edge) {
          return sentence(edge.to);
        }),
      };
    })()`;
    const research = await page.evaluate(readResearch);
    assert.equal(research.paths, 1, 'the after edge is drawn at 1280');
    assert.deepEqual(research.kinds, ['after']);
    assert.notEqual(research.dashed, 'none', 'an after line is dashed');
    assert.equal(research.sentences.length, 1);
    assert.ok(
      research.sentences[0] && research.sentences[0].includes('Starts after'),
      research.sentences[0],
    );

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    // A phone loads the board at this width, so re-render the scope rather
    // than wait for a resize handler: the layer must never be built here.
    await goToHash(page, '#board/build');
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'build'",
      'Build renders at phone width',
    );
    await goToHash(page, '#board/research');
    await until(
      page,
      "document.getElementById('board-root').getAttribute('data-scope') === 'research'",
      'Research renders at phone width',
    );
    await until(
      page,
      "document.querySelectorAll('#board-root .edge-layer path').length === 0",
      'the line is dropped at phone width',
    );
    const phone = await page.evaluate(readResearch);
    assert.equal(phone.paths, 0, 'no line at phone width');
    assert.equal(phone.sentences.length, 1);
    assert.ok(
      phone.sentences[0] && phone.sentences[0].includes('Starts after'),
      'the card carries the dependency the layer dropped',
    );
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);

test(
  'a List row collapses in place, keeps its counts, and the title still enters the scope',
  { timeout: 60000 },
  async (t) => {
    requireObscura();
    // A four-deep tree: work > alpha > alpha-one > deep, plus a leaf sibling.
    const model = buildTree({
      provenance: {
        source_kind: 'live',
        read_at: '2026-01-01T00:00:00Z',
        engine_commit: 'page-test',
        schema_revision: 7,
        operations: [],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: false,
      graph: {
        nodes: [
          { task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null },
          { task_id: 'work', node_key: 'work', rest_state: 'ready', parent_task_id: 'root', title: 'The work' },
          { task_id: 'alpha', node_key: 'work/alpha', rest_state: 'ready', parent_task_id: 'work', title: 'Alpha' },
          { task_id: 'alpha-one', node_key: 'work/alpha/one', rest_state: 'done', parent_task_id: 'alpha', title: 'Alpha one' },
          { task_id: 'alpha-one-deep', node_key: 'work/alpha/one/deep', rest_state: 'done', parent_task_id: 'alpha-one', title: 'Alpha one deep' },
          { task_id: 'beta', node_key: 'work/beta', rest_state: 'blocked', parent_task_id: 'work', title: 'Beta' },
          { task_id: 'solo', node_key: 'solo', rest_state: 'ready', parent_task_id: 'root', title: 'Solo' },
        ],
        edges: [],
      },
      statuses: [
        { task_id: 'work', rest_state: 'ready', title: 'The work', handoff_revision: 1 },
        { task_id: 'alpha', rest_state: 'ready', title: 'Alpha', handoff_revision: 1 },
        { task_id: 'alpha-one', rest_state: 'done', title: 'Alpha one', handoff_revision: 1 },
        { task_id: 'alpha-one-deep', rest_state: 'done', title: 'Alpha one deep', handoff_revision: 1 },
        { task_id: 'beta', rest_state: 'blocked', title: 'Beta', handoff_revision: 1 },
        { task_id: 'solo', rest_state: 'ready', title: 'Solo', handoff_revision: 1 },
      ],
      tree_key: 'tree',
      root_task_id: 'root',
    });
    const dir = mkdtempSync(join(tmpdir(), 'engine-board-list-'));
    const listFile = join(dir, 'list.html');
    writeFileSync(listFile, renderListPage(model));
    const url = pathToFileURL(listFile).href;

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, url);
    await page.navigate(url);
    await until(
      page,
      "document.querySelector('li[data-key=\"work\"] button.disclosure') !== null",
      'the disclosure is rendered',
    );

    const read = `(function () {
      var row = document.querySelector('li[data-key="work"]');
      var button = row.firstElementChild.querySelector('button.disclosure');
      var list = document.getElementById(button.getAttribute('aria-controls'));
      var counts = row.firstElementChild.querySelector('.row-count');
      var solo = document.querySelector('li[data-key="solo"]');
      return {
        tag: button.tagName,
        expanded: button.getAttribute('aria-expanded'),
        controls: button.getAttribute('aria-controls'),
        ownsList: list !== null,
        hidden: list ? list.hidden : null,
        listDisplay: list ? getComputedStyle(list).display : null,
        label: button.getAttribute('aria-label'),
        hash: location.hash,
        title: document.title,
        counts: counts ? counts.textContent : null,
        countsVisible: counts ? counts.offsetParent !== null : false,
        progress: document.querySelector('.progress-line').textContent,
        leafDisclosure: solo.firstElementChild.querySelector('button.disclosure'),
        leafSpacer: solo.firstElementChild.querySelector('.disclosure-spacer') !== null,
        dialogOpen: document.querySelector('dialog.sheet[open]') !== null,
      };
    })()`;

    const open = await page.evaluate(read);
    assert.equal(open.tag, 'BUTTON');
    assert.equal(open.expanded, 'true');
    assert.equal(open.ownsList, true, 'aria-controls names a real list');
    assert.equal(open.hidden, false);
    assert.equal(open.counts, '4 tasks · 2 done');
    assert.equal(open.countsVisible, true);
    assert.equal(open.progress, '2 of 6 done', 'all six folded-out rows are counted');
    assert.equal(open.leafDisclosure, null, 'a leaf has no disclosure');
    assert.equal(open.leafSpacer, true, 'a leaf keeps the column');
    assert.equal(open.dialogOpen, false);

    // ---- collapse in place -------------------------------------------------
    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work"] button.disclosure')
        .click();
    })()`);
    const collapsed = await page.evaluate(read);
    assert.equal(collapsed.expanded, 'false');
    assert.equal(collapsed.hidden, true, 'the children list is hidden');
    assert.equal(collapsed.listDisplay, 'none');
    assert.equal(
      collapsed.label,
      'Expand the subtasks of The work',
      'assistive technology hears the action',
    );
    assert.equal(collapsed.hash, open.hash, 'collapsing does not navigate');
    assert.equal(collapsed.title, open.title, 'collapsing does not change scope');
    assert.equal(collapsed.counts, open.counts, 'the counts survive the collapse');
    assert.equal(collapsed.countsVisible, true);
    // The fold hides four rows, so the line counts the two still painted.
    assert.equal(collapsed.progress, '0 of 2 done');
    assert.equal(collapsed.dialogOpen, false, 'collapsing does not open the panel');
    // The fold hides the whole subtree, not only the immediate children: the
    // grandchild is still in the DOM and has no box.
    assert.deepEqual(
      await page.evaluate(`(function () {
        var deep = document.querySelector('li[data-key="work/alpha/one/deep"]');
        return {
          exists: deep !== null,
          rects: deep ? deep.getClientRects().length : -1,
          offsetParent: deep ? deep.offsetParent : 'missing',
        };
      })()`),
      { exists: true, rects: 0, offsetParent: null },
      'a collapsed parent hides its grandchildren too',
    );

    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work"] button.disclosure')
        .click();
    })()`);
    const restored = await page.evaluate(read);
    assert.equal(restored.expanded, 'true', 'the second click restores the children');
    assert.equal(restored.progress, '2 of 6 done', 'the unfolded rows count again');

    // ---- a nested branch keeps its own state -------------------------------
    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work/alpha"] button.disclosure')
        .click();
    })()`);
    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work"] button.disclosure')
        .click();
    })()`);
    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work"] button.disclosure')
        .click();
    })()`);
    const nested = await page.evaluate(`(function () {
      var alpha = document.querySelector('li[data-key="work/alpha"]');
      var button = alpha.firstElementChild.querySelector('button.disclosure');
      var list = document.getElementById(button.getAttribute('aria-controls'));
      return { expanded: button.getAttribute('aria-expanded'), hidden: list.hidden };
    })()`);
    assert.equal(nested.expanded, 'false', 'the nested branch stayed collapsed');
    assert.equal(nested.hidden, true);
    // The nested fold hides two rows (the done child and its done child), so
    // the line counts the four still painted, none of them done.
    assert.equal(
      (await page.evaluate(read)).progress,
      '0 of 4 done',
      'the line follows a nested fold too',
    );

    // ---- keyboard and assistive technology ---------------------------------
    // A real button, not a clickable div: this is what makes Enter and Space
    // activation the platform's job, and the accessibility tree is where that
    // contract is measured.
    const axState = async () => {
      const tree = await page.send('Accessibility.getFullAXTree');
      const node = tree.nodes.find((candidate) =>
        String(candidate.name ? candidate.name.value : '').includes(
          'the subtasks of The work',
        ),
      );
      if (!node) return null;
      const property = (name) => {
        const found = (node.properties || []).find((entry) => entry.name === name);
        return found ? found.value.value : null;
      };
      return {
        role: node.role.value,
        name: node.name.value,
        focusable: property('focusable'),
        expanded: property('expanded'),
      };
    };
    const openAx = await axState();
    assert.deepEqual(openAx, {
      role: 'button',
      name: 'Collapse the subtasks of The work',
      focusable: true,
      expanded: true,
    });

    const press = async (key, code, keyCode, text) => {
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        text,
        unmodifiedText: text,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    const keys = await page.evaluate(`(function () {
      window.__keys = [];
      var button = document.querySelector('li[data-key="work"] button.disclosure');
      button.addEventListener('keydown', function (event) {
        window.__keys.push('down:' + event.key);
      });
      button.addEventListener('keyup', function (event) {
        window.__keys.push('up:' + event.key);
      });
      button.focus();
      return {
        focused: document.activeElement === button,
        tag: button.tagName,
        type: button.type,
        disabled: button.disabled,
        tabIndex: button.tabIndex,
      };
    })()`);
    assert.equal(keys.focused, true, 'the disclosure takes focus');
    assert.equal(keys.tag, 'BUTTON', 'a native button owns the keyboard');
    assert.equal(keys.type, 'button');
    assert.equal(keys.disabled, false);
    assert.equal(keys.tabIndex, 0, 'the control is in the tab order');
    // Obscura delivers the key events but does not synthesise a button's
    // native activation, so this asserts the control receives Enter and Space
    // while focused; the activation path itself is the click asserted above,
    // which is the same event a native button fires for those keys.
    await press('Enter', 'Enter', 13, '\r');
    await press(' ', 'Space', 32, ' ');
    assert.deepEqual(
      await page.evaluate('window.__keys'),
      ['down:Enter', 'up:Enter', 'down: ', 'up: '],
      'Enter and Space reach the focused disclosure',
    );
    assert.equal(
      await page.evaluate(
        "document.querySelector('li[data-key=\"work\"] button.disclosure').getAttribute('aria-expanded')",
      ),
      'true',
      'the keys did not change scope or state',
    );

    // The accessibility tree carries the state after a real activation.
    await page.evaluate(`document
      .querySelector('li[data-key="work"] button.disclosure')
      .click()`);
    const collapsedAx = await axState();
    assert.equal(collapsedAx.role, 'button');
    assert.equal(collapsedAx.name, 'Expand the subtasks of The work');
    assert.equal(collapsedAx.expanded, false, 'collapsed is reported to AT');
    // Restore the branch for the title test below.
    await page.evaluate(`document
      .querySelector('li[data-key="work"] button.disclosure')
      .click()`);

    // ---- the row itself is the third gesture -------------------------------
    // A click on the row's own space still opens the panel; only the
    // disclosure and the scope link are exempt.
    await page.evaluate(`document.querySelector('li[data-key="solo"]').click()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the row space opens the panel',
    );
    assert.equal(
      await page.evaluate(
        "document.querySelector('dialog.sheet[open] h2').textContent",
      ),
      'Solo',
      'the row opened its own panel',
    );
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);

    // ---- the title enters the scope, a different gesture -------------------
    await page.evaluate(`(function () {
      document
        .querySelector('li[data-key="work"] button.disclosure')
        .click();
    })()`);
    await page.evaluate(`document.querySelector('li[data-key="work"] .enter').click()`);
    await until(
      page,
      "location.hash === '#list/work'",
      'the title enters the work scope',
    );
    await until(
      page,
      "document.querySelector('.here-tag:not([hidden])') !== null",
      'the here tag follows the scope',
    );
    const entered = await page.evaluate(`(function () {
      var tag = document.querySelector('.here-tag:not([hidden])');
      var button = document.querySelector('li[data-key="work"] button.disclosure');
      return {
        hash: location.hash,
        here: tag ? tag.closest('li').getAttribute('data-key') : null,
        expanded: button.getAttribute('aria-expanded'),
        dialogOpen: document.querySelector('dialog.sheet[open]') !== null,
      };
    })()`);
    assert.equal(entered.here, 'work');
    assert.equal(entered.expanded, 'false', 'the title did not toggle the disclosure');
    assert.equal(entered.dialogOpen, false, 'the title did not open the panel');
    assert.equal(
      await page.evaluate('document.title'),
      'The work · Engine board',
      'the List title follows the scope',
    );

    // ---- the phone target is 40 px, and the title is not under it ----------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    const phoneTarget = await page.evaluate(`(function () {
      var row = document.querySelector('li[data-key="work"]');
      var button = row.querySelector('button.disclosure');
      var title = row.querySelector('.enter');
      button.scrollIntoView({ block: 'center' });
      var b = button.getBoundingClientRect();
      var t = title.getBoundingClientRect();
      return {
        button: {
          left: b.left, top: b.top, right: b.right, bottom: b.bottom,
          width: b.width, height: b.height,
        },
        title: { left: t.left, top: t.top, right: t.right, bottom: t.bottom },
        expanded: button.getAttribute('aria-expanded'),
        hash: location.hash,
      };
    })()`);
    assert.ok(
      phoneTarget.button.width >= 40 && phoneTarget.button.height >= 40,
      `the phone target is at least 40x40 (${phoneTarget.button.width}x${phoneTarget.button.height})`,
    );
    assert.ok(
      phoneTarget.button.right <= phoneTarget.title.left,
      `the target does not overlap the title (${phoneTarget.button.right} <= ${phoneTarget.title.left})`,
    );
    assert.equal(phoneTarget.expanded, 'false');
    const edgeX = phoneTarget.button.left + 4;
    const edgeY = phoneTarget.button.top + phoneTarget.button.height / 2;
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: edgeX,
      y: edgeY,
      button: 'left',
      clickCount: 1,
    });
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: edgeX,
      y: edgeY,
      button: 'left',
      clickCount: 1,
    });
    await until(
      page,
      "document.querySelector('li[data-key=\"work\"] button.disclosure').getAttribute('aria-expanded') === 'true'",
      'the click inside the button edge toggled the fold',
    );
    const phoneAfter = await page.evaluate(`(function () {
      return {
        expanded: document
          .querySelector('li[data-key="work"] button.disclosure')
          .getAttribute('aria-expanded'),
        hash: location.hash,
        dialogOpen: document.querySelector('dialog.sheet[open]') !== null,
      };
    })()`);
    assert.equal(phoneAfter.expanded, 'true');
    assert.equal(phoneAfter.hash, phoneTarget.hash, 'the edge click did not navigate');
    assert.equal(phoneAfter.dialogOpen, false, 'the edge click did not open the panel');

    // ---- state is per page load -------------------------------------------
    await page.navigate(url);
    await until(
      page,
      "document.querySelector('li[data-key=\"work\"] button.disclosure') !== null",
      'the reloaded List renders',
    );
    assert.equal(
      (await page.evaluate(read)).expanded,
      'true',
      'a fresh page load starts expanded',
    );

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);

test(
  'the committed page is the real incident tree at 1280 and 390',
  { timeout: 60000 },
  async (t) => {
    requireObscura();
    const boardFile = join(process.cwd(), 'engine-board', 'index.html');
    const listFile = join(process.cwd(), 'engine-board', 'list.html');
    // The page the owner opens must say what was actually read and when. The
    // artefact is a fixture capture today; the store it was captured from is
    // gone, so the test asserts the sentence's shape rather than pretending to
    // a live read it cannot reproduce.
    for (const file of [boardFile, listFile]) {
      const html = readFileSync(file, 'utf8');
      assert.match(
        html,
        /This page was built from a saved engine capture read on \d+ \w+ \d{4}, \d\d:\d\d, using release [0-9a-f]+/,
        `${file} names its source, day and release`,
      );
      assert.equal(
        /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/.test(html),
        false,
        `${file} carries no ISO string`,
      );
    }

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
    });
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, pathToFileURL(boardFile).href);
    await page.navigate(pathToFileURL(boardFile).href);

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const board = await page.evaluate(`(function () {
      var laneCount = function (id) {
        var lane = document.querySelector('#board-root .lane[data-lane="' + id + '"]');
        return lane ? lane.querySelectorAll('.card').length : 0;
      };
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var paths = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .edge-layer path'),
      );
      var wrap = document.querySelector('#board-root .lanes');
      var wrapBox = wrap.getBoundingClientRect();
      function relRect(el) {
        var r = el.getBoundingClientRect();
        return {
          left: r.left - wrapBox.left,
          top: r.top - wrapBox.top,
          right: r.right - wrapBox.left,
          bottom: r.bottom - wrapBox.top,
        };
      }
      function onCardEdge(point, rect) {
        var nearSide =
          Math.abs(point.x - rect.left) <= 1 ||
          Math.abs(point.x - rect.right) <= 1;
        var nearCap =
          Math.abs(point.y - rect.top) <= 1 ||
          Math.abs(point.y - rect.bottom) <= 1;
        var withinY = point.y >= rect.top - 1 && point.y <= rect.bottom + 1;
        var withinX = point.x >= rect.left - 1 && point.x <= rect.right + 1;
        return (nearSide && withinY) || (nearCap && withinX);
      }
      ${PATH_ENDPOINTS}
      ${PATH_SAMPLES}
      var edgeGeometry = paths.map(function (path) {
        var from = document.querySelector(
          '#board-root .card[data-task="' + path.getAttribute('data-from') + '"]',
        );
        var to = document.querySelector(
          '#board-root .card[data-task="' + path.getAttribute('data-to') + '"]',
        );
        var points = pathEndpoints(path.getAttribute('d'));
        return {
          d: path.getAttribute('d'),
          startOnCard: from ? onCardEdge(points.start, relRect(from)) : false,
          endOnCard: to ? onCardEdge(points.end, relRect(to)) : false,
        };
      });
      var framed = [];
      paths.forEach(function (path) {
        var fromId = path.getAttribute('data-from');
        var toId = path.getAttribute('data-to');
        var points = pathPoints(path.getAttribute('d'));
        var minX = Infinity;
        var maxX = -Infinity;
        var minY = Infinity;
        var maxY = -Infinity;
        points.forEach(function (point) {
          if (point.x < minX) minX = point.x;
          if (point.x > maxX) maxX = point.x;
          if (point.y < minY) minY = point.y;
          if (point.y > maxY) maxY = point.y;
        });
        cards.forEach(function (card) {
          var id = card.getAttribute('data-task');
          if (id === fromId || id === toId) return;
          var r = relRect(card);
          var near = 0;
          var inside = 0;
          points.forEach(function (point) {
            if (point.x > r.left && point.x < r.right && point.y > r.top && point.y < r.bottom) {
              inside += 1;
              return;
            }
            var dx = point.x < r.left ? r.left - point.x : point.x > r.right ? point.x - r.right : 0;
            var dy = point.y < r.top ? r.top - point.y : point.y > r.bottom ? point.y - r.bottom : 0;
            if (Math.sqrt(dx * dx + dy * dy) <= 12) near += 1;
          });
          if (near > 5 || inside > 0) {
            framed.push({ card: id, near: near, inside: inside });
          }
          if (
            minX <= r.left + 2 &&
            maxX >= r.right - 2 &&
            minY <= r.top + 2 &&
            maxY >= r.bottom - 2
          ) {
            framed.push({ card: id, enclosed: true });
          }
        });
      });
      return {
        cards: cards.length,
        keys: cards.map(function (card) { return card.getAttribute('data-task'); }),
        titles: cards.map(function (card) {
          var title = card.querySelector('.card-title');
          return title ? title.textContent.trim() : null;
        }),
        live: Number(document.querySelector('#board-root .level strong').textContent),
        provenanceText: document.querySelector('details.provenance').textContent,
        lanes: {
          waitingSomeone: laneCount('waiting-for-someone'),
          waitingOther: laneCount('waiting-for-other-work'),
          done: laneCount('done'),
        },
        level: document.querySelector('#board-root .level').textContent,
        bodyText: document.body.innerText,
        waitCopy: Array.prototype.map.call(
          document.querySelectorAll('#board-root .card-wait'),
          function (line) { return line.textContent; },
        ),
        edges: paths.length,
        edgeKinds: paths.map(function (path) {
          return path.getAttribute('data-kind');
        }),
        edgeGeometry: edgeGeometry,
        framed: framed,
        sameLaneEdges: paths.filter(function (path) {
          var from = document.querySelector(
            '#board-root .card[data-task="' + path.getAttribute('data-from') + '"]',
          );
          var to = document.querySelector(
            '#board-root .card[data-task="' + path.getAttribute('data-to') + '"]',
          );
          return from && to &&
            from.getAttribute('data-lane') === to.getAttribute('data-lane');
        }).length,
        provenanceOpen: document.querySelector('details.provenance').open,
        isoText: /\d{4}-\d\d-\d\dT/.test(document.body.innerText),
        cardStatesHidden: cards.every(function (card) {
          var line = card.querySelector('.card-state');
          return !line || getComputedStyle(line).display === 'none';
        }),
        cardLanes: cards.map(function (card) {
          return {
            state: card.getAttribute('data-state'),
            lane: card.getAttribute('data-lane'),
          };
        }),
      };
    })()`);
    assert.equal(board.cards, 6, 'six work tasks, no container and no engine step');
    assert.equal(new Set(board.keys).size, 6, 'one card per task');
    assert.equal(board.titles.includes('$root'), false, 'the container is hidden');
    assert.equal(
      board.titles.includes('Emit the resolved instantiation fragment.'),
      false,
      'the engine emit task is not a card',
    );
    assert.ok(board.provenanceText.includes('engine step'), 'the fold names the engine step');
    assert.equal(
      board.provenanceText.includes('$emit'),
      false,
      'the fold does not print a machine node key',
    );
    assert.equal(board.live, 6, 'the level line counts work, not machinery');
    assert.equal(board.level, '6 tasks');
    assert.equal(
      /live in this level|lanes empty/.test(board.bodyText),
      false,
      'no engineer emptiness copy on the page',
    );
    assert.ok(board.waitCopy.length > 0, 'a waiting card names what it waits for');
    for (const line of board.waitCopy) {
      assert.ok(
        line.startsWith('Waiting for: '),
        `label and value are separated: ${line}`,
      );
    }
    assert.deepEqual(board.lanes, {
      waitingSomeone: 1,
      waitingOther: 1,
      done: 4,
    });
    // Only edges whose ends sit in different lanes are drawn: the finished
    // summary to the review gate, and the gate to the blocked remediation. The
    // three diagnostics-to-summary edges are inside Done, so they are not drawn
    // as clipped stubs.
    assert.equal(board.edges, 2, 'two cross-lane blocked_by lines at 1280');
    assert.deepEqual(new Set(board.edgeKinds), new Set(['blocked_by']));
    assert.equal(
      board.sameLaneEdges,
      0,
      'no line is drawn between two cards in one lane',
    );
    // A drawn line is a complete connector: it starts on the blocker's own
    // edge and ends on the blocked card's own edge, so no stroke is a stub
    // that stops in the gutter.
    for (const edge of board.edgeGeometry) {
      assert.equal(/NaN/.test(edge.d), false, `no NaN in ${edge.d}`);
      assert.equal(edge.startOnCard, true, `starts on the blocker: ${edge.d}`);
      assert.equal(edge.endOnCard, true, `ends on the blocked card: ${edge.d}`);
    }
    // A line may not hug a third card's edge for a run, pass through a third
    // card, or have a bounding box that contains one. This is the check that
    // catches a connector which frames the card between its two ends.
    assert.deepEqual(
      board.framed,
      [],
      `no line frames a card: ${JSON.stringify(board.framed)}`,
    );
    assert.equal(board.provenanceOpen, false);
    assert.equal(board.isoText, false);
    assert.equal(board.cardStatesHidden, true, 'no card repeats its lane at 1280');
    for (const card of board.cardLanes) {
      assert.equal(card.lane, laneOf(card.state, null));
    }

    // The panel on the summary names the three diagnostics it waited for in
    // the engine's own words, not node keys.
    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var summary = cards.filter(function (card) {
        return card.getAttribute('data-task') !== null &&
          card.textContent.indexOf('Rank the causes') !== -1;
      })[0];
      summary.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the summary panel opens',
    );
    const summary = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        facts[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return { facts: facts, firstText: sheet.querySelector('.facts-primary').innerText };
    })()`);
    assert.equal(summary.facts['Waits for'].includes('Collect host-level evidence'), true);
    assert.equal(summary.facts['Waits for'].includes('Collect database evidence'), true);
    assert.equal(summary.facts['Waits for'].includes('Collect network evidence'), true);
    assert.equal(/tsk_|rest_state/.test(summary.firstText), false);
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);

    // The waiting gate is the one the engine reports as `review`, and the
    // blocked remediation names it. No card is painted done early.
    await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var call = cards.filter(function (card) {
        return card.textContent.indexOf('on-call owner chooses') !== -1;
      })[0];
      call.querySelector('.card-title .enter').click();
    })()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the gate panel opens',
    );
    const gate = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        facts[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      var more = {};
      sheet.querySelectorAll('details.sheet-more dt').forEach(function (dt) {
        more[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return { lane: sheet.querySelector('.sheet-state').textContent.trim(), facts: facts, more: more };
    })()`);
    assert.equal(gate.lane, 'Waiting for someone');
    assert.equal('Wait reason' in gate.more, false, 'no engine wait reason in More');
    assert.equal(gate.more.State, 'Waiting for someone');
    assert.equal(gate.facts['Waits for'], 'Rank the causes across the three diagnostics and write the incident summary. (done).');
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the gate panel closes',
    );

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    // A phone loads the board at this width, so load it again rather than
    // resizing a board that already drew its lines.
    await page.navigate(pathToFileURL(boardFile).href);
    await until(
      page,
      "document.querySelectorAll('#board-root .card').length === 6",
      'the top level renders at phone width',
    );
    const phone = await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var remediate = cards.filter(function (card) {
        return card.textContent.indexOf('Carry out the on-call') !== -1;
      })[0];
      return {
        cards: cards.length,
        paths: document.querySelectorAll('#board-root .edge-layer path').length,
        remediateSays: remediate
          ? (remediate.querySelector('.card-wait') || {}).textContent || null
          : null,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        cardStatesVisible: Array.prototype.some.call(
          document.querySelectorAll('#board-root .card .card-state'),
          function (line) { return getComputedStyle(line).display !== 'none'; },
        ),
      };
    })()`);
    assert.equal(phone.cards, 6);
    assert.equal(phone.paths, 0, 'no line at phone width');
    assert.ok(
      phone.remediateSays &&
        phone.remediateSays.includes('Waiting for: The on-call owner chooses'),
      phone.remediateSays,
    );
    assert.equal(phone.cardStatesVisible, true, 'the card carries the lane word on a phone');
    assert.ok(phone.overflow <= 0, `no sideways scroll (${phone.overflow})`);

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);

test(
  'the served page adds a task and reports a refusal in place',
  { timeout: 90000 },
  async (t) => {
    requireObscura();
    const model = buildTree(authoringSnapshot());
    const stub = await startBoardStub({
      render: ({ notice, refusal, pathname }) =>
        pathname === '/list.html'
          ? renderListPage(model, { served: true, notice, refusal })
          : renderBoardPage(model, { served: true, notice, refusal }),
    });

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-private-network'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(async () => {
      browser?.close();
      server.kill('SIGTERM');
      await stub.close();
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, stub.origin + '/');
    // Start on a page that already carries an old line: v1.2's navigation must
    // replace it, not reload it. A stale refusal key is present too.
    await page.navigate(
      stub.origin +
        '/?notice=' +
        encodeURIComponent('An old line') +
        '&refusal=' +
        encodeURIComponent('An old refusal') +
        '#board',
    );

    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the served page carries the add line',
    );
    // Defect 1: the page reads the query on load, paints the line, and strips
    // the parameter, so a refresh cannot show an old answer again.
    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return !!line && !line.hidden &&
          line.textContent.indexOf('An old refusal') !== -1;
      })()`,
      'the page opens on the old line',
    );
    const opening = await page.evaluate(`(function () {
      var line = document.getElementById('page-line');
      return {
        notice: new URL(location.href).searchParams.get('notice'),
        refusal: new URL(location.href).searchParams.get('refusal'),
        hash: location.hash,
        line: line ? line.textContent : null,
      };
    })()`);
    assert.equal(opening.notice, null, 'notice is read and stripped');
    assert.equal(opening.refusal, null, 'refusal is read and stripped');
    assert.equal(opening.hash, '#board', 'the scope survives the strip');
    assert.ok(opening.line && opening.line.includes('An old refusal'));

    // ---- an open dialog carries the note box and only the actions it can keep
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="waiting"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the detail dialog opens',
    );
    const waitingSheet = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      return {
        note: !!sheet.querySelector('.sheet-note-form textarea[name="text"]'),
        noteAction: (sheet.querySelector('.sheet-note-form') || {}).getAttribute
          ? sheet.querySelector('.sheet-note-form').getAttribute('action')
          : null,
        complete: !!sheet.querySelector('form[action="/api/tasks/waiting/complete"]'),
        start: !!sheet.querySelector('form[action="/api/tasks/waiting/start"]'),
        markDone: (sheet.querySelector('form[action="/api/tasks/waiting/complete"] button') || {}).textContent || null,
        localLine: !!sheet.querySelector('.sheet-line'),
        localLineHidden: (sheet.querySelector('.sheet-line') || {}).hidden ?? null,
        outcome: (sheet.querySelector('form[action="/api/tasks/waiting/complete"] input[name="outcome"]') || {}).value || null,
      };
    })()`);
    assert.deepEqual(waitingSheet, {
      note: true,
      noteAction: '/api/tasks/waiting/notes',
      complete: true,
      start: false,
      markDone: 'Mark done',
      localLine: true,
      localLineHidden: true,
      outcome: 'approve',
    });

    await page.evaluate(
      `document.querySelector('dialog.sheet[open] .sheet-close').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the dialog closes',
    );

    // A ready task offers Start now and not Mark done.
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="ready"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the ready task dialog opens',
    );
    const readySheet = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      return {
        note: !!sheet.querySelector('.sheet-note-form textarea[name="text"]'),
        complete: !!sheet.querySelector('form[action="/api/tasks/ready/complete"]'),
        start: !!sheet.querySelector('form[action="/api/tasks/ready/start"]'),
      };
    })()`);
    assert.deepEqual(readySheet, { note: true, complete: false, start: true });
    await page.evaluate(
      `document.querySelector('dialog.sheet[open] .sheet-close').click()`,
    );

    // ---- the form posts JSON, disables while in flight, and follows the
    // server's notice address; the old line is gone and the scope survives
    await page.evaluate(`(function () {
      location.hash = '#board/write';
    })()`);
    await until(
      page,
      `new URL(location.href).hash === '#board/write'`,
      'the scope hash is set before the add',
    );
    stub.setHold(1200);
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.evaluate(`(function () {
      var input = document.querySelector('form.add-line input[name="title"]');
      input.value = 'Chase the bank';
      var button = document.querySelector('form.add-line button[type="submit"]');
      // A double click: the second one must not send a second task.
      button.click();
      button.click();
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const inFlight = await page.evaluate(`(function () {
      var form = document.querySelector('form.add-line');
      return {
        busy: form.getAttribute('data-busy'),
        disabled: form.querySelector('button[type="submit"]').disabled,
      };
    })()`);
    assert.deepEqual(inFlight, { busy: '1', disabled: true });

    await untilTrue(
      () =>
        stub.requests.some(
          (request) =>
            request.method === 'POST' && request.path === '/api/tasks',
        ),
      'the add reaches the stub',
      8000,
    );
    const posts = stub.requests.filter((request) => request.method === 'POST');
    assert.equal(posts.length, 1, 'one double click is one send');
    assert.equal(posts[0].path, '/api/tasks');
    assert.match(posts[0].contentType, /^application\/json/);
    assert.deepEqual(posts[0].fields, { title: 'Chase the bank' });

    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return !!line && !line.hidden &&
          line.textContent.indexOf('Added as a draft: Chase the bank') !== -1;
      })()`,
      'the add success is painted and read from the query',
    );
    const afterAdd = await page.evaluate(`(function () {
      var line = document.getElementById('page-line');
      var dismiss = line ? line.querySelector('a') : null;
      return {
        pathname: location.pathname,
        hash: location.hash,
        notice: new URL(location.href).searchParams.get('notice'),
        refusal: new URL(location.href).searchParams.get('refusal'),
        line: line ? line.textContent : null,
        dismiss: dismiss ? dismiss.getAttribute('href') : null,
      };
    })()`);
    assert.equal(afterAdd.pathname, '/', 'the view is the one that posted');
    assert.equal(afterAdd.hash, '#board/write', 'the scope survives the write');
    assert.equal(afterAdd.notice, null, 'the notice parameter is stripped');
    assert.equal(afterAdd.refusal, null, 'the stale refusal key is gone');
    assert.ok(afterAdd.line && afterAdd.line.includes('Added as a draft: Chase the bank'));
    assert.equal(afterAdd.line.includes('An old line'), false, 'the old line is gone');
    assert.equal(afterAdd.line.includes('An old refusal'), false, 'the old refusal is gone');
    assert.equal(afterAdd.dismiss, '/#board/write', 'Dismiss stays in the scope');

    // The landed page is live again: the same renderer, the same forms.
    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the landed page renders the add line',
    );

    // ---- a Mark done success also lands on its own sentence
    stub.setHold(0);
    await page.navigate(stub.origin + '/');
    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the board is back at the top scope',
    );
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="waiting"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the waiting dialog opens for Mark done',
    );
    await page.evaluate(
      `document.querySelector('dialog.sheet[open] form[action="/api/tasks/waiting/complete"] button').click()`,
    );
    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return !!line && !line.hidden &&
          line.textContent.indexOf('Marked done.') !== -1;
      })()`,
      'Mark done lands on its sentence',
    );
    const completePost = stub.requests.filter((request) => request.method === 'POST').slice(-1)[0];
    assert.equal(completePost.path, '/api/tasks/waiting/complete');
    assert.match(completePost.contentType, /^application\/json/);
    assert.deepEqual(completePost.fields, { outcome: 'approve' });
    assert.ok(
      (await page.evaluate(`document.getElementById('page-line').textContent`)).includes(
        'Marked done.',
      ),
    );
    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the Mark done landing renders the add line',
    );

    // ---- Start now is a real browser flow too, from the action the server sent
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="ready"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open] form[action=\"/api/tasks/ready/start\"]') !== null",
      'the ready dialog carries the server start action',
    );
    await page.evaluate(
      `document.querySelector('dialog.sheet[open] form[action="/api/tasks/ready/start"] button').click()`,
    );
    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return !!line && !line.hidden &&
          line.textContent.indexOf('Started.') !== -1;
      })()`,
      'Start now lands on its sentence',
    );
    const startPost = stub.requests.filter((request) => request.method === 'POST').slice(-1)[0];
    assert.equal(startPost.path, '/api/tasks/ready/start');
    assert.match(startPost.contentType, /^application\/json/);
    assert.deepEqual(startPost.fields, {}, 'start carries no field it did not declare');
    assert.ok(
      (await page.evaluate(`document.getElementById('page-line').textContent`)).includes(
        'Started.',
      ),
    );
    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the Start now landing renders the add line',
    );

    // ---- a refusal lands in the same line, in place, and re-enables the control
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="waiting"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the dialog opens again',
    );
    stub.setHold(0);
    const loadsBefore = stub.pageLoads();
    await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      sheet.querySelector('.sheet-note-form textarea[name="text"]').value = 'Refuse this';
      sheet.querySelector('.sheet-note-form button[type="submit"]').click();
    })()`);
    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return line && !line.hidden &&
          line.textContent.indexOf('The engine would not keep that note.') !== -1;
      })()`,
      'the refusal sentence appears in the line',
    );
    const afterRefusal = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var form = sheet.querySelector('.sheet-note-form');
      var local = sheet.querySelector('.sheet-line');
      var box = local ? local.getBoundingClientRect() : null;
      var hit = box
        ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        : null;
      return {
        lineTone: document.getElementById('page-line').className,
        topText: document.getElementById('page-line').textContent,
        busy: form.getAttribute('data-busy'),
        disabled: form.querySelector('button[type="submit"]').disabled,
        localText: local ? local.textContent : null,
        localHidden: local ? local.hidden : null,
        localOnTop: local ? (local === hit || local.contains(hit)) : false,
        hit: hit ? hit.tagName : null,
      };
    })()`);
    assert.match(afterRefusal.lineTone, /is-refusal/);
    assert.equal(afterRefusal.busy, null);
    assert.equal(afterRefusal.disabled, false);
    assert.equal(afterRefusal.localHidden, false, 'the dialog line is shown');
    assert.equal(
      afterRefusal.localText.includes('The engine would not keep that note.'),
      true,
      'the dialog line carries the same sentence',
    );
    // v1.2: the page shows the sentence the server wrote, never its name.
    assert.equal(
      afterRefusal.topText.includes('The engine would not keep that note.'),
      true,
      'the top line carries the same sentence',
    );
    assert.equal(
      afterRefusal.topText.includes('note-refused'),
      false,
      'the refusal name is not copy',
    );
    assert.equal(
      afterRefusal.localText.includes('note-refused'),
      false,
      'the dialog shows no refusal name either',
    );
    assert.equal(afterRefusal.localOnTop, true, 'the scrim does not cover it');
    assert.equal(stub.pageLoads(), loadsBefore, 'a refusal does not reload');
    const refused = stub.requests.filter((request) => request.method === 'POST').slice(-1)[0];
    assert.equal(refused.path, '/api/tasks/waiting/notes');
    assert.deepEqual(refused.fields, { text: 'Refuse this' });

    // ---- a success on the List view keeps the List view and its scope (v1.2)
    await page.navigate(stub.origin + '/list.html#list/write');
    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the List page carries the add line',
    );
    await page.evaluate(`(function () {
      var input = document.querySelector('form.add-line input[name="title"]');
      input.value = 'List task';
      document.querySelector('form.add-line button[type="submit"]').click();
    })()`);
    await until(
      page,
      `(function () {
        var line = document.getElementById('page-line');
        return !!line && !line.hidden &&
          line.textContent.indexOf('Added as a draft: List task') !== -1;
      })()`,
      'the List add success is painted',
    );
    const listLanding = await page.evaluate(`(function () {
      var dismiss = document.querySelector('#page-line a');
      return {
        pathname: location.pathname,
        hash: location.hash,
        dismiss: dismiss ? dismiss.getAttribute('href') : null,
      };
    })()`);
    assert.equal(listLanding.pathname, '/list.html', 'the List stays the List');
    assert.equal(listLanding.hash, '#list/write', 'the List scope survives the write');
    assert.equal(
      listLanding.dismiss,
      '/list.html#list/write',
      'Dismiss stays on the List and in its scope',
    );

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
  },
);

test(
  'the served page still adds a task with its scripting off',
  { timeout: 90000 },
  async (t) => {
    requireObscura();
    const model = buildTree(authoringSnapshot());
    const stub = await startBoardStub({
      render: ({ notice, refusal }) =>
        withoutScripts(renderBoardPage(model, { served: true, notice, refusal })),
    });

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-private-network'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(async () => {
      browser?.close();
      server.kill('SIGTERM');
      await stub.close();
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, stub.origin + '/');
    await page.navigate(stub.origin + '/');

    await until(
      page,
      "document.querySelector('form.add-line input[name=\"title\"]') !== null",
      'the scriptless page carries the add line',
    );
    const floor = await page.evaluate(`(function () {
      return {
        jsClass: document.documentElement.classList.contains('js'),
        tree: getComputedStyle(document.getElementById('tree-source')).display,
      };
    })()`);
    assert.equal(floor.jsClass, false, 'no script marked the document');
    assert.equal(floor.tree, 'block', 'the no-JS tree is the visible board');

    // The dialog is the one thing scripting adds; the title is inert here.
    await page.evaluate(
      `document.querySelector('li[data-task="waiting"] .enter').click()`,
    );
    const floorAuthoring = await page.evaluate(`(function () {
      return {
        dialogs: document.querySelectorAll('dialog').length,
        forms: document.querySelectorAll('form').length,
        noteForms: document.querySelectorAll('form[action*="/notes"]').length,
        completeForms: document.querySelectorAll('form[action*="/complete"]').length,
        startForms: document.querySelectorAll('form[action*="/start"]').length,
        addForms: document.querySelectorAll('form.add-line').length,
      };
    })()`);
    assert.deepEqual(floorAuthoring, {
      dialogs: 0,
      forms: 1,
      noteForms: 0,
      completeForms: 0,
      startForms: 0,
      addForms: 1,
    });

    // The plain form post, the engine's 303, and the line in the returned page.
    await page.evaluate(`(function () {
      var input = document.querySelector('form.add-line input[name="title"]');
      input.value = 'Chase the bank';
      document.querySelector('form.add-line button[type="submit"]').click();
    })()`);
    await until(
      page,
      "document.body.innerText.indexOf('Added as a draft: Chase the bank') !== -1",
      'the returned page carries the notice line',
      8000,
    );

    const posts = stub.requests.filter((request) => request.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/api/tasks');
    assert.match(posts[0].contentType, /^application\/x-www-form-urlencoded/);
    assert.deepEqual(posts[0].fields, { title: 'Chase the bank' });
    const landing = stub.requests.filter((request) => request.method === 'GET').slice(-1)[0];
    assert.equal(landing.path, '/');
    assert.equal(landing.query.notice, 'Added as a draft: Chase the bank');
    assert.deepEqual(page.exceptions, []);
  },
);

// The round 25 review measured thirteen defects in the real page. The unit
// suite pins the markup and the copy; this test pins the geometry and the
// interactions that only a browser can prove: a card that is clickable away
// from its title, a title that uses the card's width, a phone list on one line,
// an add field that cannot cover its button, and folds a reader can see.
test(
  'round 25: the card, the title, the phone list and the folds hold up',
  { timeout: 120000 },
  async (t) => {
    requireObscura();
    const longTitle =
      'A sixty character title that should fit in two lines on the card';
    const model = buildTree({
      provenance: {
        source_kind: 'live',
        read_at: '2026-11-27T18:20:00Z',
        engine_commit: '2367af4',
        schema_revision: 8,
        operations: ['serve: read the graph'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: true,
      graph: {
        nodes: [
          { task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null },
          { task_id: 'long', node_key: 'long', rest_state: 'draft', parent_task_id: 'root', title: longTitle },
          { task_id: 'short', node_key: 'short', rest_state: 'draft', parent_task_id: 'root', title: 'Short task' },
        ],
        edges: [],
      },
      statuses: [
        {
          task_id: 'long',
          rest_state: 'draft',
          phase: null,
          wait: null,
          hold: null,
          handoff_revision: 1,
          title: longTitle,
          body:
            longTitle +
            '\n\n> 2026-11-27T18:23:08.850460Z — person:owner\n\ninstalled here',
        },
        {
          task_id: 'short',
          rest_state: 'draft',
          phase: null,
          wait: null,
          hold: null,
          handoff_revision: 1,
          title: 'Short task',
        },
      ],
      tree_key: 'tree',
      root_task_id: 'root',
    });

    const dir = mkdtempSync(join(tmpdir(), 'engine-board-round25-'));
    const boardFile = join(dir, 'index.html');
    const listFile = join(dir, 'list.html');
    writeFileSync(boardFile, renderBoardPage(model, { served: true }));
    writeFileSync(listFile, renderListPage(model));

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, pathToFileURL(boardFile).href);

    const press = async (key, code, keyCode, text) => {
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        text,
        unmodifiedText: text,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      });
    };

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(pathToFileURL(boardFile).href);
    await until(
      page,
      "document.querySelector('#board-root .card[data-task=\"long\"]') !== null",
      'the board draws its cards',
    );

    // Defect 4: the title takes the card's width, and a 64-character title
    // stays within two lines. Defect 13: a leaf title is text, not a button.
    // Defect 2: one overlay covers the whole card. Defect 8: the provenance
    // disclosure carries a visible marker.
    const board = await page.evaluate(`(function () {
      function box(el) {
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
      var card = document.querySelector('#board-root .card[data-task="long"]');
      var title = card.querySelector('.card-title');
      var enter = card.querySelector('.card-title .enter');
      var overlay = card.querySelector('.card-open');
      var lineHeight = parseFloat(getComputedStyle(enter).lineHeight) || 20;
      var provenance = document.querySelector('details.provenance');
      var provMark = provenance ? provenance.querySelector('.prov-mark') : null;
      return {
        card: box(card),
        title: box(title),
        enter: box(enter),
        overlay: box(overlay),
        overlayTag: overlay ? overlay.tagName : null,
        lines: Math.round(enter.getBoundingClientRect().height / lineHeight),
        leafTag: enter.tagName,
        provenanceText: provenance ? provenance.textContent : '',
        provMark: box(provMark),
        bodyText: document.body.innerText,
      };
    })()`);
    assert.ok(board.title.width > 600, `the title uses the card (${board.title.width} px)`);
    assert.ok(board.lines <= 2, `a 64-character title takes ${board.lines} lines`);
    assert.equal(board.leafTag, 'SPAN', 'a leaf title is text, not a dead button');
    assert.equal(board.overlayTag, 'BUTTON', 'the card target is a real control');
    assert.ok(board.overlay.left <= board.card.left + 1, 'the overlay starts at the card edge');
    assert.ok(board.overlay.right >= board.card.right - 1, 'the overlay ends at the card edge');
    assert.ok(board.overlay.top <= board.card.top + 1, 'the overlay starts at the card top');
    assert.ok(board.overlay.bottom >= board.card.bottom - 1, 'the overlay reaches the card bottom');
    assert.ok(board.provMark.width >= 4, 'the provenance marker is drawn');
    assert.ok(board.provMark.height >= 6, 'the provenance marker has a shape');
    assert.equal(/\btsk_|serve:/.test(board.provenanceText), false, 'no machine trace');
    assert.ok(
      board.provenanceText.includes(
        'from the live engine on 27 Nov 2026, 18:20, using release 2367af4',
      ),
      'the provenance sentence names the source, the moment and the release',
    );
    // Defect 9: the page speaks the reader's words.
    for (const banned of ['All work', 'The whole tree', 'Showing everything', 'level']) {
      assert.equal(board.bodyText.includes(banned), false, `the page still says ${banned}`);
    }

    // Defect 2: a click 700 px into the card, well away from the title, opens
    // the same detail the title used to own.
    const clickX = board.card.left + 700;
    const clickY = board.card.top + board.card.height / 2;
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'a click away from the title opens the detail',
    );

    // Defect 7: the sheet carries no id and no ISO string. Defect 10: the
    // description does not repeat the title. Defect 8: More has a marker and
    // its summary can take focus.
    const sheet = await page.evaluate(`(function () {
      function box(el) {
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { width: r.width, height: r.height };
      }
      var open = document.querySelector('dialog.sheet[open]');
      var more = open.querySelector('details.sheet-more summary');
      more.focus();
      var paragraphs = Array.prototype.map.call(
        open.querySelectorAll('.sheet-description .sheet-paragraph'),
        function (p) { return p.textContent; },
      );
      return {
        title: open.querySelector('h2').textContent,
        text: open.textContent,
        moreText: open.querySelector('details.sheet-more')
          ? open.querySelector('details.sheet-more').textContent
          : '',
        moreMark: box(more.querySelector('.more-mark')),
        moreFocused: document.activeElement === more,
        moreTabIndex: more.tabIndex,
        paragraphs: paragraphs,
      };
    })()`);
    assert.equal(sheet.title, longTitle);
    assert.equal(/\btsk_|att_|rnr_|person:/.test(sheet.text), false, 'no id in the sheet');
    assert.equal(/\d{4}-\d\d-\d\dT\d\d:\d\d/.test(sheet.text), false, 'no ISO string in the sheet');
    assert.equal(sheet.paragraphs.includes(longTitle), false, 'the description repeats the title');
    assert.ok(sheet.paragraphs.includes('installed here'), 'the real description survives');
    assert.ok(sheet.moreMark.width >= 4 && sheet.moreMark.height >= 6, 'the More marker is drawn');
    assert.equal(sheet.moreFocused, true, 'the More summary takes keyboard focus');

    // Escape closes it, and Enter on the focused card opens it again.
    await press('Escape', 'Escape', 27, '');
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'Escape closes the sheet',
    );
    // The overlay is a real button, so it takes focus and the browser turns
    // Enter into the click that opens the sheet. Obscura does not synthesise
    // that default action from a CDP key event, so the click is dispatched
    // here; the focus and the button element are the parts only the page can
    // prove.
    assert.equal(
      await page.evaluate(`(function () {
        var open = document.querySelector('#board-root .card[data-task="long"] .card-open');
        open.focus();
        return document.activeElement === open && open.tagName === 'BUTTON';
      })()`),
      true,
      'the card overlay takes focus and is a button',
    );
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="long"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the focused card opens the detail',
    );
    assert.equal(
      await page.evaluate(
        "document.querySelector('dialog.sheet[open] h2').textContent",
      ),
      longTitle,
    );
    await press('Escape', 'Escape', 27, '');
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') === null",
      'the sheet closes again',
    );

    // Defect 3 (390 px): the field clips a long value and never covers Add.
    // Defect 12: adding is a labelled action, not a search bar.
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    const add = await page.evaluate(`(function () {
      var form = document.querySelector('form.add-line');
      var input = form.querySelector('input[name="title"]');
      var button = form.querySelector('button[type="submit"]');
      var label = form.parentNode.querySelector('.add-label') ||
        document.querySelector('.add-label');
      input.scrollIntoView({ block: 'center' });
      var buttonLeft = button.getBoundingClientRect().left;
      var widthBefore = input.getBoundingClientRect().width;
      input.value = 'A title long enough that it would run under the button if it could';
      var r = input.getBoundingClientRect();
      var b = button.getBoundingClientRect();
      return {
        label: label ? label.textContent.trim() : null,
        buttonText: button.textContent.trim(),
        placeholder: input.getAttribute('placeholder'),
        inputRight: r.right,
        buttonLeft: b.left,
        overlap: r.right > b.left,
        buttonMoved: b.left !== buttonLeft,
        inputWidth: r.width,
        widthBefore: widthBefore,
        widthAfter: r.width,
        textOverflow: getComputedStyle(input).textOverflow,
      };
    })()`);
    assert.equal(add.label, 'Add a task');
    assert.equal(add.buttonText, 'Add task');
    assert.equal(add.placeholder, 'What needs doing?');
    assert.equal(add.overlap, false, 'the long value never covers Add');
    assert.equal(add.buttonMoved, false, 'the button keeps its width');
    assert.equal(add.widthAfter, add.widthBefore, 'the long value cannot widen the field');
    assert.equal(add.textOverflow, 'ellipsis', 'the long value is clipped, not scrolled into Add');

    // Defect 5 (390 px): each list row is one line, the title starts after the
    // fold target, and the state sits at the row's right edge, aligned with
    // the title.
    await page.navigate(pathToFileURL(listFile).href);
    await until(
      page,
      "document.querySelectorAll('.node-row').length >= 2",
      'the list draws its rows',
    );
    const rows = await page.evaluate(`(function () {
      function box(el) {
        if (!el) return null;
        var r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
      return Array.prototype.map.call(
        document.querySelectorAll('.node-row'),
        function (row) {
          var li = row.closest('li');
          var target = row.querySelector('.disclosure, .disclosure-spacer');
          var title = row.querySelector('.enter');
          var state = row.querySelector('.row-state');
          return {
            key: li ? li.getAttribute('data-key') : null,
            row: box(row),
            target: box(target),
            title: box(title),
            state: box(state),
            tag: title ? title.tagName : null,
            text: title ? title.textContent : null,
          };
        },
      );
    })()`);
    for (const row of rows) {
      assert.ok(row.row.height <= 64, `${row.key} is one line (${row.row.height} px tall)`);
      if (row.target && row.target.width > 0) {
        assert.ok(
          row.title.left >= row.target.right + 7,
          `${row.key} title starts after the fold target (${row.title.left} >= ${row.target.right})`,
        );
      } else {
        // A leaf has no fold control, so it gets no dead gutter: its title
        // starts at the row's own edge.
        assert.ok(
          row.title.left - row.row.left <= 8,
          `${row.key} leaf title starts at the row edge (${row.title.left} vs ${row.row.left})`,
        );
      }
      assert.ok(
        Math.abs(row.title.top - row.state.top) <= 6,
        `${row.key} title and state share a line`,
      );
      assert.ok(
        row.state.right <= row.row.right + 1 && row.state.right >= row.row.right - 2,
        `${row.key} state ends at the row edge`,
      );
      assert.ok(row.title.height <= 26, `${row.key} title stays on one line`);
      assert.equal(row.tag, 'SPAN', `${row.key} leaf title is text without script`);
    }
    assert.equal(/\btsk_/.test(await page.evaluate('document.body.innerText')), false);
    assert.deepEqual(page.exceptions, []);
  },
);

// The round 26 finish review measured six defects in the real page: a clipped
// Add label, three names for one state, a repeated count, a sheet flush to one
// edge, a scriptless duplicate gutter, and an empty board nobody had looked at.
// The unit suite pins the markup and the copy; this test pins the pixels and
// the empty first view.
test(
  'round 26: the Add label, one state word, one count, the sheet insets and the empty board',
  { timeout: 120000 },
  async (t) => {
    requireObscura();
    const skippedAttempt = {
      ordinal: 1,
      end_reason: 'skipped',
      outcome: 'skipped',
    };
    const model = buildTree({
      provenance: {
        source_kind: 'live',
        read_at: '2026-11-28T09:00:00Z',
        engine_commit: 'r26page',
        schema_revision: 8,
        operations: ['serve: read the graph'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: true,
      graph: {
        nodes: [
          { task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null },
          {
            task_id: 'a',
            node_key: 'a',
            rest_state: 'skipped',
            parent_task_id: 'root',
            title: 'Optional check',
            actions: [
              { verb: 'start', label: 'Start now', path: '/api/tasks/a/start', fields: {} },
            ],
          },
          { task_id: 'b', node_key: 'b', rest_state: 'done', parent_task_id: 'root', title: 'Collect evidence' },
          { task_id: 'c', node_key: 'c', rest_state: 'draft', parent_task_id: 'root', title: 'Write it down' },
          // A group with one nested leaf: the List must keep the nested leaf
          // indented under the group's title, not outdent it past the group.
          { task_id: 'g', node_key: 'g', rest_state: 'ready', parent_task_id: 'root', title: 'Group of checks' },
          { task_id: 'g1', node_key: 'g/g1', rest_state: 'draft', parent_task_id: 'g', title: 'Nested first' },
        ],
        edges: [],
      },
      statuses: [
        {
          task_id: 'a',
          rest_state: 'skipped',
          phase: null,
          wait: null,
          hold: null,
          handoff_revision: 1,
          title: 'Optional check',
          attempts: [skippedAttempt],
        },
        { task_id: 'b', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Collect evidence' },
        { task_id: 'c', rest_state: 'draft', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Write it down' },
        { task_id: 'g', rest_state: 'ready', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Group of checks' },
        { task_id: 'g1', rest_state: 'draft', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Nested first' },
      ],
      tree_key: 'tree',
      root_task_id: 'root',
    });
    const empty = buildTree({
      provenance: {
        source_kind: 'live',
        read_at: '2026-11-28T09:00:00Z',
        engine_commit: 'r26page',
        schema_revision: 8,
        operations: ['serve: read the graph'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: true,
      graph: {
        nodes: [{ task_id: 'root', node_key: '$root', rest_state: 'ready', parent_task_id: null }],
        edges: [],
      },
      statuses: [],
      tree_key: 'tree',
      root_task_id: 'root',
    });

    const boardHtml = renderBoardPage(model, { served: true });
    const listHtml = renderListPage(model, { served: true });
    const dir = mkdtempSync(join(tmpdir(), 'engine-board-round26-'));
    const boardFile = join(dir, 'index.html');
    const listFile = join(dir, 'list.html');
    const scriptlessFile = join(dir, 'scriptless.html');
    const emptyFile = join(dir, 'empty.html');
    const emptyPlainFile = join(dir, 'empty-plain.html');
    writeFileSync(boardFile, boardHtml);
    writeFileSync(listFile, listHtml);
    writeFileSync(scriptlessFile, withoutScripts(boardHtml));
    writeFileSync(emptyFile, renderBoardPage(empty, { served: true }));
    writeFileSync(emptyPlainFile, renderBoardPage(empty));

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-file-access'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(() => {
      browser?.close();
      server.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    });
    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, pathToFileURL(boardFile).href);

    const MEASURE = `(function () {
      function box(el) {
        var r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
      var out = [];
      Array.prototype.forEach.call(document.querySelectorAll('button'), function (b) {
        var text = b.textContent.trim();
        var boxed = b.getBoundingClientRect();
        if (!text || boxed.width === 0 || boxed.height === 0) return;
        var cs = getComputedStyle(b);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        var hasLabel = b.querySelector('.btn-label') !== null;
        var labelEl = hasLabel ? b.querySelector('.btn-label') : b;
        var label = labelEl.getBoundingClientRect();
        var padL = parseFloat(cs.paddingLeft), padR = parseFloat(cs.paddingRight);
        var padT = parseFloat(cs.paddingTop), padB = parseFloat(cs.paddingBottom);
        var borL = parseFloat(cs.borderLeftWidth), borR = parseFloat(cs.borderRightWidth);
        var borT = parseFloat(cs.borderTopWidth), borB = parseFloat(cs.borderBottomWidth);
        var rect = box(b);
        out.push({
          text: text,
          cls: String(b.className),
          hasLabel: hasLabel,
          whiteSpace: cs.whiteSpace,
          lineHeight: parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2,
          box: rect,
          label: { left: label.left, top: label.top, right: label.right, bottom: label.bottom, width: label.width, height: label.height },
          content: {
            left: rect.left + borL + padL,
            top: rect.top + borT + padT,
            right: rect.right - borR - padR,
            bottom: rect.bottom - borB - padB,
          },
          scroll: { width: b.scrollWidth, height: b.scrollHeight, clientWidth: b.clientWidth, clientHeight: b.clientHeight },
        });
      });
      return out;
    })()`;

    function assertButtonsFit(buttons, where, min = 1) {
      assert.ok(buttons.length >= min, `${where}: the page draws its buttons (${buttons.length})`);
      for (const b of buttons) {
        // A label span is what makes the measurement below mean anything. A
        // bare-text button would measure as its own box and pass vacuously.
        assert.ok(b.hasLabel, `${where}: "${b.text}" has a label box`);
        // A framed control clips a label that outgrows its padding or height;
        // that is the defect this check exists for. The row-count is a
        // frameless text link with no fixed height, so its label can paint a
        // few pixels past its text-measured box without being clipped. Its
        // real risk is running into the state on the right, which the List
        // checks at phone width.
        if (!/\brow-count\b/.test(b.cls)) {
          assert.ok(
            b.label.left >= b.content.left - 0.75 &&
              b.label.right <= b.content.right + 0.75 &&
              b.label.top >= b.content.top - 0.75 &&
              b.label.bottom <= b.content.bottom + 0.75,
            `${where}: "${b.text}" label fits its content box ` +
              `(${JSON.stringify(b.label)} in ${JSON.stringify(b.content)})`,
          );
          assert.ok(
            b.scroll.width <= b.scroll.clientWidth + 1 &&
              b.scroll.height <= b.scroll.clientHeight + 1,
            `${where}: "${b.text}" does not overflow its button`,
          );
        }
      }
    }

    function addButton(buttons) {
      return buttons.find((b) => b.text === 'Add task');
    }

    // ---- 1: the Add label at 1280 ---------------------------------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(pathToFileURL(boardFile).href);
    await until(
      page,
      "document.querySelector('#board-root .card[data-task=\"a\"]') !== null",
      'the board draws its cards',
    );
    let buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'board 1280');
    let add = addButton(buttons);
    assert.ok(add, 'the add button is measured');
    assert.equal(add.whiteSpace, 'nowrap', 'the Add label never wraps at 1280');
    assert.ok(
      add.label.height <= add.lineHeight * 1.5,
      `the Add label is one line at 1280 (${add.label.height} px)`,
    );
    const progressTop = await page.evaluate(
      "document.querySelector('.progress').getBoundingClientRect().top",
    );
    assert.ok(
      add.box.bottom <= progressTop + 0.5,
      `the Add button clears the progress bar (${add.box.bottom} <= ${progressTop})`,
    );

    // ---- 2: one state word, on the page and in the sheet -----------------
    const bodyText = await page.evaluate('document.body.innerText');
    assert.equal(/skipped/i.test(bodyText), false, 'the header and rows never say skipped');
    assert.ok(bodyText.includes('Set aside'), 'the row names the state Set aside');
    assert.ok(bodyText.includes('1 set aside'), 'the header names the state Set aside');

    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="a"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the optional task opens',
    );
    const sheetText = await page.evaluate(
      "document.querySelector('dialog.sheet[open]').innerText",
    );
    assert.equal(/skipped/i.test(sheetText), false, 'the sheet never says skipped');
    assert.ok(sheetText.includes('Set aside'), 'the sheet state says Set aside');
    assert.ok(
      sheetText.includes('The last attempt was set aside.'),
      'the history uses the same word',
    );
    // Defect 1 also covers the dialog's actions and the note button.
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'board 1280 with the sheet open', 4);

    // ---- 1 and 4: the Add label and the sheet at 390 --------------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies');
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'board 390 with the sheet open', 4);
    add = addButton(buttons);
    assert.equal(add.whiteSpace, 'nowrap', 'the Add label never wraps at 390');
    assert.ok(
      add.label.height <= add.lineHeight * 1.5,
      `the Add label is one line at 390 (${add.label.height} px)`,
    );
    const insets = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var r = sheet.getBoundingClientRect();
      return { left: r.left, right: window.innerWidth - r.right, width: r.width, view: window.innerWidth };
    })()`);
    assert.ok(insets.left >= 8, `the sheet has a left inset (${insets.left} px)`);
    assert.ok(insets.right >= 8, `the sheet has a right inset (${insets.right} px)`);
    assert.ok(
      Math.abs(insets.left - insets.right) <= 1,
      `the insets are symmetric (${insets.left} vs ${insets.right})`,
    );
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);

    // ---- 1 and 3: the List button and its single count -------------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(pathToFileURL(listFile).href);
    await until(
      page,
      "document.querySelectorAll('.node-row').length >= 2",
      'the list draws its rows',
    );
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'list 1280');
    add = addButton(buttons);
    assert.equal(add.whiteSpace, 'nowrap', 'the List Add label never wraps');
    const list = await page.evaluate(`(function () {
      var progress = document.querySelector('.progress-line').textContent;
      return {
        text: document.body.innerText,
        progress: progress,
        bars: document.querySelectorAll('.list-bar').length,
      };
    })()`);
    assert.equal(list.bars, 0, 'the List prints no second count under its heading');
    assert.equal(
      list.text.split(list.progress).length - 1,
      1,
      'the List progress line appears once',
    );
    assert.equal(/skipped/i.test(list.text), false, 'the List never says skipped');

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies again');
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'list 390');
    add = addButton(buttons);
    assert.equal(add.whiteSpace, 'nowrap', 'the List Add label never wraps at 390');
    assert.ok(
      add.label.height <= add.lineHeight * 1.5,
      `the List Add label is one line at 390 (${add.label.height} px)`,
    );
    // The gutter is still there for a nested leaf. Without it the child title
    // starts left of the parent title that anchors it.
    const nested = await page.evaluate(`(function () {
      function at(key) {
        var li = document.querySelector('li[data-key="' + key + '"]');
        var row = li.querySelector('.node-row');
        var title = row.querySelector('.enter');
        var spacer = row.querySelector('.disclosure-spacer');
        return {
          rowLeft: row.getBoundingClientRect().left,
          titleLeft: title.getBoundingClientRect().left,
          spacer: spacer ? getComputedStyle(spacer).display : 'none',
        };
      }
      return {
        group: at('g'),
        child: at('g/g1'),
        rootLeaf: at('a'),
        docWidth: document.documentElement.scrollWidth,
        viewWidth: window.innerWidth,
      };
    })()`);
    assert.ok(
      nested.child.titleLeft > nested.group.titleLeft + 8,
      `a nested leaf sits under its parent (${nested.child.titleLeft} vs ${nested.group.titleLeft})`,
    );
    assert.equal(nested.child.spacer, 'block', 'a nested leaf keeps the alignment column');
    assert.ok(
      nested.rootLeaf.titleLeft - nested.rootLeaf.rowLeft <= 8,
      `a top-level leaf starts at the row edge (${nested.rootLeaf.titleLeft} vs ${nested.rootLeaf.rowLeft})`,
    );
    assert.ok(
      nested.docWidth <= nested.viewWidth,
      `the List does not scroll sideways at 390 (${nested.docWidth} vs ${nested.viewWidth})`,
    );
    // The count is a frameless text link and paints a little past its box;
    // it may not reach the state on the right.
    const countFit = await page.evaluate(`(function () {
      var row = document.querySelector('li[data-key="g"] .node-row');
      var label = row.querySelector('.row-count .btn-label');
      var state = row.querySelector('.row-state');
      return {
        labelRight: label.getBoundingClientRect().right,
        stateLeft: state.getBoundingClientRect().left,
        text: label.textContent,
      };
    })()`);
    assert.ok(
      countFit.labelRight <= countFit.stateLeft - 4,
      `the count "${countFit.text}" clears the row state (${countFit.labelRight} vs ${countFit.stateLeft})`,
    );

    // ---- 5: the scriptless floor ---------------------------------------
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(pathToFileURL(scriptlessFile).href);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const floor = await page.evaluate(`(function () {
      function box(el) { var r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; }
      var tree = document.getElementById('tree-source');
      var row = document.querySelector('#tree-source > ul.tree > li > .node-row.is-leaf');
      var title = row ? row.querySelector('.enter') : null;
      return {
        js: document.documentElement.classList.contains('js'),
        treeDisplay: getComputedStyle(tree).display,
        text: document.body.innerText,
        progress: (document.querySelector('.progress-line') || {}).textContent || '',
        row: row ? box(row) : null,
        title: title ? box(title) : null,
        spacer: row ? getComputedStyle(row.querySelector('.disclosure-spacer')).display : null,
      };
    })()`);
    assert.equal(floor.js, false, 'the scriptless document has no js class');
    assert.equal(floor.treeDisplay, 'block', 'the no-JS tree is the visible board');
    assert.equal(
      floor.text.split(floor.progress).length - 1,
      1,
      'the scriptless floor prints one count',
    );
    assert.equal(floor.spacer, 'none', 'a leaf has no blank fold gutter');
    assert.ok(
      floor.title.left - floor.row.left <= 8,
      `the scriptless title starts at the row edge (${floor.title.left} vs ${floor.row.left})`,
    );
    assert.equal(/skipped/i.test(floor.text), false, 'the scriptless floor uses one state word');
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'scriptless 1280');
    assert.equal(addButton(buttons).whiteSpace, 'nowrap');

    // ---- 6: the empty board the owner sees first ------------------------
    await page.navigate(pathToFileURL(emptyFile).href);
    await until(
      page,
      "document.querySelector('#board-root .empty-note') !== null",
      'the empty board draws its sentence',
    );
    const emptyView = await page.evaluate(`(function () {
      return {
        text: document.body.innerText,
        cards: document.querySelectorAll('#board-root .card').length,
        lanes: document.querySelectorAll('#board-root .lane').length,
        forms: document.querySelectorAll('form.add-line').length,
        progress: document.querySelectorAll('[role="progressbar"]').length,
        emptyNotes: document.querySelectorAll('.empty-note').length,
        visibleNotes: Array.prototype.filter.call(
          document.querySelectorAll('.empty-note'),
          function (n) { return n.offsetParent !== null; },
        ).length,
      };
    })()`);
    assert.equal(emptyView.cards, 0, 'the empty board has no cards');
    assert.equal(emptyView.lanes, 0, 'the empty board has no lane headings');
    assert.equal(emptyView.progress, 0, 'the empty board shows no progress bar');
    assert.equal(emptyView.forms, 1, 'the add row is present');
    assert.equal(
      emptyView.text.split('No tasks yet. Add the first one above.').length - 1,
      1,
      'one sentence says what to do',
    );
    assert.equal(emptyView.text.includes('0 tasks'), false, 'no zero metric');
    assert.equal(emptyView.text.includes('No tasks in this tree'), false, 'no machine sentence');
    assert.equal(emptyView.visibleNotes, 1, 'the sentence is painted once');
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'empty board 1280');

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await until(page, 'window.innerWidth === 390', 'the phone viewport applies for the empty board');
    buttons = await page.evaluate(MEASURE);
    assertButtonsFit(buttons, 'empty board 390');
    add = addButton(buttons);
    assert.equal(add.whiteSpace, 'nowrap', 'the empty board Add label never wraps');

    await page.navigate(pathToFileURL(emptyPlainFile).href);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const plain = await page.evaluate(`(function () {
      return {
        text: document.body.innerText,
        forms: document.querySelectorAll('form').length,
        buttons: document.querySelectorAll('button').length,
        progress: document.querySelectorAll('[role="progressbar"]').length,
      };
    })()`);
    assert.equal(
      plain.text.split('No tasks yet.').length - 1,
      1,
      'the artefact says the same thing once',
    );
    assert.equal(plain.text.includes('Add the first one above'), false);
    assert.equal(plain.forms, 0, 'the artefact carries no form');
    assert.equal(plain.buttons, 0, 'the artefact carries no button');
    assert.equal(plain.progress, 0, 'the artefact carries no progress bar');
    assert.deepEqual(page.exceptions, []);
  },
);

// The round 27 review measured five defects in the real page: a denominator
// that counted nested work the reader cannot see as a card, the engine's word
// for Draft behind More, an inside count that repeated its own label, a
// scriptless page that kept the Board tab while drawing the list, and a field
// cap that hid the server's refusal sentence.
test(
  'round 27: one count, one state word, no repeated label, a true floor and the server refusal',
  { timeout: 120000 },
  async (t) => {
    requireObscura();
    const model = buildTree({
      provenance: {
        source_kind: 'fixture',
        read_at: '2026-11-28T21:00:00Z',
        engine_commit: 'round-27',
        schema_revision: 8,
        operations: ['task graph --json'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: false,
      graph: {
        nodes: [
          { task_id: 'parent', node_key: 'parent', rest_state: 'draft', parent_task_id: null, title: 'Plan the garden' },
          { task_id: 'child', node_key: 'parent/child', rest_state: 'done', parent_task_id: 'parent', title: 'Buy the seeds' },
          { task_id: 'second', node_key: 'second', rest_state: 'ready', parent_task_id: null, title: 'Call the neighbour' },
          { task_id: 'third', node_key: 'third', rest_state: 'done', parent_task_id: null, title: 'Book the skip' },
        ],
        edges: [],
      },
      statuses: [
        { task_id: 'parent', rest_state: 'draft', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Plan the garden' },
        { task_id: 'child', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Buy the seeds' },
        { task_id: 'second', rest_state: 'ready', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Call the neighbour' },
        { task_id: 'third', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Book the skip' },
      ],
      tree_key: 'tree',
      root_task_id: null,
    });

    // A lone container with a grandchild: the Board opens inside it, so its
    // header must count the two cards it draws, not the three tasks below.
    const boxModel = buildTree({
      provenance: {
        source_kind: 'fixture',
        read_at: '2026-11-28T21:00:00Z',
        engine_commit: 'round-27',
        schema_revision: 8,
        operations: ['task graph --json'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: false,
      graph: {
        nodes: [
          { task_id: 'box', node_key: 'box', rest_state: 'ready', parent_task_id: null, title: 'Box of work' },
          { task_id: 'a', node_key: 'box/a', rest_state: 'ready', parent_task_id: 'box', title: 'Alpha' },
          { task_id: 'g', node_key: 'box/a/gamma', rest_state: 'done', parent_task_id: 'a', title: 'Gamma' },
          { task_id: 'b', node_key: 'box/b', rest_state: 'done', parent_task_id: 'box', title: 'Beta' },
        ],
        edges: [],
      },
      statuses: [
        { task_id: 'box', rest_state: 'ready', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Box of work' },
        { task_id: 'a', rest_state: 'ready', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Alpha' },
        { task_id: 'g', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Gamma' },
        { task_id: 'b', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Beta' },
      ],
      tree_key: 'tree',
      root_task_id: null,
    });

    const stub = await startBoardStub({
      render: ({ notice, refusal, pathname }) =>
        pathname === '/plain.html'
          ? withoutScripts(renderBoardPage(model, { served: true, notice, refusal }))
          : pathname === '/box-plain.html'
            ? withoutScripts(renderBoardPage(boxModel, { served: true, notice, refusal }))
            : pathname === '/box.html'
              ? renderBoardPage(boxModel, { served: true, notice, refusal })
              : pathname === '/box-list.html'
                ? renderListPage(boxModel, { served: true, notice, refusal })
                : pathname === '/list.html'
                  ? renderListPage(model, { served: true, notice, refusal })
                  : renderBoardPage(model, { served: true, notice, refusal }),
    });

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-private-network'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(async () => {
      browser?.close();
      server.kill('SIGTERM');
      await stub.close();
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, stub.origin + '/');
    await page.navigate(stub.origin + '/');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await until(
      page,
      "document.querySelector('#board-root .card[data-task=\"parent\"]') !== null",
      'the root scope draws three cards',
    );
    const rootView = await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var laneCards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .lane .card'),
      );
      var parent = document.querySelector('#board-root .card[data-task="parent"]');
      return {
        cards: cards.length,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
        laneSum: laneCards.length,
        parentCounts: (parent.querySelector('.row-count') || {}).textContent || null,
        activeTab: (document.querySelector('.view[aria-current="page"]') || {}).textContent || null,
      };
    })()`);
    // One denominator: the three cards the person can see. The done child is
    // inside its parent, never a fourth figure in the header.
    assert.equal(rootView.cards, 3);
    assert.equal(rootView.level, '3 tasks');
    assert.equal(rootView.progress, '1 of 3 done');
    assert.equal(rootView.laneSum, 3, 'the lanes sum to the same three');
    assert.equal(rootView.parentCounts, '1 task · 1 done');
    assert.equal(rootView.activeTab, 'Board');

    // ---- the draft task's sheet speaks the card's word ---------------------
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="parent"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the draft task sheet opens',
    );
    const draftSheet = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var primary = {};
      sheet.querySelectorAll('.facts-primary dt').forEach(function (dt) {
        primary[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return {
        labels: Object.keys(primary),
        facts: primary,
        text: sheet.innerText,
      };
    })()`);
    assert.ok(draftSheet.labels.includes('Contains'));
    assert.equal(draftSheet.labels.includes('Inside'), false, 'the label is not repeated');
    assert.equal(draftSheet.facts.Contains, '1 task · 1 done');
    assert.equal(/inside/i.test(draftSheet.text), false, 'no inside count');

    await page.evaluate(
      `document.querySelector('dialog.sheet[open] details.sheet-more summary').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open] details.sheet-more').open === true",
      'More opens on the draft task',
    );
    const draftMore = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var facts = {};
      sheet.querySelectorAll('details.sheet-more dt').forEach(function (dt) {
        facts[dt.textContent] = dt.nextElementSibling
          ? dt.nextElementSibling.textContent
          : null;
      });
      return { facts: facts, text: sheet.innerText };
    })()`);
    assert.equal(draftMore.facts.State, 'Not started');
    assert.equal(/draft/i.test(draftMore.text), false, 'the engine word is not copy');
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);

    // ---- a leaf has nothing to contain, so the row is not drawn ------------
    await page.evaluate(
      `document.querySelector('#board-root .card[data-task="second"] .card-open').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the leaf sheet opens',
    );
    const leafSheet = await page.evaluate(`(function () {
      var sheet = document.querySelector('dialog.sheet[open]');
      var labels = Array.prototype.map.call(
        sheet.querySelectorAll('.facts-primary dt'),
        function (dt) { return dt.textContent; },
      );
      return { labels: labels };
    })()`);
    assert.equal(leafSheet.labels.includes('Contains'), false, 'nothing to hold, no row');
    await page.evaluate(`document.querySelector('dialog.sheet[open]').close()`);

    // ---- the List counts every row it draws --------------------------------
    await page.navigate(stub.origin + '/list.html');
    await until(
      page,
      "document.querySelector('.progress-line') !== null",
      'the List loads',
    );
    const listView = await page.evaluate(`(function () {
      var parent = document.querySelector('li[data-key="parent"]');
      return {
        progress: document.querySelector('.progress-line').textContent,
        parentCounts: (parent.querySelector('.row-count') || {}).textContent || null,
        activeTab: (document.querySelector('.view[aria-current="page"]') || {}).textContent || null,
      };
    })()`);
    // The List draws four rows (three roots and the nested child), so its line
    // and bar count four, not the Board's three cards.
    assert.equal(listView.progress, '2 of 4 done');
    assert.equal(listView.parentCounts, '1 task · 1 done');
    assert.equal(listView.activeTab, 'List');
    // The List never repaints, so its static bar must carry the share itself.
    // A dropped width class leaves the block span filling the whole track.
    const listBar = await page.evaluate(`(function () {
      var fill = document.querySelector('.progress-fill');
      var track = document.querySelector('.progress-track');
      return {
        fill: parseFloat(getComputedStyle(fill).width),
        track: parseFloat(getComputedStyle(track).width),
      };
    })()`);
    assert.ok(listBar.track > 0, 'the List track has width');
    assert.ok(
      Math.abs(listBar.fill / listBar.track - 1 / 2) < 0.02,
      'the List bar shows two of four, not a full track',
    );

    // ---- a lone container: its header counts the cards it draws -----------
    await page.navigate(stub.origin + '/box.html');
    await until(
      page,
      "document.querySelector('#board-root .scope-head .chip') !== null",
      'the lone container opens on its two children',
    );
    const boxView = await page.evaluate(`(function () {
      var cards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .card'),
      );
      var laneCards = Array.prototype.slice.call(
        document.querySelectorAll('#board-root .lane .card'),
      );
      return {
        heading: document.querySelector('#board-root .scope-head h1').textContent,
        chip: document.querySelector('#board-root .scope-head .chip').textContent,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
        cards: cards.length,
        laneSum: laneCards.length,
      };
    })()`);
    assert.equal(boxView.heading, 'Box of work');
    assert.equal(boxView.cards, 2);
    assert.equal(boxView.laneSum, 2, 'the lanes sum to the same two');
    // Gamma is one level further down and belongs to Alpha's card. The header,
    // the level line and the progress line print one denominator, not two.
    assert.equal(boxView.chip, '2 tasks · 1 done');
    assert.notEqual(boxView.chip, '3 tasks · 2 done');
    assert.equal(boxView.level, '2 tasks');
    assert.equal(boxView.progress, '1 of 2 done');

    // The List still names the whole subtree on the row, and counts every row
    // it draws in its line.
    await page.navigate(stub.origin + '/box-list.html');
    await until(
      page,
      "document.querySelector('li[data-key=\"box\"]') !== null",
      'the lone container appears in the List',
    );
    const boxList = await page.evaluate(`(function () {
      var row = document.querySelector('li[data-key="box"]');
      return {
        progress: document.querySelector('.progress-line').textContent,
        boxCounts: (row.querySelector('.row-count') || {}).textContent || null,
      };
    })()`);
    assert.equal(boxList.progress, '2 of 4 done');
    assert.equal(boxList.boxCounts, '3 tasks · 2 done');

    // Without scripting the floor draws the whole tree, so the static line
    // counts every row it draws, not the scope the script would open.
    await page.navigate(stub.origin + '/box-plain.html');
    await until(
      page,
      "document.querySelector('#tree-source') !== null",
      'the lone container floor loads',
    );
    const boxFloor = await page.evaluate(`(function () {
      return {
        topRows: document.querySelectorAll('#tree-source ul.tree > li').length,
        progress: document.querySelector('.progress-line').textContent,
        views: getComputedStyle(document.querySelector('.views')).display,
      };
    })()`);
    assert.equal(boxFloor.topRows, 1);
    assert.equal(boxFloor.progress, '2 of 4 done', 'the floor counts every row it draws');
    assert.equal(boxFloor.views, 'none');

    // ---- scripting off: no tab bar claiming a view ------------------------
    await page.navigate(stub.origin + '/plain.html');
    await until(
      page,
      "document.querySelector('#tree-source') !== null",
      'the scriptless floor loads',
    );
    const floor = await page.evaluate(`(function () {
      var views = document.querySelector('.views');
      var current = Array.prototype.filter.call(
        document.querySelectorAll('[aria-current="page"]'),
        function (node) { return node.offsetParent !== null; },
      );
      var input = document.querySelector('form.add-line input[name="title"]');
      return {
        js: document.documentElement.classList.contains('js'),
        views: views ? getComputedStyle(views).display : null,
        visibleCurrent: current.length,
        tree: getComputedStyle(document.getElementById('tree-source')).display,
        progress: document.querySelector('.progress-line').textContent,
        maxlength: input ? input.getAttribute('maxlength') : 'missing',
      };
    })()`);
    assert.equal(floor.js, false);
    assert.equal(floor.views, 'none', 'no tab bar claims the floor');
    assert.equal(floor.visibleCurrent, 0, 'no visible active tab');
    assert.equal(floor.tree, 'block', 'the full tree is the floor');
    assert.equal(floor.progress, '2 of 4 done', 'the floor counts every row it draws');
    assert.equal(floor.maxlength, null, 'the field leaves length to the server');

    // ---- a native 250-character post reaches the server's own sentence -----
    const longTitle = 'Garden plan '.repeat(25).slice(0, 250);
    assert.equal(longTitle.length, 250);
    await page.evaluate(`(function () {
      var input = document.querySelector('form.add-line input[name="title"]');
      input.value = ${JSON.stringify(longTitle)};
      document.querySelector('form.add-line button[type="submit"]').click();
    })()`);
    await until(
      page,
      `document.body.innerText.indexOf('That title is too long: 200 characters at most.') !== -1`,
      'the server refusal is painted',
      8000,
    );
    const sent = stub.requests
      .filter((request) => request.method === 'POST' && request.path === '/api/tasks')
      .slice(-1)[0];
    assert.equal(sent.fields.title.length, 250, 'the whole title reached the server');

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);

// Round 28's rule: a view's printed denominator is the number of live rows it
// actually paints. Counting a model field or another view's figure is how the
// List came to print a top-level denominator over a tree it drew in full.
async function assertCountMatchesPainted(page, rowSelector, label) {
  const seen = await page.evaluate(`(function () {
    var line = document.querySelector('.progress-line');
    var printed = /^(\\d+) of (\\d+) done/.exec(line ? line.textContent : '');
    var rows = Array.prototype.filter.call(
      document.querySelectorAll(${JSON.stringify(rowSelector)}),
      function (row) {
        // Archived rows are named beside the denominator, and a row inside a
        // folded branch is not painted at all.
        return (
          row.getAttribute('data-archived-self') !== '1' &&
          row.getClientRects().length > 0
        );
      },
    );
    return {
      printed: printed
        ? { done: Number(printed[1]), total: Number(printed[2]) }
        : null,
      rows: rows.length,
      done: rows.filter(function (row) {
        return row.getAttribute('data-state') === 'done';
      }).length,
    };
  })()`);
  assert.ok(seen.printed, `${label}: a progress line is painted`);
  assert.equal(
    seen.printed.total,
    seen.rows,
    `${label}: denominator equals painted rows`,
  );
  assert.equal(
    seen.printed.done,
    seen.done,
    `${label}: numerator equals painted done rows`,
  );
}

test(
  'round 28: every view prints the number of rows it paints',
  { timeout: 120000 },
  async (t) => {
    requireObscura();
    // One parent holding one child, plus one done sibling. The Board draws the
    // two top-level cards; the List and the scriptless floor draw all three
    // rows; opening the parent draws its one child.
    const model = buildTree({
      provenance: {
        source_kind: 'fixture',
        read_at: '2026-11-28T23:00:00Z',
        engine_commit: 'round-28',
        schema_revision: 8,
        operations: ['task graph --json'],
        port_only_steps: [],
        unobserved_states: [],
      },
      project: { project_id: 'p', config_revision: 1, max_concurrency: 2 },
      runners: [],
      runners_available: false,
      graph: {
        nodes: [
          { task_id: 'parent', node_key: 'parent', rest_state: 'draft', parent_task_id: null, title: 'Plan the trip' },
          { task_id: 'child', node_key: 'parent/child', rest_state: 'ready', parent_task_id: 'parent', title: 'Book the train' },
          { task_id: 'sibling', node_key: 'sibling', rest_state: 'done', parent_task_id: null, title: 'Pack the bags' },
        ],
        edges: [],
      },
      statuses: [
        { task_id: 'parent', rest_state: 'draft', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Plan the trip' },
        { task_id: 'child', rest_state: 'ready', phase: null, wait: null, hold: null, handoff_revision: 1, title: 'Book the train' },
        { task_id: 'sibling', rest_state: 'done', phase: 'ended', wait: null, hold: null, handoff_revision: 1, title: 'Pack the bags' },
      ],
      tree_key: 'tree',
      root_task_id: null,
    });

    const stub = await startBoardStub({
      render: ({ notice, refusal, pathname }) =>
        pathname === '/plain.html'
          ? withoutScripts(renderBoardPage(model, { served: true, notice, refusal }))
          : pathname === '/list.html'
            ? renderListPage(model, { served: true, notice, refusal })
            : renderBoardPage(model, { served: true, notice, refusal }),
    });

    const port = await freePort();
    const server = spawn(
      'obscura',
      ['serve', '--port', String(port), '--allow-private-network'],
      { stdio: 'ignore' },
    );
    let browser;
    t.after(async () => {
      browser?.close();
      server.kill('SIGTERM');
      await stub.close();
    });

    const version = await waitForJson(`http://127.0.0.1:${port}/json/version`);
    browser = connect(version.webSocketDebuggerUrl);
    await browser.open;
    const page = await openPage(browser, stub.origin + '/');
    await page.navigate(stub.origin + '/');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // ---- Board at All tasks: two cards, 1 of 2, lanes 1 + 1 -----------------
    await until(
      page,
      "document.querySelector('#board-root .card[data-task=\"sibling\"]') !== null",
      'the Board draws the two top-level cards',
    );
    const all = await page.evaluate(`(function () {
      return {
        cards: document.querySelectorAll('#board-root .card').length,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
        lanes: Array.prototype.map.call(
          document.querySelectorAll('#board-root .lane .lane-count'),
          function (count) { return count.textContent; },
        ),
      };
    })()`);
    assert.equal(all.cards, 2);
    assert.equal(all.level, '2 tasks');
    assert.equal(all.progress, '1 of 2 done');
    assert.deepEqual(all.lanes, ['1', '1'], 'the lanes sum to the two cards');
    await assertCountMatchesPainted(page, '#board-root .card', 'Board All tasks');

    // ---- List: three rows, 1 of 3, bar a third ------------------------------
    await page.navigate(stub.origin + '/list.html');
    await until(
      page,
      "document.querySelectorAll('li[data-task]').length === 3",
      'the List draws all three rows',
    );
    const list = await page.evaluate(`(function () {
      var fill = document.querySelector('.progress-fill');
      var track = document.querySelector('.progress-track');
      return {
        rows: document.querySelectorAll('li[data-task]').length,
        progress: document.querySelector('.progress-line').textContent,
        fill: parseFloat(getComputedStyle(fill).width),
        track: parseFloat(getComputedStyle(track).width),
      };
    })()`);
    assert.equal(list.rows, 3);
    assert.equal(list.progress, '1 of 3 done');
    assert.ok(list.track > 0, 'the List track has width');
    assert.ok(
      Math.abs(list.fill / list.track - 1 / 3) < 0.02,
      'the List bar shows one of three',
    );
    await assertCountMatchesPainted(page, 'li[data-task]', 'List');

    // ---- folding the parent: the line follows the fold ----------------------
    await page.evaluate(
      `document.querySelector('li[data-key="parent"] button.disclosure').click()`,
    );
    await until(
      page,
      "document.querySelector('li[data-key=\"parent\"] button.disclosure').getAttribute('aria-expanded') === 'false'",
      'the parent folds',
    );
    const folded = await page.evaluate(`(function () {
      return {
        progress: document.querySelector('.progress-line').textContent,
        rows: Array.prototype.filter.call(
          document.querySelectorAll('li[data-task]'),
          function (row) { return row.getClientRects().length > 0; },
        ).length,
      };
    })()`);
    assert.equal(folded.rows, 2, 'the fold leaves the parent and the sibling');
    assert.equal(folded.progress, '1 of 2 done');
    await assertCountMatchesPainted(page, 'li[data-task]', 'List folded');
    await page.evaluate(
      `document.querySelector('li[data-key="parent"] button.disclosure').click()`,
    );
    await until(
      page,
      "document.querySelector('li[data-key=\"parent\"] button.disclosure').getAttribute('aria-expanded') === 'true'",
      'the parent unfolds',
    );
    const unfolded = await page.evaluate(
      `document.querySelector('.progress-line').textContent`,
    );
    assert.equal(unfolded, '1 of 3 done');
    await assertCountMatchesPainted(page, 'li[data-task]', 'List unfolded');

    // ---- scriptless: three rows, 1 of 3 ------------------------------------
    await page.navigate(stub.origin + '/plain.html');
    await until(
      page,
      "document.querySelector('#tree-source') !== null",
      'the scriptless floor loads',
    );
    const floor = await page.evaluate(`(function () {
      return {
        cards: document.querySelectorAll('#board-root .card').length,
        boardDisplay: getComputedStyle(
          document.getElementById('board-root'),
        ).display,
        treeDisplay: getComputedStyle(
          document.getElementById('tree-source'),
        ).display,
        rows: document.querySelectorAll('#tree-source li[data-task]').length,
        progress: document.querySelector('.progress-line').textContent,
      };
    })()`);
    // With scripting off the Board is the tree, not a half-painted scope: no
    // cards are on screen, so three rows and one of three is the honest line.
    assert.equal(floor.cards, 0, 'the scriptless Board paints no cards');
    assert.equal(floor.boardDisplay, 'none');
    assert.equal(floor.treeDisplay, 'block');
    assert.equal(floor.rows, 3);
    assert.equal(floor.progress, '1 of 3 done');
    await assertCountMatchesPainted(page, '#tree-source li[data-task]', 'scriptless Board');

    // ---- inside the parent: one card, 0 of 1 --------------------------------
    await page.navigate(stub.origin + '/#board/parent');
    await until(
      page,
      "document.querySelector('#board-root .card[data-task=\"child\"]') !== null",
      'the parent scope draws its one child',
    );
    const parent = await page.evaluate(`(function () {
      return {
        heading: document.querySelector('#board-root .scope-head h1').textContent,
        cards: document.querySelectorAll('#board-root .card').length,
        chip: document.querySelector('#board-root .scope-head .chip').textContent,
        level: document.querySelector('#board-root .level').textContent,
        progress: document.querySelector('.progress-line').textContent,
      };
    })()`);
    assert.equal(parent.heading, 'Plan the trip');
    assert.equal(parent.cards, 1);
    assert.equal(parent.chip, '1 task · 0 done');
    assert.equal(parent.level, '1 task');
    assert.equal(parent.progress, '0 of 1 done');
    await assertCountMatchesPainted(page, '#board-root .card', 'parent scope');

    // The parent's Contains row still describes its children, not the level.
    await page.evaluate(
      `document.querySelector('#board-root .scope-head .details').click()`,
    );
    await until(
      page,
      "document.querySelector('dialog.sheet[open]') !== null",
      'the parent sheet opens',
    );
    const sheet = await page.evaluate(`(function () {
      var facts = {};
      document
        .querySelectorAll('dialog.sheet[open] .facts-primary dt')
        .forEach(function (dt) {
          facts[dt.textContent] = dt.nextElementSibling
            ? dt.nextElementSibling.textContent
            : null;
        });
      return facts;
    })()`);
    assert.equal(sheet.Contains, '1 task · 0 done');

    assert.deepEqual(await page.evaluate('window.__pageErrors'), []);
    assert.deepEqual(page.exceptions, []);
    assert.deepEqual(page.failedRequests, []);
  },
);
