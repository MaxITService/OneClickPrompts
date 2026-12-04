// modules/service-worker-auxiliary-state-store.js
// Version: 0.1 (non-profile state only)
// Instructions for AI: do not remove comments! MUST NOT REMOVE COMMENTS.
// This module centralizes non-profile state in the service worker context.
// Scope: theme, UI popup state, Cross-Chat settings & stored prompt, floating panel settings, custom selectors.
// Backward compatibility: dual-read (prefer new schema; fallback to legacy), dual-write to legacy keys where applicable.

'use strict';

import { serviceWorkerConsoleLogsAreDisabled } from './service-worker-config-helpers.js';
import { runStateOperation } from './service-worker-operation-queue.js';
// Classic script shared with content scripts and the popup; publishes globalThis.OCPModuleButtonIcons.
import './module-button-icons.js';

const { normalize: normalizeModuleButtonIcons } = globalThis.OCPModuleButtonIcons;

// Namespaced logging
function logSS(message, ...args) {
  if (serviceWorkerConsoleLogsAreDisabled()) {
    return;
  }
  console.log('[state-store]', message, ...args);
}

// Safe storage helpers
async function lsGet(keys) {
  try {
    return await chrome.storage.local.get(keys);
  } catch (e) {
    logSS('lsGet error', e);
    throw e;
  }
}

async function lsSet(obj) {
  try {
    await chrome.storage.local.set(obj);
  } catch (e) {
    logSS('lsSet error', e);
    throw e;
  }
}

async function lsRemove(keys) {
  try {
    await chrome.storage.local.remove(keys);
  } catch (e) {
    logSS('lsRemove error', e);
    throw e;
  }
}

// Schema keys (new)
const KEYS = {
  ui: {
    theme: 'ui.theme', // string 'light' | 'dark'
    popup: 'ui.popup', // object { firstOpen:boolean, lastOpenedSection?:string, collapsibles?:Record<string,boolean> }
  },
  modules: {
    reasoningEffort: 'modules.reasoningEffort',
    crossChat: 'modules.crossChat', // object { settings: {...}, storedPrompt: string }
    inlineProfileSelector: 'modules.inlineProfileSelector', // object { enabled:boolean, placement:'before'|'after' }
    tokenApproximator: 'modules.tokenApproximator', // object { enabled:boolean, calibration:number, threadMode:string, showEditorCounter:boolean, placement:'before'|'after' }
    selectorAutoDetector: 'modules.selectorAutoDetector', // object { enableEditorHeuristics:boolean, enableSendButtonHeuristics:boolean, enableStopButtonHeuristics:boolean, enableContainerHeuristics:boolean, notifyContainerMissing:boolean, autoFallbackToFloatingPanel:boolean, enableButtonDragAndDrop:boolean }
    tooltip: 'modules.tooltip', // object { enabled:boolean, showDelayMs:number, fontColor:string|null }
    manualQueueCards: 'modules.manualQueueCards', // object { cards: Array<{emoji:string, text:string}>, expanded:boolean, cardCount:number }
    chatgptExporter: 'modules.chatgptExporter', // object { enabled:boolean, placement:'before'|'after', includeThinking:boolean, includeSources:boolean, icons:{ full, answers, select } }
  },
  floatingPanel: 'floatingPanel', // object map { [hostname]: settings }
  floatingPanelFallbackNoticePrefix: 'notices.floatingPanelFallback.', // timestamp per hostname
  global: {
    customSelectors: 'global.customSelectors', // object map { [site]: selectors }
  },
  meta: {
    schemaVersion: 'state.schemaVersion',
    debugLogging: 'dev.debugLogging',
  }
};

// Defaults and limits for manual queue cards (numbered 1-9).
const MANUAL_QUEUE_CARD_MIN_COUNT = 1;
const MANUAL_QUEUE_CARD_MAX_COUNT = 9;
const MANUAL_QUEUE_CARD_DEFAULT_COUNT = 6;
const MANUAL_QUEUE_CARD_DEFAULT_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];

function normalizeManualQueueCardCount(value, cardsLength = 0) {
  const numericValue = Number(value);
  const fallback = Number.isInteger(cardsLength) && cardsLength > 0
    ? cardsLength
    : MANUAL_QUEUE_CARD_DEFAULT_COUNT;
  const requestedCount = Number.isInteger(numericValue) ? numericValue : fallback;
  return Math.min(MANUAL_QUEUE_CARD_MAX_COUNT, Math.max(MANUAL_QUEUE_CARD_MIN_COUNT, requestedCount));
}

