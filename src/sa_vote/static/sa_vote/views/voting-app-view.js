import { HomeView } from './home-view.js';
import { BallotView } from './ballot-view.js';
import { FaqView } from './faq-view.js';
import { PrivacyView } from './privacy-view.js';
import { TermsView } from './terms-view.js';
import { AuthView } from './auth-view.js';
import { SurveyView } from './survey-view.js';
import { focusScreenHeading, updateDocumentTitle } from '../focus.js';

const verified = Shareabouts.bootstrapped.voterVerified;


export const VotingAppView = Backbone.View.extend({
  events: {
    'click a[data-internal="true"]': 'handleInternalLinkClick',
  },

  initialize: function (options) {
    this.router = options.router;

    this.voterData = this.loadVoterData();
    this.voterData.on('change', this.saveVoterData, this);
  },

  loadVoterData: function() {
    const model = new Backbone.Model();
    const storedVoterData = localStorage.getItem('voterData');
    if (storedVoterData) {
      model.set(JSON.parse(storedVoterData));
    }
    return model;
  },

  saveVoterData: function() {
    localStorage.setItem('voterData', JSON.stringify(this.voterData.toJSON()));
  },

  clearVoterData: function() {
    localStorage.removeItem('voterData');
    this.voterData.clear();
  },

  /**
   * Reads the current browser tab's voting session metadata from `sessionStorage`.
   * Stored per-tab (rather than in `localStorage`) so shared-device voters opening
   * a new tab do not inherit a prior voter's Django session cookie.
   */
  getSessionInfo: function() {
    const raw = sessionStorage.getItem('votingSession');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  },

  /**
   * Saves the verified voter's tab-scoped session info (`voter_id`, and optional
   * `email` or `voter_code`) into `sessionStorage`.
   */
  setSessionInfo: function(info) {
    if (!info || !info.voter_id) {
      this.clearSessionInfo();
      return;
    }
    sessionStorage.setItem('votingSession', JSON.stringify({
      voter_id: info.voter_id,
      email: info.email || null,
      voter_code: info.voter_code || null,
    }));
  },

  /**
   * Removes tab-scoped voting session metadata from `sessionStorage`.
   */
  clearSessionInfo: function() {
    sessionStorage.removeItem('votingSession');
  },

  /**
   * Returns true only when Django reports an active verified session AND this
   * tab's `sessionStorage` holds the matching `voter_id`. Does NOT call
   * `/vote/unverify` on a mismatch so another open tab for the original voter
   * remains undisturbed.
   */
  isVoterVerified: function() {
    const serverVerified = Boolean(Shareabouts.bootstrapped.voterVerified);
    const serverVoterId = Shareabouts.bootstrapped.voterId;
    const sessionInfo = this.getSessionInfo();
    return Boolean(serverVerified && serverVoterId && sessionInfo?.voter_id === serverVoterId);
  },

  /**
   * Updates client-side verification state and synchronizes `sessionStorage`.
   */
  setVoterVerified: function(verified, sessionInfo = null) {
    Shareabouts.bootstrapped.voterVerified = Boolean(verified);
    if (verified && sessionInfo?.voter_id) {
      Shareabouts.bootstrapped.voterId = sessionInfo.voter_id;
      this.setSessionInfo(sessionInfo);
    } else if (!verified) {
      Shareabouts.bootstrapped.voterId = null;
      this.clearSessionInfo();
    }
  },

  /**
   * Explicitly ends the active voting session (for shared-device same-tab
   * handoff): clears the Django session via `/vote/unverify`, clears
   * `sessionStorage`, and navigates to the voting home page.
   */
  endSession: async function() {
    try {
      await fetch(Shareabouts.bootstrapped.unverifyVoterEndpoint, { method: 'POST' });
    } catch {
      // Proceed with clearing local tab state even if the network request fails.
    }
    this.setVoterVerified(false);
    this.router.navigate('/', { trigger: true });
  },

  handleInternalLinkClick: function (evt) {
    // Intercept internal link clicks and route them through Backbone navigate method
    if (evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey) return;

    evt.preventDefault();

    var href = $(evt.currentTarget).attr('href'),
      fragment = href.replace(Shareabouts.bootstrapped.routePrefix, '').replace(/^\//, '');

    this.router.navigate(fragment, { trigger: true });
  },


  _replaceCurrentView: function (view) {
    // isNavigation is true when swapping from an existing view rather than
    // rendering the first view on initial page load. It's used so we don't
    // steal focus past the site header when a user first lands on the page.
    const isNavigation = !!this.currentView;

    if (this.currentView) {
      this.currentView.remove();
    }
    this.currentView = view.render();
    this.el.append(this.currentView.el);
    updateDocumentTitle(this.currentView.el);

    if (isNavigation) {
      window.scrollTo(0, 0);
      focusScreenHeading(this.currentView.el);
    }
  },

  showHome: function () {
    this.clearVoterData();
    this._replaceCurrentView(new HomeView());
  },

  showBallot: function () {
    const isVerified = this.isVoterVerified();
    const sessionInfo = isVerified ? this.getSessionInfo() : null;
    this._replaceCurrentView(new BallotView({
      app: this,
      ballot: Shareabouts.bootstrapped.ballot,
      verified: isVerified,
      email: sessionInfo?.email || null,
      voter_code: sessionInfo?.voter_code || null,
    }));
  },

  showFaq: function () {
    this._replaceCurrentView(new FaqView({ faqs: Shareabouts.config.faq }));
  },

  showPrivacy: function () {
    this._replaceCurrentView(new PrivacyView());
  },

  showTerms: function () {
    this._replaceCurrentView(new TermsView());
  },

  showAuth: function (state) {
    this._replaceCurrentView(new AuthView({
      app: this,
      state: state,
      verified: this.isVoterVerified(),
      neighborhoods: Shareabouts.bootstrapped.neighborhoods.features
    }));
  },

  showSurvey: function () {
    this._replaceCurrentView(new SurveyView({ app: this }));
  }
});
