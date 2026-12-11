import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewSettings, setReviewSettings } from './review-settings.mjs';

test('future boards inherit review defaults and existing project choices survive toggles', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roadctl-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: root, ROADCTL_NOW: '2026-12-11T09:00:00Z' };
  const create = (name) => {
    const dir = path.join(root, 'projects', name, 'board');
    fs.mkdirSync(dir, { recursive: true });
    return { dir };
  };
  const first = create('first');
  assert.equal(reviewSettings(first, env).enabled, false);
  setReviewSettings(first, env, { all: true, enabled: true, model: 'light', every: '4h' });
  env.ROADCTL_NOW = '2026-12-11T10:00:00Z';
  setReviewSettings(first, env, { all: true, enabled: true });
  assert.equal(reviewSettings(first, env).connected_at, '2026-12-11T09:00:00.000Z');
  setReviewSettings(first, env, { enabled: false, host: 'runner-a' });
  const future = create('future');
  assert.equal(reviewSettings(future, env).every, '4h');
  assert.equal(reviewSettings(future, env).enabled, true);
  setReviewSettings(future, env, { all: true, host: 'runner-b', model: 'new' });
  assert.equal(reviewSettings(first, env).enabled, false);
  const settings = setReviewSettings(first, env, { enabled: true });
  assert.equal(settings.connected_at, '2026-12-11T10:00:00.000Z');
  assert.equal(settings.host, 'runner-a');
  assert.equal(settings.model, 'new');
  assert.throws(() => setReviewSettings(first, env, { every: 'bogus' }));
});