// Legacy keys (existing)
const LEGACY = {
  darkTheme: 'darkTheme',
  crossChatModuleSettings: 'crossChatModuleSettings',
  crossChatStoredPrompt: 'crossChatStoredPrompt',
  floatingPanelPrefix: 'floating_panel_', // floating_panel_{hostname}
  customSelectors: 'customSelectors',
};

const CROSS_CHAT_DEFAULT_SETTINGS = {
  enabled: false,
  autosendCopy: false,
  autosendPaste: false,
  placement: 'before',
  dangerAutoSendAll: false,
  hideStandardButtons: false,
};

// Shallow defaults + layers, except `icons` (the only nested field), which is merged key by key across
// the layers and completed from module-button-icons.js, so a partial icon patch never drops the others.
function withCrossChatDefaults(...layers) {
  const settings = Object.assign({}, CROSS_CHAT_DEFAULT_SETTINGS, ...layers);
  settings.icons = normalizeModuleButtonIcons('crossChat', Object.assign({}, ...layers.map((layer) => layer?.icons)));
  return settings;
}

const SELECTOR_AUTO_DETECTOR_DEFAULTS = {
  enableEditorHeuristics: false,
  enableSendButtonHeuristics: false,
  enableStopButtonHeuristics: false,
  enableContainerHeuristics: false,
  notifyContainerMissing: false,
  autoFallbackToFloatingPanel: true,
};

// ChatGPT Exporter (modules/chatgpt-exporter/*): off by default; thinking and sources included.
function normalizeChatGptExporterSettings(value) {
  const settings = value && typeof value === 'object' ? value : {};
  return {
    enabled: settings.enabled === true,
    placement: settings.placement === 'before' ? 'before' : 'after',
    includeHeader: settings.includeHeader !== false,
    includeThinking: settings.includeThinking !== false,
    includeSources: settings.includeSources !== false,
    icons: normalizeModuleButtonIcons('chatgptExporter', settings.icons),
  };
}

function normalizeReasoningEffortSettings(value) {
  return { enabled: value?.enabled === true, compact: value?.compact !== false, placement: value?.placement === 'before' ? 'before' : 'after' };
}

