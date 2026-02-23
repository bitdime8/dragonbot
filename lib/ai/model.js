import { ChatAnthropic } from '@langchain/anthropic';

const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-4-20250514',
  openai: 'gpt-4o',
  google: 'gemini-2.5-pro',
};

function extractChatGPTAccountId(token) {
  if (!token || !token.includes('.')) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return payload?.['https://api.openai.com/auth']?.chatgpt_account_id || null;
  } catch {
    return null;
  }
}

function resolveOpenAICodexBaseURL(rawBaseURL) {
  const fallback = 'https://chatgpt.com/backend-api/codex';
  const trimmed = String(rawBaseURL || '').trim();
  if (!trimmed) return fallback;

  // OPENAI_BASE_URL often points to api.openai.com/v1; that's incompatible with subscription OAuth.
  if (/api\.openai\.com/i.test(trimmed)) {
    return fallback;
  }

  const normalized = trimmed.replace(/\/+$/, '');
  if (normalized.endsWith('/codex/responses')) {
    return normalized.slice(0, -('/responses'.length));
  }
  if (normalized.endsWith('/codex')) {
    return normalized;
  }
  if (normalized.endsWith('/backend-api')) {
    return `${normalized}/codex`;
  }
  return `${normalized}/codex`;
}

/**
 * Create a LangChain chat model based on environment configuration.
 *
 * Config env vars:
 *   LLM_PROVIDER    — "anthropic" (default), "openai", "google"
 *   LLM_MODEL       — Model name override (e.g. "claude-sonnet-4-20250514")
 *   ANTHROPIC_API_KEY — Required for anthropic provider
 *   OPENAI_API_KEY   — Primary credential for openai provider
 *   OPENAI_OAUTH_TOKEN — Optional OAuth credential for openai provider (Codex/ChatGPT subscription flows)
 *   OPENAI_BASE_URL  — Custom OpenAI-compatible base URL (e.g. http://localhost:11434/v1 for Ollama)
 *   GOOGLE_API_KEY   — Required for google provider
 *
 * @param {object} [options]
 * @param {number} [options.maxTokens=4096] - Max tokens for the response
 * @returns {import('@langchain/core/language_models/chat_models').BaseChatModel}
 */
export async function createModel(options = {}) {
  const provider = process.env.LLM_PROVIDER || 'anthropic';
  const modelName = process.env.LLM_MODEL || DEFAULT_MODELS[provider] || DEFAULT_MODELS.anthropic;
  const maxTokens = options.maxTokens || Number(process.env.LLM_MAX_TOKENS) || 4096;

  switch (provider) {
    case 'anthropic': {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) {
        throw new Error('ANTHROPIC_API_KEY environment variable is required');
      }
      return new ChatAnthropic({
        modelName,
        maxTokens,
        anthropicApiKey: apiKey,
      });
    }
    case 'custom':
    case 'openai': {
      const oauthToken = (process.env.OPENAI_OAUTH_TOKEN || '').trim().replace(/^Bearer\s+/i, '');

      // Subscription-only path: Codex OAuth token must use ChatGPT backend, not api.openai.com.
      if (provider === 'openai' && oauthToken) {
        const { ChatOpenAIResponses } = await import('@langchain/openai');
        const accountId = (process.env.OPENAI_ACCOUNT_ID || '').trim() || extractChatGPTAccountId(oauthToken);
        if (!accountId) {
          throw new Error(
            'OPENAI_OAUTH_TOKEN is set but chatgpt_account_id could not be determined. Please re-login via Codex OAuth.'
          );
        }

        const baseURL = resolveOpenAICodexBaseURL(process.env.OPENAI_BASE_URL);
        const codexInstructions = process.env.OPENAI_CODEX_INSTRUCTIONS
          || 'Follow the provided system, developer, and user messages to complete the task.';
        const oauthModelName = process.env.LLM_MODEL || 'gpt-5.3-codex';
        return new ChatOpenAIResponses({
          model: oauthModelName,
          streaming: true,
          verbosity: 'medium',
          apiKey: oauthToken,
          zdrEnabled: true,
          modelKwargs: {
            store: false,
            include: ['reasoning.encrypted_content'],
            instructions: codexInstructions,
            tool_choice: 'auto',
            parallel_tool_calls: true,
          },
          configuration: {
            baseURL,
            defaultHeaders: {
              'chatgpt-account-id': accountId,
              'OpenAI-Beta': 'responses=experimental',
              'originator': 'thepopebot',
            },
          },
        });
      }

      const { ChatOpenAI } = await import('@langchain/openai');
      const apiKey = provider === 'custom'
        ? (process.env.CUSTOM_API_KEY || 'not-needed')
        : process.env.OPENAI_API_KEY;
      const baseURL = process.env.OPENAI_BASE_URL;

      if (!apiKey && !baseURL) {
        throw new Error('OPENAI_API_KEY is required when OPENAI_OAUTH_TOKEN is not configured (or set OPENAI_BASE_URL for local models)');
      }

      const config = { modelName, maxTokens };
      config.apiKey = apiKey || 'not-needed';
      if (baseURL) {
        config.configuration = { baseURL };
      }
      return new ChatOpenAI(config);
    }
    case 'google': {
      const { ChatGoogleGenerativeAI } = await import('@langchain/google-genai');
      const apiKey = process.env.GOOGLE_API_KEY;
      if (!apiKey) {
        throw new Error('GOOGLE_API_KEY environment variable is required');
      }
      return new ChatGoogleGenerativeAI({
        modelName,
        maxOutputTokens: maxTokens,
        apiKey,
      });
    }
    default:
      throw new Error(`Unknown LLM provider: ${provider}`);
  }
}
