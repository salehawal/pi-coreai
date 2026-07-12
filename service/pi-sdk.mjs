#!/usr/bin/env node
/**
 * Pi CoreAI — Pi SDK Client Wrapper
 *
 * Provides a lightweight interface to the pi SDK for:
 *   - Sending prompts and receiving text results (naming projects, etc.)
 *   - Connection health checking with periodic "hi" pings
 *   - Model validation and fallback with automatic retry
 *   - Event subscription for monitoring execution failures
 *   - Rate-limited reconnection loop (configurable: max 20 attempts/min)
 *
 * Uses in-memory sessions — no file writes for session persistence.
 *
 * Usage:
 *   import { PiClient } from './pi-sdk.mjs';
 *   const client = new PiClient();
 *   await client.connect();
 *   const result = await client.sendPrompt('What is 2+2?');
 *   console.log(result); // "4"
 *   await client.disconnect();
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// ─── Lazy SDK imports (wrapped so the daemon can load without crashing if SDK is missing) ──

let sdkLoaded = false;
let sdkError = null;
let createAgentSession = null;
let AuthStorage = null;
let ModelRegistry = null;
let SessionManager = null;
let SettingsManager = null;
let DefaultResourceLoader = null;
let getModel = null;

async function loadSdk() {
  if (sdkLoaded) return true;
  if (sdkError) throw sdkError;
  try {
    const codingAgent = await import('@earendil-works/pi-coding-agent');
    const piAi = await import('@earendil-works/pi-ai');
    createAgentSession = codingAgent.createAgentSession;
    AuthStorage = codingAgent.AuthStorage;
    ModelRegistry = codingAgent.ModelRegistry;
    SessionManager = codingAgent.SessionManager;
    SettingsManager = codingAgent.SettingsManager;
    DefaultResourceLoader = codingAgent.DefaultResourceLoader;
    getModel = piAi.getModel;
    sdkLoaded = true;
    return true;
  } catch (err) {
    sdkError = new Error(`Pi SDK not available: ${err.message}. Install with: npm install @earendil-works/pi-coding-agent @earendil-works/pi-ai`);
    throw sdkError;
  }
}

// ─── Config ─────────────────────────────────────────────────────────────────

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.pi', 'extensions', 'pi-coreai');
const LOG_FILE = path.join(STATE_DIR, 'daemon.log');

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [PiClient] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

// ─── Event Capture Helper ───────────────────────────────────────────────────

/**
 * Creates a promise that resolves with the full text response from a session.
 * Subscribes to message_end events and extracts text from message.content array.
 * The pi SDK does NOT emit message_update/text_delta events — it emits
 * message_end events with a message.content array of text blocks.
 */
function captureResponse(session) {
  const parts = [];
  let errorMsg = null;
  let messageEndCount = 0;

  const unsubscribe = session.subscribe((event) => {
    switch (event.type) {
      case 'message_end': {
        // Only capture assistant messages (skip user's own prompt text)
        if (event.message && event.message.role === 'assistant' && event.message.content && Array.isArray(event.message.content)) {
          for (const block of event.message.content) {
            if (block && block.type === 'text' && typeof block.text === 'string') {
              parts.push(block.text);
            }
          }
        }
        // Check for errors in the message
        if (event.message && event.message.errorMessage) {
          errorMsg = event.message.errorMessage;
        }
        if (event.message?.stopReason === 'error' || event.message?.stopReason === 'rate_limited') {
          errorMsg = errorMsg || `Model stopped: ${event.message.stopReason}`;
        }
        messageEndCount++;
        break;
      }
    }
  });

  return {
    unsubscribe,
    getResult: () => {
      if (errorMsg) {
        throw new Error(errorMsg);
      }
      if (parts.length === 0 && messageEndCount === 0) {
        throw new Error('No response received from model');
      }
      return parts.join('').trim();
    }
  };
}

// ─── PiClient ───────────────────────────────────────────────────────────────

export class PiClient {
  constructor(options = {}) {
    this._connected = false;
    this._connecting = false;
    this._lastHealthCheck = 0;
    this._healthCheckInterval = options.healthCheckIntervalMs || 60000; // 1 min
    this._maxRetriesPerMinute = options.maxRetriesPerMinute || 20;
    this._connectionStatus = 'disconnected'; // 'connected' | 'disconnected' | 'checking'
    this._model = options.model || 'openrouter/free';
    this._retryCount = 0;
    this._retryWindow = []; // timestamps of recent retries
    this._healthCheckTimer = null;
    this._onStatusChange = options.onStatusChange || null;
    this._lastError = null;

    // SDK instances (set during connect)
    this._authStorage = null;
    this._modelRegistry = null;
    this._session = null;
    this._agentDir = options.agentDir || path.join(HOME, '.pi', 'agent');
    this._availableCache = null;
    this._availableCacheTime = 0;
  }

