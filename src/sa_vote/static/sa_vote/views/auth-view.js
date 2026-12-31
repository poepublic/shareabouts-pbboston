import { FallbackError, initFlow } from '@strivacity/sdk-core';
import { showModalPopup } from './modal-popup-view';
import { focusScreenHeading, updateDocumentTitle } from '../focus.js';

/**
 * Extracts OAuth callback parameters (e.g., `code`, `state`, `error`) from the
 * redirect URL so `@strivacity/sdk-core` can validate state and exchange the
 * authorization code without assuming a specific response mode.
 */
function parseCallbackParams(url, responseMode = 'query') {
  const parsed = new URL(url, window.location.origin);
  const rawParams = responseMode === 'fragment'
    ? new URLSearchParams(parsed.hash.replace(/^#/, ''))
    : parsed.searchParams;
  return Object.fromEntries(rawParams.entries());
}

/**
 * Pulls the first user-visible error message from a Strivacity screen state.
 * Strivacity can return global errors or field-level validation errors inside
 * `messages` even on partial HTTP 400 patches that omit `screen` and `forms`.
 */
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

/**
 * Returns the form submission arguments needed to skip Strivacity's
 * `mfaEnrollTargetSelect` confirmation screen when the voter has exactly one
 * email target and exactly one verification method (`magicLink`), avoiding a
 * redundant radio-button step before the magic-link email is sent.
 *
 * Returns `null` for any other screen or whenever multiple targets/methods (or
 * a non-`magicLink` method) are offered so the user can choose in hosted UI.
 */
function getSingleMagicLinkMfaPayload(state) {
  if (state?.screen !== 'mfaEnrollTargetSelect') return null;

  const form = state.forms?.find((f) => f.id === 'mfaEnrollTargetSelect');
  if (!form?.widgets) return null;

  const targetWidget = form.widgets.find((w) => w.id === 'target');
  const methodWidget = form.widgets.find((w) => w.id === 'method');

  const targetOptions = targetWidget?.options || [];
  const methodOptions = methodWidget?.options || [];

  if (
    targetOptions.length !== 1 ||
    !targetOptions[0]?.value ||
    methodOptions.length !== 1 ||
    methodOptions[0]?.value !== 'magicLink'
  ) {
    return null;
  }

  return {
    formId: 'mfaEnrollTargetSelect',
    payload: {
      target: targetOptions[0].value,
      method: 'magicLink',
    },
  };
}

/**
 * Coordinates the voting authentication flow across four unverified states:
 * - `attesting`: requires eligibility confirmation and a Boston neighborhood
 *   (deliberate friction so residents confirm they live in Boston proper).
 * - `requesting_link`: collects email via Strivacity Native Journey and hands
 *   off to Strivacity's hosted UI for magic-link waiting/polling.
 * - `verifying_code`: accepts manual OPB voter codes (including `?code=` URLs)
 *   without requiring prior local attestation.
 * - `callback`: completes the OAuth PKCE return from Strivacity and bridges
 *   the verified ID token into our Django session without requiring prior
 *   local attestation.
 */
export const AuthView = Backbone.View.extend({
  events: {
    'change input,select,textarea': 'clearValidityReport',
    'submit form.auth-step': 'advanceAuthStep',
    'change #voter-attestation-checkbox': 'updateVoterData',
    'change #voter-neighborhood-input': 'updateVoterData',
  },

  initialize: function (options) {
    this.app = options.app;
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
      neighborhoods: (this.options.neighborhoods || []).slice().sort(function (a, b) {
        var nameA = a.properties.name, nameB = b.properties.name;
        return nameA.localeCompare(nameB);
      }),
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

  /**
   * Returns true only when the voter has both confirmed eligibility and chosen
   * a Boston neighborhood in local state.
   */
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

  /**
   * Reads a translated message rendered into the Handlebars template via
   * `data-*` attributes so user-facing fallback strings stay translatable.
   */
  _getTemplateMessage: function (selector, datasetKey) {
    const el = this.el.querySelector(selector);
    return el?.dataset?.[datasetKey] || '';
  },

  /**
   * Instantiates the Strivacity SDK in client native mode using the OIDC
   * settings bootstrapped from Django so PKCE state stays in this browser.
   */
  _initStrivacitySdk: function () {
    const cfg = Shareabouts.bootstrapped.strivacity || {};
    if (!cfg.issuer || !cfg.clientId) {
      throw new Error(this._getTemplateMessage('#auth-email-error', 'errorNotConfigured'));
    }

    const callbackPath = Shareabouts.Util.prefixRoute('/session/callback');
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

  /**
   * Hands navigation off to Strivacity's hosted UI (e.g., for magic-link
   * waiting/polling, which is not exposed through the Journey Flow API).
   */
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

  /**
   * Starts (or reuses) a Strivacity native login session before the voter
   * submits their email so PKCE state is already persisted in `localStorage`.
   * Memoizing the promise prevents duplicate session starts on re-renders.
   */
  _ensureStrivacitySession: function () {
    if (this._strivacitySessionPromise) {
      return this._strivacitySessionPromise;
    }

    this._strivacitySessionPromise = (async () => {
      try {
        this.strivacityFlow = this._initStrivacitySdk();
        // Force a fresh login prompt so shared-device voters do not silently
        // inherit a previous resident's Boston Home SSO cookie.
        this.strivacityHandler = this.strivacityFlow.login({ sdk: 'web-minimal', prompt: 'login' });
        const state = await this.strivacityHandler.startSession();

        if (this.strivacityFlow?.session?.id_token) {
          const isFreshSession = !state || !!state.finalizeUrl;
          if (isFreshSession) {
            await this._finishStrivacityVerification();
            return null;
          }
        }
        return state;
      } catch (err) {
        this._strivacitySessionPromise = null;
        this.strivacityHandler = null;
        if (err instanceof FallbackError) {
          this._redirectToHostedUrl(err.url.toString());
          return null;
        }
        this._setEmailError(err?.message || this._getTemplateMessage('#auth-email-error', 'errorConnect'));
        return null;
      }
    })();

    return this._strivacitySessionPromise;
  },

  /**
   * Sends Strivacity's ID token to Django so the server cryptographically
   * verifies the JWT against JWKS before creating our application session.
   */
  _bridgeDjangoSession: async function () {
    const idToken = this.strivacityFlow?.session?.id_token;
    if (!idToken) {
      throw new Error(this._getTemplateMessage('#auth-callback-error', 'errorMissingToken'));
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
      throw new Error(payload.error || this._getTemplateMessage('#auth-callback-error', 'errorSessionFailed'));
    }

    return payload;
  },

  /**
   * Bridges a completed Strivacity ID token into our Django session, marks
   * the client verified, and sends the voter to the ballot (where repeat
   * voters see the locked-ballot state consistently across all auth methods).
   */
  _finishStrivacityVerification: async function () {
    const payload = await this._bridgeDjangoSession();
    const voterId = payload.voter_id || payload.claims?.sub || null;
    // Prefer Strivacity's email claim when present; fall back to the trimmed
    // email stored in localStorage when requesting the link (never stored in Django).
    const email = payload.claims?.email || this.app.voterData.get('pending_email') || null;
    this.app.voterData.unset('pending_email');
    this.app.setVoterVerified(true, { voter_id: voterId, email });
    this.app.router.navigate('/ballot', { trigger: true });
  },

  /**
   * Completes the OAuth PKCE code exchange when Strivacity redirects back to
   * `/vote/session/callback` and surfaces recovery UI if verification fails.
   */
  _completeStrivacityCallback: async function () {
    try {
      this.strivacityFlow = this._initStrivacitySdk();
      await this.strivacityFlow.handleCallback(window.location.href);
      await this._finishStrivacityVerification();
    } catch (err) {
      this._setCallbackError(
        err?.message || this._getTemplateMessage('#auth-callback-error', 'errorCallbackFailed')
      );
    }
  },

  /**
   * Supports one-tap voter support SMS links (`/vote/session/verify-code?code=...`)
   * by populating the code input and submitting it automatically once per view.
   */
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
    this.app.router.navigate('/session/request-link', { trigger: false });
    window.scrollTo(0, 0);
    updateDocumentTitle(this.el);
    focusScreenHeading(this.el);
    if (this.currentState === 'requesting_link') {
      this._ensureStrivacitySession();
    }
  },

  /**
   * Submits the voter's email to Strivacity's `identifier` form. Keeps the
   * voter on this screen for inline validation errors (including HTTP 400
   * partial patches) and otherwise hands off to `hostedUrl` for magic-link
   * polling or finishes immediately if an active SSO session minted a token.
   */
  _submitEmailForLink: async function () {
    const submitButtons = this.el.querySelectorAll('form[data-state="requesting_link"] button[type="submit"]');
    submitButtons.forEach((button) => { button.disabled = true; });
    this._setEmailError(null);

    try {
      const email = this.el.querySelector('#voter-email-input').value.trim();

      // Always await the memoized session startup promise so submitForm never
      // fires before startSession() has populated handler.sessionId.
      await this._ensureStrivacitySession();
      if (!this.strivacityHandler) {
        return;
      }

      // Persist trimmed email in localStorage (via voterData) so a same-device
      // callback tab can display it if Strivacity's ID token omits claims.email.
      this.app.voterData.set('pending_email', email);

      let nextState = await this.strivacityHandler.submitForm('identifier', { identifier: email });

      // Immediate SSO completion (e.g., active Strivacity session with finalizeUrl)
      if (this.strivacityFlow?.session?.id_token) {
        const isFreshSession = !!(nextState?.finalizeUrl);
        if (isFreshSession) {
          await this._finishStrivacityVerification();
          return;
        }
      }

      // Check validation messages before hostedUrl because HTTP 400 patches
      // return both `{ hostedUrl, messages }` without repeating screen/forms.
      let errorMessage = extractStrivacityErrorMessage(nextState);
      if (errorMessage) {
        this._setEmailError(errorMessage);
        return;
      }

      // If Strivacity returns a single-option `magicLink` enrollment selector,
      // submit it once on the voter's behalf so they go straight to waiting for
      // the email instead of seeing a redundant confirmation screen.
      const autoMfa = getSingleMagicLinkMfaPayload(nextState);
      if (autoMfa) {
        nextState = await this.strivacityHandler.submitForm(autoMfa.formId, autoMfa.payload);

        if (this.strivacityFlow?.session?.id_token) {
          const isFreshSession = !!(nextState?.finalizeUrl);
          if (isFreshSession) {
            await this._finishStrivacityVerification();
            return;
          }
        }

        errorMessage = extractStrivacityErrorMessage(nextState);
        if (errorMessage) {
          this._setEmailError(errorMessage);
          return;
        }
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
      this._setEmailError(err?.message || this._getTemplateMessage('#auth-email-error', 'errorSendFailed'));
    } finally {
      submitButtons.forEach((button) => { button.disabled = false; });
    }
  },

  /**
   * Verifies a manual OPB voter code against Django and navigates to `/ballot`
   * on success, treating the valid code as an eligibility attestation proxy.
   */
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
        const data = await response.json().catch(() => ({}));
        this.currentState = 'success';
        this.updateVisibleStep();
        this.app.setVoterVerified(true, {
          voter_id: data.voter_id || null,
          voter_code: voterCode.trim().toUpperCase(),
        });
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
        alert(this._getTemplateMessage('#verify-code-button', 'errorUnexpected'));
      }
    } finally {
      submitButtons.forEach((button) => { button.disabled = false; });
    }
  },
});