// Utilities to get/set nested key paths by flattening as separate storage entries
// We store each top-level namespace as a whole object where applicable to limit storage ops:
async function getValue(path) {
  if (path === KEYS.modules.reasoningEffort) {
    const stored = await lsGet([path]);
    return normalizeReasoningEffortSettings(stored[path]);
  }
  // Determine top namespace
  if (path === KEYS.ui.theme) {
    const r = await lsGet([KEYS.ui.theme, LEGACY.darkTheme]);
    // Prefer new schema
    const theme = r[KEYS.ui.theme] || r[LEGACY.darkTheme] || 'light';
    return theme;
  }
  if (path === KEYS.ui.popup) {
    const r = await lsGet([KEYS.ui.popup]);
    // No legacy for popup UI
    return r[KEYS.ui.popup] || { firstOpen: true, collapsibles: {} };
  }
  if (path === KEYS.modules.crossChat) {
    const r = await lsGet([KEYS.modules.crossChat, LEGACY.crossChatModuleSettings, LEGACY.crossChatStoredPrompt]);
    let obj = r[KEYS.modules.crossChat];
    if (!obj) {
      const settings = withCrossChatDefaults(r[LEGACY.crossChatModuleSettings]);
      const storedPrompt = r[LEGACY.crossChatStoredPrompt] || '';
      obj = { settings, storedPrompt };
    } else {
      // Ensure shape
      obj.settings = withCrossChatDefaults(obj.settings);
      obj.storedPrompt = typeof obj.storedPrompt === 'string' ? obj.storedPrompt : '';
    }
    return obj;
  }
  if (path === KEYS.modules.inlineProfileSelector) {
    const r = await lsGet([KEYS.modules.inlineProfileSelector]);
    const obj = r[KEYS.modules.inlineProfileSelector];
    if (obj && typeof obj === 'object') {
      // Ensure shape and defaults
      return {
        enabled: !!obj.enabled,
        placement: obj.placement === 'after' ? 'after' : 'before',
      };
    }
    return {
      enabled: false,
      placement: 'before',
    };
  }
  if (path === KEYS.modules.tokenApproximator) {
    const r = await lsGet([KEYS.modules.tokenApproximator]);
    const obj = r[KEYS.modules.tokenApproximator];
    if (obj && typeof obj === 'object') {
      // Ensure shape and defaults
      // Handle migration from old countingMethod values (simple/advanced) to new model IDs
      let countingMethod = 'ultralight-state-machine'; // New default

      if (obj.countingMethod) {
        // Map legacy values
        if (obj.countingMethod === 'simple') {
          countingMethod = 'simple';
        } else if (obj.countingMethod === 'advanced') {
          countingMethod = 'advanced';
        } else {
          // Already using a valid model ID
          countingMethod = obj.countingMethod;
        }
      }

      // Handle enabledSites property - default all sites to enabled if not present
      const defaultEnabledSites = {
        'ChatGPT': true,
        'Claude': true,
        'Copilot': true,
        'DeepSeek': true,
        'AIStudio': true,
        'Grok': true,
        'Gemini': true,
        'Perplexity': true
      };

      // Use provided enabledSites if exists, otherwise use defaults
      const enabledSites = obj.enabledSites && typeof obj.enabledSites === 'object'
        ? obj.enabledSites
        : defaultEnabledSites;

      return {
        enabled: !!obj.enabled,
        calibration: Number.isFinite(obj.calibration) && obj.calibration > 0 ? Number(obj.calibration) : 1.0,
        // 'withEditors' | 'ignoreEditors' | 'hide'
        threadMode: (obj.threadMode === 'ignoreEditors' || obj.threadMode === 'hide') ? obj.threadMode : 'withEditors',
        showEditorCounter: typeof obj.showEditorCounter === 'boolean' ? obj.showEditorCounter : true, // separate editor counter
        // placement of counters relative to buttons
        placement: (obj.placement === 'after') ? 'after' : 'before',
        // counting method: one of the available model IDs
        countingMethod,
        // per-site enablement
        enabledSites
      };
    }
    return {
      calibration: 1.0,
      enabled: false,
      threadMode: 'withEditors',
      showEditorCounter: true,
      placement: 'before',
      countingMethod: 'ultralight-state-machine', // New default
      enabledSites: {
        'ChatGPT': true,
        'Claude': true,
        'Copilot': true,
        'DeepSeek': true,
        'AIStudio': true,
        'Grok': true,
        'Gemini': true,
        'Perplexity': true
      }
    };
  }
  if (path === KEYS.modules.selectorAutoDetector) {
    const r = await lsGet([KEYS.modules.selectorAutoDetector]);
    const obj = r[KEYS.modules.selectorAutoDetector];
    if (obj && typeof obj === 'object') {
      return {
        enableEditorHeuristics: obj.enableEditorHeuristics === true,
        enableSendButtonHeuristics: obj.enableSendButtonHeuristics === true,
        enableStopButtonHeuristics: obj.enableStopButtonHeuristics === true,
        enableContainerHeuristics: obj.enableContainerHeuristics === true,
        notifyContainerMissing: obj.notifyContainerMissing === true,
        autoFallbackToFloatingPanel: obj.autoFallbackToFloatingPanel !== false,
        enableButtonDragAndDrop: obj.enableButtonDragAndDrop !== false,
      };
    }
    return { ...SELECTOR_AUTO_DETECTOR_DEFAULTS };
  }
  if (path === KEYS.modules.tooltip) {
    const r = await lsGet([KEYS.modules.tooltip]);
    const obj = r[KEYS.modules.tooltip];
    if (obj && typeof obj === 'object') {
      return {
        enabled: obj.enabled !== false, // defaults to true
        showDelayMs: Number.isFinite(obj.showDelayMs) && obj.showDelayMs >= 0 ? Number(obj.showDelayMs) : 400,
        fontColor: typeof obj.fontColor === 'string' && obj.fontColor ? obj.fontColor : null,
        themeOverride: !!obj.themeOverride, // defaults to false (auto detection)
        forcedTheme: obj.forcedTheme === 'light' ? 'light' : 'dark', // defaults to 'dark'
      };
    }
    return {
      enabled: true,
      showDelayMs: 400,
      fontColor: null, // null means use default
      themeOverride: false, // false = auto (page theme → OS fallback)
      forcedTheme: 'dark', // only used when themeOverride is true
    };
  }
  if (path === KEYS.modules.manualQueueCards) {
    const r = await lsGet([KEYS.modules.manualQueueCards]);
    const obj = r[KEYS.modules.manualQueueCards];
    if (obj && typeof obj === 'object') {
      const cards = Array.isArray(obj.cards) ? obj.cards : [];
      const cardCount = normalizeManualQueueCardCount(obj.cardCount, cards.length);
      const normalizedCards = [];
      for (let i = 0; i < cardCount; i++) {
        const card = cards[i] || {};
        normalizedCards.push({
          emoji: typeof card.emoji === 'string' ? card.emoji : MANUAL_QUEUE_CARD_DEFAULT_EMOJIS[i],
          text: typeof card.text === 'string' ? card.text : '',
        });
      }
      return {
        cards: normalizedCards,
        expanded: !!obj.expanded,
        cardCount,
      };
    }
    // Return defaults: 6 empty cards with numbered emojis
    return {
      cards: MANUAL_QUEUE_CARD_DEFAULT_EMOJIS
        .slice(0, MANUAL_QUEUE_CARD_DEFAULT_COUNT)
        .map(emoji => ({ emoji, text: '' })),
      expanded: false,
      cardCount: MANUAL_QUEUE_CARD_DEFAULT_COUNT,
    };
  }
  if (path === KEYS.modules.chatgptExporter) {
    const r = await lsGet([KEYS.modules.chatgptExporter]);
    return normalizeChatGptExporterSettings(r[KEYS.modules.chatgptExporter]);
  }
  if (path === KEYS.floatingPanel) {
    // Build map from structured store if exists, else from legacy scattered keys
    const stored = await lsGet([KEYS.floatingPanel]);
    const structured = stored[KEYS.floatingPanel];
    if (structured && typeof structured === 'object') {
      return structured;
    }
    // Fallback: collect legacy floating_panel_* keys
    const keys = typeof chrome.storage.local.getKeys === 'function'
      ? await chrome.storage.local.getKeys()
      : Object.keys(await lsGet(null));
    const all = await lsGet(keys.filter(key => key.startsWith(LEGACY.floatingPanelPrefix)));
    const map = {};
    Object.keys(all || {}).forEach(k => {
      if (k.startsWith(LEGACY.floatingPanelPrefix)) {
        const host = k.substring(LEGACY.floatingPanelPrefix.length);
        map[host] = all[k];
      }
    });
    return map;
  }
  if (path === KEYS.global.customSelectors) {
    const r = await lsGet([KEYS.global.customSelectors, LEGACY.customSelectors]);
    return r[KEYS.global.customSelectors] || r[LEGACY.customSelectors] || {};
  }
  if (path === KEYS.meta.schemaVersion) {
    const r = await lsGet([KEYS.meta.schemaVersion]);
    return r[KEYS.meta.schemaVersion] || 1;
  }
  if (path === KEYS.meta.debugLogging) {
    const r = await lsGet([KEYS.meta.debugLogging]);
    return !!r[KEYS.meta.debugLogging];
  }
  // Default
  const r = await lsGet([path]);
  return r[path];
}

