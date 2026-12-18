import type { AppConfig, RuntimeSecrets } from './config.js';
import { CodexAppServerAdapter } from './harnesses/codex.js';
import { MockHarnessAdapter } from './harnesses/mock.js';
import { OrcaHarnessAdapter } from './harnesses/orca.js';
import type { RegisteredHarness } from './tools.js';
import { GeminiLiveWsVoiceProvider } from './voice/gemini-ws.js';
import { MockVoiceProvider } from './voice/mock.js';
import { OpenAiWsVoiceProvider } from './voice/openai-ws.js';
import type { VoiceProvider } from './voice/types.js';

export function createHarnesses(config: AppConfig): RegisteredHarness[] {
  const registered: RegisteredHarness[] = [];
  for (const h of config.harnesses) {
    if (h.type === 'orca') {
      registered.push({
        adapter: new OrcaHarnessAdapter({ id: h.id, binary: h.binary!, environment: h.environment, timeoutMs: h.timeout_ms }),
        allowedProjects: h.allowed_projects,
        readOnly: h.read_only,
      });
    } else if (h.type === 'codex') {
      registered.push({
        adapter: new CodexAppServerAdapter({ id: h.id, endpoint: h.endpoint!, timeoutMs: h.timeout_ms }),
        allowedProjects: h.allowed_projects,
        readOnly: h.read_only,
      });
    } else {
      registered.push({
        adapter: new MockHarnessAdapter(h.id),
        allowedProjects: h.allowed_projects,
        readOnly: h.read_only,
      });
    }
  }
  return registered;
}

export function createVoiceProvider(config: AppConfig, secrets: RuntimeSecrets): VoiceProvider {
  if (config.voice.provider === 'openai-ws') {
    return new OpenAiWsVoiceProvider({
      apiKey: secrets.openaiApiKey!,
      model: config.voice.model,
      voice: config.voice.voice,
      baseUrl: config.voice.base_url,
      language: config.voice.language,
      options: config.voice.options,
    });
  }
  if (config.voice.provider === 'gemini-ws') {
    return new GeminiLiveWsVoiceProvider({
      apiKey: secrets.geminiApiKey!,
      model: config.voice.model,
      voice: config.voice.voice,
      baseUrl: config.voice.base_url,
      language: config.voice.language,
      options: config.voice.options,
    });
  }
  return new MockVoiceProvider();
}
