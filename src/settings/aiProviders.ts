// OK AI provider families the Settings page is designed for. The provider implementation is OKAI's; this list only
// decides what the Console presents. A provider is exposed only once OKAI supports it.
export type AiProviderId = 'anthropic' | 'openai' | 'ollama' | 'openai-compatible'
export type AiProvider = {
  id: AiProviderId
  name: string
  // fixed: the provider's own API; required: the installation runs or names the endpoint.
  endpoint: 'fixed' | 'required'
  apiKey: boolean
  supportedByOkai: boolean
}

// Designed for the four provider families; exposed only where OKAI supports them (today: a local Ollama model).
export const AI_PROVIDERS: readonly AiProvider[] = [
  { id: 'anthropic', name: 'Anthropic', endpoint: 'fixed', apiKey: true, supportedByOkai: false },
  { id: 'openai', name: 'OpenAI', endpoint: 'fixed', apiKey: true, supportedByOkai: false },
  { id: 'ollama', name: 'Ollama', endpoint: 'required', apiKey: false, supportedByOkai: true },
  { id: 'openai-compatible', name: 'OpenAI-compatible', endpoint: 'required', apiKey: true, supportedByOkai: false },
]