async function setValue(path, value, write = lsSet) {
  if (path === KEYS.modules.reasoningEffort) {
    await write({ [path]: normalizeReasoningEffortSettings(value) });
    return;
  }
  // Dual-write where applicable
  if (path === KEYS.ui.theme) {
    await write({ [KEYS.ui.theme]: value, [LEGACY.darkTheme]: value });
    return;
  }
  if (path === KEYS.ui.popup) {
    // No legacy, write only new
    await write({ [KEYS.ui.popup]: value });
    return;
  }
  if (path === KEYS.modules.crossChat) {
    // Expect value shape { settings, storedPrompt }
    const settings = withCrossChatDefaults(value?.settings);
    const storedPrompt = typeof value?.storedPrompt === 'string' ? value.storedPrompt : '';
    await write({
      [KEYS.modules.crossChat]: { settings, storedPrompt },
      [LEGACY.crossChatModuleSettings]: settings,
      [LEGACY.crossChatStoredPrompt]: storedPrompt,
    });
    return;
  }
  if (path === KEYS.modules.inlineProfileSelector) {
    const settings = value && typeof value === 'object' ? value : {};
    const normalized = {
      enabled: !!settings.enabled,
      placement: settings.placement === 'after' ? 'after' : 'before',
    };
    await write({ [KEYS.modules.inlineProfileSelector]: normalized });
    return;
  }
  if (path === KEYS.modules.tokenApproximator) {
    const settings = value && typeof value === 'object' ? value : {};

    // Handle counting method values
    let countingMethod = 'ultralight-state-machine'; // Default
    if (settings.countingMethod) {
      // Valid model IDs
      const validModels = ['simple', 'advanced', 'cpt-blend-mix', 'single-regex-pass', 'ultralight-state-machine'];

      // Map legacy values or use valid model ID
      if (settings.countingMethod === 'simple') {
        countingMethod = 'simple';
      } else if (settings.countingMethod === 'advanced') {
        countingMethod = 'advanced';
      } else if (validModels.includes(settings.countingMethod)) {
        countingMethod = settings.countingMethod;
      }
    }

    // Default enabled sites
    const defaultEnabledSites = {
      'ChatGPT': true,
      'Claude': true,
      'Copilot': true,
      'DeepSeek': true,
      'AIStudio': true,
      'Grok': true,
      'Gemini': true,
      'Perplexity': true
    };

    // Use provided enabledSites if exists and is an object, otherwise use defaults
    const enabledSites = settings.enabledSites && typeof settings.enabledSites === 'object'
      ? settings.enabledSites
      : defaultEnabledSites;

    const normalized = {
      enabled: !!settings.enabled,
      calibration: Number.isFinite(settings.calibration) && settings.calibration > 0 ? Number(settings.calibration) : 1.0,
      threadMode: (settings.threadMode === 'ignoreEditors' || settings.threadMode === 'hide') ? settings.threadMode : 'withEditors',
      showEditorCounter: typeof settings.showEditorCounter === 'boolean' ? settings.showEditorCounter : true,
      placement: settings.placement === 'after' ? 'after' : 'before',
      countingMethod,
      enabledSites
    };
    await write({ [KEYS.modules.tokenApproximator]: normalized });
    return;
  }
  if (path === KEYS.modules.selectorAutoDetector) {
    const settings = value && typeof value === 'object' ? value : {};
    const normalized = {
      enableEditorHeuristics: settings.enableEditorHeuristics === true,
      enableSendButtonHeuristics: settings.enableSendButtonHeuristics === true,
      enableStopButtonHeuristics: settings.enableStopButtonHeuristics === true,
      enableContainerHeuristics: settings.enableContainerHeuristics === true,
      notifyContainerMissing: settings.notifyContainerMissing === true,
      autoFallbackToFloatingPanel: settings.autoFallbackToFloatingPanel !== false,
      enableButtonDragAndDrop: settings.enableButtonDragAndDrop !== false,
    };
    await write({ [KEYS.modules.selectorAutoDetector]: normalized });
    return;
  }
  if (path === KEYS.modules.tooltip) {
    const settings = value && typeof value === 'object' ? value : {};
    const normalized = {
      enabled: settings.enabled !== false,
      showDelayMs: Number.isFinite(settings.showDelayMs) && settings.showDelayMs >= 0 ? Number(settings.showDelayMs) : 400,
      fontColor: typeof settings.fontColor === 'string' && settings.fontColor ? settings.fontColor : null,
      themeOverride: !!settings.themeOverride,
      forcedTheme: settings.forcedTheme === 'light' ? 'light' : 'dark',
    };
    await write({ [KEYS.modules.tooltip]: normalized });
    return;
  }
  if (path === KEYS.modules.manualQueueCards) {
    const data = value && typeof value === 'object' ? value : {};
    const cards = Array.isArray(data.cards) ? data.cards : [];
    const cardCount = normalizeManualQueueCardCount(data.cardCount, cards.length);
    const normalizedCards = [];
    for (let i = 0; i < cardCount; i++) {
      const card = cards[i] || {};
      normalizedCards.push({
        emoji: typeof card.emoji === 'string' ? card.emoji : MANUAL_QUEUE_CARD_DEFAULT_EMOJIS[i],
        text: typeof card.text === 'string' ? card.text : '',
      });
    }
    const normalized = {
      cards: normalizedCards,
      expanded: !!data.expanded,
      cardCount,
    };
    await write({ [KEYS.modules.manualQueueCards]: normalized });
    return;
  }
  if (path === KEYS.modules.chatgptExporter) {
    await write({ [KEYS.modules.chatgptExporter]: normalizeChatGptExporterSettings(value) });
    return;
  }
  if (path.startsWith(KEYS.floatingPanel)) {
    // We maintain a structured map and legacy per-host keys
    if (path === KEYS.floatingPanel) {
      // Whole map provided
      const map = value && typeof value === 'object' ? value : {};
      const legacySet = {};
      Object.entries(map).forEach(([host, settings]) => {
        legacySet[LEGACY.floatingPanelPrefix + host] = settings;
      });
      await write({ [KEYS.floatingPanel]: map, ...legacySet });
      return;
    } else {
      // path like 'floatingPanel.<hostname>'
      const host = path.replace(KEYS.floatingPanel + '.', '');
      const current = await getValue(KEYS.floatingPanel);
      current[host] = value;
      await setValue(KEYS.floatingPanel, current, write);
      return;
    }
  }
  if (path === KEYS.global.customSelectors) {
    await write({ [KEYS.global.customSelectors]: value, [LEGACY.customSelectors]: value });
    return;
  }
  if (path === KEYS.meta.schemaVersion || path === KEYS.meta.debugLogging) {
    await write({ [path]: value });
    return;
  }
  await write({ [path]: value });
}

