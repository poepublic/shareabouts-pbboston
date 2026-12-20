import { FallbackError, initFlow } from '@strivacity/sdk-core';
import { showModalPopup } from './modal-popup-view';

function parseCallbackParams(url, responseMode = 'query') {
  const parsed = new URL(url, window.location.origin);
  const rawParams = responseMode === 'fragment'
    ? new URLSearchParams(parsed.hash.replace(/^#/, ''))
    : parsed.searchParams;
  return Object.fromEntries(rawParams.entries());
}

function extractStrivacityErrorMessage(state) {
  const messages = state?.messages;
  if (!messages) return null;

  if (messages.global?.text) {
    return messages.global.text;
  }

  for (const formMessages of Object.values(messages)) {
    if (!formMessages || typeof formMessages !== 'object') continue;
    for (const fieldMessage of Object.values(formMessages)) {
      if (fieldMessage?.text) {
        return fieldMessage.text;
      }
    }
  }
  return null;
}

export const AuthView = Backbone.View.extend({
  events: {
    'change input,select,textarea': 'clearValidityReport',
    'submit form.auth-step': 'advanceAuthStep',
    'change #voter-attestation-checkbox': 'updateVoterData',
    'change #voter-neighborhood-input': 'updateVoterData',
  },

  initialize: function (options) {
    this.app = options.app;

    // Possible states:
    // 'attesting' - eligibility attestation + required neighborhood selection
    // 'requesting_link' - email entry via Strivacity Native Journey (requires attestation)
    // 'verifying_code' - manual voter support code entry or ?code= auto-submit (no attestation required)
    // 'callback' - OAuth PKCE callback exchange + Django session bridge (no attestation required)
    // 'verified' - voter has already verified
    this.currentState = options.state || 'attesting';
    this.strivacityFlow = null;
    this.strivacityHandler = null;
    this._strivacitySessionPromise = null;
    this._didAutoSubmitCode = false;
    this._didHandleCallback = false;
  },

  getTemplateContext: function () {
    return {
      state: {
        isAttesting: this.currentState === 'attesting',
        isRequestingLink: this.currentState === 'requesting_link',
        isVerifyingCode: this.currentState === 'verifying_code',
        isCallback: this.currentState === 'callback',
        isVerified: this.currentState === 'verified',
      },
      neighborhoods: this.options.neighborhoods,
    };
  },

  render: function () {
    const context = this.getTemplateContext();
    this.$el.html(Handlebars.templates['sa_vote/pages/auth'](context));
    this.updateVisibleStep();
    this.syncFromVoterData();

    if (this.currentState === 'requesting_link') {
      this._ensureStrivacitySession();
    } else if (this.currentState === 'callback' && !this._didHandleCallback) {
      this._didHandleCallback = true;
      this._completeStrivacityCallback();
    } else if (this.currentState === 'verifying_code' && !this._didAutoSubmitCode) {
      this._maybeAutoSubmitCodeFromQuery();
    }

    return this;
  },

  delegateEvents: function () {
    Backbone.View.prototype.delegateEvents.apply(this, arguments);

    // Explicitly bind to `invalid` events, as jQuery only triggers for bubbled events.
    this.boundReportInvalidInput = this.reportInvalidInput.bind(this);
    this.el.addEventListener('invalid', this.boundReportInvalidInput, true);
  },

  undelegateEvents: function () {
    Backbone.View.prototype.undelegateEvents.apply(this, arguments);
    this.el.removeEventListener('invalid', this.boundReportInvalidInput, true);
  },

  verify: function () {
    fetch(Shareabouts.Util.prefixRoute('/verify-code-test?code=123456')).then(
      () => {
        window.location.reload();
      }
    );
  },

  unverify: function () {
    fetch(Shareabouts.Util.prefixRoute('/unverify')).then(
      () => {
        window.location.reload();
      }
    );
  },

  reportInvalidInput: function (evt) {
    if (evt.target.dataset.validationMessage) {
      evt.target.setCustomValidity(evt.target.dataset.validationMessage);
    }
  },

  clearValidityReport: function (evt) {
    if (evt.target.dataset.validationMessage) {
      evt.target.setCustomValidity('');
    }
  },

  syncFromVoterData: function () {
    const checkbox = this.el.querySelector('#voter-attestation-checkbox');
    const neighborhood = this.el.querySelector('#voter-neighborhood-input');
    if (checkbox) {
      checkbox.checked = Boolean(this.app.voterData.get('has_confirmed_requirements'));
    }
    if (neighborhood) {
      neighborhood.value = this.app.voterData.get('neighborhood') || '';
    }
  },

  updateVoterData: function () {
    const checkbox = this.el.querySelector('#voter-attestation-checkbox');
    const neighborhood = this.el.querySelector('#voter-neighborhood-input');
    if (checkbox) {
      this.app.voterData.set('has_confirmed_requirements', checkbox.checked);
    }
    if (neighborhood) {
      this.app.voterData.set('neighborhood', neighborhood.value);
    }
  },

  _hasCompletedAttestation: function () {
    return Boolean(
      this.app.voterData.get('has_confirmed_requirements') &&
      this.app.voterData.get('neighborhood')
    );
  },

  updateVisibleStep: function () {
    // Only the email link request step requires prior local eligibility attestation.
    // Manual voter code entry (verify-code) and magic-link callback act as attestation proxies.
    if (this.currentState === 'requesting_link' && !this._hasCompletedAttestation()) {
      this.currentState = 'attesting';
    }

    for (const authStepEl of this.el.querySelectorAll('.auth-step')) {
      const state = authStepEl.dataset.state;
      authStepEl.classList.toggle('auth-current-step', state === this.currentState);
    }
  },

  _initStrivacitySdk: function () {
    const cfg = Shareabouts.bootstrapped.strivacity || {};
    if (!cfg.issuer || !cfg.clientId) {
      throw new Error('Strivacity is not configured. Please try again later or call the Office of Participatory Budgeting at 617-635-3061.');
    }

    const callbackPath = Shareabouts.Util.prefixRoute('/auth/callback');
    const redirectUri = `${window.location.origin}${callbackPath}`;

    return initFlow({
      mode: 'native',
      issuer: cfg.issuer,
      clientId: cfg.clientId,
      redirectUri,
      scopes: ['openid', 'email'],
      responseType: 'code',
      responseMode: 'query',
      callbackHandler: async (url, responseMode) => parseCallbackParams(url, responseMode),
    });
  },

  _redirectToHostedUrl: function (url) {
    window.location.assign(url);
  },

  _setEmailError: function (message) {
    const errorEl = this.el.querySelector('#auth-email-error');
    if (!errorEl) return;
    if (message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  },

  _setCallbackError: function (message) {
    const statusEl = this.el.querySelector('#auth-callback-status');
    const errorEl = this.el.querySelector('#auth-callback-error');
    const actionsEl = this.el.querySelector('#auth-callback-actions');
    if (statusEl) statusEl.hidden = true;
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    if (actionsEl) actionsEl.hidden = false;
  },

  _ensureStrivacitySession: function () {
    if (this._strivacitySessionPromise) {
      return this._strivacitySessionPromise;
    }

    this._strivacitySessionPromise = (async () => {
      try {
        this.strivacityFlow = this._initStrivacitySdk();
        this.strivacityHandler = this.strivacityFlow.login({ sdk: 'web-minimal' });
        const state = await this.strivacityHandler.startSession();

        if (this.strivacityFlow?.session?.id_token) {
          await this._bridgeDjangoSession();
          this.app.setVoterVerified(true);
          this.app.router.navigate('/ballot', { trigger: true });
          return null;
        }
        return state;
      } catch (err) {
        this._strivacitySessionPromise = null;
        if (err instanceof FallbackError) {
          this._redirectToHostedUrl(err.url.toString());
          return null;
        }
        this._setEmailError(err?.message || 'We couldn\'t connect to Boston Home right now. Please try again.');
        return null;
      }
    })();

    return this._strivacitySessionPromise;
  },

  _bridgeDjangoSession: async function () {
    const idToken = this.strivacityFlow?.session?.id_token;
    if (!idToken) {
      throw new Error('We couldn\'t confirm your email verification. Please request a new one-time link.');
    }

    const response = await fetch(Shareabouts.bootstrapped.strivacitySessionEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id_token: idToken }),
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || 'We couldn\'t verify your session. Please request a new one-time link.');
    }

    return payload;
  },

  _completeStrivacityCallback: async function () {
    try {
      this.strivacityFlow = this._initStrivacitySdk();
      await this.strivacityFlow.handleCallback(window.location.href);
      await this._bridgeDjangoSession();
      this.app.setVoterVerified(true);
      this.app.router.navigate('/ballot', { trigger: true });
    } catch (err) {
      this._setCallbackError(
        err?.message || 'This one-time link couldn\'t be verified. Please request a new one-time link.'
      );
    }
  },

  _maybeAutoSubmitCodeFromQuery: function () {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    if (!code) return;

    this._didAutoSubmitCode = true;
    const input = this.el.querySelector('#voter-code-input');
    if (input) {
      input.value = code.trim();
    }
    this._advanceToBallot();
  },

  advanceAuthStep: async function (evt) {
    evt.preventDefault();

    if (this.currentState === 'attesting') {
      await this._advanceToRequestLink();
    } else if (this.currentState === 'requesting_link') {
      await this._submitEmailForLink();
    } else if (this.currentState === 'verifying_code') {
      await this._advanceToBallot();
    }
  },

  _advanceToRequestLink: function () {
    const checkbox = this.el.querySelector('#voter-attestation-checkbox');
    const neighborhood = this.el.querySelector('#voter-neighborhood-input');
    this.app.voterData.set('has_confirmed_requirements', Boolean(checkbox?.checked));
    this.app.voterData.set('neighborhood', neighborhood ? neighborhood.value : '');

    this.currentState = 'requesting_link';
    this.updateVisibleStep();
    this.app.router.navigate('/auth/request-link', { trigger: false });
    if (this.currentState === 'requesting_link') {
      this._ensureStrivacitySession();
    }
  },

  _submitEmailForLink: async function () {
    const submitButtons = this.el.querySelectorAll('form[data-state="requesting_link"] button[type="submit"]');
    submitButtons.forEach((button) => { button.disabled = true; });
    this._setEmailError(null);

    try {
      const email = this.el.querySelector('#voter-email-input').value.trim();

      if (!this.strivacityHandler) {
        await this._ensureStrivacitySession();
      }
      if (!this.strivacityHandler) {
        return;
      }

      const nextState = await this.strivacityHandler.submitForm('identifier', { identifier: email });

      // Immediate SSO completion (e.g., active Strivacity session with finalizeUrl)
      if (this.strivacityFlow?.session?.id_token) {
        await this._bridgeDjangoSession();
        this.app.setVoterVerified(true);
        this.app.router.navigate('/ballot', { trigger: true });
        return;
      }

      // Strivacity HTTP 400 validation errors return partial patches ({ hostedUrl, messages })
      // without repeating screen/forms — always keep the voter on this screen and show inline error.
      const errorMessage = extractStrivacityErrorMessage(nextState);
      if (errorMessage) {
        this._setEmailError(errorMessage);
        return;
      }

      // Once identification advances past the identifier screen, hand off to Strivacity's
      // hosted UI so <sty-block-magic-link> handles waiting, polling, and two-tab/cross-device UX.
      if (nextState?.hostedUrl) {
        this._redirectToHostedUrl(nextState.hostedUrl);
      }
    } catch (err) {
      if (err instanceof FallbackError) {
        this._redirectToHostedUrl(err.url.toString());
        return;
      }
      this._setEmailError(err?.message || 'Something went wrong while sending your one-time link. Please try again.');
    } finally {
      submitButtons.forEach((button) => { button.disabled = false; });
    }
  },

  _advanceToBallot: async function () {
    const submitButtons = this.el.querySelectorAll('form[data-state="verifying_code"] button[type="submit"]');
    submitButtons.forEach((button) => { button.disabled = true; });

    try {
      const voterCode = this.el.querySelector('#voter-code-input').value;
      const response = await fetch(Shareabouts.bootstrapped.verifyVoterCodeEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: voterCode }),
      });

      if (response.ok) {
        this.currentState = 'success';
        this.updateVisibleStep();
        this.app.setVoterVerified(true);
        this.app.router.navigate('/ballot', { trigger: true });
      } else if (response.status === 404) {
        const data = await response.json();
        showModalPopup({ content: Handlebars.templates['sa_vote/includes/auth-verify-code-404'](data) });
      } else if (response.status === 400) {
        const data = await response.json();
        showModalPopup({ content: Handlebars.templates['sa_vote/includes/auth-verify-code-400'](data) });
      } else if (response.status === 429) {
        const data = await response.json();
        showModalPopup({ content: Handlebars.templates['sa_vote/includes/auth-verify-code-429'](data) });
      } else {
        alert('An unexpected error occurred. Please try again.');
      }
    } finally {
      submitButtons.forEach((button) => { button.disabled = false; });
    }
  },
});
