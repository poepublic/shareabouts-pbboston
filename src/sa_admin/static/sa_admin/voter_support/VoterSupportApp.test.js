import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import VoterSupportApp from './VoterSupportApp.vue';

function flushPromises() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('VoterSupportApp (#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal = vi.fn();
    HTMLDialogElement.prototype.close = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        status: 'success',
        code: '7f4a9c',
        voter_id: '00000000-0000-4000-8000-000000000001',
        expires_at: '2026-12-20T17:00:00Z',
      }),
    });
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  it('displays and copies both the one-tap ?code= direct link and cross-device manual entry instructions', async () => {
    const wrapper = mount(VoterSupportApp);
    const origin = window.location.origin;

    const generateBtn = wrapper.findAll('button').find((b) => b.text().includes('Generate Code'));
    await generateBtn.trigger('click');
    await flushPromises();

    const text = wrapper.text();
    const directUrl = `${origin}/vote/session/verify-code?code=7F4A9C`;
    const manualUrl = `${origin}/vote/session/verify-code`;

    expect(text).toContain(directUrl);
    expect(text).toContain(manualUrl);
    expect(text).toMatch(/[^=]7F4A9C/);

    const copyBtn = wrapper.findAll('button').find((b) => b.text().includes('Copy Instructions'));
    await copyBtn.trigger('click');
    await flushPromises();

    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
    const copiedText = navigator.clipboard.writeText.mock.calls[0][0];
    expect(copiedText).toContain(directUrl);
    expect(copiedText).toContain(manualUrl);
    expect(copiedText).toMatch(/[^=]7F4A9C/);
  });
});