// Public API (service worker-side)
export const StateStore = {
  // Normalize an import into one storage patch before any data is written.
  async prepareBackupPatch(settings) {
    const patch = {};
    const collect = async values => Object.assign(patch, values);
    const mapping = {
      theme: KEYS.ui.theme, inlineProfileSelector: KEYS.modules.inlineProfileSelector,
      tokenApproximator: KEYS.modules.tokenApproximator,
      selectorAutoDetector: KEYS.modules.selectorAutoDetector, tooltip: KEYS.modules.tooltip,
      manualQueueCards: KEYS.modules.manualQueueCards, chatgptExporter: KEYS.modules.chatgptExporter,
      reasoningEffort: KEYS.modules.reasoningEffort,
      floatingPanel: KEYS.floatingPanel, customSelectors: KEYS.global.customSelectors
    };
    for (const [field, key] of Object.entries(mapping)) {
      if (Object.hasOwn(settings, field)) await setValue(key, settings[field], collect);
    }
    if (settings.crossChatSettings || typeof settings.crossChatStoredPrompt === 'string') {
      const current = await this.getCrossChat();
      await setValue(KEYS.modules.crossChat, {
        settings: { ...current.settings, ...settings.crossChatSettings },
        storedPrompt: settings.crossChatStoredPrompt ?? current.storedPrompt
      }, collect);
    }
    return patch;
  },

  async broadcastBackupPatch(patch) {
    const events = {
      'ui.theme': ['uiThemeChanged', 'theme'],
      'modules.inlineProfileSelector': ['inlineProfileSelectorSettingsChanged', 'settings'],
      'modules.tokenApproximator': ['tokenApproximatorSettingsChanged', 'settings'],
      'modules.selectorAutoDetector': ['selectorAutoDetectorSettingsChanged', 'settings'],
      'modules.tooltip': ['tooltipSettingsChanged', 'settings'],
      'modules.manualQueueCards': ['manualQueueCardsChanged', 'data'],
      'modules.chatgptExporter': ['chatgptExporterSettingsChanged', 'settings'],
      'modules.reasoningEffort': ['reasoningEffortSettingsChanged', 'settings']
    };
    for (const [key, [type, property]] of Object.entries(events)) {
      if (Object.hasOwn(patch, key)) await this.broadcast({ type, [property]: patch[key] });
    }
    if (patch[KEYS.modules.crossChat]) {
      await this.broadcast({ type: 'crossChatChanged', settings: patch[KEYS.modules.crossChat].settings });
      await this.broadcast({ type: 'crossChatPromptChanged' });
    }
    if (patch[KEYS.global.customSelectors]) await this.broadcast({ type: 'customSelectorsChanged' });
    if (patch[KEYS.floatingPanel]) {
      await this.broadcast({ type: 'floatingPanelResetAll' });
      for (const hostname of Object.keys(patch[KEYS.floatingPanel])) await this.broadcast({ type: 'floatingPanelChanged', hostname });
    }
  },
  // Theme
  async getUiTheme() {
    return await getValue(KEYS.ui.theme);
  },
  async setUiTheme(theme) {
    if (theme !== 'light' && theme !== 'dark') {
      throw new Error('Invalid theme');
    }
    await setValue(KEYS.ui.theme, theme);
    this.broadcast({ type: 'uiThemeChanged', theme });
  },

  // UI popup
  async getUiPopupState() {
    return await getValue(KEYS.ui.popup);
  },
  async setUiPopupState(patch) {
    const current = await this.getUiPopupState();
    const merged = { ...current, ...patch };
    merged.collapsibles = { ...current.collapsibles, ...patch?.collapsibles };
    await setValue(KEYS.ui.popup, merged);
    this.broadcast({ type: 'uiPopupChanged', state: merged });
  },

  // Cross-Chat
  async getCrossChat() {
    return await getValue(KEYS.modules.crossChat);
  },
  async saveCrossChat(settings) {
    const current = await this.getCrossChat();
    const mergedSettings = withCrossChatDefaults(current.settings, settings);
    const next = { settings: mergedSettings, storedPrompt: current.storedPrompt || '' };
    await setValue(KEYS.modules.crossChat, next);
    this.broadcast({ type: 'crossChatChanged', settings: next.settings });
  },
  async getStoredPrompt() {
    const cc = await this.getCrossChat();
    return cc.storedPrompt || '';
  },
  async saveStoredPrompt(text) {
    const cc = await this.getCrossChat();
    const next = { settings: cc.settings, storedPrompt: String(text || '') };
    await setValue(KEYS.modules.crossChat, next);
    this.broadcast({ type: 'crossChatPromptChanged' });
  },
  async clearStoredPrompt() {
    const cc = await this.getCrossChat();
    const next = { settings: cc.settings, storedPrompt: '' };
    await setValue(KEYS.modules.crossChat, next);
    this.broadcast({ type: 'crossChatPromptChanged' });
  },

  // Floating Panel
  async getFloatingPanelSettings(hostname) {
    const map = await getValue(KEYS.floatingPanel);
    return map[hostname] || null;
  },
  async claimFloatingPanelFallbackNotice(hostname) {
    const key = KEYS.floatingPanelFallbackNoticePrefix + hostname;
    return runStateOperation(key, async () => {
      const { notifyContainerMissing } = await this.getSelectorAutoDetectorSettings();
      const cooldownMs = notifyContainerMissing ? 30_000 : 24 * 60 * 60 * 1000;
      const lastShown = await getValue(key);
      const now = Date.now();
      if (Number.isFinite(lastShown) && now - lastShown < cooldownMs) return false;
      await setValue(key, now);
      return true;
    });
  },
  async saveFloatingPanelSettings(hostname, settings) {
    const map = await getValue(KEYS.floatingPanel);
    map[hostname] = settings;
    await setValue(KEYS.floatingPanel, map);
    this.broadcast({ type: 'floatingPanelChanged', hostname });
  },
  async listFloatingPanelHostnames() {
    const map = await getValue(KEYS.floatingPanel);
    return Object.keys(map);
  },
  async resetFloatingPanelSettings() {
    // Remove all, both structured and legacy
    const map = await getValue(KEYS.floatingPanel);
    const legacyKeys = Object.keys(map).map(h => LEGACY.floatingPanelPrefix + h);
    await lsRemove([KEYS.floatingPanel, ...legacyKeys]);
    this.broadcast({ type: 'floatingPanelResetAll' });
    return Object.keys(map).length;
  },
  async resetFloatingPanelSettingsForHostname(hostname) {
    const map = await getValue(KEYS.floatingPanel);
    if (hostname in map) {
      delete map[hostname];
      await setValue(KEYS.floatingPanel, map);
      await lsRemove(LEGACY.floatingPanelPrefix + hostname);
      this.broadcast({ type: 'floatingPanelReset', hostname });
    }
  },

  // Custom Selectors
  async getCustomSelectors(site) {
    const all = await getValue(KEYS.global.customSelectors);
    if (site) return all[site] || null;
    return all;
  },
  async saveCustomSelectors(site, selectors) {
    const all = await getValue(KEYS.global.customSelectors);
    if (selectors) {
      all[site] = selectors;
    } else {
      delete all[site];
    }
    await setValue(KEYS.global.customSelectors, all);
    this.broadcast({ type: 'customSelectorsChanged', site });
  },
  async resetAdvancedSelectors(site) {
    const all = await getValue(KEYS.global.customSelectors);
    if (site) {
      if (all[site]) {
        delete all[site];
        await setValue(KEYS.global.customSelectors, all);
        this.broadcast({ type: 'customSelectorsChanged', site });
      }
      return 1;
    }
    await setValue(KEYS.global.customSelectors, {});
    this.broadcast({ type: 'customSelectorsChanged' });
    return 0;
  },

  // Meta
  async getSchemaVersion() {
    return await getValue(KEYS.meta.schemaVersion);
  },
  async setSchemaVersion(v) {
    await setValue(KEYS.meta.schemaVersion, v);
  },
  async getDebugLogging() {
    return await getValue(KEYS.meta.debugLogging);
  },
  async setDebugLogging(enabled) {
    await setValue(KEYS.meta.debugLogging, !!enabled);
  },

  // ===== Inline Profile Selector (Global Module) =====
  async getInlineProfileSelectorSettings() {
    return await getValue(KEYS.modules.inlineProfileSelector);
  },
  async saveInlineProfileSelectorSettings(settings) {
    await setValue(KEYS.modules.inlineProfileSelector, settings);
    this.broadcast({ type: 'inlineProfileSelectorSettingsChanged', settings });
  },

  // ===== Token Approximator (Global Module) =====
  async getTokenApproximatorSettings() {
    return await getValue(KEYS.modules.tokenApproximator);
  },
  async saveTokenApproximatorSettings(settings) {
    await setValue(KEYS.modules.tokenApproximator, settings);
    this.broadcast({ type: 'tokenApproximatorSettingsChanged', settings });
  },

  // ===== Selector Auto-Detector (Global Module) =====
  async getSelectorAutoDetectorSettings() {
    return await getValue(KEYS.modules.selectorAutoDetector);
  },
  async saveSelectorAutoDetectorSettings(settings) {
    await setValue(KEYS.modules.selectorAutoDetector, settings);
    this.broadcast({ type: 'selectorAutoDetectorSettingsChanged', settings });
  },

  // ===== Tooltip (Global Module) =====
  async getTooltipSettings() {
    return await getValue(KEYS.modules.tooltip);
  },
  async saveTooltipSettings(settings) {
    await setValue(KEYS.modules.tooltip, settings);
    this.broadcast({ type: 'tooltipSettingsChanged', settings });
  },

  // ===== Manual Queue Cards (Global Module) =====
  async getManualQueueCards() {
    return await getValue(KEYS.modules.manualQueueCards);
  },
  async saveManualQueueCards(data) {
    await setValue(KEYS.modules.manualQueueCards, data);
    this.broadcast({ type: 'manualQueueCardsChanged', data });
  },

  // ===== Reasoning Effort (Global Module) =====
  async getReasoningEffortSettings() {
    return await getValue(KEYS.modules.reasoningEffort);
  },
  async saveReasoningEffortSettings(settings) {
    const normalized = normalizeReasoningEffortSettings(settings);
    await setValue(KEYS.modules.reasoningEffort, normalized);
    await this.broadcast({ type: 'reasoningEffortSettingsChanged', settings: normalized });
  },

  // ===== ChatGPT Exporter (Global Module) =====
  async getChatGptExporterSettings() {
    return await getValue(KEYS.modules.chatgptExporter);
  },
  async saveChatGptExporterSettings(settings) {
    const normalized = normalizeChatGptExporterSettings(settings);
    await setValue(KEYS.modules.chatgptExporter, normalized);
    this.broadcast({ type: 'chatgptExporterSettingsChanged', settings: normalized });
  },

  // Broadcast utility
  async broadcast(payload) {
    try {
      const clients = await chrome.tabs.query({});
      clients.forEach(tab => {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, payload).catch(() => { });
        }
      });
    } catch (e) {
      // Non-fatal
      logSS('broadcast error', e);
    }
  }
};

// All read/modify/write entry points for a namespace share the same queue.
// Reads inside these operations remain direct to avoid nested-lock deadlocks.
const STATE_MUTATIONS = {
  'ui.popup': ['setUiPopupState'],
  'modules.crossChat': ['saveCrossChat', 'saveStoredPrompt', 'clearStoredPrompt'],
  floatingPanel: ['saveFloatingPanelSettings', 'resetFloatingPanelSettings', 'resetFloatingPanelSettingsForHostname'],
  'global.customSelectors': ['saveCustomSelectors', 'resetAdvancedSelectors']
};
for (const [namespace, methods] of Object.entries(STATE_MUTATIONS)) {
  for (const method of methods) {
    const operation = StateStore[method];
    StateStore[method] = function (...args) {
      const capturedArgs = structuredClone(args);
      return runStateOperation(namespace, () => operation.apply(this, capturedArgs));
    };
  }
}
