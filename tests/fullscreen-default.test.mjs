import test from 'node:test';
import assert from 'node:assert/strict';

import { CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, migrateConfig } from '../src/core/config.js';
import { installYtcfgPatcher } from '../src/core/ytcfg-patcher.js';
import { createStats } from '../src/core/stats.js';

test('fastFullscreen defaults to true and migrates v13/v14 to true while preserving v15 opt-out', () => {
  assert.equal(CURRENT_CONFIG_VERSION, 15);
  assert.equal(DEFAULT_CONFIG.fastFullscreen, true);

  const fromV13 = migrateConfig({ configVersion: 13, fastFullscreen: false });
  assert.equal(fromV13.configVersion, 15);
  assert.equal(fromV13.fastFullscreen, true);

  const fromV14 = migrateConfig({ configVersion: 14, fastFullscreen: false });
  assert.equal(fromV14.configVersion, 15);
  assert.equal(fromV14.fastFullscreen, true);

  const optOutV15 = migrateConfig({ configVersion: 15, fastFullscreen: false });
  assert.equal(optOutV15.configVersion, 15);
  assert.equal(optOutV15.fastFullscreen, false);
});

test('ytcfg-patcher sets externalFullscreen=false when fastFullscreen is enabled by default', () => {
  const store = {
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
        externalFullscreen: true,
        serializedExperimentFlags: '',
      },
    },
    EXPERIMENT_FLAGS: {},
  };

  installYtcfgPatcher({
    win: {
      ytcfg: {
        d: () => store,
        set() {},
      },
    },
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
  });

  assert.equal(
    store.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH.externalFullscreen,
    false,
  );
});
