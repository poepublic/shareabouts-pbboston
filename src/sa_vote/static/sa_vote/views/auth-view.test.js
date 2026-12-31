import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd());
const LIBS_DIR = path.join(REPO_ROOT, 'src/sa_web/static/libs');
const TEMPLATES_DIR = path.join(REPO_ROOT, 'src/sa_vote/jstemplates/sa_vote');

function loadVendorGlobal(filename) {
  const code = fs.readFileSync(path.join(LIBS_DIR, filename), 'utf8');
  // Run in the jsdom global context so UMD scripts attach to window
  vm.runInThisContext(code, { filename });
}

function compileTemplate(relativePath) {
  const source = fs.readFileSync(path.join(TEMPLATES_DIR, relativePath), 'utf8');
  return globalThis.Handlebars.compile(source);
}

// Mock @strivacity/sdk-core before importing AuthView
const mockHandleCallback = vi.fn();
const mockStartSession = vi.fn();
const mockSubmitForm = vi.fn();
const mockLogin = vi.fn(() => ({
  startSession: mockStartSession,
  submitForm: mockSubmitForm,
}));

const mockFlow = {
  login: mockLogin,
  handleCallback: mockHandleCallback,
  session: null,
};

const mockInitFlow = vi.fn(() => mockFlow);

class MockFallbackError extends Error {
  constructor(url, message = 'Fallback required') {
    super(message);
    this.name = 'FallbackError';
    this.url = url instanceof URL ? url : new URL(url);
  }
}

vi.mock('@strivacity/sdk-core', () => ({
  initFlow: mockInitFlow,
  FallbackError: MockFallbackError,
}));

// Load vendored runtime globals and Handlebars templates before importing app modules
let AuthView;
let Router;

beforeAll(async () => {
  loadVendorGlobal('jquery-1.10.2.js');
  loadVendorGlobal('underscore.js');
  loadVendorGlobal('backbone.js');
  loadVendorGlobal('handlebars-v3.0.3.js');

  globalThis.Handlebars.registerHelper('_', function (options) {
    return options.fn(this);
  });
  globalThis.Handlebars.templates = {
    'sa_vote/pages/auth': compileTemplate('pages/auth.html'),
    'sa_vote/includes/auth-verify-code-404': compileTemplate('includes/auth-verify-code-404.html'),
    'sa_vote/includes/auth-verify-code-400': compileTemplate('includes/auth-verify-code-400.html'),
    'sa_vote/includes/auth-verify-code-429': compileTemplate('includes/auth-verify-code-429.html'),
  };

  globalThis.Shareabouts = {
    bootstrapped: {
      routePrefix: '/vote',
      voterVerified: false,
      voterId: null,
      verifyVoterCodeEndpoint: '/vote/verify-code',
      unverifyVoterEndpoint: '/vote/unverify',
      strivacitySessionEndpoint: '/vote/session/strivacity',
      strivacity: {
        issuer: 'https://strivacity-dev.boston.gov',
        clientId: 'test-client-id',
      },
      neighborhoods: {
        features: [
          { properties: { name: 'Dorchester' } },
          { properties: { name: 'East Boston' } },
          { properties: { name: 'Roxbury' } },
        ],
      },
    },
    config: {
      ballot: { max_selections: 5 },
    },
    Util: {
      prefixRoute: (route) => `/vote${route}`,
      log: vi.fn(),
    },
    PlaceModel: function () {},
  };
  globalThis.Shareabouts.PlaceModel.prototype = {};

  ({ AuthView } = await import('./auth-view.js'));
  ({ Router } = await import('../routes.js'));
});