  // ─── Status ──

  get connectionStatus() {
    return this._connectionStatus;
  }

  get isConnected() {
    return this._connectionStatus === 'connected';
  }

  get lastError() {
    return this._lastError;
  }

  get model() {
    return this._model;
  }

  get lastHealthCheckTime() {
    return this._lastHealthCheck;
  }

  // ─── Connection ──

  /**
   * Connect to pi by loading the SDK and testing the model.
   * Returns true if connected, false otherwise.
   */
  async connect(modelOverride) {
    if (this._connected && !modelOverride) return true;

    // Reset cache for fresh connection
    this._availableCache = null;
    this._availableCacheTime = 0;

    try {
      await loadSdk();
    } catch (err) {
      this._setStatus('disconnected', err.message);
      return false;
    }

    if (modelOverride) {
      this._model = modelOverride;
    }

    this._setStatus('checking');

    try {
      // Set up auth storage and model registry
      this._authStorage = AuthStorage.create(path.join(this._agentDir, 'auth.json'));
      this._modelRegistry = ModelRegistry.create(this._authStorage, path.join(this._agentDir, 'models.json'));

      // Test the model by sending "hi"
      const testResult = await this._testModel(this._model);
      if (testResult) {
        this._connected = true;
        this._setStatus('connected');
        this._lastError = null;
        this._retryCount = 0;
        this._retryWindow = [];
        log(`Connected to pi using model: ${this._model}`);
        return true;
      }

      // Model failed — never fallback to a different model automatically
      const errMsg = `Model "${this._model}" failed — try a different model with "cai model" or fix API keys`;
      this._setStatus('disconnected', errMsg);
      log(errMsg);
      return false;
    } catch (err) {
      this._setStatus('disconnected', err.message);
      this._lastError = err;
      log(`Connection failed: ${err.message}`);
      return false;
    }
  }

  /**
   * Disconnect and clean up.
   */
  async disconnect() {
    this._connected = false;
    this._setStatus('disconnected');

    // Clear cache
    this._availableCache = null;
    this._availableCacheTime = 0;

    if (this._healthCheckTimer) {
      clearInterval(this._healthCheckTimer);
      this._healthCheckTimer = null;
    }

    if (this._session) {
      try { this._session.dispose(); } catch {}
      this._session = null;
    }

    this._authStorage = null;
    this._modelRegistry = null;
    log('Disconnected from pi');
  }

  // ─── Prompting ──

