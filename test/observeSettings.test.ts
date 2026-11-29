import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_OBSERVE_SETTINGS, readObserveSettings } from '../src/observe/settings';

test('default observer settings', () => {
  assert.deepEqual(DEFAULT_OBSERVE_SETTINGS, {
    enabled: true,
    onSave: true,
    idleSeconds: 45,
    idleSweepMinutes: 10,
    minConfidence: 0.6,
    popupConfidence: 0.8,
    maxPerHour: 6,
    notify: true,
    model: '',
  });
});

test('reads every key through the observe. prefix', () => {
  const values: Record<string, unknown> = {
    'observe.enabled': false,
    'observe.onSave': false,
    'observe.idleSeconds': 20,
    'observe.idleSweepMinutes': 5,
    'observe.minConfidence': 0.7,
    'observe.popupConfidence': 0.9,
    'observe.maxPerHour': 3,
    'observe.notify': false,
    'observe.model': 'glm-review',
  };
  const asked: string[] = [];
  const get = <T>(key: string, fallback: T): T => {
    asked.push(key);
    return key in values ? (values[key] as T) : fallback;
  };
  const settings = readObserveSettings(get, 'glm-fast');
  assert.deepEqual(settings, {
    enabled: false,
    onSave: false,
    idleSeconds: 20,
    idleSweepMinutes: 5,
    minConfidence: 0.7,
    popupConfidence: 0.9,
    maxPerHour: 3,
    notify: false,
    model: 'glm-review',
  });
  assert.equal(asked.length, 9);
  assert.ok(asked.every((key) => key.startsWith('observe.')));
});

test("model '' falls back to the fast model", () => {
  const get = <T>(key: string, fallback: T): T =>
    key === 'observe.model' ? ('' as T) : fallback;
  const settings = readObserveSettings(get, 'glm-fast');
  assert.equal(settings.model, 'glm-fast');
});

test('falls back to the defaults when keys are missing', () => {
  const get = <T>(_key: string, fallback: T): T => fallback;
  const settings = readObserveSettings(get, 'glm-fast');
  assert.deepEqual(settings, { ...DEFAULT_OBSERVE_SETTINGS, model: 'glm-fast' });
});