function createMockApp() {
  const voterData = new globalThis.Backbone.Model();
  voterData.on('change', () => {
    localStorage.setItem('voterData', JSON.stringify(voterData.toJSON()));
  });

  const navigate = vi.fn();
  const app = {
    voterData,
    router: { navigate },
    setVoterVerified: vi.fn((val, sessionInfo = null) => {
      globalThis.Shareabouts.bootstrapped.voterVerified = Boolean(val);
      if (val && sessionInfo?.voter_id) {
        globalThis.Shareabouts.bootstrapped.voterId = sessionInfo.voter_id;
        sessionStorage.setItem('votingSession', JSON.stringify({
          voter_id: sessionInfo.voter_id,
          email: sessionInfo.email || null,
          voter_code: sessionInfo.voter_code || null,
        }));
      } else if (!val) {
        globalThis.Shareabouts.bootstrapped.voterId = null;
        sessionStorage.removeItem('votingSession');
      }
    }),
  };
  return { app, voterData, navigate };
}

function flushPromises() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('sa_vote AuthView & Router validation tests (#240)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    mockFlow.session = null;
    globalThis.Shareabouts.bootstrapped.voterVerified = false;
    globalThis.Shareabouts.bootstrapped.voterId = null;
    window.history.replaceState({}, '', '/vote/session/start');
    window.scrollTo = vi.fn();
    globalThis.fetch = vi.fn();
    globalThis.alert = vi.fn();
    HTMLDialogElement.prototype.showModal = vi.fn();
    HTMLDialogElement.prototype.close = vi.fn();
    document.body.innerHTML = '<dialog id="modal-popup"></dialog><div id="app"></div>';
  });

  it('registers session, session/start, session/request-link, session/verify-code, session/callback, and session/end routes', () => {
    const routes = Router.prototype.routes;
    expect(routes['session']).toBeDefined();
    expect(routes['session/start']).toBeDefined();
    expect(routes['session/request-link']).toBeDefined();
    expect(routes['session/verify-code']).toBeDefined();
    expect(routes['session/callback']).toBeDefined();
    expect(routes['session/end']).toBeDefined();
    expect(routes['auth']).toBeUndefined();
    expect(routes['auth/request-code']).toBeUndefined();
    expect(routes['auth/entry']).toBeUndefined();
  });

  it('VotingAppView enforces matching sessionStorage voter_id without calling /vote/unverify on mismatch', async () => {
    const { VotingAppView } = await import('./voting-app-view.js');
    const navigate = vi.fn();
    const appView = new VotingAppView({ el: document.querySelector('#app'), router: { navigate } });

    globalThis.Shareabouts.bootstrapped.voterVerified = true;
    globalThis.Shareabouts.bootstrapped.voterId = 'voter-abc';

    // New tab has empty sessionStorage: treated as unverified without unverifying Django
    expect(appView.isVoterVerified()).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // Mismatched voter_id in sessionStorage: still unverified without unverifying Django
    appView.setSessionInfo({ voter_id: 'voter-other', email: 'other@example.com' });
    expect(appView.isVoterVerified()).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // Matching voter_id in sessionStorage: verified!
    appView.setSessionInfo({ voter_id: 'voter-abc', email: 'me@example.com' });
    expect(appView.isVoterVerified()).toBe(true);

    // Explicit endSession calls /vote/unverify, clears sessionStorage, and routes to /session/start
    globalThis.fetch.mockResolvedValueOnce({ ok: true, status: 204 });
    await appView.endSession();
    expect(globalThis.fetch).toHaveBeenCalledWith('/vote/unverify', { method: 'POST' });
    expect(appView.getSessionInfo()).toBeNull();
    expect(appView.isVoterVerified()).toBe(false);
    expect(navigate).toHaveBeenCalledWith('/session/start', { trigger: true });
  });

  it('/vote/session/start saves attestation + required neighborhood to voterData and navigates to /session/request-link', async () => {
    const { app, voterData, navigate } = createMockApp();
    const view = new AuthView({
      app,
      state: 'attesting',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();

    const heading = view.el.querySelector('[data-state="attesting"] h1');
    expect(heading?.textContent?.trim()).toBe('Confirm you can vote');

    view.el.querySelector('#voter-attestation-checkbox').checked = true;
    view.el.querySelector('#voter-neighborhood-input').value = 'Dorchester';
    view.el.querySelector('form[data-state="attesting"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(voterData.get('has_confirmed_requirements')).toBe(true);
    expect(voterData.get('neighborhood')).toBe('Dorchester');
    expect(JSON.parse(localStorage.getItem('voterData'))).toMatchObject({
      has_confirmed_requirements: true,
      neighborhood: 'Dorchester',
    });
    expect(navigate).toHaveBeenCalledWith('/session/request-link', { trigger: false });
  });

  it('redirects unattested visits to /vote/session/request-link back to the attestation screen', () => {
    const { app } = createMockApp();
    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();

    expect(view.currentState).toBe('attesting');
    expect(view.el.querySelector('[data-state="attesting"]').classList.contains('auth-current-step')).toBe(true);
  });

  it('ignores a stale localStorage id_token when startSession returns the identification screen', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Dorchester' });

    // Simulate @strivacity/sdk-core loading a stale/expired session from localStorage['sty.session']
    // while startSession() starts a fresh login flow and returns the identification screen.
    mockFlow.session = { id_token: 'stale-expired-jwt' };
    mockStartSession.mockResolvedValueOnce({
      screen: 'identification',
      hostedUrl: 'https://strivacity-dev.boston.gov/provider/flow?challenge=fresh',
      forms: [{ id: 'identifier', widgets: [{ id: 'identifier', type: 'input' }] }],
    });
    globalThis.fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Invalid or expired ID token' }),
    });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(globalThis.fetch).not.toHaveBeenCalledWith('/vote/session/strivacity', expect.anything());
    const errorEl = view.el.querySelector('#auth-email-error');
    expect(errorEl.hidden).toBe(true);
    expect(errorEl.textContent).toBe('');
  });

  it('shows inline validation error on partial { hostedUrl, messages } patch from Strivacity identification submit', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Roxbury' });

    mockStartSession.mockResolvedValueOnce({
      screen: 'identification',
      hostedUrl: 'https://strivacity-dev.boston.gov/provider/flow?challenge=abc',
      forms: [{ id: 'identifier', widgets: [{ id: 'identifier', type: 'input' }] }],
    });
    mockSubmitForm.mockResolvedValueOnce({
      hostedUrl: 'https://strivacity-dev.boston.gov/provider/flow?challenge=abc',
      messages: {
        identifier: {
          identifier: { type: 'error', text: 'Please enter a valid email address.' },
        },
      },
    });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    const emailInput = view.el.querySelector('#voter-email-input');
    expect(emailInput).not.toBeNull();
    emailInput.value = 'not-an-email';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(mockSubmitForm).toHaveBeenCalledWith('identifier', { identifier: 'not-an-email' });
    expect(view.currentState).toBe('requesting_link');
    expect(view.el.textContent).toContain('Please enter a valid email address.');
    expect(view.el.querySelector('form[data-state="requesting_link"] button[type="submit"]').disabled).toBe(false);
  });

  it('displays OPB assistance copy (617-635-3061, City Hall) and link to /vote/session/verify-code on /vote/session/request-link', () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'East Boston' });
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', forms: [] });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();

    const step = view.el.querySelector('[data-state="requesting_link"]');
    expect(step).not.toBeNull();
    expect(step.textContent).toContain('617-635-3061');
    expect(step.textContent).toContain('City Hall');
    expect(step.textContent).toContain('Get one-time link email');
    const codeLink = step.querySelector('a[href="/vote/session/verify-code"]');
    expect(codeLink).not.toBeNull();
  });

  it('redirects to hostedUrl when Strivacity throws FallbackError after valid email submission', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Dorchester' });

    const hostedUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=magic-wait';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', hostedUrl, forms: [] });
    mockSubmitForm.mockRejectedValueOnce(new MockFallbackError(hostedUrl));

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    const redirectSpy = vi.spyOn(view, '_redirectToHostedUrl').mockImplementation(() => {});
    await flushPromises();

    view.el.querySelector('#voter-email-input').value = 'resident@example.com';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(redirectSpy).toHaveBeenCalledWith(hostedUrl);
  });

  it('auto-submits single-option magicLink mfaEnrollTargetSelect and redirects to resulting hostedUrl', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Jamaica Plain' });

    const enrollUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=enroll';
    const waitingUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=magic-wait';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', hostedUrl: enrollUrl, forms: [] });
    mockSubmitForm
      .mockResolvedValueOnce({
        screen: 'mfaEnrollTargetSelect',
        hostedUrl: enrollUrl,
        forms: [{
          id: 'mfaEnrollTargetSelect',
          widgets: [
            { id: 'target', type: 'select', options: [{ label: 'mjumbe@poepublic.com', value: 'mjumbe@poepublic.com' }] },
            { id: 'method', type: 'select', options: [{ label: 'Magic link via email', value: 'magicLink' }] },
          ],
        }],
      })
      .mockResolvedValueOnce({
        screen: 'mfaMagicLink',
        hostedUrl: waitingUrl,
        forms: [],
      });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    const redirectSpy = vi.spyOn(view, '_redirectToHostedUrl').mockImplementation(() => {});
    await flushPromises();

    view.el.querySelector('#voter-email-input').value = 'mjumbe@poepublic.com';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(mockSubmitForm).toHaveBeenNthCalledWith(1, 'identifier', { identifier: 'mjumbe@poepublic.com' });
    expect(mockSubmitForm).toHaveBeenNthCalledWith(2, 'mfaEnrollTargetSelect', {
      target: 'mjumbe@poepublic.com',
      method: 'magicLink',
    });
    expect(redirectSpy).toHaveBeenCalledWith(waitingUrl);
  });

  it('redirects to err.url when auto-submitting mfaEnrollTargetSelect throws FallbackError', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'South End' });

    const enrollUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=enroll';
    const fallbackUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=magic-fallback';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', hostedUrl: enrollUrl, forms: [] });
    mockSubmitForm
      .mockResolvedValueOnce({
        screen: 'mfaEnrollTargetSelect',
        hostedUrl: enrollUrl,
        forms: [{
          id: 'mfaEnrollTargetSelect',
          widgets: [
            { id: 'target', type: 'select', options: [{ label: 'voter@example.com', value: 'voter@example.com' }] },
            { id: 'method', type: 'select', options: [{ label: 'Magic link via email', value: 'magicLink' }] },
          ],
        }],
      })
      .mockRejectedValueOnce(new MockFallbackError(fallbackUrl));

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    const redirectSpy = vi.spyOn(view, '_redirectToHostedUrl').mockImplementation(() => {});
    await flushPromises();

    view.el.querySelector('#voter-email-input').value = 'voter@example.com';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(mockSubmitForm).toHaveBeenCalledTimes(2);
    expect(redirectSpy).toHaveBeenCalledWith(fallbackUrl);
  });

  it('shows inline error when auto-submitting mfaEnrollTargetSelect returns validation messages', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Allston' });

    const enrollUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=enroll';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', hostedUrl: enrollUrl, forms: [] });
    mockSubmitForm
      .mockResolvedValueOnce({
        screen: 'mfaEnrollTargetSelect',
        hostedUrl: enrollUrl,
        forms: [{
          id: 'mfaEnrollTargetSelect',
          widgets: [
            { id: 'target', type: 'select', options: [{ label: 'voter@example.com', value: 'voter@example.com' }] },
            { id: 'method', type: 'select', options: [{ label: 'Magic link via email', value: 'magicLink' }] },
          ],
        }],
      })
      .mockResolvedValueOnce({
        hostedUrl: enrollUrl,
        messages: {
          global: { type: 'error', text: 'Could not send magic link right now.' },
        },
      });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    const redirectSpy = vi.spyOn(view, '_redirectToHostedUrl').mockImplementation(() => {});
    await flushPromises();

    view.el.querySelector('#voter-email-input').value = 'voter@example.com';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(redirectSpy).not.toHaveBeenCalled();
    expect(view.el.textContent).toContain('Could not send magic link right now.');
  });

  it('falls back to hostedUrl without auto-submitting when mfaEnrollTargetSelect offers multiple methods', async () => {
    const { app, voterData } = createMockApp();
    voterData.set({ has_confirmed_requirements: true, neighborhood: 'Back Bay' });

    const enrollUrl = 'https://strivacity-dev.boston.gov/provider/flow?challenge=enroll-multi';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', hostedUrl: enrollUrl, forms: [] });
    mockSubmitForm.mockResolvedValueOnce({
      screen: 'mfaEnrollTargetSelect',
      hostedUrl: enrollUrl,
      forms: [{
        id: 'mfaEnrollTargetSelect',
        widgets: [
          { id: 'target', type: 'select', options: [{ label: 'voter@example.com', value: 'voter@example.com' }] },
          {
            id: 'method',
            type: 'select',
            options: [
              { label: 'Magic link via email', value: 'magicLink' },
              { label: 'Passcode via email', value: 'passcode' },
            ],
          },
        ],
      }],
    });

    const view = new AuthView({
      app,
      state: 'requesting_link',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    const redirectSpy = vi.spyOn(view, '_redirectToHostedUrl').mockImplementation(() => {});
    await flushPromises();

    view.el.querySelector('#voter-email-input').value = 'voter@example.com';
    view.el.querySelector('form[data-state="requesting_link"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await flushPromises();

    expect(mockSubmitForm).toHaveBeenCalledTimes(1);
    expect(redirectSpy).toHaveBeenCalledWith(enrollUrl);
  });

  it('/vote/session/callback completes PKCE exchange without local attestation and routes to /ballot when has_voted is false', async () => {
    const { app, voterData, navigate } = createMockApp();
    window.history.replaceState({}, '', '/vote/session/callback?code=auth-code-123&state=state-xyz');
    mockHandleCallback.mockImplementationOnce(async () => {
      mockFlow.session = { id_token: 'mock-jwt-token' };
    });
    voterData.set('pending_email', 'fallback@example.com');
    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', voter_id: 'sub-123', claims: { sub: 'sub-123', email: null }, has_voted: false, has_survey: false }),
    });

    new AuthView({
      app,
      state: 'callback',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(mockHandleCallback).toHaveBeenCalledWith(window.location.href);
    expect(globalThis.fetch).toHaveBeenCalledWith('/vote/session/strivacity', expect.objectContaining({
      method: 'POST',
    }));
    expect(app.setVoterVerified).toHaveBeenCalledWith(true, { voter_id: 'sub-123', email: 'fallback@example.com' });
    expect(voterData.get('pending_email')).toBeUndefined();
    expect(navigate).toHaveBeenCalledWith('/ballot', { trigger: true });
  });

  it('/vote/session/callback also routes to /ballot when has_voted is true (consistent locked-ballot behavior)', async () => {
    const { app, navigate } = createMockApp();
    window.history.replaceState({}, '', '/vote/session/callback?code=auth-code-456&state=state-xyz');
    mockHandleCallback.mockImplementationOnce(async () => {
      mockFlow.session = { id_token: 'mock-jwt-token' };
    });
    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', voter_id: 'sub-456', claims: { sub: 'sub-456', email: 'voter@example.com' }, has_voted: true, has_survey: false }),
    });

    new AuthView({
      app,
      state: 'callback',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(app.setVoterVerified).toHaveBeenCalledWith(true, { voter_id: 'sub-456', email: 'voter@example.com' });
    expect(navigate).toHaveBeenCalledWith('/ballot', { trigger: true });
  });

  it('/vote/session/callback shows recovery error UI and link to request a new link when backend returns 403', async () => {
    const { app, navigate } = createMockApp();
    window.history.replaceState({}, '', '/vote/session/callback?code=expired&state=state-xyz');
    mockHandleCallback.mockImplementationOnce(async () => {
      mockFlow.session = { id_token: 'bad-jwt' };
    });
    globalThis.fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Invalid or expired ID token' }),
    });

    const view = new AuthView({
      app,
      state: 'callback',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(app.setVoterVerified).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    const callbackStep = view.el.querySelector('[data-state="callback"]');
    expect(callbackStep).not.toBeNull();
    expect(callbackStep.querySelector('a[href="/vote/session/request-link"]')).not.toBeNull();
  });

  it('/vote/session/verify-code renders without prior local attestation', () => {
    const { app } = createMockApp();
    const view = new AuthView({
      app,
      state: 'verifying_code',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();

    expect(view.currentState).toBe('verifying_code');
    expect(view.el.querySelector('[data-state="verifying_code"]').classList.contains('auth-current-step')).toBe(true);
    const emailLink = view.el.querySelector('[data-state="verifying_code"] a[href="/vote/session/request-link"]');
    expect(emailLink).not.toBeNull();
    expect(emailLink.textContent).toContain('Access the ballot with an email address instead');
  });

  it('/vote/session/verify-code?code=VALID auto-submits the code and routes to /ballot as an attestation proxy', async () => {
    const { app, navigate } = createMockApp();
    window.history.replaceState({}, '', '/vote/session/verify-code?code=7F4A9C');
    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ voter_id: 'manual-uuid-1' }),
    });

    new AuthView({
      app,
      state: 'verifying_code',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(globalThis.fetch).toHaveBeenCalledWith('/vote/verify-code', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ code: '7F4A9C' }),
    }));
    expect(app.setVoterVerified).toHaveBeenCalledWith(true, { voter_id: 'manual-uuid-1', voter_code: '7F4A9C' });
    expect(navigate).toHaveBeenCalledWith('/ballot', { trigger: true });
  });

  it('/vote/session/verify-code?code=INVALID keeps voter unverified on verify-code with the code populated for correction', async () => {
    const { app, navigate } = createMockApp();
    window.history.replaceState({}, '', '/vote/session/verify-code?code=BAD123');
    globalThis.fetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Invalid or expired code' }),
    });

    const view = new AuthView({
      app,
      state: 'verifying_code',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    await flushPromises();

    expect(view.currentState).toBe('verifying_code');
    expect(view.el.querySelector('#voter-code-input').value).toBe('BAD123');
    expect(app.setVoterVerified).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('moves focus to the visible requesting_link heading when advancing from attestation', async () => {
    const { app } = createMockApp();
    document.title = 'Ideas in Action';
    mockStartSession.mockResolvedValueOnce({ screen: 'identification', forms: [] });

    const view = new AuthView({
      app,
      state: 'attesting',
      neighborhoods: globalThis.Shareabouts.bootstrapped.neighborhoods.features,
    }).render();
    document.querySelector('#app').append(view.el);

    view.el.querySelector('#voter-attestation-checkbox').checked = true;
    view.el.querySelector('#voter-neighborhood-input').value = 'Dorchester';
    view.el.querySelector('form[data-state="attesting"]').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));

    await new Promise((resolve) => requestAnimationFrame(() => resolve()));

    const nextHeading = view.el.querySelector('[data-state="requesting_link"] h1');
    expect(document.activeElement).toBe(nextHeading);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(document.title).toContain('Verify your email to vote');
  });

  it('VotingAppView focuses the new screen heading on subsequent navigations, not on initial render', async () => {
    const { VotingAppView } = await import('./voting-app-view.js');
    const appView = new VotingAppView({ el: document.querySelector('#app'), router: { navigate: vi.fn() } });

    // Initial render should update document.title without moving focus away from the top
    appView.showAuth('attesting');
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const firstHeading = appView.el.querySelector('[data-state="attesting"] h1');
    expect(document.activeElement).not.toBe(firstHeading);
    expect(document.title).toContain('Confirm you can vote');

    // Subsequent view swap should focus the new screen's heading and update document.title
    appView.showAuth('verifying_code');
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const nextHeading = appView.el.querySelector('[data-state="verifying_code"] h1');
    expect(document.activeElement).toBe(nextHeading);
    expect(document.title).toContain('Enter your voter code');
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });
});
