'use server';

import { auth } from '../auth/index.js';
import {
  createChat as dbCreateChat,
  getChatById,
  getMessagesByChatId,
  deleteChat as dbDeleteChat,
  deleteAllChatsByUser,
  updateChatTitle,
  toggleChatStarred,
} from '../db/chats.js';
import {
  getNotifications as dbGetNotifications,
  getUnreadCount as dbGetUnreadCount,
  markAllRead as dbMarkAllRead,
} from '../db/notifications.js';

/**
 * Get the authenticated user or throw.
 */
async function requireAuth() {
  const session = await auth();
  if (!session?.user?.id) {
    throw new Error('Unauthorized');
  }
  return session.user;
}

const codexLoginSessions = new Map();

function stripAnsi(text) {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

function parseDeviceAuthOutput(buffer) {
  const clean = stripAnsi(buffer);
  const urlMatch = clean.match(/https:\/\/auth\.openai\.com\/\S+/);
  const codeMatch = clean.match(/\b[A-Z0-9]{4,}-[A-Z0-9]{4,}\b/);
  return {
    url: urlMatch ? urlMatch[0] : null,
    code: codeMatch ? codeMatch[0] : null,
  };
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findCodexCommand() {
  const candidates = [];
  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN);
  candidates.push('codex', '/usr/local/bin/codex', '/opt/homebrew/bin/codex');

  return import('child_process').then(({ spawnSync }) => {
    for (const cmd of candidates) {
      const result = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
      if (result.status === 0) return cmd;
    }
    return null;
  });
}

function decodeOpenAIAuthToken(accessToken) {
  let email = null;
  let accountId = null;
  let planType = null;
  let expiresAt = null;

  if (accessToken && accessToken.includes('.')) {
    try {
      const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
      email = payload?.['https://api.openai.com/profile']?.email || null;
      accountId = payload?.['https://api.openai.com/auth']?.chatgpt_account_id || null;
      planType = payload?.['https://api.openai.com/auth']?.chatgpt_plan_type || null;
      if (payload?.exp) expiresAt = payload.exp * 1000;
    } catch {
      // ignore decode failures
    }
  }

  return { email, accountId, planType, expiresAt };
}

async function readCodexKeychainAuth() {
  if (process.platform !== 'darwin') return null;

  try {
    const { execSync } = await import('child_process');
    const { createHash } = await import('crypto');
    const { join } = await import('path');
    const { homedir } = await import('os');
    const { realpathSync } = await import('fs');

    let codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
    if (codexHome.startsWith('~/')) {
      codexHome = join(homedir(), codexHome.slice(2));
    }
    try {
      codexHome = realpathSync.native(codexHome);
    } catch {
      // ignore
    }

    const account = `cli|${createHash('sha256').update(codexHome).digest('hex').slice(0, 16)}`;
    const secret = execSync(
      `security find-generic-password -s "Codex Auth" -a "${account}" -w`,
      {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    ).trim();
    if (!secret) return null;

    const parsed = JSON.parse(secret);
    const accessToken = parsed?.tokens?.access_token || null;
    const refreshToken = parsed?.tokens?.refresh_token || null;
    if (!accessToken) return null;

    return {
      accessToken,
      refreshToken,
      accountId: parsed?.tokens?.account_id || null,
      lastRefresh: parsed?.last_refresh || null,
      authMode: parsed?.auth_mode || null,
    };
  } catch {
    return null;
  }
}

async function readCodexAuthSummary() {
  const { readFileSync, existsSync } = await import('fs');
  const { join } = await import('path');
  const { homedir } = await import('os');

  const authPath = process.env.CODEX_AUTH_FILE || join(homedir(), '.codex', 'auth.json');
  if (!existsSync(authPath)) {
    return { exists: false, authPath };
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(authPath, 'utf-8'));
  } catch {
    return { exists: true, authPath, valid: false };
  }

  let accessToken = raw?.tokens?.access_token || null;
  let refreshToken = raw?.tokens?.refresh_token || null;
  let accountIdFromStore = raw?.tokens?.account_id || null;
  let lastRefresh = raw?.last_refresh || null;
  let authMode = raw?.auth_mode || null;
  let source = 'file';

  if (!accessToken) {
    const keychain = await readCodexKeychainAuth();
    if (keychain?.accessToken) {
      accessToken = keychain.accessToken;
      refreshToken = keychain.refreshToken || refreshToken;
      accountIdFromStore = keychain.accountId || accountIdFromStore;
      lastRefresh = keychain.lastRefresh || lastRefresh;
      authMode = keychain.authMode || authMode;
      source = 'keychain';
    }
  }

  const { email, accountId, planType, expiresAt } = decodeOpenAIAuthToken(accessToken);

  return {
    exists: Boolean(raw || accessToken),
    valid: Boolean(accessToken),
    authPath,
    accessToken,
    refreshToken,
    email,
    accountId: accountId || accountIdFromStore || null,
    planType,
    expiresAt,
    lastRefresh,
    authMode,
    source,
  };
}

async function persistOpenAIOAuthToken(token) {
  const { updateEnvVariable } = await import('../../setup/lib/auth.mjs');
  const { setSecret, setVariable } = await import('../../setup/lib/github.mjs');

  let envUpdated = false;
  let envError = null;
  try {
    updateEnvVariable('OPENAI_OAUTH_TOKEN', token);
    updateEnvVariable('LLM_PROVIDER', 'openai');
    envUpdated = true;
  } catch (err) {
    envError = err?.message || String(err);
  }

  process.env.OPENAI_OAUTH_TOKEN = token;
  process.env.LLM_PROVIDER = 'openai';

  const owner = process.env.GH_OWNER;
  const repo = process.env.GH_REPO;
  if (!owner || !repo) {
    return {
      envUpdated,
      envError,
      githubSecretUpdated: false,
      githubVariableUpdated: false,
    };
  }

  const [secretResult, variableResult] = await Promise.all([
    setSecret(owner, repo, 'AGENT_OPENAI_OAUTH_TOKEN', token),
    setVariable(owner, repo, 'LLM_PROVIDER', 'openai'),
  ]);

  return {
    envUpdated,
    envError,
    githubSecretUpdated: secretResult.success,
    githubVariableUpdated: variableResult.success,
    githubSecretError: secretResult.success ? null : secretResult.error,
    githubVariableError: variableResult.success ? null : variableResult.error,
  };
}

async function clearOpenAIOAuthToken() {
  const { updateEnvVariable } = await import('../../setup/lib/auth.mjs');

  let envUpdated = false;
  let envError = null;
  try {
    updateEnvVariable('OPENAI_OAUTH_TOKEN', '');
    envUpdated = true;
  } catch (err) {
    envError = err?.message || String(err);
  }
  process.env.OPENAI_OAUTH_TOKEN = '';

  const owner = process.env.GH_OWNER;
  const repo = process.env.GH_REPO;
  if (!owner || !repo) {
    return {
      envUpdated,
      envError,
      githubSecretDeleted: null,
      githubSecretError: null,
    };
  }

  // Keep repo secret untouched here to avoid destructive side effects.
  return {
    envUpdated,
    envError,
    githubSecretDeleted: null,
    githubSecretError: null,
  };
}

function cleanupCodexLoginSessions() {
  const cutoff = Date.now() - (30 * 60 * 1000);
  for (const [sessionId, session] of codexLoginSessions.entries()) {
    if ((session.updatedAt || session.startedAt || 0) < cutoff) {
      codexLoginSessions.delete(sessionId);
    }
  }
}

function serializeCodexLoginSession(session) {
  if (!session) return null;
  return {
    sessionId: session.sessionId,
    status: session.status,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    url: session.url,
    code: session.code,
    exitCode: session.exitCode ?? null,
    error: session.error || null,
    message: session.message || null,
    email: session.email || null,
    accountId: session.accountId || null,
    planType: session.planType || null,
    expiresAt: session.expiresAt || null,
    lastRefresh: session.lastRefresh || null,
    authPath: session.authPath || null,
    persistResult: session.persistResult || null,
  };
}

async function finalizeCodexLoginSession(sessionId) {
  const session = codexLoginSessions.get(sessionId);
  if (!session) return;

  try {
    const summary = await readCodexAuthSummary();
    if (!summary?.valid || !summary?.accessToken) {
      throw new Error('Codex login completed but no local access token was found.');
    }

    const persistResult = await persistOpenAIOAuthToken(summary.accessToken);
    session.status = 'completed';
    session.message = 'Codex OAuth token synced to environment settings.';
    session.email = summary.email || null;
    session.accountId = summary.accountId || null;
    session.planType = summary.planType || null;
    session.expiresAt = summary.expiresAt || null;
    session.lastRefresh = summary.lastRefresh || null;
    session.authPath = summary.authPath || null;
    session.persistResult = persistResult;
  } catch (err) {
    session.status = 'failed';
    session.error = err?.message || String(err);
  } finally {
    session.updatedAt = Date.now();
  }
}

/**
 * Get all chats for the authenticated user (includes Telegram chats).
 * @returns {Promise<object[]>}
 */
export async function getChats() {
  const user = await requireAuth();
  const { or, eq, desc } = await import('drizzle-orm');
  const { getDb } = await import('../db/index.js');
  const { chats } = await import('../db/schema.js');
  const db = getDb();
  return db
    .select()
    .from(chats)
    .where(or(eq(chats.userId, user.id), eq(chats.userId, 'telegram')))
    .orderBy(desc(chats.updatedAt))
    .all();
}

/**
 * Get messages for a specific chat (with ownership check).
 * @param {string} chatId
 * @returns {Promise<object[]>}
 */
export async function getChatMessages(chatId) {
  const user = await requireAuth();
  const chat = getChatById(chatId);
  if (!chat || (chat.userId !== user.id && chat.userId !== 'telegram')) {
    return [];
  }
  return getMessagesByChatId(chatId);
}

/**
 * Create a new chat.
 * @param {string} [id] - Optional chat ID
 * @param {string} [title='New Chat']
 * @returns {Promise<object>}
 */
export async function createChat(id, title = 'New Chat') {
  const user = await requireAuth();
  return dbCreateChat(user.id, title, id);
}

/**
 * Delete a chat (with ownership check).
 * @param {string} chatId
 * @returns {Promise<{success: boolean}>}
 */
export async function deleteChat(chatId) {
  const user = await requireAuth();
  const chat = getChatById(chatId);
  if (!chat || chat.userId !== user.id) {
    return { success: false };
  }
  dbDeleteChat(chatId);
  return { success: true };
}

/**
 * Rename a chat (with ownership check).
 * @param {string} chatId
 * @param {string} title
 * @returns {Promise<{success: boolean}>}
 */
export async function renameChat(chatId, title) {
  const user = await requireAuth();
  const chat = getChatById(chatId);
  if (!chat || chat.userId !== user.id) {
    return { success: false };
  }
  updateChatTitle(chatId, title);
  return { success: true };
}

/**
 * Toggle a chat's starred status (with ownership check).
 * @param {string} chatId
 * @returns {Promise<{success: boolean, starred?: number}>}
 */
export async function starChat(chatId) {
  const user = await requireAuth();
  const chat = getChatById(chatId);
  if (!chat || chat.userId !== user.id) {
    return { success: false };
  }
  const starred = toggleChatStarred(chatId);
  return { success: true, starred };
}

/**
 * Delete all chats for the authenticated user.
 * @returns {Promise<{success: boolean}>}
 */
export async function deleteAllChats() {
  const user = await requireAuth();
  deleteAllChatsByUser(user.id);
  return { success: true };
}

/**
 * Get all notifications, newest first.
 * @returns {Promise<object[]>}
 */
export async function getNotifications() {
  await requireAuth();
  return dbGetNotifications();
}

/**
 * Get count of unread notifications.
 * @returns {Promise<number>}
 */
export async function getUnreadNotificationCount() {
  await requireAuth();
  return dbGetUnreadCount();
}

/**
 * Mark all notifications as read.
 * @returns {Promise<{success: boolean}>}
 */
export async function markNotificationsRead() {
  await requireAuth();
  dbMarkAllRead();
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// App info actions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get the installed package version and update status (auth-gated, never in client bundle).
 * @returns {Promise<{ version: string, updateAvailable: string|null }>}
 */
export async function getAppVersion() {
  await requireAuth();
  const { getInstalledVersion } = await import('../cron.js');
  const { getAvailableVersion } = await import('../db/update-check.js');
  return { version: getInstalledVersion(), updateAvailable: getAvailableVersion() };
}

/**
 * Trigger the upgrade-event-handler workflow via GitHub Actions.
 * @returns {Promise<{ success: boolean }>}
 */
export async function triggerUpgrade() {
  await requireAuth();
  const { triggerWorkflowDispatch } = await import('../tools/github.js');
  await triggerWorkflowDispatch('upgrade-event-handler.yml');
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// API Key actions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create (or replace) the API key.
 * @returns {Promise<{ key: string, record: object } | { error: string }>}
 */
export async function createNewApiKey() {
  const user = await requireAuth();
  try {
    const { createApiKeyRecord } = await import('../db/api-keys.js');
    return createApiKeyRecord(user.id);
  } catch (err) {
    console.error('Failed to create API key:', err);
    return { error: 'Failed to create API key' };
  }
}

/**
 * Get the current API key metadata (no hash).
 * @returns {Promise<object|null>}
 */
export async function getApiKeys() {
  await requireAuth();
  try {
    const { getApiKey } = await import('../db/api-keys.js');
    return getApiKey();
  } catch (err) {
    console.error('Failed to get API key:', err);
    return null;
  }
}

/**
 * Delete the API key.
 * @returns {Promise<{ success: boolean } | { error: string }>}
 */
export async function deleteApiKey() {
  await requireAuth();
  try {
    const mod = await import('../db/api-keys.js');
    mod.deleteApiKey();
    return { success: true };
  } catch (err) {
    console.error('Failed to delete API key:', err);
    return { error: 'Failed to delete API key' };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Codex OAuth actions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get Codex auth status and local sync state.
 * @returns {Promise<object>}
 */
export async function getCodexAuthStatus() {
  await requireAuth();
  cleanupCodexLoginSessions();

  const codexCommand = await findCodexCommand();
  const summary = await readCodexAuthSummary();
  const hasCodexSession = Boolean(summary?.valid && summary?.accessToken);
  const oauthInEnv = Boolean(process.env.OPENAI_OAUTH_TOKEN);

  return {
    success: true,
    codexInstalled: Boolean(codexCommand),
    codexCommand,
    hasCodexSession,
    authPath: summary?.authPath || null,
    authFileExists: Boolean(summary?.exists),
    authFileValid: Boolean(summary?.valid),
    email: summary?.email || null,
    accountId: summary?.accountId || null,
    planType: summary?.planType || null,
    expiresAt: summary?.expiresAt || null,
    lastRefresh: summary?.lastRefresh || null,
    authMode: summary?.authMode || null,
    openAIOAuthConfigured: oauthInEnv,
    openAIApiKeyConfigured: Boolean(process.env.OPENAI_API_KEY),
    llmProvider: process.env.LLM_PROVIDER || 'anthropic',
    githubRepoConfigured: Boolean(process.env.GH_OWNER && process.env.GH_REPO),
  };
}

/**
 * Start Codex browser device-auth login and track progress in-memory.
 * @returns {Promise<object>}
 */
export async function startCodexLogin() {
  await requireAuth();
  cleanupCodexLoginSessions();

  const codexCommand = await findCodexCommand();
  if (!codexCommand) {
    return {
      success: false,
      error: 'Codex CLI not found. Install Codex CLI to use browser auth login.',
    };
  }

  const { randomUUID } = await import('crypto');
  const { spawn } = await import('child_process');

  const sessionId = randomUUID();
  const session = {
    sessionId,
    status: 'running',
    loginMode: 'callback',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    url: null,
    code: null,
    output: '',
    exitCode: null,
    error: null,
    message: 'Waiting for browser OAuth callback...',
    email: null,
    accountId: null,
    planType: null,
    expiresAt: null,
    lastRefresh: null,
    authPath: null,
    persistResult: null,
  };
  codexLoginSessions.set(sessionId, session);

  const runLogin = ({ useDeviceAuth = false, allowFallback = false }) => {
    const current = codexLoginSessions.get(sessionId);
    if (!current) return;

    current.loginMode = useDeviceAuth ? 'device' : 'callback';
    current.message = useDeviceAuth
      ? 'Waiting for browser login (device code)...'
      : 'Waiting for browser OAuth callback...';
    current.updatedAt = Date.now();

    const args = ['login', ...(useDeviceAuth ? ['--device-auth'] : [])];
    const child = spawn(codexCommand, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TERM: process.env.TERM || 'dumb' },
    });

    const onData = (chunk) => {
      const text = chunk?.toString ? chunk.toString() : String(chunk ?? '');
      if (!text) return;
      const active = codexLoginSessions.get(sessionId);
      if (!active) return;

      active.output = `${active.output}${text}`.slice(-16000);
      const parsed = parseDeviceAuthOutput(active.output);
      if (parsed.url) active.url = parsed.url;
      if (parsed.code) active.code = parsed.code;
      active.updatedAt = Date.now();
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    child.on('error', (err) => {
      const active = codexLoginSessions.get(sessionId);
      if (!active) return;
      if (allowFallback) {
        active.message = 'Callback login unavailable. Falling back to device code login...';
        active.updatedAt = Date.now();
        runLogin({ useDeviceAuth: true, allowFallback: false });
        return;
      }
      active.status = 'failed';
      active.error = err?.message || String(err);
      active.updatedAt = Date.now();
    });

    child.on('close', (code) => {
      const active = codexLoginSessions.get(sessionId);
      if (!active) return;
      active.exitCode = typeof code === 'number' ? code : null;

      if (code !== 0) {
        if (allowFallback) {
          active.message = 'Callback login unavailable. Falling back to device code login...';
          active.updatedAt = Date.now();
          runLogin({ useDeviceAuth: true, allowFallback: false });
          return;
        }
        active.status = 'failed';
        active.error = active.error || `Codex login exited with code ${code ?? 'unknown'}.`;
        active.updatedAt = Date.now();
        return;
      }

      active.status = 'syncing';
      active.updatedAt = Date.now();
      void finalizeCodexLoginSession(sessionId);
    });
  };

  runLogin({ useDeviceAuth: false, allowFallback: true });

  for (let i = 0; i < 8; i++) {
    const current = codexLoginSessions.get(sessionId);
    if (!current || current.url || current.code || current.status !== 'running') break;
    await sleep(150);
  }

  return {
    success: true,
    session: serializeCodexLoginSession(codexLoginSessions.get(sessionId)),
  };
}

/**
 * Poll a Codex login session.
 * @param {string} sessionId
 * @returns {Promise<object>}
 */
export async function getCodexLoginSession(sessionId) {
  await requireAuth();
  cleanupCodexLoginSessions();

  if (!sessionId) {
    return { success: false, error: 'Missing session ID.' };
  }

  let session = codexLoginSessions.get(sessionId);
  if (!session) {
    // Recovery path: session map can be lost across process reloads, but token may already be present.
    const summary = await readCodexAuthSummary();
    if (summary?.valid && summary?.accessToken) {
      const persistResult = await persistOpenAIOAuthToken(summary.accessToken);
      return {
        success: true,
        session: {
          sessionId,
          status: 'completed',
          startedAt: Date.now(),
          updatedAt: Date.now(),
          url: null,
          code: null,
          exitCode: null,
          error: null,
          message: 'Recovered completed login from local Codex session.',
          email: summary.email || null,
          accountId: summary.accountId || null,
          planType: summary.planType || null,
          expiresAt: summary.expiresAt || null,
          lastRefresh: summary.lastRefresh || null,
          authPath: summary.authPath || null,
          persistResult,
        },
      };
    }
    return { success: false, error: 'Login session not found or expired.' };
  }

  // If callback already wrote credentials but child process has not exited yet, finish immediately.
  if (session.status === 'running' || session.status === 'syncing') {
    const summary = await readCodexAuthSummary();
    if (summary?.valid && summary?.accessToken) {
      const persistResult = await persistOpenAIOAuthToken(summary.accessToken);
      session.status = 'completed';
      session.message = 'Codex OAuth token synced to environment settings.';
      session.email = summary.email || null;
      session.accountId = summary.accountId || null;
      session.planType = summary.planType || null;
      session.expiresAt = summary.expiresAt || null;
      session.lastRefresh = summary.lastRefresh || null;
      session.authPath = summary.authPath || null;
      session.persistResult = persistResult;
      session.updatedAt = Date.now();
      codexLoginSessions.set(sessionId, session);
    }
  }

  return {
    success: true,
    session: serializeCodexLoginSession(session),
  };
}

/**
 * Logout Codex locally and clear synced OAuth token from app settings.
 * @returns {Promise<object>}
 */
export async function logoutCodex() {
  await requireAuth();
  cleanupCodexLoginSessions();

  const codexCommand = await findCodexCommand();
  let codexLogoutAttempted = false;
  let codexLogoutSuccess = false;
  let codexLogoutError = null;

  if (codexCommand) {
    codexLogoutAttempted = true;
    const { spawnSync } = await import('child_process');
    const result = spawnSync(codexCommand, ['logout'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TERM: process.env.TERM || 'dumb' },
      encoding: 'utf-8',
    });
    codexLogoutSuccess = result.status === 0;
    if (!codexLogoutSuccess) {
      const stderr = (result.stderr || '').trim();
      const stdout = (result.stdout || '').trim();
      codexLogoutError = stderr || stdout || `Codex logout exited with code ${result.status ?? 'unknown'}.`;
    }
  }

  const clearResult = await clearOpenAIOAuthToken();
  codexLoginSessions.clear();

  const envCleared = Boolean(clearResult.envUpdated || !clearResult.envError);
  const logoutNonFatal = (
    codexLogoutSuccess ||
    !codexLogoutAttempted ||
    /not logged in|no active session/i.test(String(codexLogoutError || ''))
  );
  const success = envCleared && logoutNonFatal;
  return {
    success,
    codexLogoutAttempted,
    codexLogoutSuccess,
    codexLogoutError,
    clearResult,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Swarm actions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get swarm status (active + completed jobs with counts).
 * @returns {Promise<object>}
 */
export async function getSwarmStatus(page = 1) {
  await requireAuth();
  try {
    const { getSwarmStatus: fetchStatus } = await import('../tools/github.js');
    return await fetchStatus(page);
  } catch (err) {
    console.error('Failed to get swarm status:', err);
    return { error: 'Failed to get swarm status', runs: [], hasMore: false };
  }
}

/**
 * Get swarm config (crons + triggers).
 * @returns {Promise<{ crons: object[], triggers: object[] }>}
 */
export async function getSwarmConfig() {
  await requireAuth();
  const { cronsFile, triggersFile } = await import('../paths.js');
  const fs = await import('fs');
  let crons = [];
  let triggers = [];
  try { crons = JSON.parse(fs.readFileSync(cronsFile, 'utf8')); } catch {}
  try { triggers = JSON.parse(fs.readFileSync(triggersFile, 'utf8')); } catch {}
  return { crons, triggers };
}