  /**
   * Send a prompt to pi and get the text result.
   * If not connected, attempts to connect first.
   * Uses a fresh in-memory session for each prompt.
   *
   * @param {string} prompt - The prompt text to send
   * @param {object} options
   * @param {number} options.timeoutMs - Timeout in ms (default: 30000)
   * @param {boolean} options.noRetry - Skip retry on failure
   * @returns {Promise<string|null>} The response text, or null on failure
   */
  async sendPrompt(prompt, options = {}) {
    const timeoutMs = options.timeoutMs || 30000;
    const modelOverride = options.model || null;

    // Ensure we're connected
    if (!this._connected) {
      const ok = await this.connect();
      if (!ok) return null;
    }

    // Check rate limit
    if (!this._checkRateLimit()) {
      log(`Rate limit reached (${this._maxRetriesPerMinute}/min). Waiting...`);
      return null;
    }

    let lastError = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Track this retry
        this._trackRetry();

        const result = await this._doPrompt(prompt, timeoutMs, modelOverride);

        // Reset retry count on success
        this._retryCount = 0;
        return result;
      } catch (err) {
        lastError = err;
        log(`Prompt failed (attempt ${attempt + 1}): ${err.message}`);

        // Retry once with reconnection (same model, no fallback)
        if (attempt === 0 && !options.noRetry) {
          log('Attempting reconnection with current model...');
          const ok = await this.connect();
          if (ok) continue;
        }
      }
    }

    // All attempts exhausted
    this._lastError = lastError;
    this._setStatus('disconnected', lastError?.message || 'All models exhausted');
    log(`All ${this._model} attempts failed — pi disconnected`);
    return null;
  }

  /**
   * Internal: do the actual prompt via pi SDK.
   */
  /**
   * Resolve a model name to a Model object from the registry.
   * Searches in order: registry lookup, available models, SDK built-in catalog.
   * Returns null if the exact model cannot be found — never substitutes a different model.
   */
  async _resolveModel(modelName) {
    if (!this._modelRegistry) return null;

    // Ensure models are loaded/cached in registry
    await this._getCachedAvailable();

    // Try direct lookup first (provider/id split)
    const parts = modelName.split('/');
    let model = null;
    if (parts.length >= 2) {
      model = this._modelRegistry.find(parts[0], parts.slice(1).join('/'));
    }

    // If not found, try using parts[0] as provider and the full modelName as the model ID
    if (!model && parts.length >= 2) {
      model = this._modelRegistry.find(parts[0], modelName);
    }

    // If not found, try the full string as-is
    if (!model) {
      model = this._modelRegistry.find(modelName, '');
    }

    // If still not found, search available models by exact ID match
    if (!model) {
      const cached = await this._getCachedAvailable();
      if (cached && cached.length > 0) {
        // First try exact ID match (handles names without '/' separator, e.g. ollama models)
        model = cached.find(m => m.id === modelName) || null;
      }
    }

    // If still not found, try Pi SDK's built-in model catalog
    // (handles virtual/built-in models like openrouter/free that exist in the Pi SDK
    // but aren't in the user's models.json)
    if (!model && parts.length >= 2 && typeof getModel === 'function') {
      try {
        model = getModel(parts[0], parts.slice(1).join('/'));
      } catch {}
    }

    // Never fall back to a different model — if exact resolution failed, return null
    return model;
  }

  /** Cache for available models (refreshed every 60s) */
  async _getCachedAvailable() {
    if (!this._modelRegistry) return null;
    if (!this._availableCache || (Date.now() - this._availableCacheTime > 60000)) {
      try {
        this._availableCache = await this._modelRegistry.getAvailable();
        this._availableCacheTime = Date.now();
      } catch {
        this._availableCache = null;
      }
    }
    return this._availableCache;
  }

  async _doPrompt(prompt, timeoutMs, modelOverride) {
    // Create in-memory settings (no file I/O)
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 1 },
    });

    // Resolve the model from the registry
    const modelToUse = modelOverride || this._model;
    const model = await this._resolveModel(modelToUse);

    if (!model) {
      throw new Error(`Model "${modelToUse}" not found in registry and no available models`);
    }

    // Create a fresh in-memory session
    const { session } = await createAgentSession({
      model,
      tools: [], // No tools needed for simple prompts
      authStorage: this._authStorage,
      modelRegistry: this._modelRegistry,
      settingsManager,
      sessionManager: SessionManager.inMemory(),
      agentDir: this._agentDir,
    });

    // Capture the response
    const capturer = captureResponse(session);

    // Send the prompt with timeout
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Prompt timed out')), timeoutMs);
    });

    try {
      await session.prompt(prompt);
      await Promise.race([
        session.agent.waitForIdle(),
        timeoutPromise
      ]);
      return capturer.getResult();
    } finally {
      capturer.unsubscribe();
      session.dispose();
    }
  }

  /**
   * Get list of available models from modelRegistry.
   */
  async getAvailableModels() {
    if (!this._authStorage) {
      this._authStorage = AuthStorage.create(path.join(this._agentDir, 'auth.json'));
    }
    if (!this._modelRegistry) {
      this._modelRegistry = ModelRegistry.create(this._authStorage, path.join(this._agentDir, 'models.json'));
    }
    const available = await this._getCachedAvailable();
    if (!available) return [];

    // Build a provider map from models.json (parent keys = provider names)
    const modelsJsonPath = path.join(this._agentDir, 'models.json');
    let providerMap = {};
    try {
      const raw = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf-8'));
      if (raw && raw.providers) {
        for (const [providerName, providerConfig] of Object.entries(raw.providers)) {
          if (providerConfig && providerConfig.models) {
            for (const modelObj of providerConfig.models) {
              if (modelObj.id) {
                providerMap[modelObj.id] = providerName;
              }
            }
          }
        }
      }
    } catch {}

    return available.map(m => {
      // Try SDK's provider field, then models.json map, then extract from ID
      const parts = m.id.split('/');
      const provider = m.provider || providerMap[m.id] || (parts.length >= 2 ? parts[0] : '');
      return { id: m.id, provider };
    });
  }

  // ─── Health Checking ──

  /**
   * Test a model by sending a prompt and checking if the response indicates it works.
   */
  async _testModel(modelName) {
    try {
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });

      const model = await this._resolveModel(modelName);

      if (!model) return false;

      const { session } = await createAgentSession({
        model,
        tools: [],
        authStorage: this._authStorage,
        modelRegistry: this._modelRegistry,
        settingsManager,
        sessionManager: SessionManager.inMemory(),
        agentDir: this._agentDir,
      });

      try {
        const capturer = captureResponse(session);
        const timeoutPromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Timeout')), 10000);
        });

        // Prompt model to respond with "works" to check functional capacity
        await session.prompt('Respond with exactly the word "works"');
        
        await Promise.race([
          session.agent.waitForIdle(),
          timeoutPromise,
        ]);
        
        const result = capturer.getResult();
        
        // Cleanup listener early
        capturer.unsubscribe();

        // Only check if pi prompt gave response that it works (contains works or non-empty response)
        return result && (result.toLowerCase().includes('works') || result.length > 0);
      } finally {
        session.dispose();
      }
    } catch (err) {
      log(`_testModel for ${modelName} failed with error: ${err.message || err}`);
      if (err.stack) log(err.stack);
      return false;
    }
  }

  /**
   * Perform a health check — send "hi" to the current model.
   * Updates connection status accordingly.
   */
  async checkHealth() {
    if (!this._connected) {
      this._setStatus('disconnected');
      return false;
    }

    this._setStatus('checking');

    try {
      const ok = await this._testModel(this._model);
      if (ok) {
        this._setStatus('connected');
        this._lastError = null;
        this._lastHealthCheck = Date.now();
        return true;
      }

      // Model failed — stay disconnected, never switch models automatically
      log(`Health check failed for ${this._model} — disconnecting`);
      this._setStatus('disconnected', `Health check failed for "${this._model}"`);
      return false;
    } catch (err) {
      this._setStatus('disconnected', err.message);
      this._lastError = err;
      return false;
    }
  }

  /**
   * Start periodic health checks.
   */
  startHealthChecks() {
    if (this._healthCheckTimer) return;

    this._healthCheckTimer = setInterval(() => {
      this.checkHealth().catch(() => {});
    }, this._healthCheckInterval);
  }

  /**
   * Stop periodic health checks.
   */
  stopHealthChecks() {
    if (this._healthCheckTimer) {
      clearInterval(this._healthCheckTimer);
      this._healthCheckTimer = null;
    }
  }

  // ─── Retry Loop ──

  /**
   * Check if we're within the rate limit.
   * Max attempts per minute is configurable (default 20).
   */
  _checkRateLimit() {
    const now = Date.now();
    const windowStart = now - 60000;
    // Clean old entries
    this._retryWindow = this._retryWindow.filter(t => t > windowStart);

    if (this._retryWindow.length >= this._maxRetriesPerMinute) {
      return false;
    }
    return true;
  }

  _trackRetry() {
    this._retryWindow.push(Date.now());
    this._retryCount++;
  }

  /**
   * Attempt reconnection. Part of the retry loop.
   * Called when a prompt fails or health check fails.
   * Respects rate limiting.
   */
  async attemptReconnection() {
    if (!this._checkRateLimit()) {
      log('Reconnection rate limit reached, waiting...');
      return false;
    }

    this._trackRetry();
    this._setStatus('checking');
    log(`Reconnection attempt ${this._retryCount}...`);

    try {
      // Try current model first
      const ok = await this._testModel(this._model);
      if (ok) {
        this._connected = true;
        this._setStatus('connected');
        this._lastError = null;
        log('Reconnection successful');
        return true;
      }

      // Reconnection with current model failed — never switch models automatically
      log(`Reconnection failed for ${this._model} — model not available`);
      this._setStatus('disconnected', `Reconnection failed — model "${this._model}" unavailable`);
      return false;
    } catch (err) {
      this._setStatus('disconnected', err.message);
      this._lastError = err;
      return false;
    }
  }

  // ─── Internal ──

  _setStatus(status, errorMessage) {
    const prev = this._connectionStatus;
    this._connectionStatus = status;
    if (errorMessage) {
      this._lastError = new Error(errorMessage);
    }
    if (prev !== status && this._onStatusChange) {
      try { this._onStatusChange(status, errorMessage); } catch {}
    }
  }

  getDebugInfo() {
    return {
      model: this._model,
      connectionStatus: this._connectionStatus,
      isConnected: this._connected,
      lastError: this._lastError?.message || null,
      lastHealthCheck: this._lastHealthCheck,
      retryCount: this._retryCount,
      retriesThisMinute: this._retryWindow.filter(t => t > Date.now() - 60000).length,
      maxRetriesPerMinute: this._maxRetriesPerMinute,
    };
  }
}
