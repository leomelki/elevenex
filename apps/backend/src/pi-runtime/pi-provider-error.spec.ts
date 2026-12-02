import { readablePiProviderError } from './pi-provider-error';

describe('readablePiProviderError', () => {
  it('keeps the provider and HTTP status while replacing a JSON body with its message', () => {
    const raw =
      'OpenAI API error (400): {"type":"invalid_request_error","code":"model_not_found","message":"The \'gpt-5.3-codex\' model is not supported when using Codex with a ChatGPT account.","subreason":"model_not_in_accessible_catalog"}';
    expect(readablePiProviderError(raw)).toBe(
      "OpenAI API error (400): The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account.",
    );
  });

  it('reads nested provider error envelopes', () => {
    expect(
      readablePiProviderError(
        'Anthropic API error (529): {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      ),
    ).toBe('Anthropic API error (529): Overloaded');
    expect(
      readablePiProviderError('{"error":{"message":"Rate limited"}}'),
    ).toBe('Rate limited');
  });

  it.each([
    'The ChatGPT user has reached their usage limit.',
    'OpenAI API error (500): {"type":"server_error"}',
    'OpenAI API error (502): {not json}',
    'Provider error: [{"message":"array"}]',
    'Unexpected {"message":"inline"} text',
  ])('returns unrecognized shapes unchanged: %s', (raw) => {
    expect(readablePiProviderError(raw)).toBe(raw);
  });
});
